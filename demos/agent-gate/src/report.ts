/**
 * Optional Console reporting for the payee guard. When AGENT_GATE_REPORT is
 * on and KYRO_API_KEY holds a Console key, every outcome of a run is sent to
 * Kyro once, after the gate has finished, so the account can see allowed,
 * capped, held and refused payments on the Console Guard page.
 *
 * Reporting never changes a decision: it runs after the gate, it never
 * throws, every request has a short timeout and a failed report is only
 * counted. The key is sent as a bearer token and never printed.
 */
import type { AgentCheck, PayeeLink, RegistryNetwork } from "./erc8004";
import type { GateOutcome } from "./gate";
import type { Mode } from "./types";

export const GUARD_EVENTS_PATH = "/api/v1/guard/events";
export const REPORT_TIMEOUT_MS = 5_000;

export type GuardOutcomeKind = "allow" | "cap" | "hold" | "refuse";

export interface GuardEventBody {
  runId: string;
  invoiceId: string;
  payee: string;
  chain: string;
  mode: Mode;
  outcome: GuardOutcomeKind;
  requestedUsdc: number;
  approvedUsdc: number | null;
  verdict: "allow" | "caution" | "block" | null;
  advisoryLimitUsdc: number | null;
  payeeWindowPaidUsdc: number | null;
  payeeWindowHours: number | null;
  conditions: string[];
  receiptId: string | null;
  occurredAt: string;
  /** Only present when the ERC-8004 agent check ran for this payment. */
  agentCheck?: GuardAgentCheckBody;
}

/** What the ERC-8004 agent check read. Never includes the free-text failure. */
export interface GuardAgentCheckBody {
  network: RegistryNetwork;
  agentId: string | null;
  payee: PayeeLink | null;
  agentsOwned: string | null;
  reviewCount: number | null;
  reviewValue: string | null;
}

export interface ReportContext {
  runId: string;
  mode: Mode;
  /** 0 when the guard was off. */
  payeeWindowHours: number;
  occurredAt: Date;
}

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const RUN_ID = /^[A-Za-z0-9._:-]{1,64}$/;
const INVOICE_ID = /^[^\u0000-\u001f\u007f]{1,128}$/;
const CHAINS = new Set(["ARC-TESTNET", "ARC"]);
const MAX_USDC = 1_000_000_000;
const UINT_DECIMAL = /^(0|[1-9][0-9]{0,77})$/;
const SCALED_DECIMAL = /^-?(0|[1-9][0-9]{0,39})(\.[0-9]{1,18})?$/;

/**
 * Maps the agent check to the shape the Console accepts. A field the Console
 * would refuse is sent as null, so the rest of the event still arrives.
 */
export function toGuardAgentCheck(check: AgentCheck): GuardAgentCheckBody {
  const agentId = check.agentId !== undefined && UINT_DECIMAL.test(check.agentId) ? check.agentId : null;
  const agentsOwned = check.agentsOwned !== undefined && UINT_DECIMAL.test(check.agentsOwned) ? check.agentsOwned : null;
  const reviews =
    check.reviews !== undefined &&
    Number.isSafeInteger(check.reviews.count) &&
    check.reviews.count >= 0 &&
    SCALED_DECIMAL.test(check.reviews.value)
      ? check.reviews
      : undefined;
  return {
    network: check.network,
    agentId,
    payee: agentId !== null ? (check.payee ?? null) : null,
    agentsOwned,
    reviewCount: reviews?.count ?? null,
    reviewValue: reviews?.value ?? null,
  };
}

/** A positive amount the Console accepts: at most six decimals and at most one billion. */
function isReportableAmount(value: number): boolean {
  return (
    Number.isFinite(value) &&
    value > 0 &&
    value <= MAX_USDC &&
    Math.abs(value * 1e6 - Math.round(value * 1e6)) < 1e-6
  );
}

/**
 * Maps one gate outcome to the event the Console stores. Returns undefined
 * for an outcome the Console cannot show, such as a payee that is not an
 * address, a chain other than Arc or an amount the Console cannot store.
 */
export function toGuardEvent(outcome: GateOutcome, context: ReportContext): GuardEventBody | undefined {
  const { proposal, assessment, policy } = outcome;
  const requested = proposal.amountUsdc;
  if (!ADDRESS.test(proposal.to) || !isReportableAmount(requested)) return undefined;
  if (!RUN_ID.test(context.runId) || !INVOICE_ID.test(proposal.invoiceId) || !CHAINS.has(proposal.chain)) {
    return undefined;
  }

  let kind: GuardOutcomeKind;
  let approved: number | null = null;
  if (outcome.action === "proceed" && outcome.approvedAmountUsdc !== undefined) {
    approved = outcome.approvedAmountUsdc;
    kind = Math.round(approved * 1e6) < Math.round(requested * 1e6) ? "cap" : "allow";
    if (kind === "allow") approved = requested;
    else if (!isReportableAmount(approved)) return undefined;
  } else if (outcome.action === "refuse") {
    kind = "refuse";
  } else {
    kind = "hold";
  }

  const decision = assessment?.ok === true ? assessment.decision : undefined;
  const conditions = [...policy.conditions.map((condition) => condition.code)];
  if (outcome.receiptCondition !== undefined) conditions.push(outcome.receiptCondition.code);

  return {
    runId: context.runId,
    invoiceId: proposal.invoiceId,
    payee: proposal.to.toLowerCase(),
    chain: proposal.chain,
    mode: context.mode,
    outcome: kind,
    requestedUsdc: requested,
    approvedUsdc: approved,
    verdict: decision?.decision ?? null,
    advisoryLimitUsdc: decision?.recommendedLimit.amountUsdc ?? null,
    payeeWindowPaidUsdc: outcome.payeeWindowPaidUsdc ?? null,
    payeeWindowHours: context.payeeWindowHours > 0 ? context.payeeWindowHours : null,
    conditions: [...new Set(conditions)].slice(0, 16),
    receiptId: outcome.receipt?.id ?? null,
    occurredAt: context.occurredAt.toISOString(),
    ...(outcome.agentCheck !== undefined ? { agentCheck: toGuardAgentCheck(outcome.agentCheck) } : {}),
  };
}

export interface GuardReporterOptions {
  apiKey: string;
  baseUrl: string;
  timeoutMs?: number;
  /** Used for tests. Defaults to globalThis.fetch. */
  fetch?: typeof globalThis.fetch;
}

export interface ReportSummary {
  sent: number;
  failed: number;
  skipped: number;
}

/** Sends each outcome once, in order. Never throws. */
export async function reportOutcomes(
  outcomes: readonly GateOutcome[],
  context: ReportContext,
  options: GuardReporterOptions,
): Promise<ReportSummary> {
  const doFetch = options.fetch ?? globalThis.fetch;
  const url = new URL(GUARD_EVENTS_PATH, options.baseUrl).toString();
  const summary: ReportSummary = { sent: 0, failed: 0, skipped: 0 };
  for (const outcome of outcomes) {
    const event = toGuardEvent(outcome, context);
    if (event === undefined) {
      summary.skipped += 1;
      continue;
    }
    // A plain timer, not AbortSignal.timeout: it keeps the process alive
    // until the request settles, so a slow report is counted, not cut off.
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? REPORT_TIMEOUT_MS);
    try {
      const response = await doFetch(url, {
        method: "POST",
        headers: { authorization: `Bearer ${options.apiKey}`, "content-type": "application/json" },
        body: JSON.stringify(event),
        signal: controller.signal,
      });
      if (response.status === 201) summary.sent += 1;
      else summary.failed += 1;
    } catch {
      summary.failed += 1;
    } finally {
      clearTimeout(timer);
    }
  }
  return summary;
}
