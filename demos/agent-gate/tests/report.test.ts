/**
 * Console reporting for the payee guard: the mapping from a gate outcome to
 * the event the Console stores, the sender that never throws and the config
 * switch that needs a Console key. Nothing here reaches the network.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ConfigError, parseFlags, resolveConfig } from "../src/config";
import type { GateOutcome } from "../src/gate";
import type { AgentCheck } from "../src/erc8004";
import { GUARD_EVENTS_PATH, reportOutcomes, toGuardAgentCheck, toGuardEvent } from "../src/report";
import type { ReportContext } from "../src/report";
import type { PolicyDecision } from "../src/types";
import { BUILDER, RECEIPT_ID, decisionPayload, hangingAnswer, mockFetch, okAssessment, proposal } from "./helpers";

const KEY = `kyro_live_${"a1".repeat(16)}`;
const AT = new Date("2026-12-11T10:00:00.000Z");
const CONTEXT: ReportContext = { runId: "20261211T100000Z-abc123", mode: "dry-run", payeeWindowHours: 24, occurredAt: AT };

function outcome(overrides: Partial<GateOutcome> = {}, policy: Partial<PolicyDecision> = {}): GateOutcome {
  return {
    proposal: proposal({ invoiceId: "inv-001", to: BUILDER.toUpperCase().replace("0X", "0x"), amountUsdc: 1.5 }),
    assessment: okAssessment(decisionPayload({ recommendedLimit: { amountUsdc: 2, currency: "USDC", basis: "allow" } })),
    policy: { action: "proceed", conditions: [], ...policy } as PolicyDecision,
    action: "proceed",
    approvedAmountUsdc: 1.5,
    humanApproved: false,
    autoCapped: false,
    payeeWindowPaidUsdc: 0,
    receipt: undefined,
    receiptCondition: undefined,
    execution: undefined,
    ...overrides,
  };
}

function created(): Response {
  return new Response(JSON.stringify({ data: { id: "x", outcome: "allow" } }), { status: 201 });
}

describe("toGuardEvent", () => {
  it("maps a full proceed to allow with the read's verdict and limit", () => {
    const event = toGuardEvent(outcome(), CONTEXT);
    assert.deepEqual(event, {
      runId: CONTEXT.runId,
      invoiceId: "inv-001",
      payee: BUILDER,
      chain: "ARC-TESTNET",
      mode: "dry-run",
      outcome: "allow",
      requestedUsdc: 1.5,
      approvedUsdc: 1.5,
      verdict: "allow",
      advisoryLimitUsdc: 2,
      payeeWindowPaidUsdc: 0,
      payeeWindowHours: 24,
      conditions: [],
      receiptId: null,
      occurredAt: "2026-12-11T10:00:00.000Z",
    });
  });

  it("maps a proceed below the request to cap and keeps the hold's conditions", () => {
    const event = toGuardEvent(
      outcome(
        { approvedAmountUsdc: 0.5, autoCapped: true, payeeWindowPaidUsdc: 1.5 },
        { conditions: [{ code: "OVER_PAYEE_WINDOW_LIMIT", action: "hold", message: "m" }] },
      ),
      CONTEXT,
    );
    assert.equal(event?.outcome, "cap");
    assert.equal(event?.approvedUsdc, 0.5);
    assert.equal(event?.payeeWindowPaidUsdc, 1.5);
    assert.deepEqual(event?.conditions, ["OVER_PAYEE_WINDOW_LIMIT"]);
  });

  it("maps a hold and a refuse with no paid amount", () => {
    const held = toGuardEvent(
      outcome({ action: "hold", approvedAmountUsdc: undefined }, { action: "hold", conditions: [{ code: "VERDICT_CAUTION", action: "hold", message: "m" }] }),
      CONTEXT,
    );
    assert.equal(held?.outcome, "hold");
    assert.equal(held?.approvedUsdc, null);
    const refused = toGuardEvent(
      outcome({ action: "refuse", approvedAmountUsdc: undefined, assessment: undefined }, { action: "refuse" }),
      CONTEXT,
    );
    assert.equal(refused?.outcome, "refuse");
    assert.equal(refused?.verdict, null);
    assert.equal(refused?.advisoryLimitUsdc, null);
  });

  it("adds the receipt id and the receipt's own condition", () => {
    const event = toGuardEvent(
      outcome({
        action: "hold",
        approvedAmountUsdc: undefined,
        receipt: {
          id: RECEIPT_ID,
          payloadHash: "h",
          deduped: false,
          url: "u",
          createdAt: "c",
          verdict: "allow",
          advisoryLimitUsdc: 2,
        },
        receiptCondition: { code: "RECEIPT_MISMATCH", action: "hold", message: "m" },
      }),
      CONTEXT,
    );
    assert.equal(event?.receiptId, RECEIPT_ID);
    assert.deepEqual(event?.conditions, ["RECEIPT_MISMATCH"]);
  });

  it("sends no window hours when the guard was off", () => {
    assert.equal(toGuardEvent(outcome({ payeeWindowPaidUsdc: undefined }), { ...CONTEXT, payeeWindowHours: 0 })?.payeeWindowHours, null);
  });

  it("skips what the Console cannot store", () => {
    assert.equal(toGuardEvent(outcome({ proposal: proposal({ to: "not-an-address" }) }), CONTEXT), undefined);
    assert.equal(toGuardEvent(outcome({ proposal: proposal({ chain: "BASE" }) }), CONTEXT), undefined);
    assert.equal(toGuardEvent(outcome({ proposal: proposal({ amountUsdc: 0 }) }), CONTEXT), undefined);
    assert.equal(toGuardEvent(outcome({ proposal: proposal({ amountUsdc: 1.0000001 }) }), CONTEXT), undefined);
    assert.equal(toGuardEvent(outcome({ proposal: proposal({ invoiceId: "a\nb" }) }), CONTEXT), undefined);
  });

  it("sends no agent check when the check was off", () => {
    const event = toGuardEvent(outcome(), CONTEXT);
    assert.equal(event !== undefined && "agentCheck" in event, false);
  });

  it("sends what the agent check read, without the failure text", () => {
    const event = toGuardEvent(outcome({ agentCheck: agentCheck() }), CONTEXT);
    assert.deepEqual(event?.agentCheck, {
      network: "testnet",
      agentId: "42",
      payee: "agent-wallet",
      agentsOwned: null,
      reviewCount: 3,
      reviewValue: "4.5",
    });
    assert.equal(JSON.stringify(event).includes("timed out"), false);
  });
});

function agentCheck(overrides: Partial<AgentCheck> = {}): AgentCheck {
  return {
    network: "testnet",
    agentId: "42",
    payee: "agent-wallet",
    agentsOwned: undefined,
    reviews: { count: 3, value: "4.5" },
    reviewers: 2,
    failure: "reviews: timed out",
    condition: undefined,
    ...overrides,
  };
}

describe("toGuardAgentCheck", () => {
  it("keeps the agents owned when the invoice names no agent", () => {
    assert.deepEqual(
      toGuardAgentCheck(agentCheck({ network: "mainnet", agentId: undefined, payee: undefined, agentsOwned: "2", reviews: undefined })),
      { network: "mainnet", agentId: null, payee: null, agentsOwned: "2", reviewCount: null, reviewValue: null },
    );
  });

  it("sends null for anything the Console would refuse, so the event still arrives", () => {
    const tooWide = `${"9".repeat(41)}.5`;
    const body = toGuardAgentCheck(agentCheck({ reviews: { count: 1, value: tooWide } }));
    assert.equal(body.reviewCount, null);
    assert.equal(body.reviewValue, null);
    const badId = toGuardAgentCheck(agentCheck({ agentId: "042" }));
    assert.equal(badId.agentId, null);
    assert.equal(badId.payee, null);
  });

  it("sends a registry that could not be read as an agent with no link", () => {
    const body = toGuardAgentCheck(agentCheck({ payee: undefined, reviews: undefined, failure: "registry: no answer" }));
    assert.deepEqual(body, { network: "testnet", agentId: "42", payee: null, agentsOwned: null, reviewCount: null, reviewValue: null });
  });
});

describe("reportOutcomes", () => {
  it("posts each event once with the key as a bearer token", async () => {
    const { fetch, calls } = mockFetch(created(), created());
    const summary = await reportOutcomes([outcome(), outcome()], CONTEXT, {
      apiKey: KEY,
      baseUrl: "https://www.thekyro.co",
      fetch,
    });
    assert.deepEqual(summary, { sent: 2, failed: 0, skipped: 0 });
    assert.equal(calls[0]?.url, `https://www.thekyro.co${GUARD_EVENTS_PATH}`);
    assert.equal(calls[0]?.init.method, "POST");
    assert.equal((calls[0]?.init.headers as Record<string, string>).authorization, `Bearer ${KEY}`);
    assert.equal(JSON.parse(String(calls[0]?.init.body)).outcome, "allow");
  });

  it("counts refusals, network errors and timeouts and never throws", async () => {
    const { fetch } = mockFetch(
      new Response("{}", { status: 401 }),
      () => {
        throw new TypeError("network down");
      },
      hangingAnswer(),
    );
    const summary = await reportOutcomes([outcome(), outcome(), outcome()], CONTEXT, {
      apiKey: KEY,
      baseUrl: "https://www.thekyro.co",
      fetch,
      timeoutMs: 20,
    });
    assert.deepEqual(summary, { sent: 0, failed: 3, skipped: 0 });
  });

  it("skips an outcome it cannot report without calling fetch", async () => {
    const { fetch, calls } = mockFetch();
    const summary = await reportOutcomes([outcome({ proposal: proposal({ to: "bad" }) })], CONTEXT, {
      apiKey: KEY,
      baseUrl: "https://www.thekyro.co",
      fetch,
    });
    assert.deepEqual(summary, { sent: 0, failed: 0, skipped: 1 });
    assert.equal(calls.length, 0);
  });
});

describe("AGENT_GATE_REPORT", () => {
  it("is off unless switched on", () => {
    assert.equal(resolveConfig(parseFlags([]), { KYRO_API_KEY: KEY }, "/pkg").report, undefined);
  });

  it("needs a Console key and never echoes it", () => {
    assert.deepEqual(resolveConfig(parseFlags([]), { AGENT_GATE_REPORT: "1", KYRO_API_KEY: KEY }, "/pkg").report, {
      apiKey: KEY,
    });
    assert.throws(() => resolveConfig(parseFlags([]), { AGENT_GATE_REPORT: "1" }, "/pkg"), ConfigError);
    const bad = "sk_secret_value_123";
    assert.throws(
      () => resolveConfig(parseFlags([]), { AGENT_GATE_REPORT: "1", KYRO_API_KEY: bad }, "/pkg"),
      (error: unknown) => error instanceof ConfigError && !error.message.includes(bad),
    );
  });

  it("is refused with --simulate", () => {
    assert.throws(
      () => resolveConfig(parseFlags(["--simulate", "timeout"]), { AGENT_GATE_REPORT: "1", KYRO_API_KEY: KEY }, "/pkg"),
      ConfigError,
    );
  });
});
