/**
 * Arc Mainnet support. Testnet stays the default everywhere; mainnet is
 * reached only through --network mainnet, and a live mainnet run also needs
 * --confirm-mainnet typed on the command line. Nothing here reaches Circle,
 * Arc or Kyro.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createAuditLog } from "../src/audit";
import { buildReconcileArgv, buildTransferArgv, createDryRunExecutor, interpretTransferOutput } from "../src/circle";
import type { CliOutcome } from "../src/circle";
import { ConfigError, MAINNET_EXAMPLE_TASKS, parseFlags, resolveConfig } from "../src/config";
import { PAYMENT_NETWORK_INFO, capsForToday, explorerBaseUrl } from "../src/network";
import { loadTaskList } from "../src/planners/scripted";
import { prescreen } from "../src/policy";
import { runGate } from "../src/gate";
import { createKyroGateway } from "../src/kyro";
import { interpretReconcileOutput } from "../src/reconcile";
import type { TransferRequest } from "../src/types";
import {
  AGENT,
  BUILDER,
  FIXED_NOW,
  collectOut,
  decisionPayload,
  mockFetch,
  okJson,
  proposal,
  successEnvelope,
  tempAuditPath,
} from "./helpers";

const PKG = "/pkg";
const PACKAGE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const MAIN = resolve(PACKAGE_DIR, "src/main.ts");
const KEY = "3f2a9c1e-7b4d-4e58-9a0f-2c6d8e1b5a73";
const run = promisify(execFile);

describe("--network", () => {
  it("defaults to testnet with the caps, chain and audit log it always had", () => {
    const config = resolveConfig(parseFlags([]), {}, PKG);
    assert.equal(config.network.network, "testnet");
    assert.equal(config.network.chain, "ARC-TESTNET");
    assert.deepEqual(config.caps, { maxUsdcPerTransfer: 5, maxUsdcPerRun: 10 });
    assert.equal(config.maxUsdcPerDay, undefined);
    assert.equal(config.auditLogPath, resolve(PKG, "agent-gate.audit.log"));
    assert.equal(config.tasksPath, resolve(PKG, "tasks/invoices.example.json"));
  });

  it("switches to ARC with smaller caps, a daily cap, its own audit log and the mainnet task file", () => {
    const config = resolveConfig(parseFlags(["--network", "mainnet"]), {}, PKG);
    assert.equal(config.network.chain, "ARC");
    assert.equal(config.network.chainId, 5042);
    assert.deepEqual(config.caps, { maxUsdcPerTransfer: 1, maxUsdcPerRun: 2 });
    assert.equal(config.maxUsdcPerDay, 5);
    assert.equal(config.auditLogPath, resolve(PKG, "agent-gate.mainnet.audit.log"));
    assert.equal(config.tasksPath, resolve(PKG, MAINNET_EXAMPLE_TASKS));
  });

  it("reads AGENT_GATE_NETWORK and lets the flag win", () => {
    assert.equal(resolveConfig(parseFlags([]), { AGENT_GATE_NETWORK: "mainnet" }, PKG).network.chain, "ARC");
    assert.equal(
      resolveConfig(parseFlags(["--network", "testnet"]), { AGENT_GATE_NETWORK: "mainnet" }, PKG).network.chain,
      "ARC-TESTNET",
    );
  });

  it("refuses an unknown network", () => {
    assert.throws(() => resolveConfig(parseFlags(["--network", "arc"]), {}, PKG), ConfigError);
    assert.throws(() => resolveConfig(parseFlags([]), { AGENT_GATE_NETWORK: "ARC-MAINNET" }, PKG), ConfigError);
  });

  it("lets MAX_USDC_* raise or lower the mainnet defaults", () => {
    const env = { MAX_USDC_PER_TRANSFER: "0.5", MAX_USDC_PER_RUN: "1", MAX_USDC_PER_DAY: "3" };
    const config = resolveConfig(parseFlags(["--network", "mainnet"]), env, PKG);
    assert.deepEqual(config.caps, { maxUsdcPerTransfer: 0.5, maxUsdcPerRun: 1 });
    assert.equal(config.maxUsdcPerDay, 3);
    assert.throws(() => resolveConfig(parseFlags(["--network", "mainnet"]), { MAX_USDC_PER_DAY: "0" }, PKG), ConfigError);
  });
});

describe("--confirm-mainnet", () => {
  const live = { AGENT_WALLET_ADDRESS: AGENT };
  const tasks = ["--tasks", "/tmp/my-mainnet-invoices.json"];

  it("is required for a live mainnet run", () => {
    assert.throws(
      () => resolveConfig(parseFlags(["--network", "mainnet", "--mode", "live", ...tasks]), live, PKG),
      /needs --confirm-mainnet/,
    );
    const config = resolveConfig(
      parseFlags(["--network", "mainnet", "--mode", "live", "--confirm-mainnet", ...tasks]),
      live,
      PKG,
    );
    assert.equal(config.mode, "live");
    assert.equal(config.network.chain, "ARC");
    assert.equal(config.receipts, true);
  });

  it("cannot come from the environment, so AGENT_GATE_NETWORK in .env never makes a live run pay on mainnet", () => {
    assert.throws(
      () =>
        resolveConfig(parseFlags(["--mode", "live", ...tasks]), { ...live, AGENT_GATE_NETWORK: "mainnet", CONFIRM_MAINNET: "1" }, PKG),
      /needs --confirm-mainnet/,
    );
  });

  it("is not needed for a mainnet dry-run or resume", () => {
    assert.doesNotThrow(() => resolveConfig(parseFlags(["--network", "mainnet"]), {}, PKG));
    assert.doesNotThrow(() => resolveConfig(parseFlags(["resume", "--network", "mainnet"]), live, PKG));
  });

  it("is refused without --network mainnet", () => {
    assert.throws(() => resolveConfig(parseFlags(["--confirm-mainnet"]), {}, PKG), /only applies with --network mainnet/);
    assert.throws(() => parseFlags(["--confirm-mainnet=yes"]), ConfigError);
  });

  it("refuses the shipped mainnet task file in a live run, whose recipient is not the operator's", () => {
    assert.throws(
      () => resolveConfig(parseFlags(["--network", "mainnet", "--mode", "live", "--confirm-mainnet"]), live, PKG),
      /refuses the shipped/,
    );
    assert.throws(
      () =>
        resolveConfig(
          parseFlags(["--network", "mainnet", "--mode", "live", "--confirm-mainnet", "--tasks", resolve(PKG, MAINNET_EXAMPLE_TASKS)]),
          live,
          PKG,
        ),
      /refuses the shipped/,
    );
  });

  it("names the mainnet chain when the agent wallet is missing", () => {
    assert.throws(
      () => resolveConfig(parseFlags(["--network", "mainnet", "--mode", "live", "--confirm-mainnet", ...tasks]), {}, PKG),
      /paying agent wallet on ARC \(circle wallet list --chain ARC --type agent\)/,
    );
  });
});

describe("mainnet executor and reconcile", () => {
  const request: TransferRequest = { to: BUILDER, amountUsdc: 0.1, from: AGENT, idempotencyKey: KEY, chain: "ARC" };

  it("puts --chain ARC on the transfer and the listing", () => {
    const argv = buildTransferArgv(request);
    assert.deepEqual(argv.slice(7, 9), ["--chain", "ARC"]);
    assert.deepEqual(buildReconcileArgv(AGENT, "ARC").slice(4, 6), ["--chain", "ARC"]);
  });

  it("refuses any other chain identifier before it reaches a command line", () => {
    assert.throws(() => buildTransferArgv({ ...request, chain: "ARC-MAINNET" }), TypeError);
    assert.throws(() => buildTransferArgv({ ...request, chain: "BASE" }), TypeError);
  });

  it("accepts a mainnet success only when the CLI reports ARC", () => {
    const argv = buildTransferArgv(request);
    const ok = (stdout: string): CliOutcome => ({ exitCode: 0, signal: null, stdout, stderr: "", timedOut: false });
    const testnetRequest = { ...request, chain: "ARC-TESTNET" };
    assert.equal(interpretTransferOutput(request, argv, ok(successEnvelope(testnetRequest, { blockchain: "ARC" }))).state, "submitted");
    assert.equal(
      interpretTransferOutput(request, argv, ok(successEnvelope(testnetRequest, { blockchain: "ARC-TESTNET" }))).state,
      "unknown",
    );
  });

  it("matches reconcile candidates on the run's chain only", () => {
    const attempt = { invoiceId: "inv-m001", to: BUILDER, amountUsdc: 0.1, idempotencyKey: KEY, intentAt: "2026-12-29T10:00:00.000Z" };
    const listing = (blockchain: string): CliOutcome => ({
      exitCode: 0,
      signal: null,
      stderr: "",
      timedOut: false,
      stdout: JSON.stringify({
        data: {
          transactions: [
            {
              id: "7f1e2d3c-4b5a-4f60-9e8d-1c2b3a4f5e6d",
              state: "COMPLETE",
              blockchain,
              txHash: `0x${"ab".repeat(32)}`,
              sourceAddress: AGENT,
              destinationAddress: BUILDER,
              amounts: ["0.1"],
              operation: "TRANSFER",
              transactionType: "OUTBOUND",
              createDate: "2026-12-29T10:00:04.000Z",
            },
          ],
        },
      }),
    });
    assert.equal(interpretReconcileOutput(attempt, AGENT, listing("ARC"), "ARC").outcome, "confirmed");
    assert.equal(interpretReconcileOutput(attempt, AGENT, listing("ARC-TESTNET"), "ARC").outcome, "unknown");
  });

  it("links the mainnet explorer for ARC and the testnet explorer otherwise", () => {
    assert.equal(explorerBaseUrl("ARC"), PAYMENT_NETWORK_INFO.mainnet.explorerBaseUrl);
    assert.equal(explorerBaseUrl("ARC-TESTNET"), "https://testnet.arcscan.app");
    assert.equal(explorerBaseUrl(undefined), "https://testnet.arcscan.app");
  });
});

describe("prescreen on mainnet", () => {
  it("refuses a testnet proposal on a mainnet run and a mainnet proposal on a testnet run", () => {
    assert.equal(prescreen(proposal({ chain: "ARC" }), { chain: "ARC" }).length, 0);
    assert.equal(prescreen(proposal({ chain: "ARC-TESTNET" }), { chain: "ARC" })[0]?.code, "CHAIN_NOT_ALLOWED");
    assert.equal(prescreen(proposal({ chain: "ARC" }), {})[0]?.code, "CHAIN_NOT_ALLOWED");
  });

  it("ships a mainnet task file that names ARC", async () => {
    const tasks = await loadTaskList(resolve(PACKAGE_DIR, MAINNET_EXAMPLE_TASKS));
    assert.equal(tasks.chain, "ARC");
    for (const invoice of tasks.invoices) {
      assert.ok(invoice.amountUsdc <= PAYMENT_NETWORK_INFO.mainnet.maxUsdcPerTransfer);
    }
  });
});

describe("gate on mainnet, dry-run", () => {
  it("prints the exact ARC transfer for a proceed and pays nothing", async () => {
    const { fetch } = mockFetch(okJson(decisionPayload()));
    const out = collectOut();
    const auditPath = await tempAuditPath();
    const result = await runGate(
      {
        kyro: createKyroGateway({ timeoutMs: 50, minIntervalMs: 0, fetch }),
        executor: createDryRunExecutor(),
        audit: createAuditLog(auditPath),
        out: out.out,
        now: () => FIXED_NOW,
        caps: { maxUsdcPerTransfer: 1, maxUsdcPerRun: 2 },
        mode: "dry-run",
        receipts: false,
        runId: "mainnet-dry-run",
        circleBin: "circle",
        agentWallet: AGENT,
        chain: "ARC",
      },
      [proposal({ invoiceId: "inv-m001", amountUsdc: 0.1, chain: "ARC" })],
    );
    assert.equal(result.proceeded, 1);
    assert.match(
      out.text(),
      new RegExp(`dry-run, not executed: circle wallet transfer ${BUILDER} --amount 0\\.1 --address ${AGENT} --chain ARC --output json`),
    );
    assert.equal(await createAuditLog(auditPath).livePaidTotal(FIXED_NOW, 24 * 3_600_000), 0);
  });

  it("refuses a testnet invoice on a mainnet run without reading Kyro", async () => {
    const { fetch, calls } = mockFetch(okJson(decisionPayload()));
    const out = collectOut();
    const result = await runGate(
      {
        kyro: createKyroGateway({ timeoutMs: 50, minIntervalMs: 0, fetch }),
        executor: createDryRunExecutor(),
        audit: createAuditLog(await tempAuditPath()),
        out: out.out,
        now: () => FIXED_NOW,
        caps: { maxUsdcPerTransfer: 1, maxUsdcPerRun: 2 },
        mode: "dry-run",
        receipts: false,
        runId: "mainnet-dry-run",
        circleBin: "circle",
        chain: "ARC",
      },
      [proposal({ amountUsdc: 0.1 })],
    );
    assert.equal(result.refused, 1);
    assert.equal(calls.length, 0);
    assert.match(out.text(), /CHAIN_NOT_ALLOWED/);
  });
});

describe("daily cap", () => {
  const caps = { maxUsdcPerTransfer: 1, maxUsdcPerRun: 2 };

  it("leaves caps alone without a daily cap", () => {
    assert.deepEqual(capsForToday(caps, undefined, 100), caps);
  });

  it("shrinks the run budget and the transfer cap to what is left of the day", () => {
    assert.deepEqual(capsForToday(caps, 5, 0), caps);
    assert.deepEqual(capsForToday(caps, 5, 4.25), { maxUsdcPerTransfer: 0.75, maxUsdcPerRun: 0.75 });
    assert.equal(capsForToday(caps, 5, 5), undefined);
    assert.equal(capsForToday(caps, 5, 7), undefined);
  });

  it("counts live payments to every payee once and drops failed ones", async () => {
    const path = await tempAuditPath();
    const now = new Date("2026-12-29T12:00:00.000Z");
    const lines = [
      liveIntent({ to: BUILDER, approvedUsdc: 1, idempotencyKey: "k1" }),
      liveIntent({ to: AGENT, approvedUsdc: 0.5, idempotencyKey: "k2" }),
      // The same key reused by a later run is one payment.
      liveIntent({ to: BUILDER, approvedUsdc: 1, idempotencyKey: "k1", runId: "later" }),
      // Failed: nothing moved.
      liveIntent({ to: BUILDER, approvedUsdc: 0.7, idempotencyKey: "k3" }),
      liveResult("k3", "failed"),
      // Outside the window, and a dry-run.
      liveIntent({ to: BUILDER, approvedUsdc: 9, idempotencyKey: "k4", at: "2026-12-27T11:00:00.000Z" }),
      liveIntent({ to: BUILDER, approvedUsdc: 3, idempotencyKey: null, mode: "dry-run" }),
    ];
    await writeFile(path, `${lines.join("\n")}\n`, "utf8");
    assert.equal(await createAuditLog(path).livePaidTotal(now, 24 * 3_600_000), 1.5);
  });
});

function liveIntent(overrides: Record<string, unknown>): string {
  return JSON.stringify({
    type: "intent",
    at: "2026-12-29T11:00:00.000Z",
    runId: "earlier",
    mode: "live",
    invoiceId: "inv-m001",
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
    idempotencyKey: KEY,
    ...overrides,
  });
}

function liveResult(key: string, state: string): string {
  return JSON.stringify({
    type: "result",
    at: "2026-12-29T11:00:05.000Z",
    runId: "earlier",
    mode: "live",
    invoiceId: "inv-m001",
    to: BUILDER,
    amountUsdc: 0.7,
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

async function cli(args: string[], env: Record<string, string> = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  const auditPath = await tempAuditPath();
  try {
    const { stdout, stderr } = await run(process.execPath, ["--import", "tsx", MAIN, ...args], {
      cwd: PACKAGE_DIR,
      env: { ...process.env, AGENT_GATE_AUDIT_LOG: auditPath, KYRO_TIMEOUT_MS: "50", KYRO_MIN_INTERVAL_MS: "0", ...env },
      timeout: 60_000,
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failed = error as { code?: number | string; stdout?: string; stderr?: string };
    return { code: typeof failed.code === "number" ? failed.code : -1, stdout: failed.stdout ?? "", stderr: failed.stderr ?? "" };
  }
}

describe("cli on mainnet", () => {
  it("dry-runs the shipped mainnet file with the mainnet chain, caps and daily cap in the header", async () => {
    const result = await cli(["--network", "mainnet", "--simulate", "timeout"]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /chain\s+ARC \(Arc Mainnet, dry-run: nothing is paid\)/);
    assert.match(result.stdout, /caps\s+1 USDC per transfer, 2 USDC per run/);
    assert.match(result.stdout, /daily cap 5 USDC across all payees in 24 h, 0 USDC already sent live/);
    assert.match(result.stdout, /inv-m001/);
  });

  it("refuses a live mainnet run without --confirm-mainnet before reading anything", async () => {
    const result = await cli(["--network", "mainnet", "--mode", "live", "--tasks", join(PACKAGE_DIR, "tasks/x.json")], {
      AGENT_WALLET_ADDRESS: AGENT,
    });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /needs --confirm-mainnet/);
    assert.equal(result.stdout, "");
  });

  it("stops before any read when the daily cap is used up", async () => {
    const auditPath = await tempAuditPath();
    const at = new Date(Date.now() - 3_600_000).toISOString();
    await writeFile(auditPath, `${liveIntent({ at, approvedUsdc: 5 })}\n`, "utf8");
    const result = await cli(["--network", "mainnet", "--simulate", "timeout"], { AGENT_GATE_AUDIT_LOG: auditPath });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /daily cap of 5 USDC is used up/);
  });
});
