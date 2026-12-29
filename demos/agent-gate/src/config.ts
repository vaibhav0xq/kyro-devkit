/**
 * Flags and environment. Flags win over environment variables, which win
 * over defaults. Dry-run is the default and needs nothing. Live mode needs
 * the paying agent wallet up front and refuses simulated failures: a live
 * run either has what it needs before the first read or it does not start.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Caps, Mode, ReceiptsSetting, SimulationKind } from "./types";
import { MAX_REVIEWERS, REGISTRY_NETWORKS, REGISTRY_NETWORK_INFO } from "./erc8004";
import type { RegistryNetwork } from "./erc8004";
import { PAYMENT_NETWORKS, PAYMENT_NETWORK_INFO, isPaymentNetwork } from "./network";
import type { PaymentNetworkInfo } from "./network";

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export const DEFAULTS = {
  mode: "dry-run" as Mode,
  tasksFile: "tasks/invoices.example.json",
  auditFile: "agent-gate.audit.log",
  circleBin: "circle",
  maxUsdcPerTransfer: 5,
  maxUsdcPerRun: 10,
  timeoutMs: 8000,
  minIntervalMs: 1500,
  /** The CLI itself gives up after about 180 s of polling; leave it room to answer. */
  circleTimeoutMs: 240_000,
  /** Payee guard window. 0 turns the guard off. */
  payeeWindowHours: 24,
};

/**
 * The shipped mainnet task file. Its recipient is someone else's wallet, so
 * a live mainnet run refuses it: copy it and put a recipient you control.
 */
export const MAINNET_EXAMPLE_TASKS = "tasks/invoices.mainnet.example.json";

/** Upper bound for the payee guard window: 30 days. */
export const MAX_PAYEE_WINDOW_HOURS = 720;

export const SIMULATION_KINDS: readonly SimulationKind[] = ["timeout", "rate_limit", "server_error"];

/**
 * Subcommands. `run` is what every invocation without one does, exactly as
 * before. `resume` only reads: it settles live attempts the audit log never
 * got a terminal answer for and never transfers anything.
 */
export type Command = "run" | "resume";

export const COMMANDS: readonly Command[] = ["run", "resume"];

function isCommand(value: string): value is Command {
  return (COMMANDS as readonly string[]).includes(value);
}

export interface Flags {
  command: Command;
  help: boolean;
  tasks?: string;
  mode?: string;
  only?: string;
  interactive: boolean;
  simulate?: string;
  receipts?: string;
  payeeWindow?: string;
  /** Present only when --auto-cap was given. */
  autoCap?: boolean;
  erc8004?: string;
  network?: string;
  /** Present only when --confirm-mainnet was given. Never read from the environment. */
  confirmMainnet?: boolean;
}

/** The optional ERC-8004 agent check. Undefined when it is off. */
export interface AgentCheckConfig {
  network: RegistryNetwork;
  rpcUrl: string;
  /** Lower-case reviewer addresses whose reviews are summed up; empty means reviews are not read. */
  reviewers: string[];
}

export interface Config {
  command: Command;
  mode: Mode;
  /** Payment network: testnet (default) or mainnet. Decides the chain, explorer, default caps and audit log. */
  network: PaymentNetworkInfo;
  tasksPath: string;
  only: string | undefined;
  interactive: boolean;
  simulate: SimulationKind | undefined;
  /** Mint a decision receipt for every proceed. Off in dry-run and on in live unless set. */
  receipts: boolean;
  agentWallet: string | undefined;
  circleBin: string;
  /** Live only: how long one Circle CLI spawn may take before it is stopped and reported unknown. */
  circleTimeoutMs: number;
  caps: Caps;
  /** Cap on live USDC across all payees in a rolling 24 h. Undefined means none (testnet default). */
  maxUsdcPerDay: number | undefined;
  timeoutMs: number;
  minIntervalMs: number;
  auditLogPath: string;
  /** Payee guard window in hours. 0 means the guard is off. */
  payeeWindowHours: number;
  /** Proceed at the capped amount without a human when only limits caused the hold. */
  autoCap: boolean;
  /**
   * Console reporting: set when AGENT_GATE_REPORT is on. Holds the Console
   * API key from KYRO_API_KEY, which is sent as a bearer token and never printed.
   */
  report: { apiKey: string } | undefined;
  /** ERC-8004 agent check, read only. Off unless --erc8004 or AGENT_GATE_ERC8004 names a network. */
  erc8004: AgentCheckConfig | undefined;
}

export const USAGE = `Usage: pnpm agent-gate [-- [command] flags]

Commands:
  (none)                run the gate over the task file, the default
  resume                settle live attempts the audit log never got a terminal answer for:
                        read the agent wallet's outbound transfers once, record what each
                        unresolved attempt turned out to be, transfer nothing and retry nothing.
                        Needs AGENT_WALLET_ADDRESS and takes the same live lock as a live run.
                        Exits 4 while any attempt is still unresolved

Flags:
  --tasks <file>      task file, relative to the current directory (default ${DEFAULTS.tasksFile} in demos/agent-gate)
  --only <invoiceId>    run a single invoice from the task file
  --mode <dry-run|live> dry-run (default) prints the Circle CLI command and runs nothing;
                        live spawns it for every proceed and needs AGENT_WALLET_ADDRESS plus
                        a Circle CLI agent session for the network on this machine
  --network <net>       testnet (default, ARC-TESTNET) | mainnet (ARC, real USDC). Mainnet uses its own
                        audit log (${PAYMENT_NETWORK_INFO.mainnet.auditFile}), default caps of
                        ${PAYMENT_NETWORK_INFO.mainnet.maxUsdcPerTransfer} USDC per transfer and ${PAYMENT_NETWORK_INFO.mainnet.maxUsdcPerRun} USDC per run, and refuses a task file
                        whose chain is not ARC
  --confirm-mainnet     required with --network mainnet --mode live; a flag only, never read from
                        the environment or .env, so a live mainnet run is always typed on purpose
  --simulate <kind>     timeout | rate_limit | server_error: no request reaches Kyro, labelled SIMULATED (dry-run only)
  --receipts <on|off>   mint a Kyro decision receipt for every proceed before the executor runs; the payment is
                        held if the receipt disagrees with the read and refused if none could be minted
                        (default off in dry-run, on in live)
  --interactive         on a hold, ask a human to approve the capped alternative (TTY only)
  --payee-window <h>    payee guard window in hours (default ${DEFAULTS.payeeWindowHours}, 0 turns the guard off, at most
                        ${MAX_PAYEE_WINDOW_HOURS}): the advisory limit applies to everything sent to one payee in the
                        window, so one large payment split into small ones is held
  --auto-cap            on a hold caused only by limits, pay the capped amount without a human
                        (off by default; any other hold still waits)
  --erc8004 <network>   off (default) | testnet | mainnet: read the ERC-8004 agent registries on Arc for each
                        payee, read only with no keys. An invoice with an agentId is held when the payee is not
                        that agent's wallet or owner, the agent is not registered or the registry cannot be read.
                        The registry network is separate from the payment chain, which --network sets
  --help                this text

Environment (a .env file next to this package is read, existing variables win):
  AGENT_GATE_MODE, AGENT_GATE_NETWORK, AGENT_WALLET_ADDRESS, CIRCLE_BIN, CIRCLE_TIMEOUT_MS, MAX_USDC_PER_TRANSFER,
  MAX_USDC_PER_RUN, MAX_USDC_PER_DAY (live USDC across all payees in 24 h; off on testnet,
  ${PAYMENT_NETWORK_INFO.mainnet.maxUsdcPerDay} on mainnet), KYRO_TIMEOUT_MS, KYRO_MIN_INTERVAL_MS, AGENT_GATE_RECEIPTS, AGENT_GATE_INTERACTIVE,
  AGENT_GATE_AUDIT_LOG, AGENT_GATE_PAYEE_WINDOW_HOURS, AGENT_GATE_AUTO_CAP,
  AGENT_GATE_REPORT with KYRO_API_KEY (send each outcome to the Kyro Console Guard page; off by default),
  AGENT_GATE_ERC8004, ERC8004_RPC_URL (https, defaults to the Arc RPC for the network),
  ERC8004_REVIEWERS (comma separated addresses whose reviews you trust; without it reviews are not read)`;

const VALUE_FLAGS = new Set(["tasks", "mode", "only", "simulate", "receipts", "payee-window", "erc8004", "network"]);
const BOOLEAN_FLAGS = new Set(["interactive", "help", "auto-cap", "confirm-mainnet"]);

/** Parses process.argv.slice(2). A leading literal "--" (forwarded by pnpm) is dropped. */
export function parseFlags(argv: readonly string[]): Flags {
  const args = argv[0] === "--" ? argv.slice(1) : [...argv];
  const flags: Flags = { command: "run", help: false, interactive: false };
  // A bare word is only accepted in first position and only as a command,
  // so every argument that used to be rejected still is.
  const first = args[0];
  if (first !== undefined && !first.startsWith("--")) {
    if (!isCommand(first)) {
      throw new ConfigError(`unknown command ${JSON.stringify(first)}\n\n${USAGE}`);
    }
    flags.command = first;
    args.shift();
  }
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === undefined) continue;
    if (!arg.startsWith("--")) {
      throw new ConfigError(`unexpected argument ${JSON.stringify(arg)}\n\n${USAGE}`);
    }
    const eq = arg.indexOf("=");
    const name = eq === -1 ? arg.slice(2) : arg.slice(2, eq);
    if (BOOLEAN_FLAGS.has(name)) {
      if (eq !== -1) throw new ConfigError(`--${name} takes no value`);
      if (name === "interactive") flags.interactive = true;
      if (name === "help") flags.help = true;
      if (name === "auto-cap") flags.autoCap = true;
      if (name === "confirm-mainnet") flags.confirmMainnet = true;
      continue;
    }
    if (!VALUE_FLAGS.has(name)) {
      throw new ConfigError(`unknown flag --${name}\n\n${USAGE}`);
    }
    let value: string | undefined;
    if (eq !== -1) {
      value = arg.slice(eq + 1);
    } else {
      value = args[index + 1];
      index += 1;
    }
    if (value === undefined || value === "" || value.startsWith("--")) {
      throw new ConfigError(`--${name} needs a value`);
    }
    if (name === "tasks") flags.tasks = value;
    if (name === "mode") flags.mode = value;
    if (name === "only") flags.only = value;
    if (name === "simulate") flags.simulate = value;
    if (name === "receipts") flags.receipts = value;
    if (name === "payee-window") flags.payeeWindow = value;
    if (name === "erc8004") flags.erc8004 = value;
    if (name === "network") flags.network = value;
  }
  return flags;
}

/** Minimal .env parser: KEY=value lines, # comments, optional single or double quotes. */
export function parseDotEnv(text: string): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().replace(/^export\s+/, "");
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    const quoted =
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")));
    if (quoted) {
      value = value.slice(1, -1);
    } else {
      const comment = value.indexOf(" #");
      if (comment !== -1) value = value.slice(0, comment).trim();
    }
    vars[key] = value;
  }
  return vars;
}

/** Loads <dir>/.env into env without overriding variables that are already set. */
export function loadDotEnv(dir: string, env: NodeJS.ProcessEnv): void {
  let text: string;
  try {
    text = readFileSync(resolve(dir, ".env"), "utf8");
  } catch (error) {
    if (typeof error === "object" && error !== null && (error as { code?: string }).code === "ENOENT") return;
    throw error;
  }
  for (const [key, value] of Object.entries(parseDotEnv(text))) {
    if (env[key] === undefined) env[key] = value;
  }
}

function readNumber(env: NodeJS.ProcessEnv, name: string, fallback: number, minimum: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < minimum) {
    throw new ConfigError(`${name} must be a number of at least ${minimum}, got ${JSON.stringify(raw)}`);
  }
  return value;
}

function readOptionalNumber(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number | undefined,
  minimum: number,
): number | undefined {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  return readNumber(env, name, minimum, minimum);
}

function readSwitch(env: NodeJS.ProcessEnv, name: string): boolean {
  const raw = env[name]?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

function isSimulationKind(value: string): value is SimulationKind {
  return (SIMULATION_KINDS as readonly string[]).includes(value);
}

function isReceiptsSetting(value: string): value is ReceiptsSetting {
  return value === "on" || value === "off";
}

/**
 * Receipts are off in dry-run, where nothing is paid and a run is meant to
 * cost nothing but reads. They are on in live, where every payment should
 * leave a receipt behind. The flag wins over AGENT_GATE_RECEIPTS, which wins
 * over that default.
 */
function resolveReceipts(flags: Flags, env: NodeJS.ProcessEnv, mode: Mode): boolean {
  const fromEnv = env.AGENT_GATE_RECEIPTS?.trim();
  const raw = flags.receipts ?? (fromEnv !== undefined && fromEnv !== "" ? fromEnv : undefined);
  if (raw === undefined) return mode === "live";
  if (!isReceiptsSetting(raw)) {
    const source = flags.receipts !== undefined ? "--receipts" : "AGENT_GATE_RECEIPTS";
    throw new ConfigError(`${source} must be on or off, got ${JSON.stringify(raw)}`);
  }
  return raw === "on";
}

/** --payee-window wins over AGENT_GATE_PAYEE_WINDOW_HOURS, which wins over the default. */
function resolvePayeeWindowHours(flags: Flags, env: NodeJS.ProcessEnv): number {
  const fromEnv = env.AGENT_GATE_PAYEE_WINDOW_HOURS?.trim();
  const raw = flags.payeeWindow ?? (fromEnv !== undefined && fromEnv !== "" ? fromEnv : undefined);
  if (raw === undefined) return DEFAULTS.payeeWindowHours;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0 || value > MAX_PAYEE_WINDOW_HOURS) {
    const source = flags.payeeWindow !== undefined ? "--payee-window" : "AGENT_GATE_PAYEE_WINDOW_HOURS";
    throw new ConfigError(
      `${source} must be a number of hours from 0 to ${MAX_PAYEE_WINDOW_HOURS}, got ${JSON.stringify(raw)}`,
    );
  }
  return value;
}

/**
 * AGENT_GATE_REPORT turns Console reporting on and then needs KYRO_API_KEY,
 * a Console key. Refused with --simulate, whose outcomes are not real, and
 * by resume, which decides nothing. The key itself never appears in an error.
 */
function resolveReport(
  flags: Flags,
  env: NodeJS.ProcessEnv,
  simulate: SimulationKind | undefined,
): { apiKey: string } | undefined {
  if (!readSwitch(env, "AGENT_GATE_REPORT")) return undefined;
  if (flags.command === "resume") return undefined;
  if (simulate !== undefined) {
    throw new ConfigError("AGENT_GATE_REPORT is refused with --simulate; simulated outcomes are not sent to the Console");
  }
  const apiKey = env.KYRO_API_KEY?.trim();
  if (apiKey === undefined || apiKey === "") {
    throw new ConfigError("AGENT_GATE_REPORT needs KYRO_API_KEY, an API key from the Kyro Console. Nothing was read.");
  }
  if (!/^kyro_live_[A-Za-z0-9_-]{8,200}$/.test(apiKey)) {
    throw new ConfigError("KYRO_API_KEY does not look like a Kyro Console key (kyro_live_...). Nothing was read.");
  }
  return { apiKey };
}

/**
 * --network wins over AGENT_GATE_NETWORK; both default to testnet. A live
 * run on mainnet also needs --confirm-mainnet on the command line itself:
 * the environment and .env cannot supply it, so a stray AGENT_GATE_NETWORK
 * in a .env file can never turn an ordinary live run into a mainnet one.
 */
function resolveNetwork(flags: Flags, env: NodeJS.ProcessEnv, mode: Mode): PaymentNetworkInfo {
  const fromEnv = env.AGENT_GATE_NETWORK?.trim().toLowerCase();
  const raw = flags.network ?? (fromEnv !== undefined && fromEnv !== "" ? fromEnv : undefined) ?? "testnet";
  if (!isPaymentNetwork(raw)) {
    const source = flags.network !== undefined ? "--network" : "AGENT_GATE_NETWORK";
    throw new ConfigError(`${source} must be one of ${PAYMENT_NETWORKS.join(", ")}, got ${JSON.stringify(raw)}`);
  }
  const info = PAYMENT_NETWORK_INFO[raw];
  if (flags.confirmMainnet === true && info.network !== "mainnet") {
    throw new ConfigError("--confirm-mainnet only applies with --network mainnet; nothing was read");
  }
  if (info.network === "mainnet" && mode === "live" && flags.confirmMainnet !== true) {
    throw new ConfigError(
      "live mode on mainnet moves real USDC and needs --confirm-mainnet on the command line (the environment cannot set it). Nothing was read or spawned.",
    );
  }
  return info;
}

function isRegistryNetwork(value: string): value is RegistryNetwork {
  return (REGISTRY_NETWORKS as readonly string[]).includes(value);
}

/**
 * --erc8004 wins over AGENT_GATE_ERC8004; both default to off. resume makes
 * no decision, so it never reads the registries.
 */
function resolveAgentCheck(flags: Flags, env: NodeJS.ProcessEnv): AgentCheckConfig | undefined {
  const fromEnv = env.AGENT_GATE_ERC8004?.trim().toLowerCase();
  const raw = flags.erc8004 ?? (fromEnv !== undefined && fromEnv !== "" ? fromEnv : undefined);
  const source = flags.erc8004 !== undefined ? "--erc8004" : "AGENT_GATE_ERC8004";
  if (raw === undefined || raw === "off") return undefined;
  if (!isRegistryNetwork(raw)) {
    throw new ConfigError(`${source} must be off, testnet or mainnet, got ${JSON.stringify(raw)}`);
  }
  if (flags.command === "resume") return undefined;

  const rpcRaw = env.ERC8004_RPC_URL?.trim();
  let rpcUrl = REGISTRY_NETWORK_INFO[raw].defaultRpcUrl;
  if (rpcRaw !== undefined && rpcRaw !== "") {
    let parsed: URL;
    try {
      parsed = new URL(rpcRaw);
    } catch {
      throw new ConfigError("ERC8004_RPC_URL must be an https URL");
    }
    if (parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "") {
      throw new ConfigError("ERC8004_RPC_URL must be an https URL without a user name or password");
    }
    rpcUrl = parsed.toString();
  }

  const reviewers: string[] = [];
  for (const part of (env.ERC8004_REVIEWERS ?? "").split(",")) {
    const address = part.trim();
    if (address === "") continue;
    if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
      throw new ConfigError(`ERC8004_REVIEWERS must hold 0x-prefixed 40-hex addresses, got ${JSON.stringify(address)}`);
    }
    const lower = address.toLowerCase();
    if (!reviewers.includes(lower)) reviewers.push(lower);
  }
  if (reviewers.length > MAX_REVIEWERS) {
    throw new ConfigError(`ERC8004_REVIEWERS holds ${reviewers.length} addresses, at most ${MAX_REVIEWERS} are read`);
  }
  return { network: raw, rpcUrl, reviewers };
}

export function resolveConfig(flags: Flags, env: NodeJS.ProcessEnv, packageDir: string): Config {
  const modeRaw = flags.mode ?? env.AGENT_GATE_MODE?.trim() ?? DEFAULTS.mode;
  if (modeRaw !== "dry-run" && modeRaw !== "live") {
    throw new ConfigError(`mode must be dry-run or live, got ${JSON.stringify(modeRaw)}`);
  }
  const mode: Mode = modeRaw;

  const simulateRaw = flags.simulate;
  if (simulateRaw !== undefined && !isSimulationKind(simulateRaw)) {
    throw new ConfigError(`--simulate must be one of ${SIMULATION_KINDS.join(", ")}, got ${JSON.stringify(simulateRaw)}`);
  }
  const simulate: SimulationKind | undefined = simulateRaw;

  if (mode === "live" && simulate !== undefined) {
    throw new ConfigError("--simulate is refused in live mode; simulated failures are for dry-run only");
  }
  // Refuse rather than ignore: resume makes no Kyro read, so there is
  // nothing for a simulated failure to act on.
  if (flags.command === "resume" && simulate !== undefined) {
    throw new ConfigError("--simulate is refused by resume; it makes no Kyro read");
  }

  const receipts = resolveReceipts(flags, env, mode);
  const network = resolveNetwork(flags, env, mode);
  const walletHint = `circle wallet list --chain ${network.chain} --type agent`;

  const walletRaw = env.AGENT_WALLET_ADDRESS?.trim();
  let agentWallet: string | undefined;
  if (walletRaw !== undefined && walletRaw !== "") {
    if (!/^0x[0-9a-fA-F]{40}$/.test(walletRaw)) {
      throw new ConfigError("AGENT_WALLET_ADDRESS must be a 0x-prefixed 40-hex address");
    }
    agentWallet = walletRaw.toLowerCase();
  }
  // resume reads the live history of this wallet and matches transfers
  // against it, so it needs the payer for the same reason a live run does.
  if (flags.command === "resume" && agentWallet === undefined) {
    throw new ConfigError(
      `resume needs AGENT_WALLET_ADDRESS, the paying agent wallet whose outbound transfers are read (${walletHint}). Nothing was read.`,
    );
  }
  if (mode === "live" && agentWallet === undefined) {
    throw new ConfigError(
      `live mode needs AGENT_WALLET_ADDRESS, the paying agent wallet on ${network.chain} (${walletHint}). Nothing was read or spawned.`,
    );
  }

  const maxUsdcPerTransfer = readNumber(env, "MAX_USDC_PER_TRANSFER", network.maxUsdcPerTransfer, 0.000001);
  const maxUsdcPerRun = readNumber(env, "MAX_USDC_PER_RUN", network.maxUsdcPerRun, 0.000001);
  if (maxUsdcPerTransfer > maxUsdcPerRun) {
    throw new ConfigError("MAX_USDC_PER_TRANSFER cannot exceed MAX_USDC_PER_RUN");
  }

  const circleBin = env.CIRCLE_BIN?.trim() || DEFAULTS.circleBin;
  const circleTimeoutMs = readNumber(env, "CIRCLE_TIMEOUT_MS", DEFAULTS.circleTimeoutMs, 1000);

  const tasksPath =
    flags.tasks !== undefined
      ? resolve(flags.tasks)
      : resolve(packageDir, network.network === "mainnet" ? MAINNET_EXAMPLE_TASKS : DEFAULTS.tasksFile);
  if (network.network === "mainnet" && mode === "live" && tasksPath === resolve(packageDir, MAINNET_EXAMPLE_TASKS)) {
    throw new ConfigError(
      `live mode on mainnet refuses the shipped ${MAINNET_EXAMPLE_TASKS}: its recipient is not yours. Copy it, put a recipient you control and pass it with --tasks. Nothing was read or spawned.`,
    );
  }

  return {
    command: flags.command,
    mode,
    network,
    tasksPath,
    only: flags.only,
    interactive: flags.interactive || readSwitch(env, "AGENT_GATE_INTERACTIVE"),
    simulate,
    receipts,
    agentWallet,
    circleBin,
    circleTimeoutMs,
    caps: { maxUsdcPerTransfer, maxUsdcPerRun },
    maxUsdcPerDay: readOptionalNumber(env, "MAX_USDC_PER_DAY", network.maxUsdcPerDay, 0.000001),
    timeoutMs: readNumber(env, "KYRO_TIMEOUT_MS", DEFAULTS.timeoutMs, 1),
    minIntervalMs: readNumber(env, "KYRO_MIN_INTERVAL_MS", DEFAULTS.minIntervalMs, 0),
    auditLogPath: resolve(packageDir, env.AGENT_GATE_AUDIT_LOG?.trim() || network.auditFile),
    payeeWindowHours: resolvePayeeWindowHours(flags, env),
    autoCap: flags.autoCap === true || readSwitch(env, "AGENT_GATE_AUTO_CAP"),
    report: resolveReport(flags, env, simulate),
    erc8004: resolveAgentCheck(flags, env),
  };
}
