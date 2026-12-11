import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { describe, it } from "node:test";
import { createAuditLog } from "../src/audit";
import type { AuditEntry, AuditIntent } from "../src/audit";
import { ConfigError, USAGE, parseFlags, resolveConfig } from "../src/config";
import {
  REGISTRY_NETWORK_INFO,
  SELECTORS,
  createAgentRegistry,
  decodeSummary,
  encodeGetSummary,
  formatScaled,
  isAgentId,
} from "../src/erc8004";
import type { RegistryNetwork } from "../src/erc8004";
import { runGate } from "../src/gate";
import type { GateDeps } from "../src/gate";
import { createKyroGateway } from "../src/kyro";
import { TaskFileError, parseTaskList } from "../src/planners/scripted";
import { decide } from "../src/policy";
import { renderHeader } from "../src/render";
import { toGuardEvent } from "../src/report";
import type { Caps } from "../src/types";
import {
  BUILDER,
  FIXED_NOW,
  OTHER,
  collectOut,
  decisionPayload,
  errJson,
  hangingAnswer,
  mockFetch,
  okAssessment,
  okJson,
  proposal,
  recordingExecutor,
  tempAuditPath,
} from "./helpers";

const OWNER = `0x${"0a".repeat(20)}`;
const WALLET = `0x${"0b".repeat(20)}`;
const REVIEWER_1 = `0x${"c1".repeat(20)}`;
const REVIEWER_2 = `0x${"c2".repeat(20)}`;
const RPC = "https://rpc.example.test";

/** The Console accepts these and only these condition codes (arc-identity lib/guard-events-contract.ts). */
const CONSOLE_CONDITION = /^[A-Z][A-Z_]{1,47}$/;

function word(value: bigint): string {
  return (value < 0n ? (1n << 256n) + value : value).toString(16).padStart(64, "0");
}

function addressWord(address: string): string {
  return address.slice(2).padStart(64, "0");
}

interface ChainState {
  chainId: number;
  identityCode: string;
  linkedIdentity: string;
  /** agentId -> owner and wallet; a missing id reverts ownerOf. */
  agents: Map<string, { owner: string; wallet: string | "revert" }>;
  owned: Map<string, bigint>;
  summary: { count: bigint; value: bigint; decimals: bigint } | "revert";
}

function chain(network: RegistryNetwork = "testnet", overrides: Partial<ChainState> = {}): ChainState {
  const info = REGISTRY_NETWORK_INFO[network];
  return {
    chainId: info.chainId,
    identityCode: "0x6080604052",
    linkedIdentity: info.identityRegistry,
    agents: new Map([["42", { owner: OWNER, wallet: WALLET }]]),
    owned: new Map([[OWNER, 1n]]),
    summary: { count: 3n, value: 45n, decimals: 1n },
    ...overrides,
  };
}

interface RpcCall {
  method: string;
  params: unknown[];
}

type Reply = { result: string } | { error: { code: number; message: string } };

const REVERT = { error: { code: 3, message: "execution reverted" } };

/** A fake Arc RPC that answers the registry calls from a state object and records every request. */
function fakeRpc(state: ChainState, network: RegistryNetwork = "testnet") {
  const info = REGISTRY_NETWORK_INFO[network];
  const calls: RpcCall[] = [];
  const urls: string[] = [];

  function answer(method: string, params: unknown[]): Reply {
    if (method === "eth_chainId") return { result: `0x${state.chainId.toString(16)}` };
    if (method === "eth_getCode") {
      return { result: params[0] === info.identityRegistry ? state.identityCode : "0x" };
    }
    if (method !== "eth_call") return { error: { code: -32601, message: "method not found" } };
    const { to, data } = params[0] as { to: string; data: string };
    const selector = data.slice(2, 10);
    const arg = data.slice(10, 74);
    if (to === info.reputationRegistry && selector === SELECTORS.getIdentityRegistry) {
      return { result: `0x${addressWord(state.linkedIdentity)}` };
    }
    if (to === info.reputationRegistry && selector === SELECTORS.getSummary) {
      if (state.summary === "revert") return REVERT;
      return { result: `0x${word(state.summary.count)}${word(state.summary.value)}${word(state.summary.decimals)}` };
    }
    if (to !== info.identityRegistry) return REVERT;
    const id = BigInt(`0x${arg}`).toString();
    if (selector === SELECTORS.ownerOf) {
      const agent = state.agents.get(id);
      return agent === undefined ? REVERT : { result: `0x${addressWord(agent.owner)}` };
    }
    if (selector === SELECTORS.getAgentWallet) {
      const agent = state.agents.get(id);
      if (agent === undefined || agent.wallet === "revert") return REVERT;
      return { result: `0x${addressWord(agent.wallet)}` };
    }
    if (selector === SELECTORS.balanceOf) {
      return { result: `0x${word(state.owned.get(`0x${arg.slice(24)}`) ?? 0n)}` };
    }
    return REVERT;
  }

  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    urls.push(typeof input === "string" ? input : input.toString());
    const body = JSON.parse(String(init?.body)) as { id: number; method: string; params: unknown[] };
    calls.push({ method: body.method, params: body.params });
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, ...answer(body.method, body.params) }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return { fetch: impl, calls, urls };
}

function registry(
  state: ChainState,
  options: { network?: RegistryNetwork; reviewers?: string[] } = {},
) {
  const network = options.network ?? "testnet";
  const rpc = fakeRpc(state, network);
  const reg = createAgentRegistry({
    network,
    rpcUrl: RPC,
    reviewers: options.reviewers ?? [REVIEWER_1, REVIEWER_2],
    fetch: rpc.fetch,
    timeoutMs: 50,
  });
  return { reg, rpc };
}

function selectorsCalled(calls: RpcCall[]): string[] {
  return calls.map((call) =>
    call.method === "eth_call" ? (call.params[0] as { data: string }).data.slice(2, 10) : call.method,
  );
}

describe("erc8004: encoding", () => {
  it("encodes getSummary with the reviewers and two empty tags", () => {
    const data = encodeGetSummary("42", [REVIEWER_1, REVIEWER_2]);
    const body = data.slice(10);
    const parts = body.match(/.{64}/g) ?? [];
    assert.equal(data.slice(2, 10), SELECTORS.getSummary);
    assert.equal(parts.length, 9);
    assert.equal(BigInt(`0x${parts[0]}`), 42n);
    assert.equal(BigInt(`0x${parts[1]}`), 0x80n);
    assert.equal(BigInt(`0x${parts[2]}`), 0x80n + 3n * 32n);
    assert.equal(BigInt(`0x${parts[3]}`), 0x80n + 4n * 32n);
    assert.equal(BigInt(`0x${parts[4]}`), 2n);
    assert.equal(`0x${parts[5]?.slice(24)}`, REVIEWER_1);
    assert.equal(`0x${parts[6]?.slice(24)}`, REVIEWER_2);
    assert.equal(BigInt(`0x${parts[7]}`), 0n);
    assert.equal(BigInt(`0x${parts[8]}`), 0n);
  });

  it("decodes a signed summary value with its decimals", () => {
    assert.deepEqual(decodeSummary(`0x${word(3n)}${word(45n)}${word(1n)}`), { count: 3, value: "4.5" });
    assert.deepEqual(decodeSummary(`0x${word(1n)}${word(-250n)}${word(2n)}`), { count: 1, value: "-2.5" });
    assert.deepEqual(decodeSummary(`0x${word(0n)}${word(0n)}${word(0n)}`), { count: 0, value: "0" });
    assert.throws(() => decodeSummary(`0x${word(1n)}`), /too short/);
  });

  it("refuses a summary with more than 18 decimals", () => {
    assert.deepEqual(decodeSummary(`0x${word(1n)}${word(5n)}${word(18n)}`), { count: 1, value: "0.000000000000000005" });
    assert.throws(() => decodeSummary(`0x${word(1n)}${word(5n)}${word(19n)}`), /out of range/);
  });

  it("formats scaled numbers without float rounding", () => {
    assert.equal(formatScaled(5n, 3), "0.005");
    assert.equal(formatScaled(1200n, 2), "12");
    assert.equal(formatScaled(123456789012345678901234567890n, 18), "123456789012.34567890123456789");
  });

  it("accepts agent ids that fit a uint256 and nothing else", () => {
    assert.equal(isAgentId("0"), true);
    assert.equal(isAgentId("42"), true);
    assert.equal(isAgentId(((1n << 256n) - 1n).toString()), true);
    assert.equal(isAgentId((1n << 256n).toString()), false);
    assert.equal(isAgentId("042"), false);
    assert.equal(isAgentId("-1"), false);
    assert.equal(isAgentId("1.5"), false);
    assert.equal(isAgentId("0x2a"), false);
    assert.equal(isAgentId(""), false);
  });
});

describe("erc8004: registry reads", () => {
  it("matches the payee to the agent's payment wallet and reads the reviews", async () => {
    const { reg, rpc } = registry(chain());
    const check = await reg.check(WALLET, "42");
    assert.equal(check.payee, "agent-wallet");
    assert.equal(check.condition, undefined);
    assert.deepEqual(check.reviews, { count: 3, value: "4.5" });
    assert.equal(check.failure, undefined);
    assert.deepEqual(selectorsCalled(rpc.calls), [
      "eth_chainId",
      "eth_getCode",
      SELECTORS.getIdentityRegistry,
      SELECTORS.ownerOf,
      SELECTORS.getAgentWallet,
      SELECTORS.getSummary,
    ]);
    assert.ok(rpc.urls.every((url) => url === RPC));
  });

  it("matches the payee to the agent's owner", async () => {
    const { reg } = registry(chain());
    const check = await reg.check(OWNER, "42");
    assert.equal(check.payee, "owner");
    assert.equal(check.condition, undefined);
  });

  it("holds a payee that is neither the wallet nor the owner", async () => {
    const { reg, rpc } = registry(chain());
    const check = await reg.check(OTHER, "42");
    assert.equal(check.payee, "not-linked");
    assert.equal(check.reviews, undefined);
    assert.ok(!selectorsCalled(rpc.calls).includes(SELECTORS.getSummary));
    assert.equal(check.condition?.code, "AGENT_PAYEE_MISMATCH");
    assert.equal(check.condition?.action, "hold");
    assert.match(check.condition?.message ?? "", /agent 42 .* on Arc Testnet/);
  });

  it("holds an agent id that is not registered", async () => {
    const { reg, rpc } = registry(chain());
    const check = await reg.check(WALLET, "7");
    assert.equal(check.payee, "not-registered");
    assert.equal(check.condition?.code, "AGENT_NOT_REGISTERED");
    assert.equal(check.condition?.action, "hold");
    assert.ok(!selectorsCalled(rpc.calls).includes(SELECTORS.getSummary));
  });

  it("falls back to the owner when the registry rejects getAgentWallet", async () => {
    const state = chain("testnet", { agents: new Map([["42", { owner: OWNER, wallet: "revert" }]]) });
    const { reg } = registry(state);
    assert.equal((await reg.check(OWNER, "42")).payee, "owner");
    assert.equal((await reg.check(WALLET, "42")).condition?.code, "AGENT_PAYEE_MISMATCH");
  });

  it("treats a cleared wallet (zero address) as no wallet", async () => {
    const state = chain("testnet", { agents: new Map([["42", { owner: OWNER, wallet: `0x${"0".repeat(40)}` }]]) });
    const { reg } = registry(state);
    assert.equal((await reg.check(OWNER, "42")).payee, "owner");
    assert.equal((await reg.check(`0x${"0".repeat(40)}`, "42")).condition?.code, "AGENT_PAYEE_MISMATCH");
  });

  it("does not read reviews without trusted reviewers", async () => {
    const { reg, rpc } = registry(chain(), { reviewers: [] });
    const check = await reg.check(WALLET, "42");
    assert.equal(check.reviews, undefined);
    assert.equal(check.reviewers, 0);
    assert.ok(!selectorsCalled(rpc.calls).includes(SELECTORS.getSummary));
  });

  it("shows a review read that fails without holding the payment", async () => {
    const { reg } = registry(chain("testnet", { summary: "revert" }));
    const check = await reg.check(WALLET, "42");
    assert.equal(check.payee, "agent-wallet");
    assert.equal(check.condition, undefined);
    assert.equal(check.reviews, undefined);
    assert.match(check.failure ?? "", /reviews not readable/);
  });

  it("counts the agents a payee owns when the invoice names none, and holds nothing", async () => {
    const { reg, rpc } = registry(chain());
    const owner = await reg.check(OWNER, undefined);
    assert.equal(owner.agentsOwned, "1");
    assert.equal(owner.condition, undefined);
    const stranger = await reg.check(OTHER, undefined);
    assert.equal(stranger.agentsOwned, "0");
    assert.equal(stranger.condition, undefined);
    // The registries are checked once per run, not once per payee.
    assert.equal(selectorsCalled(rpc.calls).filter((s) => s === "eth_chainId").length, 1);
  });

  it("reads the mainnet registries with the mainnet chain id", async () => {
    const { reg, rpc } = registry(chain("mainnet"), { network: "mainnet" });
    const check = await reg.check(WALLET, "42");
    assert.equal(check.payee, "agent-wallet");
    const targets = rpc.calls
      .filter((call) => call.method === "eth_call")
      .map((call) => (call.params[0] as { to: string }).to);
    assert.deepEqual(
      [...new Set(targets)].sort(),
      [REGISTRY_NETWORK_INFO.mainnet.identityRegistry, REGISTRY_NETWORK_INFO.mainnet.reputationRegistry].sort(),
    );
  });

  it("only ever sends read calls", async () => {
    const { reg, rpc } = registry(chain());
    await reg.check(WALLET, "42");
    await reg.check(OTHER, "42");
    await reg.check(OTHER, undefined);
    assert.ok(rpc.calls.every((call) => ["eth_chainId", "eth_getCode", "eth_call"].includes(call.method)));
    for (const call of rpc.calls.filter((c) => c.method === "eth_call")) {
      assert.deepEqual(Object.keys(call.params[0] as object).sort(), ["data", "to"]);
      assert.equal(call.params[1], "latest");
    }
    assert.equal(reg.callsMade, rpc.calls.length);
  });
});

describe("erc8004: failing closed", () => {
  it("holds when the RPC is on another chain, for the whole run", async () => {
    const { reg, rpc } = registry(chain("testnet", { chainId: 1 }));
    const first = await reg.check(WALLET, "42");
    assert.equal(first.condition?.code, "AGENT_REGISTRY_UNAVAILABLE");
    assert.match(first.failure ?? "", /chain 1, not Arc Testnet \(5042002\)/);
    const second = await reg.check(OWNER, "42");
    assert.equal(second.condition?.code, "AGENT_REGISTRY_UNAVAILABLE");
    assert.equal(rpc.calls.length, 1);
  });

  it("holds when the RPC gives no chain id", async () => {
    const state = chain();
    const rpc = fakeRpc(state);
    const empty = (async () =>
      new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x" }), { status: 200 })) as typeof fetch;
    const reg = createAgentRegistry({ network: "testnet", rpcUrl: RPC, reviewers: [], fetch: empty, timeoutMs: 50 });
    const check = await reg.check(WALLET, "42");
    assert.equal(check.condition?.code, "AGENT_REGISTRY_UNAVAILABLE");
    assert.equal(check.failure, "RPC gave no chain id");
    assert.equal(rpc.calls.length, 0);
  });

  it("holds when there is no contract at the identity registry address", async () => {
    const { reg } = registry(chain("testnet", { identityCode: "0x" }));
    const check = await reg.check(WALLET, "42");
    assert.equal(check.condition?.code, "AGENT_REGISTRY_UNAVAILABLE");
    assert.match(check.failure ?? "", /no contract/);
  });

  it("holds when the reputation registry points elsewhere", async () => {
    const { reg } = registry(chain("testnet", { linkedIdentity: OTHER }));
    const check = await reg.check(WALLET, "42");
    assert.equal(check.condition?.code, "AGENT_REGISTRY_UNAVAILABLE");
    assert.match(check.failure ?? "", /does not point at the identity registry/);
  });

  it("holds when the RPC answers with an HTTP error", async () => {
    const { fetch } = mockFetch(errJson("forbidden", "no", 403));
    const reg = createAgentRegistry({ network: "testnet", rpcUrl: RPC, reviewers: [], fetch, timeoutMs: 50 });
    const check = await reg.check(WALLET, "42");
    assert.equal(check.condition?.code, "AGENT_REGISTRY_UNAVAILABLE");
    assert.match(check.failure ?? "", /HTTP 403/);
  });

  it("holds when the RPC never answers", async () => {
    const { fetch } = mockFetch(hangingAnswer());
    const reg = createAgentRegistry({ network: "testnet", rpcUrl: RPC, reviewers: [], fetch, timeoutMs: 20 });
    const check = await reg.check(WALLET, "42");
    assert.equal(check.condition?.code, "AGENT_REGISTRY_UNAVAILABLE");
    assert.equal(check.failure, "timed out");
  });

  it("holds when ownerOf fails for a reason other than a revert", async () => {
    const state = chain();
    const rpc = fakeRpc(state);
    let call = 0;
    const flaky = (async (input: RequestInfo | URL, init?: RequestInit) => {
      call += 1;
      if (call === 4) return new Response("not json", { status: 200 });
      return rpc.fetch(input, init);
    }) as typeof fetch;
    const reg = createAgentRegistry({ network: "testnet", rpcUrl: RPC, reviewers: [], fetch: flaky, timeoutMs: 50 });
    const check = await reg.check(WALLET, "42");
    assert.equal(check.condition?.code, "AGENT_REGISTRY_UNAVAILABLE");
  });

  it("shows a failure without holding when the invoice names no agent", async () => {
    const { reg } = registry(chain("testnet", { chainId: 1 }));
    const check = await reg.check(OTHER, undefined);
    assert.equal(check.condition, undefined);
    assert.equal(check.agentsOwned, undefined);
    assert.match(check.failure ?? "", /chain 1/);
  });

  it("uses only codes the Console accepts", () => {
    for (const code of ["AGENT_PAYEE_MISMATCH", "AGENT_NOT_REGISTERED", "AGENT_REGISTRY_UNAVAILABLE"]) {
      assert.match(code, CONSOLE_CONDITION);
    }
  });
});

const caps: Caps = { maxUsdcPerTransfer: 5, maxUsdcPerRun: 10 };

describe("erc8004: policy", () => {
  const mismatch = {
    code: "AGENT_PAYEE_MISMATCH" as const,
    action: "hold" as const,
    message: "the payee is not the agent's",
  };

  it("adds the agent hold to an allow and offers the capped amount to a human", () => {
    const result = decide({
      proposal: proposal({ amountUsdc: 1 }),
      assessment: okAssessment(),
      caps,
      spentUsdcThisRun: 0,
      recentPayments: [],
      now: FIXED_NOW,
      agentConditions: [mismatch],
    });
    assert.equal(result.action, "hold");
    assert.deepEqual(result.conditions.map((c) => c.code), ["AGENT_PAYEE_MISMATCH"]);
    assert.equal(result.cappedAmountUsdc, 1);
  });

  it("keeps a Kyro refuse a refuse", () => {
    const result = decide({
      proposal: proposal({ amountUsdc: 1 }),
      assessment: okAssessment(decisionPayload({ decision: "block" })),
      caps,
      spentUsdcThisRun: 0,
      recentPayments: [],
      now: FIXED_NOW,
      agentConditions: [mismatch],
    });
    assert.equal(result.action, "refuse");
    assert.deepEqual(result.conditions.map((c) => c.code), ["VERDICT_BLOCK", "AGENT_PAYEE_MISMATCH"]);
  });
});

async function gateHarness(kyroReads: number, state: ChainState, overrides: Partial<GateDeps> = {}) {
  // Kyro answers for whichever wallet was asked about.
  const { fetch } = mockFetch(
    ...Array.from({ length: kyroReads }, () => (url: string) => {
      const wallet = /0x[0-9a-f]{40}/.exec(url)?.[0] ?? BUILDER;
      return okJson(decisionPayload({ wallet }));
    }),
  );
  const rpc = fakeRpc(state);
  const executor = recordingExecutor();
  const out = collectOut();
  const auditPath = await tempAuditPath();
  let tick = 0;
  const deps: GateDeps = {
    kyro: createKyroGateway({ timeoutMs: 50, minIntervalMs: 0, fetch }),
    executor,
    audit: createAuditLog(auditPath),
    out: out.out,
    now: () => new Date(FIXED_NOW.getTime() + tick++ * 1000),
    caps,
    mode: "dry-run",
    receipts: false,
    runId: "erc8004-test",
    circleBin: "circle",
    agentRegistry: createAgentRegistry({
      network: "testnet",
      rpcUrl: RPC,
      reviewers: [REVIEWER_1],
      fetch: rpc.fetch,
      timeoutMs: 50,
    }),
    ...overrides,
  };
  return { deps, executor, out, auditPath, rpc };
}

async function intentsAt(path: string): Promise<AuditIntent[]> {
  const text = await readFile(path, "utf8");
  return text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as AuditEntry)
    .filter((entry): entry is AuditIntent => entry.type === "intent");
}

describe("erc8004: the gate", () => {
  it("pays a matching payee, holds a mismatch and records both", async () => {
    const h = await gateHarness(3, chain());
    const run = await runGate(h.deps, [
      proposal({ invoiceId: "inv-wallet", to: WALLET, amountUsdc: 1, agentId: "42" }),
      proposal({ invoiceId: "inv-wrong", to: OTHER, amountUsdc: 1.25, agentId: "42" }),
      proposal({ invoiceId: "inv-plain", to: BUILDER, amountUsdc: 1.5 }),
    ]);
    assert.deepEqual(run.outcomes.map((o) => o.action), ["proceed", "hold", "proceed"]);
    assert.equal(h.executor.calls.length, 2);
    const text = h.out.text();
    assert.match(text, /agent 42 on Arc Testnet: the payee is its payment wallet/);
    assert.match(text, /3 reviews from your trusted reviewers, summary value 4\.5/);
    assert.match(text, /agent 42 on Arc Testnet: the payee is not its wallet or owner/);
    assert.match(text, /AGENT_PAYEE_MISMATCH/);
    assert.match(text, /no agent id on this invoice; the payee owns no registered agent on Arc Testnet/);

    const intents = await intentsAt(h.auditPath);
    assert.deepEqual(intents[0]?.agentCheck, {
      network: "testnet",
      agentId: "42",
      payee: "agent-wallet",
      agentsOwned: null,
      reviewCount: 3,
      reviewValue: "4.5",
      reviewers: 1,
      failure: null,
    });
    assert.equal(intents[1]?.agentCheck?.payee, "not-linked");
    assert.deepEqual(intents[1]?.conditions, ["AGENT_PAYEE_MISMATCH"]);
    assert.equal(intents[2]?.agentCheck?.agentsOwned, "0");
  });

  it("never auto-caps an agent hold", async () => {
    const h = await gateHarness(1, chain(), { autoCap: true, payeeWindowMs: 24 * 3_600_000 });
    const run = await runGate(h.deps, [proposal({ to: OTHER, amountUsdc: 1, agentId: "42" })]);
    assert.equal(run.outcomes[0]?.action, "hold");
    assert.equal(run.outcomes[0]?.autoCapped, false);
    assert.equal(h.executor.calls.length, 0);
  });

  it("holds every invoice with an agent id when the registry cannot be checked", async () => {
    const h = await gateHarness(2, chain("testnet", { chainId: 1 }));
    const run = await runGate(h.deps, [
      proposal({ invoiceId: "inv-a", to: WALLET, amountUsdc: 1, agentId: "42" }),
      proposal({ invoiceId: "inv-b", to: BUILDER, amountUsdc: 1.5 }),
    ]);
    assert.deepEqual(run.outcomes.map((o) => o.action), ["hold", "proceed"]);
    assert.deepEqual(run.outcomes[0]?.policy.conditions.map((c) => c.code), ["AGENT_REGISTRY_UNAVAILABLE"]);
    assert.match(h.out.text(), /registry not readable/);
  });

  it("does not read the registry for a proposal that never got a usable Kyro answer", async () => {
    const h = await gateHarness(0, chain(), {
      kyro: createKyroGateway({ timeoutMs: 50, minIntervalMs: 0, simulate: "server_error" }),
    });
    const run = await runGate(h.deps, [proposal({ to: WALLET, agentId: "42" }), proposal({ to: "nope" })]);
    assert.deepEqual(run.outcomes.map((o) => o.action), ["refuse", "refuse"]);
    assert.equal(h.rpc.calls.length, 0);
    const intents = await intentsAt(h.auditPath);
    assert.deepEqual(intents.map((intent) => intent.agentCheck), [null, null]);
  });

  it("leaves the audit line and the output as they were when the check is off", async () => {
    const h = await gateHarness(1, chain());
    delete h.deps.agentRegistry;
    await runGate(h.deps, [proposal({ to: OTHER, agentId: "42" })]);
    const [intent] = await intentsAt(h.auditPath);
    assert.ok(intent !== undefined && !("agentCheck" in intent));
    assert.doesNotMatch(h.out.text(), /^agent /m);
    assert.equal(h.rpc.calls.length, 0);
  });

  it("reports the agent hold to the Console with an accepted code", async () => {
    const h = await gateHarness(1, chain());
    const run = await runGate(h.deps, [proposal({ to: OTHER, amountUsdc: 1, agentId: "42" })]);
    const outcome = run.outcomes[0];
    assert.ok(outcome !== undefined);
    const event = toGuardEvent(outcome, {
      runId: "erc8004-test",
      mode: "dry-run",
      payeeWindowHours: 0,
      occurredAt: FIXED_NOW,
    });
    assert.equal(event?.outcome, "hold");
    assert.deepEqual(event?.conditions, ["AGENT_PAYEE_MISMATCH"]);
    assert.ok(event?.conditions.every((code) => CONSOLE_CONDITION.test(code)));
  });
});

describe("erc8004: config and task file", () => {
  const env = (vars: Record<string, string> = {}): NodeJS.ProcessEnv => ({ ...vars });

  it("is off by default", () => {
    assert.equal(resolveConfig(parseFlags([]), env(), "/pkg").erc8004, undefined);
    assert.equal(resolveConfig(parseFlags(["--erc8004", "off"]), env(), "/pkg").erc8004, undefined);
  });

  it("turns on for testnet with the Arc testnet RPC", () => {
    const config = resolveConfig(parseFlags(["--erc8004", "testnet"]), env(), "/pkg");
    assert.deepEqual(config.erc8004, { network: "testnet", rpcUrl: "https://rpc.testnet.arc.io", reviewers: [] });
  });

  it("turns on for mainnet from the environment, with reviewers and an RPC override", () => {
    const config = resolveConfig(
      parseFlags([]),
      env({
        AGENT_GATE_ERC8004: "Mainnet",
        ERC8004_RPC_URL: "https://arc.example.test/rpc",
        ERC8004_REVIEWERS: ` ${REVIEWER_1.toUpperCase().replace("0X", "0x")}, ${REVIEWER_2},${REVIEWER_1} `,
      }),
      "/pkg",
    );
    assert.deepEqual(config.erc8004, {
      network: "mainnet",
      rpcUrl: "https://arc.example.test/rpc",
      reviewers: [REVIEWER_1, REVIEWER_2],
    });
  });

  it("lets the flag win over the environment", () => {
    const config = resolveConfig(parseFlags(["--erc8004", "off"]), env({ AGENT_GATE_ERC8004: "mainnet" }), "/pkg");
    assert.equal(config.erc8004, undefined);
  });

  it("refuses bad values", () => {
    assert.throws(() => resolveConfig(parseFlags(["--erc8004", "base"]), env(), "/pkg"), ConfigError);
    assert.throws(
      () => resolveConfig(parseFlags(["--erc8004", "testnet"]), env({ ERC8004_RPC_URL: "http://rpc.example.test" }), "/pkg"),
      /https URL/,
    );
    assert.throws(
      () =>
        resolveConfig(
          parseFlags(["--erc8004", "testnet"]),
          env({ ERC8004_RPC_URL: "https://user:pass@rpc.example.test" }),
          "/pkg",
        ),
      /without a user name or password/,
    );
    assert.throws(
      () => resolveConfig(parseFlags(["--erc8004", "testnet"]), env({ ERC8004_REVIEWERS: "0x123" }), "/pkg"),
      /ERC8004_REVIEWERS/,
    );
    const many = Array.from({ length: 51 }, (_, i) => `0x${i.toString(16).padStart(40, "0")}`).join(",");
    assert.throws(
      () => resolveConfig(parseFlags(["--erc8004", "testnet"]), env({ ERC8004_REVIEWERS: many }), "/pkg"),
      /at most 50/,
    );
  });

  it("stays off for resume", () => {
    const config = resolveConfig(
      parseFlags(["resume", "--erc8004", "testnet"]),
      env({ AGENT_WALLET_ADDRESS: WALLET }),
      "/pkg",
    );
    assert.equal(config.erc8004, undefined);
  });

  it("documents the flag and its variables", () => {
    assert.match(USAGE, /--erc8004 <network>/);
    assert.match(USAGE, /ERC8004_RPC_URL/);
    assert.match(USAGE, /ERC8004_REVIEWERS/);
  });

  it("reads an agent id from the task file as a number or a string", () => {
    const tasks = parseTaskList(
      {
        invoices: [
          { id: "a", to: WALLET, amountUsdc: 1, agentId: 42 },
          { id: "b", to: WALLET, amountUsdc: 1, agentId: " 7 " },
          { id: "c", to: WALLET, amountUsdc: 1 },
        ],
      },
      "tasks.json",
    );
    assert.deepEqual(
      tasks.invoices.map((invoice) => invoice.agentId),
      ["42", "7", undefined],
    );
    assert.ok(!("agentId" in (tasks.invoices[2] ?? {})));
  });

  it("refuses an agent id that is not a whole number", () => {
    for (const agentId of [-1, 1.5, "0x2a", "", true, Number.MAX_SAFE_INTEGER + 2]) {
      assert.throws(
        () => parseTaskList({ invoices: [{ id: "a", to: WALLET, amountUsdc: 1, agentId }] }, "tasks.json"),
        TaskFileError,
      );
    }
  });
});

describe("erc8004: header", () => {
  const base = {
    mode: "dry-run" as const,
    tasksPath: "tasks.json",
    invoiceCount: 1,
    chain: "ARC-TESTNET",
    caps,
    baseUrl: "https://www.thekyro.co",
    timeoutMs: 8000,
    minIntervalMs: 1500,
    auditPath: "audit.log",
    agentWallet: undefined,
    simulate: undefined,
    interactive: false,
    receipts: false,
  };

  it("names the network and the reviewers when the check is on", () => {
    const out = collectOut();
    renderHeader(out.out, { ...base, agents: { network: "mainnet", rpcUrl: "https://rpc.mainnet.arc.io", reviewers: 2 } });
    assert.match(out.text(), /agents\s+ERC-8004 registry on Arc Mainnet, read only, reviews from 2 trusted reviewers/);
    assert.match(out.text(), /registries checked onchain before the first read/);
  });

  it("adds no line when the check is off", () => {
    const out = collectOut();
    renderHeader(out.out, base);
    assert.doesNotMatch(out.text(), /ERC-8004/);
  });
});
