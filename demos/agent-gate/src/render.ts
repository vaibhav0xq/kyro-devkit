/**
 * Terminal output. Public API fields only, two vocabularies kept apart:
 * Kyro says allow, caution or block; the operator policy proceeds, holds or
 * refuses. Kyro never moves funds and this output never says it does.
 */
import type { KyroDecision } from "@kyrodev/sdk";
import type {
  Action,
  Assessment,
  Caps,
  Condition,
  ExecutionResult,
  Mode,
  PayeeWindow,
  PolicyDecision,
  Proposal,
  ReceiptOutcome,
  SimulationKind,
} from "./types";
import { buildReconcileArgv, formatCommand } from "./circle";
import { explorerBaseUrl } from "./network";
import { CHAIN } from "./types";
import { REGISTRY_NETWORK_INFO } from "./erc8004";
import type { AgentCheck, RegistryNetwork } from "./erc8004";
import { DUPLICATE_WINDOW_MS } from "./policy";
import type { ReconcileOutcome, UnresolvedAttempt } from "./reconcile";

export type Out = (line: string) => void;

const LABEL_WIDTH = 12;

function row(label: string, text: string): string {
  return `${label.padEnd(LABEL_WIDTH)}${text}`;
}

function cont(text: string): string {
  return `${"".padEnd(LABEL_WIDTH)}${text}`;
}

export function usdc(amount: number): string {
  return `${Number(amount.toFixed(6))} USDC`;
}

export interface HeaderInfo {
  mode: Mode;
  tasksPath: string;
  invoiceCount: number;
  chain: string;
  /** Network label, such as Arc Mainnet. Absent leaves the chain row as it was. */
  network?: string;
  caps: Caps;
  /** Daily cap and what live runs already sent in the last 24 h. Absent when there is no daily cap. */
  daily?: { capUsdc: number; paidUsdc: number };
  baseUrl: string;
  timeoutMs: number;
  minIntervalMs: number;
  auditPath: string;
  agentWallet: string | undefined;
  simulate: SimulationKind | undefined;
  interactive: boolean;
  /** Whether a proceed mints a decision receipt before the executor runs. */
  receipts: boolean;
  /** Live only: the CLI binary and how long each transfer may take. */
  circle?: { bin: string; timeoutMs: number };
  /** Payee guard settings. Absent leaves the header as it was before the guard. */
  guard?: { windowHours: number; autoCap: boolean; report?: boolean };
  /** ERC-8004 agent check. Absent when it is off, which leaves the header as it was. */
  agents?: { network: RegistryNetwork; rpcUrl: string; reviewers: number };
}

export function renderHeader(out: Out, info: HeaderInfo): void {
  out(`Kyro agent gate (${info.mode})`);
  out(row("tasks", `${info.tasksPath} (${info.invoiceCount} invoice${info.invoiceCount === 1 ? "" : "s"})`));
  if (info.network === undefined) {
    out(row("chain", info.chain));
  } else if (info.chain === "ARC") {
    const real = info.mode === "live" ? ", REAL USDC: every proceed pays" : ", dry-run: nothing is paid";
    out(row("chain", `${info.chain} (${info.network}${real})`));
  } else {
    out(row("chain", `${info.chain} (${info.network})`));
  }
  out(row("caps", `${usdc(info.caps.maxUsdcPerTransfer)} per transfer, ${usdc(info.caps.maxUsdcPerRun)} per run`));
  if (info.daily !== undefined) {
    out(cont(`daily cap ${usdc(info.daily.capUsdc)} across all payees in 24 h, ${usdc(info.daily.paidUsdc)} already sent live`));
  }
  out(row("payer", info.agentWallet ?? "not set (AGENT_WALLET_ADDRESS); the printed command carries a placeholder"));
  if (info.guard !== undefined) {
    const autoCap = `${info.guard.autoCap ? ", auto-cap on" : ""}${info.guard.report === true ? ", Console reporting on" : ""}`;
    out(
      row(
        "guard",
        info.guard.windowHours > 0
          ? `advisory limit per payee over ${Number(info.guard.windowHours.toFixed(2))} h${autoCap}`
          : `off (payee window 0)${autoCap}`,
      ),
    );
  }
  if (info.agents !== undefined) {
    const network = REGISTRY_NETWORK_INFO[info.agents.network];
    const reviewers =
      info.agents.reviewers > 0
        ? `reviews from ${info.agents.reviewers} trusted reviewer${info.agents.reviewers === 1 ? "" : "s"}`
        : "no reviewers set, reviews not read (ERC8004_REVIEWERS)";
    out(row("agents", `ERC-8004 registry on ${network.label}, read only, ${reviewers}`));
    out(cont(`${info.agents.rpcUrl}, registries checked onchain before the first read`));
  }
  if (info.circle !== undefined) {
    out(
      row(
        "circle",
        `${info.circle.bin}, one spawn per proceed with its own --idempotency-key, up to ${Math.round(info.circle.timeoutMs / 1000)} s each, never retried`,
      ),
    );
  }
  out(
    row(
      "kyro",
      `${info.baseUrl}, anonymous, timeout ${info.timeoutMs} ms, at least ${info.minIntervalMs} ms between requests`,
    ),
  );
  out(row("audit", info.auditPath));
  if (info.simulate !== undefined) {
    out(row("simulate", `${info.simulate} (SIMULATED: no request reaches Kyro in this run)`));
  }
  out(
    row(
      "receipts",
      info.receipts
        ? "on, a decision receipt is minted for every proceed before anything is paid; no receipt, no payment"
        : `off, no decision receipt is minted (--receipts on to change that${info.mode === "dry-run" ? ", the default in live mode" : ""})`,
    ),
  );
  out(row("human", info.interactive ? "holds prompt for a capped approval" : "holds are not prompted (run with --interactive)"));
  out("");
}

export function renderProposal(out: Out, proposal: Proposal): void {
  const memo = proposal.memo !== undefined && proposal.memo !== "" ? ` (${proposal.memo})` : "";
  out(`${proposal.invoiceId}: ${usdc(proposal.amountUsdc)} to ${proposal.to}${memo}`);
}

function reasonLines(out: Out, label: string, entries: KyroDecision["reasons"]): void {
  if (entries.length === 0) {
    out(row(label, "none"));
    return;
  }
  entries.forEach((entry, index) => {
    const text = `${entry.message} (${entry.code})`;
    out(index === 0 ? row(label, text) : cont(text));
  });
}

export function renderNotConsulted(out: Out): void {
  out(row("kyro", "not consulted, the proposal failed the pre-screen"));
}

export function renderAssessment(out: Out, assessment: Assessment): void {
  const tag = assessment.simulated ? " [SIMULATED]" : "";
  if (!assessment.ok) {
    const retry =
      assessment.retryAfterSeconds !== undefined ? `, retry after ${assessment.retryAfterSeconds} s` : "";
    out(row("kyro", `no usable answer, ${assessment.failure.replace("_", " ")} (${assessment.detail})${retry}${tag}`));
    if (assessment.rateLimit?.remaining !== undefined) {
      out(row("budget", `${assessment.rateLimit.remaining}/${assessment.rateLimit.limit ?? "?"} rate units left this minute${tag}`));
    }
    return;
  }
  const { decision } = assessment;
  const identity = decision.username ? ` (${decision.username})` : "";
  out(row("kyro", `verdict ${decision.decision} for ${decision.useCase}${identity}${tag}`));
  out(
    row(
      "limit",
      `${usdc(decision.recommendedLimit.amountUsdc)} advisory (${decision.recommendedLimit.basis})`,
    ),
  );
  const freshness =
    decision.freshness.cacheStatus === "cached"
      ? `cached, committed evidence${decision.freshness.lastIndexedAt ? `, last indexed ${decision.freshness.lastIndexedAt}` : ""}`
      : `${JSON.stringify(decision.freshness.cacheStatus)}, conservative baseline with no committed evidence`;
  out(row("freshness", freshness));
  out(
    row(
      "score",
      `${decision.score}${decision.riskLevel ? ` (${decision.riskLevel})` : ""}, models ${decision.scoreModelVersion ?? "none"} / ${decision.decisionModelVersion}`,
    ),
  );
  reasonLines(out, "reasons", decision.reasons);
  reasonLines(out, "warnings", decision.warnings);
  if (assessment.rateLimit?.remaining !== undefined) {
    out(row("budget", `${assessment.rateLimit.remaining}/${assessment.rateLimit.limit ?? "?"} rate units left this minute${tag}`));
  }
}

export function renderPolicy(out: Out, policy: PolicyDecision, interactive: boolean, autoCapped = false): void {
  out(row("policy", policy.action));
  if (policy.conditions.length === 0) {
    out(cont("allow verdict on committed evidence, amount within the advisory limit and the operator caps"));
  }
  for (const condition of policy.conditions) {
    out(cont(`${condition.action}: ${condition.message} (${condition.code})`));
  }
  if (policy.action === "hold") {
    if (policy.cappedAmountUsdc === undefined) {
      out(cont("no capped alternative is available (run budget or payee limit used up)"));
    } else if (autoCapped) {
      out(cont(`capped alternative ${usdc(policy.cappedAmountUsdc)}, paid without asking because auto-cap is on`));
    } else if (interactive) {
      out(cont(`capped alternative ${usdc(policy.cappedAmountUsdc)}, asking a human`));
    } else {
      out(cont(`capped alternative ${usdc(policy.cappedAmountUsdc)} would need a human (run with --interactive)`));
    }
  }
}

/** The payee guard's input: what this payee already got inside the window. */
export function renderPayeeWindow(out: Out, payeeWindow: PayeeWindow): void {
  const hours = Number((payeeWindow.windowMs / 3_600_000).toFixed(2));
  out(cont(`payee guard: ${usdc(payeeWindow.paidUsdc)} already sent to this payee in the last ${hours} h`));
}

/** What the ERC-8004 agent check read for this payee. Its holds are printed by the policy. */
export function renderAgentCheck(out: Out, check: AgentCheck): void {
  const network = REGISTRY_NETWORK_INFO[check.network].label;
  if (check.agentId === undefined) {
    if (check.agentsOwned !== undefined) {
      const owned = check.agentsOwned === "0" ? "no registered agent" : check.agentsOwned === "1" ? "1 registered agent" : `${check.agentsOwned} registered agents`;
      out(row("agent", `no agent id on this invoice; the payee owns ${owned} on ${network}`));
    } else {
      out(row("agent", `no agent id on this invoice; registry not readable (${check.failure ?? "no answer"})`));
    }
    return;
  }
  const head = `agent ${check.agentId} on ${network}`;
  switch (check.payee) {
    case "agent-wallet":
      out(row("agent", `${head}: the payee is its payment wallet`));
      break;
    case "owner":
      out(row("agent", `${head}: the payee is its owner`));
      break;
    case "not-linked":
      out(row("agent", `${head}: the payee is not its wallet or owner`));
      break;
    case "not-registered":
      out(row("agent", `${head}: not registered`));
      return;
    default:
      out(row("agent", `${head}: registry not readable (${check.failure ?? "no answer"})`));
      return;
  }
  if (check.reviews !== undefined) {
    const count = check.reviews.count === 1 ? "1 review" : `${check.reviews.count} reviews`;
    out(cont(`${count} from your trusted reviewers, summary value ${check.reviews.value}`));
  } else if (check.reviewers === 0) {
    out(cont("reviews not read, no trusted reviewers set"));
  } else {
    out(cont(check.failure ?? "reviews not readable"));
  }
}

/** The guard paid a limit-only hold at its capped amount, without a human. */
export function renderAutoCap(out: Out, amountUsdc: number): void {
  out(row("guard", `auto-capped to ${usdc(amountUsdc)}, the rest of the request is not paid`));
}

export function renderHumanAnswer(out: Out, approved: boolean, amountUsdc: number): void {
  out(row("human", approved ? `approved ${usdc(amountUsdc)}` : "declined, nothing is paid"));
}

/**
 * The receipt step. A minted receipt is shown with its share URL whatever
 * happens next; the condition line, when there is one, names why the proceed
 * became a hold or a refuse.
 */
export function renderReceipt(out: Out, outcome: ReceiptOutcome, condition: Condition | undefined): void {
  if (outcome.ok) {
    const { receipt } = outcome;
    out(row("receipt", `${receipt.id} (${receipt.deduped ? "deduped, same decision state minted earlier today" : "new"}), ${receipt.url}`));
    out(cont(`verdict ${receipt.verdict}, limit ${usdc(receipt.advisoryLimitUsdc)} advisory, payload hash ${receipt.payloadHash}`));
  } else {
    out(row("receipt", "not minted"));
  }
  if (condition !== undefined) {
    out(cont(`${condition.action}: ${condition.message} (${condition.code})`));
  }
  if (outcome.rateLimit?.remaining !== undefined) {
    out(row("budget", `${outcome.rateLimit.remaining}/${outcome.rateLimit.limit ?? "?"} rate units left this minute`));
  }
}

/** Live only: a retry of an invoice whose last attempt ended unknown carries the same key. */
export function renderKeyReuse(out: Out, idempotencyKey: string, priorAt: string): void {
  out(row("idempotency", `reusing key ${idempotencyKey} from the attempt at ${priorAt} that ended unknown`));
}

/** Live only, printed right before the CLI starts so the wait is never silent. */
export function renderSpawn(out: Out, bin: string, argv: string[], timeoutMs: number | undefined): void {
  out(row("executor", formatCommand(bin, argv)));
  const budget = timeoutMs !== undefined ? ` (up to ${Math.round(timeoutMs / 1000)} s)` : "";
  out(cont(`waiting for the Circle CLI, it answers once the transfer reaches a terminal state${budget}`));
}

export interface ExecutionContext {
  /** The paying wallet, used to spell out the reconcile command after an unknown result. */
  agentWallet: string | undefined;
  invoiceId: string;
  /** When the intent line was written; reconcile matches transactions created after it. */
  intentAt: string;
  /** Circle chain identifier of the payment. Defaults to CHAIN (ARC-TESTNET). */
  chain?: string;
}

export function renderExecution(out: Out, bin: string, execution: ExecutionResult, context?: ExecutionContext): void {
  if (execution.state === "dry-run") {
    out(row("executor", `dry-run, not executed: ${formatCommand(bin, execution.argv)}`));
    return;
  }
  if (execution.state === "submitted") {
    const explorer = explorerBaseUrl(context?.chain);
    out(row("tx", `${execution.txHash} (${execution.chainState}), ${explorer}/tx/${execution.txHash}`));
    out(
      cont(
        `circle transaction id ${execution.transactionId ?? "not reported"}, idempotency key ${execution.idempotencyKey ?? "none"}`,
      ),
    );
    return;
  }
  const code = execution.errorCode !== null ? `${execution.errorCode}, ` : "";
  const exit = `exit ${execution.exitCode ?? "none"}`;
  if (execution.state === "failed") {
    out(row("tx", `failed (${code}${exit}): ${execution.detail}`));
    out(cont("nothing was paid; fix the cause and run again, the next attempt gets a new idempotency key"));
    return;
  }
  out(row("tx", `unknown (${code}${exit}): ${execution.detail}`));
  out(cont("the transfer may still be in flight; reconcile before anything else:"));
  if (context?.agentWallet !== undefined) {
    const to = execution.argv[2] ?? "the recipient";
    const amount = execution.argv[4] ?? "the amount";
    const chain = context.chain ?? CHAIN;
    out(cont(formatCommand(bin, buildReconcileArgv(context.agentWallet, chain))));
    out(
      cont(
        `match destinationAddress ${to}, amounts ["${amount}"] and createDate after ${context.intentAt}, then ${explorerBaseUrl(chain)}/address/${context.agentWallet.toLowerCase()}`,
      ),
    );
  }
  const invoice = context?.invoiceId ?? "this invoice";
  const key = execution.idempotencyKey ?? "none";
  out(
    cont(
      `this run never retries; a later run of ${invoice} is held for ${Math.round(DUPLICATE_WINDOW_MS / 60_000)} minutes and then reuses idempotency key ${key}`,
    ),
  );
}

export function renderOutcome(
  out: Out,
  action: Action,
  execution: ExecutionResult | undefined,
  humanApproved: boolean,
): void {
  if (action === "refuse") {
    out(row("outcome", "refused, no payment"));
  } else if (action === "hold") {
    out(row("outcome", "held, no payment"));
  } else if (execution?.state === "dry-run") {
    out(row("outcome", `proceeded${humanApproved ? " after human approval" : ""}, dry-run so nothing was submitted`));
  } else if (execution?.state === "failed") {
    out(row("outcome", "failed, nothing was paid"));
  } else if (execution?.state === "unknown") {
    out(row("outcome", "unknown, a transfer may have been submitted"));
  } else {
    out(row("outcome", `proceeded${humanApproved ? " after human approval" : ""}`));
  }
  out("");
}

export interface SummaryInfo {
  proceeded: number;
  held: number;
  refused: number;
  failed: number;
  unknown: number;
  kyroReads: number;
  simulated: boolean;
  /** Receipts Kyro confirmed in this run and how many were deduped. Only printed when receipts were on. */
  receipts: { on: boolean; confirmed: number; deduped: number };
  approvedUsdc: number;
  caps: Caps;
  mode: Mode;
  auditPath: string;
}

export function renderSummary(out: Out, summary: SummaryInfo): void {
  const extra = `${summary.failed > 0 ? `, failed ${summary.failed}` : ""}${summary.unknown > 0 ? `, unknown ${summary.unknown}` : ""}`;
  const counts = `proceeded ${summary.proceeded}, held ${summary.held}, refused ${summary.refused}${extra}`;
  const reads = summary.simulated
    ? "Kyro reads 0 (every read in this run was SIMULATED)"
    : `Kyro reads ${summary.kyroReads} (1 anonymous rate unit each)`;
  const receipts = summary.receipts.on
    ? ` Receipts ${summary.receipts.confirmed} (${summary.receipts.confirmed - summary.receipts.deduped} new, ${summary.receipts.deduped} deduped).`
    : "";
  const budget = `${usdc(summary.approvedUsdc)} approved of the ${usdc(summary.caps.maxUsdcPerRun)} run budget`;
  const mode = summary.mode === "dry-run" ? "dry-run, nothing was submitted" : "live";
  out(row("summary", `${counts}. ${reads}.${receipts} ${budget}. Mode ${mode}.`));
  out(row("audit", summary.auditPath));
}

/** Console reporting result. Shown only when AGENT_GATE_REPORT is on. */
export function renderReport(out: Out, summary: { sent: number; failed: number; skipped: number }): void {
  const failed = summary.failed > 0 ? `, ${summary.failed} not accepted` : "";
  const skipped = summary.skipped > 0 ? `, ${summary.skipped} not reportable` : "";
  out(row("console", `${summary.sent} outcomes sent to the Kyro Console${failed}${skipped}. Payments were not affected.`));
}

export interface ResumeHeaderInfo {
  agentWallet: string;
  auditPath: string;
  chain: string;
  circleBin: string;
  unresolved: number;
}

export function renderResumeHeader(out: Out, info: ResumeHeaderInfo): void {
  out("Kyro agent gate (resume)");
  out(row("payer", info.agentWallet));
  out(row("chain", info.chain));
  out(row("audit", info.auditPath));
  out(
    row(
      "unresolved",
      info.unresolved === 0
        ? "none; every live attempt in this log has a terminal answer"
        : `${info.unresolved} live attempt${info.unresolved === 1 ? "" : "s"} with no terminal answer`,
    ),
  );
  if (info.unresolved > 0) {
    out(row("circle", `${info.circleBin}, one read-only listing, nothing is transferred and nothing is retried`));
  }
}

export function renderResumeSpawn(out: Out, bin: string, argv: string[], timeoutMs: number | undefined): void {
  out(row("reading", formatCommand(bin, argv)));
  const budget = timeoutMs !== undefined ? ` (up to ${Math.round(timeoutMs / 1000)} s)` : "";
  out(cont(`listing the agent wallet's outbound transfers${budget}; this moves nothing`));
}

export function renderResumeAttempt(
  out: Out,
  attempt: UnresolvedAttempt,
  result: ReconcileOutcome,
  chain: string = CHAIN,
): void {
  out("");
  out(row("attempt", `${attempt.invoiceId} ${usdc(attempt.amountUsdc)} to ${attempt.to}`));
  out(cont(`idempotency key ${attempt.idempotencyKey}, intent written ${attempt.intentAt}`));
  if (result.outcome === "confirmed") {
    out(row("confirmed", result.detail));
    if (result.txHash !== null) out(cont(`${explorerBaseUrl(chain)}/tx/${result.txHash}`));
    out(cont("the payment went through; do not send it again"));
    return;
  }
  if (result.outcome === "failed") {
    out(row("failed", result.detail));
    out(cont("nothing moved; this invoice can be proposed again"));
    return;
  }
  out(row("unknown", result.detail));
  out(cont("still unresolved; check again or look at the wallet by hand before paying this invoice"));
}

export interface ResumeSummaryInfo {
  checked: number;
  confirmed: number;
  failed: number;
  stillUnknown: number;
  auditPath: string;
}

export function renderResumeSummary(out: Out, summary: ResumeSummaryInfo): void {
  out("");
  out(
    row(
      "summary",
      `checked ${summary.checked}, confirmed ${summary.confirmed}, failed ${summary.failed}, still unknown ${summary.stillUnknown}. Nothing was transferred.`,
    ),
  );
  out(row("audit", summary.auditPath));
}
