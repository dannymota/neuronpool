import { LONGEST_ANSWER_TOKENS } from "@neuronpool/shared";
import type { NeuronpoolStore } from "../storage/store";
import type { Bindings, Host, Pool } from "../types";
import { saysOff } from "../env";
import { maxConcurrency } from "../jobs/scoring";

export const DEFAULT_POOL_DAILY_TOKEN_QUOTA = 1_000_000;
export const DEFAULT_POOL_MEMBER_DAILY_TOKENS = 2_000_000;
export const DEFAULT_POOL_MAX_CONCURRENCY = 4;
export const MEMBER_LIMIT_MIN = 1_000;
export const MEMBER_LIMIT_MAX = 1_000_000_000;
export const POOL_USAGE_WINDOW_DAYS = 7;
export const POOL_QUOTA_SOFT_RATIO = 0.8;
export const POOL_BUSY_RETRY_AFTER_SEC = 5;

export const POOL_QUOTA_EXCEEDED = "pool_quota_exceeded";
export const POOL_MEMBER_QUOTA = "pool_member_quota";
export const POOL_BUSY = "pool_busy";
export const POOL_BUSY_HINT = "The pool is answering as many questions as it can. Try again in a few seconds.";

export type PoolQuotaCode = typeof POOL_QUOTA_EXCEEDED | typeof POOL_MEMBER_QUOTA | typeof POOL_BUSY;

export const POOL_QUOTA_SELFHOST_HINT = "Limits start again at midnight UTC. Run your own copy to set your own limits: /docs/self-hosting";

export const POOL_QUOTA_WARNING_HEADER = "X-NeuronPool-Quota-Warning";

export const POOL_IN_FLIGHT_STATUSES = ["queued", "leased", "running"] as const;

export type PoolQuotaLimits = {
  dailyTokenQuota: number;
  memberDailyTokens: number;
  maxConcurrency: number;
};

export type PoolQuotaOk = {
  ok: true;
  warning: boolean;
  poolTokens: number;
  memberTokens: number;
  inFlight: number;
  limits: PoolQuotaLimits;
  resetAt: number;
  retryAfterSec: 0;
};

export type PoolQuotaDenied = {
  ok: false;
  code: PoolQuotaCode;
  warning: boolean;
  poolTokens: number;
  memberTokens: number;
  inFlight: number;
  limits: PoolQuotaLimits;
  resetAt: number;
  retryAfterSec: number;
};

export type PoolQuotaResult = PoolQuotaOk | PoolQuotaDenied;

export function utcDayId(nowMs: number): number {
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

export function utcDayResetUnix(nowMs: number): number {
  return Math.floor(utcDayId(nowMs) / 1000) + 86_400;
}

export function poolQuotaRetryAfterSec(nowMs: number): number {
  return Math.max(1, utcDayResetUnix(nowMs) - Math.floor(nowMs / 1000));
}

function positiveInt(value: number | null | undefined, fallback: number): number {
  const n = value == null ? fallback : Math.floor(Number(value));
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export function poolQuotaLimits(pool: Pick<Pool, "daily_token_quota" | "member_daily_tokens" | "max_concurrency">): PoolQuotaLimits {
  return {
    dailyTokenQuota: positiveInt(pool.daily_token_quota, DEFAULT_POOL_DAILY_TOKEN_QUOTA),
    memberDailyTokens: positiveInt(pool.member_daily_tokens, DEFAULT_POOL_MEMBER_DAILY_TOKENS),
    maxConcurrency: positiveInt(pool.max_concurrency, DEFAULT_POOL_MAX_CONCURRENCY),
  };
}

export const FREE_LIMITS: PoolQuotaLimits = {
  dailyTokenQuota: DEFAULT_POOL_DAILY_TOKEN_QUOTA,
  memberDailyTokens: DEFAULT_POOL_MEMBER_DAILY_TOKENS,
  maxConcurrency: DEFAULT_POOL_MAX_CONCURRENCY,
};

const NO_LIMITS: PoolQuotaLimits = {
  dailyTokenQuota: Number.POSITIVE_INFINITY,
  memberDailyTokens: Number.POSITIVE_INFINITY,
  maxConcurrency: Number.POSITIVE_INFINITY,
};

export type LimitsEnv = Pick<Bindings, "POOL_LIMITS">;

const MOST_AT_ONCE = 256;

type Slots = Pick<Host, "max_concurrency">;

export function poolLimitsOff(env: LimitsEnv): boolean {
  return typeof env.POOL_LIMITS === "string" && env.POOL_LIMITS.trim() !== "" && saysOff(env.POOL_LIMITS);
}

export function memberLimitOf(pool: Pick<Pool, "member_daily_tokens">): number | null {
  const most = pool.member_daily_tokens;
  return most == null || most === DEFAULT_POOL_MEMBER_DAILY_TOKENS ? null : most;
}

export function effectivePoolLimits(env: LimitsEnv, pool: Pick<Pool, "daily_token_quota" | "member_daily_tokens" | "max_concurrency">, computers: Slots[] = []): PoolQuotaLimits {
  const limits = poolQuotaLimits(pool);
  if (poolLimitsOff(env)) return memberLimitOf(pool) === null ? NO_LIMITS : { ...NO_LIMITS, memberDailyTokens: limits.memberDailyTokens };
  const slots = Math.min(MOST_AT_ONCE, computers.reduce((sum, host) => sum + maxConcurrency(host), 0));
  return { ...limits, maxConcurrency: Math.max(limits.maxConcurrency, slots) };
}

export function poolBusy(quota: PoolQuotaOk, now: number): PoolQuotaDenied {
  return { ...quota, ok: false, code: POOL_BUSY, resetAt: Math.floor(now / 1000) + POOL_BUSY_RETRY_AFTER_SEC, retryAfterSec: POOL_BUSY_RETRY_AFTER_SEC };
}

export function poolHasRoom(asking: ReadonlyMap<string, number>, accountId: string, most: number): boolean {
  const inFlight = [...asking.values()].reduce((sum, count) => sum + count, 0);
  const own = asking.get(accountId) ?? 0;
  return inFlight < most || own < Math.max(1, Math.ceil(most / (asking.size + (own > 0 ? 0 : 1))));
}

export function poolQuotaWarning(used: number, limit: number): boolean {
  return limit > 0 && used >= limit * POOL_QUOTA_SOFT_RATIO;
}

export function poolQuotaErrorBody(code: PoolQuotaCode, resetAt: number): {
  error: { message: PoolQuotaCode; type: string; reset_at: number; hint: string };
} {
  return {
    error: {
      message: code,
      type: code === POOL_BUSY ? "rate_limit_exceeded" : "insufficient_quota",
      reset_at: resetAt,
      hint: code === POOL_BUSY ? POOL_BUSY_HINT : POOL_QUOTA_SELFHOST_HINT,
    },
  };
}

export async function enforcePoolQuota(opts: {
  store: NeuronpoolStore;
  pool: Pool;
  accountId: string;
  tokens: number;
  now: number;
  env: LimitsEnv;
  computers?: Slots[];
}): Promise<PoolQuotaResult> {
  const limits = effectivePoolLimits(opts.env, opts.pool, opts.computers);
  const day = utcDayId(opts.now);
  const resetAt = utcDayResetUnix(opts.now);
  const add = Math.max(0, Math.floor(opts.tokens));
  const asking = await opts.store.countPoolInFlightByAsker(opts.pool.id);
  const inFlight = [...asking.values()].reduce((sum, count) => sum + count, 0);

  if (!poolHasRoom(asking, opts.accountId, limits.maxConcurrency)) {
    const poolTokens = await opts.store.getPoolDailyTokens(opts.pool.id, day);
    const memberTokens = await opts.store.getPoolMemberDailyTokens(opts.pool.id, opts.accountId, day);
    return {
      ok: false,
      code: POOL_BUSY,
      warning: poolQuotaWarning(poolTokens, limits.dailyTokenQuota),
      poolTokens,
      memberTokens,
      inFlight,
      limits,
      resetAt: Math.floor(opts.now / 1000) + POOL_BUSY_RETRY_AFTER_SEC,
      retryAfterSec: POOL_BUSY_RETRY_AFTER_SEC,
    };
  }

  const count = (tokens: number) =>
    Promise.all([opts.store.addPoolDailyTokens(opts.pool.id, day, tokens), opts.store.addPoolMemberDailyTokens(opts.pool.id, opts.accountId, day, tokens)]);
  const [poolTokens, memberTokens] = await count(add);
  if (poolTokens > limits.dailyTokenQuota) {
    if (add > 0) await count(-add);
    return {
      ok: false,
      code: POOL_QUOTA_EXCEEDED,
      warning: true,
      poolTokens,
      memberTokens: memberTokens - add,
      inFlight,
      limits,
      resetAt,
      retryAfterSec: poolQuotaRetryAfterSec(opts.now),
    };
  }

  if (memberTokens > limits.memberDailyTokens) {
    if (add > 0) await count(-add);
    return {
      ok: false,
      code: POOL_MEMBER_QUOTA,
      warning: poolQuotaWarning(poolTokens, limits.dailyTokenQuota),
      poolTokens,
      memberTokens,
      inFlight,
      limits,
      resetAt,
      retryAfterSec: poolQuotaRetryAfterSec(opts.now),
    };
  }

  return {
    ok: true,
    warning: poolQuotaWarning(poolTokens, limits.dailyTokenQuota),
    poolTokens,
    memberTokens,
    inFlight,
    limits,
    resetAt,
    retryAfterSec: 0,
  };
}

export function applyPoolQuotaHeaders(
  headers: { set(name: string, value: string): void },
  result: Pick<PoolQuotaResult, "warning">,
): void {
  if (result.warning) headers.set(POOL_QUOTA_WARNING_HEADER, "80");
}

export async function releasePoolQuota(opts: {
  store: NeuronpoolStore;
  pool: Pool;
  accountId: string;
  tokens: number;
  now: number;
}): Promise<void> {
  const add = Math.max(0, Math.floor(opts.tokens));
  if (add === 0) return;
  const day = utcDayId(opts.now);
  await Promise.all([opts.store.addPoolDailyTokens(opts.pool.id, day, -add), opts.store.addPoolMemberDailyTokens(opts.pool.id, opts.accountId, day, -add)]);
}

const countedTokens = (completion: number) => Math.min(LONGEST_ANSWER_TOKENS, Math.max(0, Math.floor(completion)));

export async function recountPoolAnswer(store: NeuronpoolStore, jobId: string, prompt: number, completion: number): Promise<void> {
  const before = await store.recountPoolUsage(jobId, prompt, completion);
  if (!before?.pool_id) return;
  const change = countedTokens(completion) - countedTokens(before.completion_tokens);
  if (change === 0) return;
  const day = utcDayId(before.created_at);
  await Promise.all([store.addPoolDailyTokens(before.pool_id, day, change), store.addPoolMemberDailyTokens(before.pool_id, before.account_id, day, change)]);
}

export async function countPoolAnswer(opts: {
  store: NeuronpoolStore;
  poolId: string;
  accountId: string;
  completionTokens: number;
  now: number;
}): Promise<void> {
  const add = countedTokens(opts.completionTokens);
  if (add === 0) return;
  const day = utcDayId(opts.now);
  await Promise.all([
    opts.store.addPoolDailyTokens(opts.poolId, day, add),
    opts.store.addPoolMemberDailyTokens(opts.poolId, opts.accountId, day, add),
  ]);
}
