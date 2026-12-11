/**
 * Optional ERC-8004 agent check. Read only: plain eth_call requests to the
 * ERC-8004 identity and reputation registries on Arc, no keys, no signing,
 * no transactions. Off unless the operator turns it on.
 *
 * What it reads for one payee:
 *
 * - With an agent id on the invoice: the agent's owner (ownerOf) and its
 *   payment wallet (getAgentWallet). A payee that is neither is held, an
 *   agent id that is not registered is held, and a registry that cannot be
 *   read holds too, so the check fails closed.
 * - With trusted reviewers set and the payee linked to the agent: the
 *   agent's review summary (getSummary) from those reviewers only. Shown,
 *   never acted on. ERC-8004 does not say
 *   whether the summary value is an average or a sum, so it is printed as
 *   the registry returns it.
 * - Without an agent id: how many registered agents the payee owns
 *   (balanceOf). Shown only; nothing is held for it.
 *
 * Before the first read of a run the registries are checked once onchain:
 * the RPC must answer with the expected chain id, the identity registry must
 * have code and the reputation registry must point at it. Until that passes
 * nothing the registry says is used.
 */
import type { Condition } from "./types";

export type RegistryNetwork = "testnet" | "mainnet";

export const REGISTRY_NETWORKS: readonly RegistryNetwork[] = ["testnet", "mainnet"];

export interface RegistryNetworkInfo {
  label: string;
  chainId: number;
  defaultRpcUrl: string;
  identityRegistry: string;
  reputationRegistry: string;
}

/** Addresses and chain ids as listed in the Arc docs (contract addresses and network pages). */
export const REGISTRY_NETWORK_INFO: Readonly<Record<RegistryNetwork, RegistryNetworkInfo>> = {
  testnet: {
    label: "Arc Testnet",
    chainId: 5042002,
    defaultRpcUrl: "https://rpc.testnet.arc.io",
    identityRegistry: "0x8004a818bfb912233c491871b3d84c89a494bd9e",
    reputationRegistry: "0x8004b663056a597dffe9eccc1965a193b7388713",
  },
  mainnet: {
    label: "Arc Mainnet",
    chainId: 5042,
    defaultRpcUrl: "https://rpc.mainnet.arc.io",
    identityRegistry: "0x8004a169fb4a3325136eb29fa0ceb6d2e539a432",
    reputationRegistry: "0x8004baa17c55a88189ae136b182e5fda19de9b63",
  },
};

export const REGISTRY_TIMEOUT_MS = 8_000;
export const MAX_REVIEWERS = 50;

/** Function selectors: the first four bytes of keccak256 of each signature. */
export const SELECTORS = {
  ownerOf: "6352211e", // ownerOf(uint256)
  balanceOf: "70a08231", // balanceOf(address)
  getAgentWallet: "00339509", // getAgentWallet(uint256)
  getIdentityRegistry: "bc4d861b", // getIdentityRegistry()
  getSummary: "81bbba58", // getSummary(uint256,address[],string,string)
} as const;

const UINT256_MAX = (1n << 256n) - 1n;
const ZERO_ADDRESS = `0x${"0".repeat(40)}`;
const HEX = /^0x[0-9a-fA-F]*$/;

/** How the payee relates to the agent named on the invoice. */
export type PayeeLink = "agent-wallet" | "owner" | "not-linked" | "not-registered";

export interface AgentReviews {
  count: number;
  /** The summary value scaled by its decimals, as a plain decimal string. */
  value: string;
}

export interface AgentCheck {
  network: RegistryNetwork;
  /** Decimal agent id from the invoice; undefined when the invoice names none. */
  agentId: string | undefined;
  /** Undefined when the invoice names no agent or the registry could not be read. */
  payee: PayeeLink | undefined;
  /** Registered agents the payee owns; only read when the invoice names no agent. */
  agentsOwned: string | undefined;
  /** Review summary from the trusted reviewers; undefined when none are set or the read failed. */
  reviews: AgentReviews | undefined;
  reviewers: number;
  /** Why something could not be read. Holds the payment only when an agent id was given. */
  failure: string | undefined;
  /** A hold this check raises, merged into the policy. */
  condition: Condition | undefined;
}

export interface AgentRegistry {
  readonly network: RegistryNetwork;
  readonly reviewers: number;
  check(payee: string, agentId: string | undefined): Promise<AgentCheck>;
  /** eth_call and eth_chainId requests sent in this run. */
  readonly callsMade: number;
}

export interface AgentRegistryOptions {
  network: RegistryNetwork;
  rpcUrl: string;
  reviewers: readonly string[];
  timeoutMs?: number;
  /** Used for tests. Defaults to globalThis.fetch. */
  fetch?: typeof globalThis.fetch;
}

/** A call the contract rejected, as opposed to a request that never got an answer. */
export class RegistryRevertError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RegistryRevertError";
  }
}

/** True for a decimal agent id that fits in a uint256. */
export function isAgentId(value: string): boolean {
  if (!/^(0|[1-9][0-9]{0,77})$/.test(value)) return false;
  return BigInt(value) <= UINT256_MAX;
}

function word(value: bigint): string {
  return value.toString(16).padStart(64, "0");
}

function addressWord(address: string): string {
  return address.slice(2).toLowerCase().padStart(64, "0");
}

export function encodeUint256Call(selector: string, value: string): string {
  return `0x${selector}${word(BigInt(value))}`;
}

export function encodeAddressCall(selector: string, address: string): string {
  return `0x${selector}${addressWord(address)}`;
}

/** getSummary(agentId, reviewers, "", ""): empty tags mean every review from those reviewers. */
export function encodeGetSummary(agentId: string, reviewers: readonly string[]): string {
  const headWords = 4;
  const addressesOffset = BigInt(headWords * 32);
  const tag1Offset = addressesOffset + BigInt((1 + reviewers.length) * 32);
  const tag2Offset = tag1Offset + 32n;
  return (
    `0x${SELECTORS.getSummary}` +
    word(BigInt(agentId)) +
    word(addressesOffset) +
    word(tag1Offset) +
    word(tag2Offset) +
    word(BigInt(reviewers.length)) +
    reviewers.map(addressWord).join("") +
    word(0n) +
    word(0n)
  );
}

function words(hex: string): string[] {
  const body = hex.slice(2);
  const out: string[] = [];
  for (let index = 0; index + 64 <= body.length; index += 64) out.push(body.slice(index, index + 64));
  return out;
}

export function decodeAddress(hex: string): string {
  const [first] = words(hex);
  if (first === undefined) throw new Error("empty answer where an address was expected");
  if (!/^0{24}/.test(first)) throw new Error("answer is not an address");
  return `0x${first.slice(24)}`;
}

export function decodeUint(hex: string): bigint {
  const [first] = words(hex);
  if (first === undefined) throw new Error("empty answer where a number was expected");
  return BigInt(`0x${first}`);
}

/** Formats a signed integer scaled by `decimals` as a plain decimal string. */
export function formatScaled(value: bigint, decimals: number): string {
  const negative = value < 0n;
  const digits = (negative ? -value : value).toString().padStart(decimals + 1, "0");
  const whole = digits.slice(0, digits.length - decimals);
  const fraction = decimals > 0 ? digits.slice(digits.length - decimals).replace(/0+$/, "") : "";
  return `${negative ? "-" : ""}${whole}${fraction !== "" ? `.${fraction}` : ""}`;
}

/** (uint64 count, int128 summaryValue, uint8 summaryValueDecimals) */
export function decodeSummary(hex: string): AgentReviews {
  const [countWord, valueWord, decimalsWord] = words(hex);
  if (countWord === undefined || valueWord === undefined || decimalsWord === undefined) {
    throw new Error("review summary answer is too short");
  }
  const count = BigInt(`0x${countWord}`);
  let value = BigInt(`0x${valueWord}`);
  if (value >= 1n << 255n) value -= 1n << 256n;
  const decimals = BigInt(`0x${decimalsWord}`);
  // The spec allows 0 to 18 decimals.
  if (count > BigInt(Number.MAX_SAFE_INTEGER) || decimals > 18n) {
    throw new Error("review summary answer is out of range");
  }
  return { count: Number(count), value: formatScaled(value, Number(decimals)) };
}

function describe(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "AbortError" || error.name === "TimeoutError") return "timed out";
    return error.message;
  }
  return String(error);
}

export function createAgentRegistry(options: AgentRegistryOptions): AgentRegistry {
  const info = REGISTRY_NETWORK_INFO[options.network];
  const doFetch = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? REGISTRY_TIMEOUT_MS;
  const reviewers = [...options.reviewers];
  let calls = 0;
  let nextId = 1;
  let verified: Promise<void> | undefined;

  async function rpc(method: string, params: unknown[]): Promise<string> {
    calls += 1;
    const id = nextId;
    nextId += 1;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let body: unknown;
    try {
      const response = await doFetch(options.rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`RPC answered HTTP ${response.status}`);
      body = await response.json();
    } finally {
      clearTimeout(timer);
    }
    if (typeof body !== "object" || body === null) throw new Error("RPC answer is not JSON-RPC");
    const record = body as { error?: { message?: unknown; data?: unknown }; result?: unknown };
    if (record.error !== undefined) {
      const message = typeof record.error.message === "string" ? record.error.message : "RPC error";
      if (/revert/i.test(message)) throw new RegistryRevertError(message);
      throw new Error(message);
    }
    if (typeof record.result !== "string" || !HEX.test(record.result)) {
      throw new Error("RPC answer has no hex result");
    }
    return record.result;
  }

  function call(to: string, data: string): Promise<string> {
    return rpc("eth_call", [{ to, data }, "latest"]);
  }

  /** Once per run: right chain, identity registry deployed, reputation registry tied to it. */
  async function verifyRegistries(): Promise<void> {
    const chainId = await rpc("eth_chainId", []);
    if (chainId.length <= 2) throw new Error("RPC gave no chain id");
    if (BigInt(chainId) !== BigInt(info.chainId)) {
      throw new Error(`RPC is on chain ${BigInt(chainId).toString()}, not ${info.label} (${info.chainId})`);
    }
    const code = await rpc("eth_getCode", [info.identityRegistry, "latest"]);
    if (code.length <= 2) throw new Error(`no contract at the ${info.label} identity registry address`);
    const linked = decodeAddress(await call(info.reputationRegistry, `0x${SELECTORS.getIdentityRegistry}`));
    if (linked !== info.identityRegistry) {
      throw new Error(`the ${info.label} reputation registry does not point at the identity registry`);
    }
  }

  function ensureVerified(): Promise<void> {
    if (verified === undefined) verified = verifyRegistries();
    return verified;
  }

  async function check(payee: string, agentId: string | undefined): Promise<AgentCheck> {
    const result: AgentCheck = {
      network: options.network,
      agentId,
      payee: undefined,
      agentsOwned: undefined,
      reviews: undefined,
      reviewers: reviewers.length,
      failure: undefined,
      condition: undefined,
    };
    const to = payee.toLowerCase();

    const unavailable = (why: string): AgentCheck => {
      result.failure = why;
      if (agentId !== undefined) {
        result.condition = {
          code: "AGENT_REGISTRY_UNAVAILABLE",
          action: "hold",
          message: `could not read agent ${agentId} from the ERC-8004 registry on ${info.label} (${why}), so the payment waits`,
        };
      }
      return result;
    };

    try {
      await ensureVerified();
    } catch (error) {
      return unavailable(describe(error));
    }

    if (agentId === undefined) {
      try {
        result.agentsOwned = decodeUint(
          await call(info.identityRegistry, encodeAddressCall(SELECTORS.balanceOf, to)),
        ).toString();
      } catch (error) {
        result.failure = describe(error);
      }
      return result;
    }

    let owner: string;
    try {
      owner = decodeAddress(await call(info.identityRegistry, encodeUint256Call(SELECTORS.ownerOf, agentId)));
    } catch (error) {
      if (error instanceof RegistryRevertError) {
        result.payee = "not-registered";
        result.condition = {
          code: "AGENT_NOT_REGISTERED",
          action: "hold",
          message: `agent ${agentId} is not registered in the ERC-8004 identity registry on ${info.label}`,
        };
        return result;
      }
      return unavailable(describe(error));
    }

    // A registry without getAgentWallet, or one that rejects the call, leaves
    // the owner as the only address the payee can be matched against.
    let wallet: string | undefined;
    try {
      const read = decodeAddress(
        await call(info.identityRegistry, encodeUint256Call(SELECTORS.getAgentWallet, agentId)),
      );
      if (read !== ZERO_ADDRESS) wallet = read;
    } catch (error) {
      if (!(error instanceof RegistryRevertError)) return unavailable(describe(error));
    }

    if (wallet !== undefined && to === wallet) result.payee = "agent-wallet";
    else if (to === owner) result.payee = "owner";
    else {
      result.payee = "not-linked";
      result.condition = {
        code: "AGENT_PAYEE_MISMATCH",
        action: "hold",
        message: `the payee is neither the payment wallet nor the owner of agent ${agentId} in the ERC-8004 identity registry on ${info.label}`,
      };
    }

    // Reviews describe the agent, not this payee, so they are only read when
    // the payee belongs to the agent.
    if (reviewers.length > 0 && result.condition === undefined) {
      try {
        result.reviews = decodeSummary(await call(info.reputationRegistry, encodeGetSummary(agentId, reviewers)));
      } catch (error) {
        result.failure = `reviews not readable (${describe(error)})`;
      }
    }
    return result;
  }

  return {
    network: options.network,
    reviewers: reviewers.length,
    check,
    get callsMade() {
      return calls;
    },
  };
}
