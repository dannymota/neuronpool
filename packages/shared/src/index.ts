export const APP_URL = "https://neuronpool.org";
export const ASK_KEY_NAME = "Ask page in a browser";
export const ASK_POOL_HEADER = "X-NeuronPool-Ask-Pool";
export const APP_NAME = "NeuronPool";
export const SERVICE_ID = "neuronpool";

export const PROTOCOL_VERSION = 1;

export const COORDINATOR_ID = SERVICE_ID;

export const HEARTBEAT_INTERVAL_MS = 15_000;
export const OFFLINE_AFTER_MS = 150_000;
export const CHALLENGE_INTERVAL_MS = 300_000;
export const HOST_KEY_ROTATION_GRACE_MS = 24 * 60 * 60 * 1000;
export const LONGEST_CONTEXT = 32_768;
export const LONGEST_ANSWER_TOKENS = LONGEST_CONTEXT;
export const LEASE_MS = 120_000;
export const JOB_WAIT_MS = 180_000;
export const SSE_KEEPALIVE_MS = 10_000;
export const FIRST_TOKEN_DEADLINE_MS = 10_000;
export const QUEUE_DEPTH_CAPACITY_MULTIPLIER = 2;
export const OVERLOAD_RETRY_AFTER_SEC = 10;
export const STALL_WINDOW_MS = 10 * 60 * 1000;
export const STALL_TIMEOUTS_BEFORE_BACKOFF = 2;
export const STALL_BACKOFF_BASE_MS = 30_000;
export const STALL_BACKOFF_MOST_MS = 10 * 60 * 1000;
export const STALL_TOGETHER_MS = 5_000;
export const CLOCK_SLACK_MS = 60_000;

export const CASHOUT_MIN_MICROUSD = 25_000_000;
export const EARNINGS_HOLDBACK_MS = 7 * 24 * 60 * 60 * 1000;
export const USD_MICRO = 1_000_000;
export const MIN_JOB_MICROUSD = 100;
export const INPUT_MICROUSD_PER_TOKEN = 1;
export const OUTPUT_MICROUSD_PER_TOKEN = 2;

export const API_KEY_PREFIX = "sk-neuronpool-";
export const HOST_TOKEN_PREFIX = "ht-neuronpool-";
export const API_KEY_PREFIX_SHAREPOOL = "sk-sharepool-";
export const HOST_TOKEN_PREFIX_SHAREPOOL = "ht-sharepool-";
export const API_KEY_PREFIXES = [API_KEY_PREFIX, API_KEY_PREFIX_SHAREPOOL] as const;
export const HOST_TOKEN_PREFIXES = [HOST_TOKEN_PREFIX, HOST_TOKEN_PREFIX_SHAREPOOL] as const;
export const SESSION_COOKIE = "neuronpool_session";
export const PLATFORM_ACCOUNT_ID = "platform";

export const CREDIT_PACKS = [
  { id: "pack_10", usd: 10, microusd: 10 * USD_MICRO, label: "$10 credits" },
  { id: "pack_25", usd: 25, microusd: 25 * USD_MICRO, label: "$25 credits" },
  { id: "pack_50", usd: 50, microusd: 50 * USD_MICRO, label: "$50 credits" },
] as const;

export type CreditPackId = (typeof CREDIT_PACKS)[number]["id"];
export type HostOs = "linux" | "macos" | "windows";
export type JobStatus = "queued" | "leased" | "running" | "completed" | "failed" | "expired";
export type RunnerId = "llamacpp" | "mlx";
export const PHASE0_RUNNER: RunnerId = "llamacpp";
export const PHASE0_MODEL_ID = "neuronpool-tiny-chat";
export const UNKNOWN_RUNNER_MESSAGE =
  "Unsupported runner. Coordinator accepts llamacpp or mlx. vllm, ollama, image, and stt are agent backends that register as llamacpp.";

export function isRunnerId(value: string): value is RunnerId {
  return value === "llamacpp" || value === "mlx";
}

export const USDC_LEDGER_REASON = "credit_usdc";
export const BUYER_REFUND_REASON = "inference_refund";
export const CREDIT_TAKEN_REASON = "credit_taken_back";
export const PURCHASE_LEDGER_REASONS = ["credit_pack", USDC_LEDGER_REASON, CREDIT_TAKEN_REASON] as const;
export const BUYER_LEDGER_REASONS = [
  "credit_pack",
  "reserve",
  "release",
  "inference",
  BUYER_REFUND_REASON,
  "credit_referral",
  "credit_usdc",
  CREDIT_TAKEN_REASON,
] as const;
export const POOL_SPLIT_LEDGER_REASON = "pool_split";
export const PAYOUT_USDC_REASON = "payout_usdc";
export const PAYOUT_USDC_REVERSE_REASON = "payout_usdc_reverse";
export const HOST_EARN_FORFEIT_REASON = "host_earn_forfeit";
export const HOST_CASHABLE_LEDGER_REASONS = [
  "host_earn",
  "cashout",
  "cashout_reverse",
  POOL_SPLIT_LEDGER_REASON,
  PAYOUT_USDC_REASON,
  PAYOUT_USDC_REVERSE_REASON,
  HOST_EARN_FORFEIT_REASON,
] as const;
export const HOST_EARN_HELD_REASON = "host_earn_held";
export const HOST_EARN_RELEASE_REASON = "host_earn_release";
export const HOST_FORFEIT_REASON = "host_forfeit";
export const HOST_HELD_LEDGER_REASONS = [
  HOST_EARN_HELD_REASON,
  HOST_EARN_RELEASE_REASON,
  HOST_FORFEIT_REASON,
] as const;

export function packById(id: string) {
  return CREDIT_PACKS.find((p) => p.id === id);
}

export function isApiKey(token: string): boolean {
  return API_KEY_PREFIXES.some((prefix) => token.startsWith(prefix));
}

export function isHostToken(token: string): boolean {
  return HOST_TOKEN_PREFIXES.some((prefix) => token.startsWith(prefix));
}

export function publicOrigin(requestUrl: string, fallbackUrl: string = APP_URL): string {
  try {
    const url = new URL(requestUrl);
    if (url.hostname && url.hostname !== "localhost" && url.hostname !== "127.0.0.1") {
      return url.origin;
    }
  } catch {
  }
  return fallbackUrl.replace(/\/$/, "");
}

export function hostOnline(lastHeartbeatAt: number | null | undefined, now: number): boolean {
  if (!lastHeartbeatAt) return false;
  return now - lastHeartbeatAt <= OFFLINE_AFTER_MS && lastHeartbeatAt - now <= CLOCK_SLACK_MS;
}

function clampBps(feeBps: number): number {
  if (!Number.isFinite(feeBps)) return 0;
  return Math.max(0, Math.min(10_000, Math.floor(feeBps)));
}

export function splitPayout(amountMicrousd: number, feeBps = 0, unitMicrousd = 1): { owner: number; platform: number } {
  const cut = Math.floor((amountMicrousd * clampBps(feeBps)) / 10_000);
  const unit = Math.max(1, Math.floor(unitMicrousd));
  const owner = Math.floor((amountMicrousd - cut) / unit) * unit;
  return { owner, platform: amountMicrousd - owner };
}

export function readPayoutFeeBps(env: { PAYOUT_FEE_BPS?: string | null } | null | undefined): number {
  const raw = env?.PAYOUT_FEE_BPS;
  if (raw == null || raw === "") return 0;
  return clampBps(Number(raw));
}

export function percentCopy(bps: number): string {
  return `${Number((clampBps(bps) / 100).toFixed(2))}%`;
}

export function priceJob(promptTokens: number, completionTokens: number): number {
  const gross =
    Math.max(0, promptTokens) * INPUT_MICROUSD_PER_TOKEN +
    Math.max(0, completionTokens) * OUTPUT_MICROUSD_PER_TOKEN;
  return Math.max(MIN_JOB_MICROUSD, gross);
}

export function formatUsd(microusd: number): string {
  const sign = microusd < 0 ? "-" : "";
  const abs = Math.abs(microusd);
  const dollars = Math.floor(abs / USD_MICRO).toString().replace(/\B(?=(\d{3})+$)/g, ",");
  const cents = Math.floor((abs % USD_MICRO) / 10_000)
    .toString()
    .padStart(2, "0");
  return `${sign}$${dollars}.${cents}`;
}

export function modelsMatch(advertised: string[], requested: string): boolean {
  return advertised.includes(requested);
}

export const TRUST_LEVELS = ["none", "software", "edr", "hardware"] as const;
export type TrustLevel = (typeof TRUST_LEVELS)[number];

export function isTrustLevel(value: unknown): value is TrustLevel {
  return typeof value === "string" && (TRUST_LEVELS as readonly string[]).includes(value);
}

export function trustRank(level: TrustLevel): number {
  const rank = (TRUST_LEVELS as readonly string[]).indexOf(level);
  return rank < 0 ? 0 : rank;
}

export function trustMeets(level: TrustLevel, min: TrustLevel): boolean {
  return trustRank(level) >= trustRank(min);
}

export const EDR_PROVIDERS = ["falcon", "defender", "sentinelone"] as const;
export type EdrProvider = (typeof EDR_PROVIDERS)[number];

export function isEdrProvider(value: unknown): value is EdrProvider {
  return typeof value === "string" && (EDR_PROVIDERS as readonly string[]).includes(value);
}

export * from "./models";
export * from "./training";
export * from "./examples";
export * from "./link";
export * from "./embeddings";
export * from "./protocol";
