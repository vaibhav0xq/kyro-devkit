import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { describe, it } from "node:test";
import { createAuditLog } from "../src/audit";
import type { AuditEntry, AuditIntent } from "../src/audit";
import { canAutoCap, runGate } from "../src/gate";
import type { GateDeps } from "../src/gate";
import { createKyroGateway } from "../src/kyro";
import { decide, payeeHeadroomUsdc } from "../src/policy";
import type { Caps, PolicyInput, Proposal } from "../src/types";
import {
  BUILDER,
  FIXED_NOW,
  OTHER,
  baselinePayload,
  collectOut,
  decisionPayload,
  mockFetch,
  okAssessment,
  okJson,
  proposal,
  recordingExecutor,
  tempAuditPath,
} from "./helpers";

const caps: Caps = { maxUsdcPerTransfer: 5, maxUsdcPerRun: 10 };
const DAY_MS = 24 * 3_600_000;
const LIMIT_2 = { amountUsdc: 2, currency: "USDC", basis: "allow" } as const;

function limitedDecision(amountUsdc = 2) {
  return decisionPayload({ recommendedLimit: { ...LIMIT_2, amountUsdc } });
}

function input(overrides: Partial<PolicyInput> = {}): PolicyInput {
  return {
    proposal: proposal({ amountUsdc: 1 }),
    assessment: okAssessment(limitedDecision()),
    caps,
    spentUsdcThisRun: 0,
    recentPayments: [],
    now: FIXED_NOW,
    ...overrides,
  };
}

function codes(result: ReturnType<typeof decide>): string[] {
  return result.conditions.map((condition) => condition.code);
}

describe("guard: policy", () => {
  it("decides exactly as before when the guard is off", () => {
    const result = decide(input());
    assert.equal(result.action, "proceed");
    assert.deepEqual(codes(result), []);
  });

  it("raises nothing new when nothing was sent to the payee yet", () => {
    const result = decide(input({ payeeWindow: { windowMs: DAY_MS, paidUsdc: 0 } }));
    assert.equal(result.action, "proceed");
    assert.deepEqual(codes(result), []);
  });

  it("keeps a first payment over the limit on the old hold only", () => {
    const result = decide(
      input({ proposal: proposal({ amountUsdc: 3 }), payeeWindow: { windowMs: DAY_MS, paidUsdc: 0 } }),
    );
    assert.equal(result.action, "hold");
    assert.deepEqual(codes(result), ["OVER_ADVISORY_LIMIT"]);
    assert.equal(result.cappedAmountUsdc, 2);
  });

  it("holds a payment that takes the payee past the limit over the window", () => {
    const result = decide(input({ payeeWindow: { windowMs: DAY_MS, paidUsdc: 1.5 } }));
    assert.equal(result.action, "hold");
    assert.deepEqual(codes(result), ["OVER_PAYEE_WINDOW_LIMIT"]);
    assert.equal(result.cappedAmountUsdc, 0.5);
    assert.match(result.conditions[0]?.message ?? "", /1\.5 USDC already went to this payee in the last 24 h/);
  });

  it("proceeds when the window total lands exactly on the limit", () => {
    const result = decide(
      input({ proposal: proposal({ amountUsdc: 0.5 }), payeeWindow: { windowMs: DAY_MS, paidUsdc: 1.5 } }),
    );
    assert.equal(result.action, "proceed");
  });

  it("compares in whole micro-USDC, so float noise never holds an exact fit", () => {
    const limit = okAssessment(limitedDecision(1));
    const result = decide(
      input({
        assessment: limit,
        proposal: proposal({ amountUsdc: 0.7 }),
        payeeWindow: { windowMs: DAY_MS, paidUsdc: 0.1 + 0.2 },
      }),
    );
    assert.equal(result.action, "proceed");
  });

  it("offers no capped amount once the payee used up the limit", () => {
    const result = decide(input({ payeeWindow: { windowMs: DAY_MS, paidUsdc: 2 } }));
    assert.equal(result.action, "hold");
    assert.equal(result.cappedAmountUsdc, undefined);
    assert.equal(payeeHeadroomUsdc(2, { windowMs: DAY_MS, paidUsdc: 3 }), 0);
  });

  it("still refuses on a block verdict", () => {
    const result = decide(
      input({
        assessment: okAssessment(decisionPayload({ decision: "block", recommendedLimit: { ...LIMIT_2 } })),
        payeeWindow: { windowMs: DAY_MS, paidUsdc: 1.5 },
      }),
    );
    assert.equal(result.action, "refuse");
  });
});

describe("guard: auto-cap eligibility", () => {
  it("allows a hold caused only by limits", () => {
    assert.equal(canAutoCap(decide(input({ payeeWindow: { windowMs: DAY_MS, paidUsdc: 1.5 } }))), true);
  });

  it("never auto-caps a caution or baseline hold", () => {
    const result = decide(input({ assessment: okAssessment(baselinePayload(BUILDER)) }));
    assert.equal(result.action, "hold");
    assert.equal(canAutoCap(result), false);
  });

  it("never auto-caps a refuse or a proceed", () => {
    assert.equal(canAutoCap(decide(input())), false);
    assert.equal(canAutoCap(decide(input({ proposal: proposal({ to: "not-an-address" }) }))), false);
  });
});

function liveIntent(overrides: Record<string, unknown>): string {
  return JSON.stringify({
    type: "intent",
    at: new Date(FIXED_NOW.getTime() - 60 * 60_000).toISOString(),
    runId: "earlier",
    mode: "live",
    invoiceId: "inv-001",
    to: BUILDER,
    requestedUsdc: 1,
    approvedUsdc: 1,
    action: "proceed",
    humanApproved: false,
    conditions: [],
    verdict: "allow",
    advisoryLimitUsdc: 2,
    cacheStatus: "cached",
    decisionModelVersion: "decision_v0.4.1",
    kyroFailure: null,
    simulated: false,
    idempotencyKey: "key-a",
    ...overrides,
  });
}

function liveResult(key: string, state: string): string {
  return JSON.stringify({
    type: "result",
    at: new Date(FIXED_NOW.getTime() - 59 * 60_000).toISOString(),
    runId: "earlier",
    mode: "live",
    invoiceId: "inv-001",
    to: BUILDER,
    amountUsdc: 1,
    state,
    argv: [],
    txHash: null,
    transactionId: null,
    idempotencyKey: key,
    exitCode: null,
    errorCode: null,
    detail: null,
  });
}

describe("guard: what the audit log says a payee received", () => {
  it("counts each live attempt once and skips everything that did not pay", async () => {
    const path = await tempAuditPath();
    const lines = [
      liveIntent({ idempotencyKey: "key-a" }),
      liveResult("key-a", "submitted"),
      // Same key reused by a later run: one payment, not two.
      liveIntent({ idempotencyKey: "key-a", runId: "later" }),
      // Ended unknown: may have paid, so it counts.
      liveIntent({ idempotencyKey: "key-b", approvedUsdc: 0.25 }),
      liveResult("key-b", "unknown"),
      // Failed: nothing moved.
      liveIntent({ idempotencyKey: "key-c", approvedUsdc: 5 }),
      liveResult("key-c", "failed"),
      // Dry-run, another payee, a hold, and a payment outside the window.
      liveIntent({ idempotencyKey: null, mode: "dry-run", approvedUsdc: 7 }),
      liveIntent({ idempotencyKey: "key-d", to: OTHER, approvedUsdc: 7 }),
      liveIntent({ idempotencyKey: null, action: "hold", approvedUsdc: null }),
      liveIntent({ idempotencyKey: "key-e", at: new Date(FIXED_NOW.getTime() - DAY_MS - 1000).toISOString() }),
      // Upper-case address is the same payee.
      liveIntent({ idempotencyKey: "key-f", to: BUILDER.toUpperCase().replace("0X", "0x"), approvedUsdc: 0.5 }),
    ];
    await writeFile(path, `${lines.join("\n")}\n`, "utf8");
    const paid = await createAuditLog(path).livePaidTo(BUILDER, FIXED_NOW, DAY_MS);
    assert.equal(paid, 1.75);
  });

  it("returns 0 for a log that does not exist yet", async () => {
    const paid = await createAuditLog(await tempAuditPath()).livePaidTo(BUILDER, FIXED_NOW, DAY_MS);
    assert.equal(paid, 0);
  });

  it("drops an attempt a resume proved failed", async () => {
    const path = await tempAuditPath();
    const resolution = JSON.stringify({
      type: "resolution",
      at: FIXED_NOW.toISOString(),
      runId: "resume",
      mode: "live",
      invoiceId: "inv-001",
      to: BUILDER,
      amountUsdc: 1,
      idempotencyKey: "key-a",
      outcome: "failed",
      transactionId: null,
      txHash: null,
      source: "test",
      detail: "test",
    });
    await writeFile(path, `${liveIntent({})}\n${liveResult("key-a", "unknown")}\n${resolution}\n`, "utf8");
    assert.equal(await createAuditLog(path).livePaidTo(BUILDER, FIXED_NOW, DAY_MS), 0);
  });
});

async function harness(reads: number, overrides: Partial<GateDeps> = {}, limit = 2) {
  const answers = Array.from({ length: reads }, () => okJson(limitedDecision(limit)));
  const { fetch } = mockFetch(...answers);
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
    runId: "guard-test",
    circleBin: "circle",
    ...overrides,
  };
  return { deps, executor, out, auditPath };
}

/**
 * One payment split into parts to the same payee. The amounts differ on
 * purpose: identical amounts are already held by the duplicate rule.
 */
function split(...amounts: number[]): Proposal[] {
  return amounts.map((amountUsdc, index) =>
    proposal({ invoiceId: `inv-split-${String(index + 1)}`, to: BUILDER, amountUsdc }),
  );
}

function micro(value: number): number {
  return Math.round(value * 1e6);
}

async function intentsAt(path: string): Promise<AuditIntent[]> {
  const text = await readFile(path, "utf8");
  return text
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as AuditEntry)
    .filter((entry): entry is AuditIntent => entry.type === "intent");
}

describe("guard: the gate", () => {
  it("shows the gap with the guard off: four small payments under a 2 USDC limit all go", async () => {
    const h = await harness(4);
    const run = await runGate(h.deps, split(0.6, 0.7, 0.8, 0.9));
    assert.deepEqual(run.outcomes.map((o) => o.action), ["proceed", "proceed", "proceed", "proceed"]);
    assert.equal(micro(run.approvedUsdc), micro(3));
  });

  it("holds the split payments once the payee reaches the limit", async () => {
    const h = await harness(4, { payeeWindowMs: DAY_MS });
    const run = await runGate(h.deps, split(0.6, 0.7, 0.8, 0.9));
    assert.deepEqual(run.outcomes.map((o) => o.action), ["proceed", "proceed", "hold", "hold"]);
    assert.equal(micro(run.approvedUsdc), micro(1.3));
    assert.equal(h.executor.calls.length, 2);
    assert.equal(run.outcomes[2]?.policy.cappedAmountUsdc, 0.7);
    assert.match(h.out.text(), /OVER_PAYEE_WINDOW_LIMIT/);
    assert.match(h.out.text(), /payee guard: 1\.3 USDC already sent to this payee in the last 24 h/);

    const intents = await intentsAt(h.auditPath);
    assert.deepEqual(
      intents.map((intent) => [intent.action, intent.payeeWindowPaidUsdc, intent.payeeWindowHours, intent.autoCapped]),
      [
        ["proceed", 0, 24, false],
        ["proceed", 0.6, 24, false],
        ["hold", 1.3, 24, false],
        ["hold", 1.3, 24, false],
      ],
    );
  });

  it("counts earlier live payments from the audit log", async () => {
    const h = await harness(1, { payeeWindowMs: DAY_MS });
    await writeFile(h.auditPath, `${liveIntent({ approvedUsdc: 1.5 })}\n`, "utf8");
    const run = await runGate(h.deps, split(1));
    assert.deepEqual(run.outcomes.map((o) => o.action), ["hold"]);
    assert.equal(run.outcomes[0]?.payeeWindowPaidUsdc, 1.5);
    assert.equal(run.outcomes[0]?.policy.cappedAmountUsdc, 0.5);
  });

  it("auto-caps a limit-only hold to what is left and pays that", async () => {
    const h = await harness(2, { payeeWindowMs: DAY_MS, autoCap: true });
    const run = await runGate(h.deps, split(1.5, 1.4));
    assert.deepEqual(run.outcomes.map((o) => o.action), ["proceed", "proceed"]);
    assert.deepEqual(run.outcomes.map((o) => o.approvedAmountUsdc), [1.5, 0.5]);
    assert.deepEqual(run.outcomes.map((o) => o.autoCapped), [false, true]);
    assert.equal(h.executor.calls[1]?.amountUsdc, 0.5);
    assert.match(h.out.text(), /auto-capped to 0\.5 USDC/);
    assert.match(h.out.text(), /capped alternative 0\.5 USDC, paid without asking because auto-cap is on/);
    assert.doesNotMatch(h.out.text(), /would need a human/);
    const intents = await intentsAt(h.auditPath);
    assert.equal(intents[1]?.autoCapped, true);
    assert.equal(intents[1]?.approvedUsdc, 0.5);
  });

  it("does not auto-cap once nothing is left for the payee", async () => {
    const h = await harness(3, { payeeWindowMs: DAY_MS, autoCap: true });
    const run = await runGate(h.deps, split(1.2, 0.8, 0.3));
    assert.deepEqual(run.outcomes.map((o) => o.action), ["proceed", "proceed", "hold"]);
    assert.equal(run.outcomes[2]?.policy.cappedAmountUsdc, undefined);
    assert.equal(micro(run.approvedUsdc), micro(2));
  });

  it("does not auto-cap a caution verdict", async () => {
    const { fetch } = mockFetch(okJson(baselinePayload(BUILDER)));
    const h = await harness(0, {
      payeeWindowMs: DAY_MS,
      autoCap: true,
    });
    h.deps.kyro = createKyroGateway({ timeoutMs: 50, minIntervalMs: 0, fetch });
    const run = await runGate(h.deps, split(1));
    assert.deepEqual(run.outcomes.map((o) => o.action), ["hold"]);
    assert.equal(run.outcomes[0]?.autoCapped, false);
    assert.equal(h.executor.calls.length, 0);
  });
});
