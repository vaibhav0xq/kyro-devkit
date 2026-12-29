/**
 * The gate: for each proposal, pre-screen, read Kyro, apply the operator
 * policy, ask a human on a hold when allowed, record the intent, then hand a
 * proceed to the executor. Everything with a side effect is injected so the
 * tests run it with a fake fetch, a recording executor and a temp audit file.
 *
 * Live mode adds one rule: a proceed gets a Circle idempotency key before
 * its intent line is written and the executor is called exactly once with
 * it. Whatever comes back, the gate never spawns a second time for the same
 * proposal. A later run of the same invoice reuses the key when the last
 * attempt ended unknown, so a manual retry after a reconcile resolves to
 * the same Circle transaction instead of a second payment.
 *
 * Receipts add one step between the final proceed and the executor: Kyro
 * mints an immutable decision receipt for the recipient, the gate records
 * it on the intent line and prints its URL. A receipt whose verdict or
 * advisory limit disagrees with the read the policy used turns the proceed
 * into a hold; a receipt Kyro could not mint turns it into a refuse. The
 * executor runs only when the receipt agrees with the payment it documents.
 *
 * The payee guard adds one input to the policy: what this payee already
 * received inside a rolling window, from live entries in the audit log plus,
 * in dry-run, the proceeds earlier in the same run. The advisory limit then
 * applies to that total, so a large payment split into small ones is held.
 * With --auto-cap a hold caused only by limits proceeds at the capped amount
 * without a human; every other hold still waits.
 */
import { randomUUID } from "node:crypto";
import type { AuditLog } from "./audit";
import type { AgentCheck, AgentRegistry } from "./erc8004";
import type { KyroGateway } from "./kyro";
import { DUPLICATE_WINDOW_MS, decide, normaliseAddress, prescreen, toMicroUsdc } from "./policy";
import {
  renderAgentCheck,
  renderAssessment,
  renderAutoCap,
  renderPayeeWindow,
  renderExecution,
  renderHumanAnswer,
  renderKeyReuse,
  renderNotConsulted,
  renderOutcome,
  renderPolicy,
  renderProposal,
  renderReceipt,
  renderSpawn,
  usdc,
} from "./render";
import type { Out } from "./render";
import type {
  Action,
  Assessment,
  Caps,
  Condition,
  ExecutionResult,
  Executor,
  MintedReceipt,
  Mode,
  PayeeWindow,
  PolicyDecision,
  Proposal,
  ReceiptOutcome,
  RecentPayment,
} from "./types";
import { FROM_PLACEHOLDER } from "./circle";

export interface GateDeps {
  kyro: KyroGateway;
  executor: Executor;
  audit: AuditLog;
  out: Out;
  /** Present only when a human can answer. Receives the question, returns the raw answer. */
  prompt?: (question: string) => Promise<string>;
  now: () => Date;
  caps: Caps;
  mode: Mode;
  /** Mint a decision receipt for every proceed before the executor runs. */
  receipts: boolean;
  runId: string;
  circleBin: string;
  /** How long the live executor waits for the CLI; shown next to the command. */
  circleTimeoutMs?: number;
  agentWallet?: string;
  allowedRecipients?: ReadonlySet<string>;
  /** Circle chain identifier this run pays on, ARC-TESTNET or ARC. Defaults to ARC-TESTNET. */
  chain?: string;
  /** Idempotency key source, injected by tests. Defaults to a random UUID v4. */
  newIdempotencyKey?: () => string;
  /** Payee guard window in milliseconds. Undefined or 0 turns the guard off. */
  payeeWindowMs?: number;
  /**
   * Proceed at the capped amount without asking when every condition behind
   * a hold is a limit (advisory, payee window, per transfer, run budget).
   * Off unless set. Never turns a refuse or any other hold into a payment.
   */
  autoCap?: boolean;
  /**
   * Optional ERC-8004 agent check, read only. Asked once per proposal that
   * got a usable Kyro answer; its holds join the policy. Undefined turns it
   * off and the gate decides exactly as it did before.
   */
  agentRegistry?: AgentRegistry;
}

/** Holds that only say "too much". The capped amount answers every one of them. */
export const CAPPABLE_CONDITIONS: ReadonlySet<Condition["code"]> = new Set([
  "OVER_ADVISORY_LIMIT",
  "OVER_PAYEE_WINDOW_LIMIT",
  "OVER_TRANSFER_CAP",
  "RUN_BUDGET_EXCEEDED",
]);

/** True when auto-cap may pay this hold at its capped amount. */
export function canAutoCap(policy: PolicyDecision): boolean {
  return (
    policy.action === "hold" &&
    policy.cappedAmountUsdc !== undefined &&
    policy.conditions.length > 0 &&
    policy.conditions.every((condition) => CAPPABLE_CONDITIONS.has(condition.code))
  );
}

export interface GateOutcome {
  proposal: Proposal;
  assessment: Assessment | undefined;
  policy: PolicyDecision;
  action: Action;
  approvedAmountUsdc: number | undefined;
  humanApproved: boolean;
  /** The payee guard proceeded at the capped amount on its own (--auto-cap). */
  autoCapped: boolean;
  /** What the payee had already received in the guard window; undefined when the guard was off or not reached. */
  payeeWindowPaidUsdc: number | undefined;
  /** Set when a receipt was minted for this proposal, also on a RECEIPT_MISMATCH hold. */
  receipt: MintedReceipt | undefined;
  /** Raised by the receipt step when it changed the action; the policy's own conditions stay in `policy`. */
  receiptCondition: Condition | undefined;
  execution: ExecutionResult | undefined;
  /** What the ERC-8004 agent check read; undefined when it is off or was not reached. */
  agentCheck?: AgentCheck;
}

export interface GateRun {
  outcomes: GateOutcome[];
  /** Proceeds that ended as dry-run or submitted. */
  proceeded: number;
  held: number;
  refused: number;
  /** Live proceeds the CLI rejected with nothing moved. */
  failed: number;
  /** Live proceeds without a verified answer; a transfer may have been submitted. */
  unknown: number;
  approvedUsdc: number;
}

/**
 * Thrown when the run dies after at least one live transfer ended unknown.
 * The entry point maps it to exit 4, so an uncertain transfer is never
 * hidden behind the exit 1 of whatever broke afterwards.
 */
export class GateInterruptedError extends Error {
  readonly unknown: number;
  override readonly cause: unknown;

  constructor(cause: unknown, unknown: number) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    super(
      `the run stopped after ${String(unknown)} live transfer${unknown === 1 ? "" : "s"} ended unknown: ${reason}. ` +
        "Reconcile before running again; the audit log holds the intent and its idempotency key.",
    );
    this.name = "GateInterruptedError";
    this.unknown = unknown;
    this.cause = cause;
  }
}

function isYes(answer: string): boolean {
  const normalised = answer.trim().toLowerCase();
  return normalised === "y" || normalised === "yes";
}

/**
 * The condition a receipt step raises; undefined when the receipt agrees
 * with the read and the amount about to be paid. The receipt is what a third
 * party will see as the reason for this payment, so it has to say what the
 * policy acted on: the same verdict and a limit the amount stays within.
 */
export function receiptCondition(
  outcome: ReceiptOutcome,
  readVerdict: Assessment | undefined,
  amountUsdc: number,
): Condition | undefined {
  if (!outcome.ok) {
    const retry = outcome.retryAfterSeconds !== undefined ? `, retry after ${outcome.retryAfterSeconds} s` : "";
    return {
      code: "RECEIPT_UNAVAILABLE",
      action: "refuse",
      message: `no decision receipt, ${outcome.failure.replace("_", " ")} (${outcome.detail})${retry}; nothing is paid without one`,
    };
  }
  const { receipt } = outcome;
  if (readVerdict === undefined || !readVerdict.ok) {
    return {
      code: "RECEIPT_MISMATCH",
      action: "hold",
      message: `receipt ${receipt.id} froze verdict ${receipt.verdict} but this proposal has no usable read to compare it with`,
    };
  }
  const read = readVerdict.decision;
  if (receipt.verdict !== read.decision) {
    return {
      code: "RECEIPT_MISMATCH",
      action: "hold",
      message: `receipt ${receipt.id} froze verdict ${receipt.verdict}, the read this run acted on said ${read.decision}; run again for a fresh read`,
    };
  }
  if (amountUsdc > receipt.advisoryLimitUsdc) {
    return {
      code: "RECEIPT_MISMATCH",
      action: "hold",
      message: `receipt ${receipt.id} froze an advisory limit of ${usdc(receipt.advisoryLimitUsdc)}, below the ${usdc(amountUsdc)} about to be paid; run again for a fresh read`,
    };
  }
  return undefined;
}

export async function runGate(deps: GateDeps, proposals: Proposal[]): Promise<GateRun> {
  const outcomes: GateOutcome[] = [];
  const inRunPayments: RecentPayment[] = [];
  const newKey = deps.newIdempotencyKey ?? randomUUID;
  let approvedUsdc = 0;
  // Counted before the result line is written, so a crash right after an
  // unknown answer still surfaces as exit 4 through GateInterruptedError.
  let liveUnknowns = 0;

  try {
    for (const proposal of proposals) {
      renderProposal(deps.out, proposal);
      const now = deps.now();

      const screenContext = {
        ...(deps.agentWallet !== undefined ? { agentWallet: deps.agentWallet } : {}),
        ...(deps.allowedRecipients !== undefined ? { allowedRecipients: deps.allowedRecipients } : {}),
        ...(deps.chain !== undefined ? { chain: deps.chain } : {}),
      };

      let assessment: Assessment | undefined;
      if (prescreen(proposal, screenContext).length === 0) {
        assessment = await deps.kyro.assess(normaliseAddress(proposal.to));
        renderAssessment(deps.out, assessment);
      } else {
        renderNotConsulted(deps.out);
      }

      const recentPayments = [
        ...(await deps.audit.recentLivePayments(now, DUPLICATE_WINDOW_MS)),
        ...inRunPayments,
      ];

      // Payee guard: only for a proposal that reached Kyro, so the address is
      // valid. In live mode this run's own proceeds are already in the log as
      // intents; in dry-run they are not, so they are added from memory.
      let payeeWindow: PayeeWindow | undefined;
      const windowMs = deps.payeeWindowMs ?? 0;
      if (windowMs > 0 && assessment !== undefined) {
        const payee = normaliseAddress(proposal.to);
        let paidMicro = toMicroUsdc(await deps.audit.livePaidTo(payee, now, windowMs));
        if (deps.mode === "dry-run") {
          for (const payment of inRunPayments) {
            if (payment.to === payee) paidMicro += toMicroUsdc(payment.amountUsdc);
          }
        }
        payeeWindow = { windowMs, paidUsdc: paidMicro / 1_000_000 };
      }

      // ERC-8004 agent check: only for a proposal with a usable Kyro answer,
      // since anything else is refused before it could matter.
      let agentCheck: AgentCheck | undefined;
      if (deps.agentRegistry !== undefined && assessment?.ok === true) {
        agentCheck = await deps.agentRegistry.check(normaliseAddress(proposal.to), proposal.agentId);
        renderAgentCheck(deps.out, agentCheck);
      }

      const policy = decide({
        proposal,
        assessment,
        confirmedPayments: await deps.audit.confirmedLivePayments(),
        caps: deps.caps,
        spentUsdcThisRun: approvedUsdc,
        recentPayments,
        now,
        ...screenContext,
        ...(payeeWindow !== undefined ? { payeeWindow } : {}),
        ...(agentCheck?.condition !== undefined ? { agentConditions: [agentCheck.condition] } : {}),
      });

      const autoCapped = deps.autoCap === true && canAutoCap(policy);
      const canAsk =
        !autoCapped && deps.prompt !== undefined && policy.action === "hold" && policy.cappedAmountUsdc !== undefined;
      renderPolicy(deps.out, policy, canAsk, autoCapped);
      if (payeeWindow !== undefined) renderPayeeWindow(deps.out, payeeWindow);

      let action: Action = policy.action;
      let approvedAmountUsdc: number | undefined = policy.action === "proceed" ? proposal.amountUsdc : undefined;
      let humanApproved = false;
      if (autoCapped && policy.cappedAmountUsdc !== undefined) {
        action = "proceed";
        approvedAmountUsdc = policy.cappedAmountUsdc;
        renderAutoCap(deps.out, policy.cappedAmountUsdc);
      }
      if (canAsk && deps.prompt !== undefined && policy.cappedAmountUsdc !== undefined) {
        const capped = policy.cappedAmountUsdc;
        const answer = await deps.prompt(
          `approve ${Number(capped.toFixed(6))} USDC to ${normaliseAddress(proposal.to)} for ${proposal.invoiceId}? [y/N] `,
        );
        if (isYes(answer)) {
          action = "proceed";
          approvedAmountUsdc = capped;
          humanApproved = true;
        }
        renderHumanAnswer(deps.out, humanApproved, capped);
      }

      // Receipts: after the action is final and before anything is recorded
      // or spawned. The receipt is minted for the payment as it will be made
      // (a human's capped amount included) and has to agree with it.
      let receipt: MintedReceipt | undefined;
      let receiptIssue: Condition | undefined;
      if (deps.receipts && action === "proceed" && approvedAmountUsdc !== undefined) {
        const minted = await deps.kyro.receipt(normaliseAddress(proposal.to));
        receiptIssue = receiptCondition(minted, assessment, approvedAmountUsdc);
        if (minted.ok) receipt = minted.receipt;
        renderReceipt(deps.out, minted, receiptIssue);
        if (receiptIssue !== undefined) {
          action = receiptIssue.action;
          approvedAmountUsdc = undefined;
        }
      }

      const verdictFields = assessment?.ok
        ? {
            verdict: assessment.decision.decision,
            advisoryLimitUsdc: assessment.decision.recommendedLimit.amountUsdc,
            cacheStatus: assessment.decision.freshness.cacheStatus,
            decisionModelVersion: assessment.decision.decisionModelVersion,
            kyroFailure: null,
          }
        : {
            verdict: null,
            advisoryLimitUsdc: null,
            cacheStatus: null,
            decisionModelVersion: null,
            kyroFailure: assessment === undefined ? null : assessment.failure,
          };

      const to = normaliseAddress(proposal.to);
      const willPay = action === "proceed" && approvedAmountUsdc !== undefined;

      // Live only: fix the idempotency key before the intent line so the log
      // holds it even if the run dies between the spawn and the result.
      let idempotencyKey: string | undefined;
      let keyIntentAt = now.toISOString();
      if (willPay && deps.mode === "live" && approvedAmountUsdc !== undefined) {
        const prior = await deps.audit.lastLiveAttempt(proposal.invoiceId, to, approvedAmountUsdc);
        if (prior !== undefined && prior.state === "unknown") {
          // Circle answers a reused key with the original transaction, so the
          // reconcile window has to start at the intent that first sent it.
          idempotencyKey = prior.idempotencyKey;
          keyIntentAt = prior.intentAt;
          renderKeyReuse(deps.out, idempotencyKey, prior.at);
        } else {
          idempotencyKey = newKey();
        }
      }

      await deps.audit.append({
        type: "intent",
        at: now.toISOString(),
        runId: deps.runId,
        mode: deps.mode,
        invoiceId: proposal.invoiceId,
        to: proposal.to,
        requestedUsdc: proposal.amountUsdc,
        approvedUsdc: approvedAmountUsdc ?? null,
        action,
        humanApproved,
        conditions: [...policy.conditions, ...(receiptIssue !== undefined ? [receiptIssue] : [])].map(
          (condition) => condition.code,
        ),
        ...verdictFields,
        simulated: assessment?.simulated ?? false,
        idempotencyKey: idempotencyKey ?? null,
        receiptId: receipt?.id ?? null,
        receiptPayloadHash: receipt?.payloadHash ?? null,
        receiptDeduped: receipt?.deduped ?? null,
        receiptUrl: receipt?.url ?? null,
        payeeWindowPaidUsdc: payeeWindow?.paidUsdc ?? null,
        payeeWindowHours: payeeWindow !== undefined ? payeeWindow.windowMs / 3_600_000 : null,
        autoCapped,
        ...(deps.agentRegistry !== undefined
          ? {
              agentCheck:
                agentCheck === undefined
                  ? null
                  : {
                      network: agentCheck.network,
                      agentId: agentCheck.agentId ?? null,
                      payee: agentCheck.payee ?? null,
                      agentsOwned: agentCheck.agentsOwned ?? null,
                      reviewCount: agentCheck.reviews?.count ?? null,
                      reviewValue: agentCheck.reviews?.value ?? null,
                      reviewers: agentCheck.reviewers,
                      failure: agentCheck.failure ?? null,
                    },
            }
          : {}),
      });

      let execution: ExecutionResult | undefined;
      if (willPay && approvedAmountUsdc !== undefined) {
        execution = await deps.executor.transfer(
          {
            to,
            amountUsdc: approvedAmountUsdc,
            from: deps.agentWallet ?? FROM_PLACEHOLDER,
            ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
            ...(deps.chain !== undefined ? { chain: deps.chain } : {}),
          },
          {
            onSpawn: (argv) => renderSpawn(deps.out, deps.circleBin, argv, deps.circleTimeoutMs),
          },
        );
        if (execution.state === "unknown") liveUnknowns += 1;
        renderExecution(deps.out, deps.circleBin, execution, {
          agentWallet: deps.agentWallet,
          invoiceId: proposal.invoiceId,
          intentAt: keyIntentAt,
          ...(deps.chain !== undefined ? { chain: deps.chain } : {}),
        });
        await deps.audit.append({
          type: "result",
          at: deps.now().toISOString(),
          runId: deps.runId,
          mode: deps.mode,
          invoiceId: proposal.invoiceId,
          to,
          amountUsdc: approvedAmountUsdc,
          state: execution.state,
          argv: execution.argv,
          txHash: execution.state === "submitted" ? execution.txHash : null,
          transactionId: execution.state === "submitted" ? execution.transactionId : null,
          idempotencyKey: execution.state === "dry-run" ? null : execution.idempotencyKey,
          exitCode: execution.state === "failed" || execution.state === "unknown" ? execution.exitCode : null,
          errorCode: execution.state === "failed" || execution.state === "unknown" ? execution.errorCode : null,
          detail: execution.state === "failed" || execution.state === "unknown" ? execution.detail : null,
        });
        approvedUsdc += approvedAmountUsdc;
        inRunPayments.push({ to, amountUsdc: approvedAmountUsdc, at: now.toISOString() });
      }

      renderOutcome(deps.out, action, execution, humanApproved);
      outcomes.push({
        proposal,
        assessment,
        policy,
        action,
        approvedAmountUsdc,
        humanApproved,
        autoCapped,
        payeeWindowPaidUsdc: payeeWindow?.paidUsdc,
        receipt,
        receiptCondition: receiptIssue,
        execution,
        ...(agentCheck !== undefined ? { agentCheck } : {}),
      });
    }
  } catch (error) {
    if (liveUnknowns > 0) throw new GateInterruptedError(error, liveUnknowns);
    throw error;
  }

  return {
    outcomes,
    proceeded: outcomes.filter(
      (o) => o.action === "proceed" && (o.execution?.state === "dry-run" || o.execution?.state === "submitted"),
    ).length,
    held: outcomes.filter((o) => o.action === "hold").length,
    refused: outcomes.filter((o) => o.action === "refuse").length,
    failed: outcomes.filter((o) => o.execution?.state === "failed").length,
    unknown: outcomes.filter((o) => o.execution?.state === "unknown").length,
    approvedUsdc,
  };
}
