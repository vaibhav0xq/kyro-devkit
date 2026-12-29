/**
 * Payment networks the gate can pay on. Testnet is the default and stays
 * the default. Mainnet moves real USDC, so config.ts only lets a live run
 * reach it with --network mainnet plus --confirm-mainnet on the command
 * line, lower default caps and its own audit log.
 *
 * Chain identifiers are the Circle CLI's (`circle blockchain list`): ARC on
 * mainnet, ARC-TESTNET on testnet. Chain ids, RPC and explorer are the ones
 * the Arc docs list. On Arc USDC is the native gas token; a transfer without
 * --token sends it, and the ERC-20 interface at 0x3600...0000 reads the same
 * balance (6 decimals there, 18 for the native token).
 */
export type PaymentNetwork = "testnet" | "mainnet";

export const PAYMENT_NETWORKS: readonly PaymentNetwork[] = ["testnet", "mainnet"];

export interface PaymentNetworkInfo {
  network: PaymentNetwork;
  /** Circle CLI `--chain` value, also what the CLI reports as `blockchain`. */
  chain: "ARC-TESTNET" | "ARC";
  label: string;
  chainId: number;
  /** Base URL for /tx/<hash> and /address/<address> links. */
  explorerBaseUrl: string;
  /** Flag the Circle CLI needs for sessions and wallets on this network, if any. */
  circleNetworkFlag: string;
  /** Default audit log file name, kept apart so testnet history never counts on mainnet. */
  auditFile: string;
  /** Default operator caps. Mainnet starts small on purpose. */
  maxUsdcPerTransfer: number;
  maxUsdcPerRun: number;
  /**
   * Default cap on live USDC across all payees in a rolling 24 h, read from
   * the audit log. Undefined means no daily cap unless MAX_USDC_PER_DAY sets one.
   */
  maxUsdcPerDay: number | undefined;
}

export const PAYMENT_NETWORK_INFO: Readonly<Record<PaymentNetwork, PaymentNetworkInfo>> = {
  testnet: {
    network: "testnet",
    chain: "ARC-TESTNET",
    label: "Arc Testnet",
    chainId: 5042002,
    explorerBaseUrl: "https://testnet.arcscan.app",
    circleNetworkFlag: "--testnet",
    auditFile: "agent-gate.audit.log",
    maxUsdcPerTransfer: 5,
    maxUsdcPerRun: 10,
    maxUsdcPerDay: undefined,
  },
  mainnet: {
    network: "mainnet",
    chain: "ARC",
    label: "Arc Mainnet",
    chainId: 5042,
    explorerBaseUrl: "https://explorer.arc.io",
    circleNetworkFlag: "",
    auditFile: "agent-gate.mainnet.audit.log",
    maxUsdcPerTransfer: 1,
    maxUsdcPerRun: 2,
    maxUsdcPerDay: 5,
  },
};

export function isPaymentNetwork(value: string): value is PaymentNetwork {
  return (PAYMENT_NETWORKS as readonly string[]).includes(value);
}

/** The rolling window the daily cap looks back over. */
export const DAILY_CAP_WINDOW_MS = 24 * 3_600_000;

/**
 * Caps for one run once the daily cap is applied: the run budget becomes
 * what is left of the day, and no transfer may be larger than that budget.
 * Undefined when the day is used up, so the caller stops before any read.
 */
export function capsForToday(
  caps: { maxUsdcPerTransfer: number; maxUsdcPerRun: number },
  maxUsdcPerDay: number | undefined,
  paidTodayUsdc: number,
): { maxUsdcPerTransfer: number; maxUsdcPerRun: number } | undefined {
  if (maxUsdcPerDay === undefined) return caps;
  const leftMicro = Math.round(maxUsdcPerDay * 1_000_000) - Math.round(paidTodayUsdc * 1_000_000);
  if (leftMicro <= 0) return undefined;
  const left = leftMicro / 1_000_000;
  const maxUsdcPerRun = Math.min(caps.maxUsdcPerRun, left);
  return { maxUsdcPerTransfer: Math.min(caps.maxUsdcPerTransfer, maxUsdcPerRun), maxUsdcPerRun };
}

/** Explorer base URL for a Circle chain identifier; testnet for anything else, as before. */
export function explorerBaseUrl(chain: string | undefined): string {
  return chain === PAYMENT_NETWORK_INFO.mainnet.chain
    ? PAYMENT_NETWORK_INFO.mainnet.explorerBaseUrl
    : PAYMENT_NETWORK_INFO.testnet.explorerBaseUrl;
}
