import { log } from "./log";
import type { ApiKey } from "./types";

export type RateLimitBinding = {
  limit(options: { key: string }): Promise<{ success: boolean }>;
};

export type RateLimitResult = {
  allowed: boolean;
  retryAfterSec: number;
};

export const RATE_LIMIT_WINDOW_SEC = {
  RL_SIGNUP: 60,
  RL_CHECKOUT: 60,
  RL_API: 60,
  RL_LEASE: 60,
  RL_JOIN: 60,
  RL_LOGIN: 60,
  RL_DEVICE: 60,
} as const;

export type RateLimitName = keyof typeof RATE_LIMIT_WINDOW_SEC;

export type RateLimitBindings = Partial<Record<RateLimitName, RateLimitBinding>>;

export async function rateLimit(
  binding: RateLimitBinding | undefined,
  key: string,
  windowSec = 60,
  now = Date.now(),
): Promise<RateLimitResult> {
  if (!binding) return { allowed: true, retryAfterSec: 0 };
  const { success } = await binding.limit({ key });
  return success ? { allowed: true, retryAfterSec: 0 } : { allowed: false, retryAfterSec: Math.max(1, quotaWindowResetUnix(now, windowSec) - Math.floor(now / 1000)) };
}

export function resolveRateLimit(
  deps: { rateLimits?: RateLimitBindings },
  env: RateLimitBindings,
  name: RateLimitName,
): { binding: RateLimitBinding | undefined; windowSec: number } {
  return {
    binding: deps.rateLimits?.[name] ?? env[name],
    windowSec: RATE_LIMIT_WINDOW_SEC[name],
  };
}

export function fakeRateLimit(limit: number): RateLimitBinding {
  const counts = new Map<string, number>();
  return {
    async limit({ key }: { key: string }) {
      const next = (counts.get(key) ?? 0) + 1;
      counts.set(key, next);
      return { success: next <= limit };
    },
  };
}

export const DEFAULT_API_KEY_RPM = 600;
export const DEFAULT_API_KEY_TPM = 0;
export const MOST_API_KEY_RPM = 6_000;
export const MOST_API_KEY_TPM = 100_000_000;
export const API_KEY_RATE_WINDOW_SEC = RATE_LIMIT_WINDOW_SEC.RL_API;

export const BUYER_RATE_LIMIT_HEADERS = {
  limitRequests: "x-ratelimit-limit-requests",
  remainingRequests: "x-ratelimit-remaining-requests",
  resetRequests: "x-ratelimit-reset-requests",
  limitTokens: "x-ratelimit-limit-tokens",
  remainingTokens: "x-ratelimit-remaining-tokens",
  resetTokens: "x-ratelimit-reset-tokens",
} as const;

export function isUnlimitedLimit(limit: number | null | undefined): boolean {
  return limit == null || limit === 0;
}

export type QuotaCounter = {
  add(bucket: string, n: number, windowId: string): Promise<number>;
};

export type BuyerRateLimit = {
  allowed: boolean;
  retryAfterSec: number;
  limitRequests: number | null;
  remainingRequests: number | null;
  resetRequests: number;
  limitTokens: number | null;
  remainingTokens: number | null;
  resetTokens: number;
};

const MOST_COUNTED = 10_000;

export type WindowCount = { windowId: string; n: number };

export function countInWindow(held: WindowCount | null | undefined, n: number, windowId: string): WindowCount {
  return held && Number(held.windowId) >= Number(windowId) ? { windowId: held.windowId, n: held.n + n } : { windowId, n };
}

export function memoryQuotaCounter(): QuotaCounter {
  const counts = new Map<string, WindowCount>();
  return {
    async add(bucket, n, windowId) {
      const next = countInWindow(counts.get(bucket), n, windowId);
      if (!counts.has(bucket) && counts.size >= MOST_COUNTED) for (const [name, held] of counts) if (Number(held.windowId) < Number(windowId)) counts.delete(name);
      counts.set(bucket, next);
      return next.n;
    },
  };
}

const counterHere = memoryQuotaCounter();

export function sharedQuotaCounter(objects: Pick<DurableObjectNamespace, "idFromName" | "get"> | undefined): QuotaCounter {
  if (!objects) return counterHere;
  return {
    async add(bucket, n, windowId) {
      try {
        const res = await objects.get(objects.idFromName(`limit:${bucket}`)).fetch(`https://limit/count?n=${n}&window=${windowId}`, { method: "POST" });
        const counted = ((await res.json()) as { n?: unknown }).n;
        if (res.ok && typeof counted === "number") return counted;
        throw new Error(`count ${res.status}`);
      } catch (error) {
        log("error", "limit.count_failed", { error: String(error) });
        return counterHere.add(bucket, n, windowId);
      }
    },
  };
}

export function quotaCounterFor(key: Pick<ApiKey, "rpm" | "tpm">, objects: Parameters<typeof sharedQuotaCounter>[0]): QuotaCounter {
  const usual = (isUnlimitedLimit(key.rpm) || key.rpm === DEFAULT_API_KEY_RPM) && isUnlimitedLimit(key.tpm);
  return usual ? counterHere : sharedQuotaCounter(objects);
}

export async function questionRateLimit(deps: { rateLimits?: RateLimitBindings }, env: RateLimitBindings, key: Pick<ApiKey, "id" | "rpm">): Promise<RateLimitResult> {
  if ((key.rpm ?? 0) > DEFAULT_API_KEY_RPM) return { allowed: true, retryAfterSec: 0 };
  const { binding, windowSec } = resolveRateLimit(deps, env, "RL_API");
  return rateLimit(binding, key.id, windowSec);
}

export function quotaWindowId(nowMs: number, windowSec = API_KEY_RATE_WINDOW_SEC): string {
  return String(Math.floor(nowMs / 1000 / windowSec));
}

export function quotaWindowResetUnix(nowMs: number, windowSec: number = API_KEY_RATE_WINDOW_SEC): number {
  return (Math.floor(nowMs / 1000 / windowSec) + 1) * windowSec;
}

const PICTURE_TOKENS = 1_500;

export function estimatePromptTokens(body: { messages?: unknown }): number {
  let pictures = 0;
  const words = JSON.stringify(body.messages ?? [], (_, value: unknown) => {
    if (typeof value !== "string" || !value.startsWith("data:")) return value;
    pictures += 1;
    return "";
  });
  return Math.max(1, Math.ceil(words.length / 4)) + pictures * PICTURE_TOKENS;
}

export function estimateChatTokens(body: { messages?: unknown; max_tokens?: number }, maxTokens: number): number {
  return estimatePromptTokens(body) + Math.max(1, maxTokens);
}

export async function consumeBuyerQuota(opts: {
  counter: QuotaCounter;
  keyId: string;
  rpm: number | null | undefined;
  tpm: number | null | undefined;
  tokens: number;
  now: number;
}): Promise<BuyerRateLimit> {
  const window = quotaWindowId(opts.now);
  const reset = quotaWindowResetUnix(opts.now);
  const rpmLimit = isUnlimitedLimit(opts.rpm) ? null : opts.rpm!;
  const tpmLimit = isUnlimitedLimit(opts.tpm) ? null : opts.tpm!;

  const tokens = Math.max(0, opts.tokens);
  const [usedReq, triedTok] = await Promise.all([
    rpmLimit == null ? 0 : opts.counter.add(`${opts.keyId}:req`, 1, window),
    tpmLimit == null ? 0 : opts.counter.add(`${opts.keyId}:tok`, tokens, window),
  ]);

  const allowed = (rpmLimit == null || usedReq <= rpmLimit) && (tpmLimit == null || triedTok <= tpmLimit);
  if (!allowed && tpmLimit != null) await opts.counter.add(`${opts.keyId}:tok`, -tokens, window);
  const usedTok = allowed ? triedTok : triedTok - tokens;
  const remainingRequests = rpmLimit == null ? null : Math.max(0, rpmLimit - usedReq);
  const remainingTokens = tpmLimit == null ? null : Math.max(0, tpmLimit - usedTok);
  const retryAfterSec = allowed ? 0 : Math.max(1, reset - Math.floor(opts.now / 1000));
  return {
    allowed,
    retryAfterSec,
    limitRequests: rpmLimit,
    remainingRequests,
    resetRequests: reset - Math.floor(opts.now / 1000),
    limitTokens: tpmLimit,
    remainingTokens,
    resetTokens: reset - Math.floor(opts.now / 1000),
  };
}

export function deniedBuyerRateLimit(opts: {
  rpm: number | null | undefined;
  tpm: number | null | undefined;
  now: number;
  retryAfterSec: number;
}): BuyerRateLimit {
  const reset = quotaWindowResetUnix(opts.now);
  const rpmLimit = isUnlimitedLimit(opts.rpm) ? DEFAULT_API_KEY_RPM : opts.rpm!;
  const tpmLimit = isUnlimitedLimit(opts.tpm) ? null : opts.tpm!;
  return {
    allowed: false,
    retryAfterSec: opts.retryAfterSec,
    limitRequests: rpmLimit,
    remainingRequests: 0,
    resetRequests: reset - Math.floor(opts.now / 1000),
    limitTokens: tpmLimit,
    remainingTokens: tpmLimit == null ? null : 0,
    resetTokens: reset - Math.floor(opts.now / 1000),
  };
}

const inSeconds = (seconds: number): string => `${Math.max(0, seconds)}s`;

export function applyBuyerRateLimitHeaders(headers: { set(name: string, value: string): void }, snap: BuyerRateLimit): void {
  if (snap.limitRequests != null && snap.remainingRequests != null) {
    headers.set(BUYER_RATE_LIMIT_HEADERS.limitRequests, String(snap.limitRequests));
    headers.set(BUYER_RATE_LIMIT_HEADERS.remainingRequests, String(snap.remainingRequests));
    headers.set(BUYER_RATE_LIMIT_HEADERS.resetRequests, inSeconds(snap.resetRequests));
  }
  if (snap.limitTokens != null && snap.remainingTokens != null) {
    headers.set(BUYER_RATE_LIMIT_HEADERS.limitTokens, String(snap.limitTokens));
    headers.set(BUYER_RATE_LIMIT_HEADERS.remainingTokens, String(snap.remainingTokens));
    headers.set(BUYER_RATE_LIMIT_HEADERS.resetTokens, inSeconds(snap.resetTokens));
  }
}

export function setBuyerRateLimitHeaders(c: { header: (k: string, v: string) => void }, snap: BuyerRateLimit): void {
  applyBuyerRateLimitHeaders({ set: (name, value) => c.header(name, value) }, snap);
}
