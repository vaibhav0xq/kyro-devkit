import type { KyroDecision, KyroRateLimitInfo } from "@kyrodev/sdk";

/**
 * The default payment chain. --network mainnet switches a run to ARC (see
 * network.ts); every function that takes a chain falls back to this one.
 */
export const CHAIN = "ARC-TESTNET";

/** Kyro use case sent with every decision read. */
export const USE_CASE = "payment";

export type Mode = "dry-run" | "live";

/** `--receipts`: whether a proceed mints a Kyro decision receipt before the executor runs. */
export type ReceiptsSetting = "on" | "off";

export type SimulationKind = "timeout" | "rate_limit" | "server_error";

/** One payment the planner wants to make. */
export interface Proposal {
  invoiceId: string;
  /** Recipient as given by the planner. Validated and normalised by the policy. */
  to: string;
  amountUsdc: number;
  memo?: string;
  chain: string;
  /** ERC-8004 agent id the payee should belong to, as a decimal string. Only read by the agent check. */
  agentId?: string;
}

/** Why a Kyro read produced no usable verdict. Every one of these fails closed. */
export type FailureKind =
  | "rate_limit"
  | "server_error"
  | "api_error"
  | "timeout"
  | "network"
  | "bad_response"
  | "unexpected";

export type Assessment =
  | {
      ok: true;
      decision: KyroDecision;
      simulated: boolean;
      rateLimit?: KyroRateLimitInfo;
    }
  | {
      ok: false;
      failure: FailureKind;
      detail: string;
      httpStatus?: number;
      retryAfterSeconds?: number;
      simulated: boolean;
      rateLimit?: KyroRateLimitInfo;
    };

/**
 * A decision receipt Kyro minted for a proceed: the verdict frozen on the
 * public receipt page, its hash and whether the same state was already
 * minted today. `url` is absolute, ready to print and to store.
 */
export interface MintedReceipt {
  id: string;
  payloadHash: string;
  deduped: boolean;
  url: string;
  createdAt: string;
  verdict: KyroDecision["decision"];
  advisoryLimitUsdc: number;
}

/** Result of one receipt creation. A failure carries the same taxonomy as a failed read. */
export type ReceiptOutcome =
  | { ok: true; receipt: MintedReceipt; rateLimit?: KyroRateLimitInfo }
  | {
      ok: false;
      failure: FailureKind;
      detail: string;
      httpStatus?: number;
      retryAfterSeconds?: number;
      rateLimit?: KyroRateLimitInfo;
    };

/** What the operator policy does with a proposal. Never a Kyro word. */
export type Action = "proceed" | "hold" | "refuse";

export type ConditionCode =
  | "CHAIN_NOT_ALLOWED"
  | "RECIPIENT_INVALID"
  | "RECIPIENT_IS_AGENT_WALLET"
  | "RECIPIENT_NOT_IN_TASK_LIST"
  | "AMOUNT_INVALID"
  | "KYRO_UNAVAILABLE"
  | "VERDICT_BLOCK"
  | "VERDICT_CAUTION"
  | "BASELINE_ONLY"
  | "OVER_ADVISORY_LIMIT"
  | "OVER_TRANSFER_CAP"
  | "RUN_BUDGET_EXCEEDED"
  | "DUPLICATE_RECENT"
  | "PAYMENT_ALREADY_CONFIRMED"
  | "OVER_PAYEE_WINDOW_LIMIT"
  | "RECEIPT_MISMATCH"
  | "RECEIPT_UNAVAILABLE"
  | "AGENT_PAYEE_MISMATCH"
  | "AGENT_NOT_REGISTERED"
  | "AGENT_REGISTRY_UNAVAILABLE";

/**
 * A triggered condition. The policy raises most of them; the gate raises
 * RECEIPT_MISMATCH and RECEIPT_UNAVAILABLE after the policy said proceed,
 * when the receipt step turns that proceed into a hold or a refuse. The
 * AGENT_ codes come from the optional ERC-8004 agent check and reach the
 * policy through PolicyInput.agentConditions.
 */
export interface Condition {
  code: ConditionCode;
  /** The action this condition forces on its own. */
  action: "refuse" | "hold";
  message: string;
}

export interface Caps {
  maxUsdcPerTransfer: number;
  maxUsdcPerRun: number;
}

/** A payment that already went through the gate with a proceed action. */
export interface RecentPayment {
  to: string;
  amountUsdc: number;
  /** ISO timestamp. */
  at: string;
}

/**
 * A payment a reconcile proved went through: the exact invoice, recipient
 * and amount, plus the provider transaction that settled it. Unlike a
 * RecentPayment this carries no window. Once a payment is known to have
 * completed it stays known, and the gate must not send it again however
 * long ago it was.
 */
export interface ConfirmedPayment {
  invoiceId: string;
  to: string;
  amountUsdc: number;
  /** When the reconcile recorded it. */
  at: string;
  transactionId: string | null;
}

export interface PolicyInput {
  proposal: Proposal;
  /** Undefined when the proposal never reached Kyro (pre-screen refused it). */
  assessment: Assessment | undefined;
  caps: Caps;
  spentUsdcThisRun: number;
  recentPayments: RecentPayment[];
  /**
   * Payments a reconcile confirmed, from the audit log. Defaults to none,
   * so a log written before resume existed decides exactly as it did then.
   */
  confirmedPayments?: ConfirmedPayment[];
  now: Date;
  /** The paying wallet, when known. Paying yourself is refused. */
  agentWallet?: string;
  /** Recipients the task list allows. Planners that let a model pick recipients must pass this. */
  allowedRecipients?: ReadonlySet<string>;
  /** The one chain this run pays on. Defaults to CHAIN (ARC-TESTNET). */
  chain?: string;
  /**
   * The payee guard: what this payee already received inside the rolling
   * window. When set, the advisory limit is applied to everything sent to the
   * payee in the window, not to this payment alone, so splitting one large
   * payment into many small ones is held. Undefined turns the guard off and
   * the policy decides exactly as it did before the guard existed.
   */
  payeeWindow?: PayeeWindow;
  /**
   * Holds raised by the optional ERC-8004 agent check. Only applied once the
   * proposal passed the pre-screen and got a usable Kyro answer.
   */
  agentConditions?: readonly Condition[];
}

/** What one payee already received inside the guard's rolling window. */
export interface PayeeWindow {
  /** Length of the window, in milliseconds. */
  windowMs: number;
  /** USDC already sent or approved to this payee inside the window. */
  paidUsdc: number;
}

export interface PolicyDecision {
  action: Action;
  /** Every triggered condition, not only the winning one. */
  conditions: Condition[];
  /**
   * Offered to a human on a hold: min(requested, advisory limit, per-transfer
   * cap, remaining run budget, and with the payee guard on, what is left of
   * the advisory limit for this payee in the window).
   */
  cappedAmountUsdc?: number;
}

export interface TransferRequest {
  to: string;
  amountUsdc: number;
  from: string;
  /**
   * Circle API idempotency key for this payment intent, a UUID v4 the gate
   * records in the audit log before anything is spawned. Live only: dry-run
   * requests carry none and the printed command stays as it was.
   */
  idempotencyKey?: string;
  /** Circle CLI chain identifier. Defaults to CHAIN (ARC-TESTNET). */
  chain?: string;
}

/**
 * What happened to a proceed.
 *
 * - `dry-run`: the command was printed, nothing ran.
 * - `submitted`: the Circle CLI returned a terminal success (`CONFIRMED` or
 *   `COMPLETE`) and the recipient, amount and chain in its answer match the
 *   request.
 * - `failed`: the CLI answered with an error that rules out a transfer:
 *   it stopped before submitting or the transaction reached a terminal
 *   failure. Nothing moved.
 * - `unknown`: anything else. The CLI timed out, was stopped, answered
 *   something unparsable or reported an error that may have been raised
 *   after the transfer was submitted. Reconcile before paying again.
 */
export type ExecutionResult =
  | { state: "dry-run"; argv: string[] }
  | {
      state: "submitted";
      argv: string[];
      txHash: string;
      chainState: string;
      transactionId: string | null;
      idempotencyKey: string | null;
    }
  | {
      state: "failed";
      argv: string[];
      exitCode: number | null;
      errorCode: string | null;
      detail: string;
      idempotencyKey: string | null;
    }
  | {
      state: "unknown";
      argv: string[];
      exitCode: number | null;
      errorCode: string | null;
      detail: string;
      idempotencyKey: string | null;
    };

export interface TransferHooks {
  /** Called with the final argv right before the CLI is spawned. Never called in dry-run. */
  onSpawn?: (argv: string[]) => void;
}

export interface Executor {
  readonly mode: Mode;
  /** Only ever called for a proceed action, exactly once per proposal. */
  transfer(request: TransferRequest, hooks?: TransferHooks): Promise<ExecutionResult>;
}
