import { describe, expect, it } from "vitest";
import { creditAccount, effectiveMaxTokens } from "../billing/metering";
import {
  DEFAULT_POOL_DAILY_TOKEN_QUOTA,
  DEFAULT_POOL_MAX_CONCURRENCY,
  DEFAULT_POOL_MEMBER_DAILY_TOKENS,
  POOL_BUSY,
  POOL_BUSY_HINT,
  POOL_BUSY_RETRY_AFTER_SEC,
  POOL_MEMBER_QUOTA,
  POOL_QUOTA_EXCEEDED,
  POOL_QUOTA_SELFHOST_HINT,
  POOL_QUOTA_SOFT_RATIO,
  POOL_QUOTA_WARNING_HEADER,
  applyPoolQuotaHeaders,
  enforcePoolQuota,
  releasePoolQuota,
  poolQuotaErrorBody,
  poolQuotaLimits,
  poolQuotaRetryAfterSec,
  poolQuotaWarning,
  utcDayId,
  utcDayResetUnix,
} from "./pool-quota";
import { estimatePromptTokens } from "../rate-limit";
import { json, makeApp, signup } from "../test-helpers";

describe("pool quota helpers", () => {
  it("buckets UTC midnight and reports the next-day reset", () => {
    const noon = Date.UTC(2026, 8, 3, 12, 0, 0);
    expect(utcDayId(noon)).toBe(Date.UTC(2026, 8, 3));
    expect(utcDayResetUnix(noon)).toBe(Date.UTC(2026, 8, 4) / 1000);
    expect(poolQuotaRetryAfterSec(noon)).toBe(12 * 60 * 60);
    const almost = Date.UTC(2026, 8, 3, 23, 59, 59);
    expect(utcDayId(almost)).toBe(Date.UTC(2026, 8, 3));
    expect(utcDayId(Date.UTC(2026, 8, 4, 0, 0, 0))).toBe(Date.UTC(2026, 8, 4));
  });

  it("defaults pool quota columns and flags the 80% soft warning", () => {
    expect(poolQuotaLimits({})).toEqual({
      dailyTokenQuota: DEFAULT_POOL_DAILY_TOKEN_QUOTA,
      memberDailyTokens: DEFAULT_POOL_MEMBER_DAILY_TOKENS,
      maxConcurrency: DEFAULT_POOL_MAX_CONCURRENCY,
    });
    expect(poolQuotaLimits({ daily_token_quota: 10, member_daily_tokens: 20, max_concurrency: 2 })).toEqual({
      dailyTokenQuota: 10,
      memberDailyTokens: 20,
      maxConcurrency: 2,
    });
    expect(poolQuotaWarning(799_999, 1_000_000)).toBe(false);
    expect(poolQuotaWarning(800_000, 1_000_000)).toBe(true);
    expect(poolQuotaWarning(1_000_000, 1_000_000)).toBe(true);
    expect(POOL_QUOTA_SOFT_RATIO).toBe(0.8);
  });

  it("points heavy-pool errors at the self-hosted coordinator without prompt text", () => {
    const body = poolQuotaErrorBody(POOL_QUOTA_EXCEEDED, 1_778_000_000);
    expect(body.error.message).toBe(POOL_QUOTA_EXCEEDED);
    expect(body.error.reset_at).toBe(1_778_000_000);
    expect(body.error.hint).toBe(POOL_QUOTA_SELFHOST_HINT);
    expect(body.error.hint.toLowerCase()).toContain("self-host");
    expect(JSON.stringify(body)).not.toMatch(/prompt|response content|messages/i);
    const warned = new Headers();
    applyPoolQuotaHeaders(warned, { warning: true });
    expect(warned.get(POOL_QUOTA_WARNING_HEADER)).toBe("80");
    const quiet = new Headers();
    applyPoolQuotaHeaders(quiet, { warning: false });
    expect(quiet.get(POOL_QUOTA_WARNING_HEADER)).toBeNull();
  });
});

describe("enforcePoolQuota", () => {
  async function seededPool(opts: {
    daily_token_quota?: number;
    member_daily_tokens?: number;
    max_concurrency?: number;
  } = {}) {
    const { store } = makeApp();
    const owner = await store.createAccount("quota-owner@example.com", "hash", 1_000);
    const pool = await store.createPool({
      id: "pool_q",
      owner_account_id: owner.id,
      name: "Quota",
      routing_mode: "pool",
      allow_public_spend: 0,
      created_at: 1_000,
      updated_at: 1_000,
      ...opts,
    });
    return { store, owner, pool };
  }

  it("allows traffic under the cap and warns at 80%", async () => {
    const { store, owner, pool } = await seededPool({ daily_token_quota: 1_000 });
    const under = await enforcePoolQuota({ env: {}, store, pool, accountId: owner.id, tokens: 799, now: Date.UTC(2026, 8, 3) });
    expect(under).toMatchObject({ ok: true, warning: false, poolTokens: 799 });
    const warn = await enforcePoolQuota({ env: {}, store, pool, accountId: owner.id, tokens: 1, now: Date.UTC(2026, 8, 3) });
    expect(warn).toMatchObject({ ok: true, warning: true, poolTokens: 800 });
  });

  it("returns pool_quota_exceeded after the cap and resets at the next UTC day", async () => {
    const now = Date.UTC(2026, 8, 3, 12);
    const { store, owner, pool } = await seededPool({ daily_token_quota: 100 });
    const denied = await enforcePoolQuota({ env: {}, store, pool, accountId: owner.id, tokens: 101, now });
    expect(denied).toMatchObject({ ok: false, code: POOL_QUOTA_EXCEEDED, poolTokens: 101 });
    if (denied.ok) throw new Error("expected deny");
    expect(denied.resetAt).toBe(utcDayResetUnix(now));
    expect(denied.retryAfterSec).toBe(poolQuotaRetryAfterSec(now));
    expect(poolQuotaErrorBody(denied.code, denied.resetAt).error.hint).toContain("self-host");
    expect(await store.getPoolDailyTokens(pool.id, utcDayId(now))).toBe(0);
    expect(await store.getPoolMemberDailyTokens(pool.id, owner.id, utcDayId(now))).toBe(0);

    const nextDay = await enforcePoolQuota({
      env: {},
      store,
      pool,
      accountId: owner.id,
      tokens: 10,
      now: Date.UTC(2026, 8, 4, 0, 0, 1),
    });
    expect(nextDay).toMatchObject({ ok: true, poolTokens: 10 });
  });

  it("returns pool_member_quota when a member exceeds their daily tokens", async () => {
    const { store, owner, pool } = await seededPool({ daily_token_quota: 1_000_000, member_daily_tokens: 50 });
    const denied = await enforcePoolQuota({ env: {}, store, pool, accountId: owner.id, tokens: 51, now: Date.UTC(2026, 8, 3) });
    expect(denied).toMatchObject({ ok: false, code: POOL_MEMBER_QUOTA, memberTokens: 51 });
    expect(await store.getPoolDailyTokens(pool.id, utcDayId(Date.UTC(2026, 8, 3)))).toBe(0);
    expect(await store.getPoolMemberDailyTokens(pool.id, owner.id, utcDayId(Date.UTC(2026, 8, 3)))).toBe(0);
  });

  it("releases a successful reservation without going below zero", async () => {
    const now = Date.UTC(2026, 8, 3);
    const { store, owner, pool } = await seededPool({ daily_token_quota: 1_000 });
    const reserved = await enforcePoolQuota({ env: {}, store, pool, accountId: owner.id, tokens: 40, now });
    expect(reserved).toMatchObject({ ok: true, poolTokens: 40, memberTokens: 40 });
    await releasePoolQuota({ store, pool, accountId: owner.id, tokens: 40, now });
    expect(await store.getPoolDailyTokens(pool.id, utcDayId(now))).toBe(0);
    expect(await store.getPoolMemberDailyTokens(pool.id, owner.id, utcDayId(now))).toBe(0);
    await releasePoolQuota({ store, pool, accountId: owner.id, tokens: 40, now });
    expect(await store.getPoolDailyTokens(pool.id, utcDayId(now))).toBe(0);
  });

  it("returns pool_busy at the concurrency cap without consuming tokens", async () => {
    const { store, owner, pool } = await seededPool({ max_concurrency: 1 });
    await store.createJob({
      id: "job_live",
      buyer_account_id: owner.id,
      host_id: null,
      status: "queued",
      model: "neuronpool-tiny-chat",
      stream: 0,
      request_json: "{}",
      result_json: null,
      error: null,
      prompt_tokens: null,
      completion_tokens: null,
      gross_microusd: null,
      lease_expires_at: null,
      created_at: 1_000,
      updated_at: 1_000,
      completed_at: null,
      pool_id: pool.id,
      billable: 0,
    });
    const denied = await enforcePoolQuota({ env: {}, store, pool, accountId: owner.id, tokens: 20, now: Date.UTC(2026, 8, 3) });
    expect(denied).toMatchObject({ ok: false, code: POOL_BUSY, inFlight: 1, retryAfterSec: POOL_BUSY_RETRY_AFTER_SEC });
    expect(await store.getPoolDailyTokens(pool.id, utcDayId(Date.UTC(2026, 8, 3)))).toBe(0);
  });

  it("stores numeric counters only (no prompt/response text)", async () => {
    const { store, owner, pool } = await seededPool();
    const day = utcDayId(Date.UTC(2026, 8, 3));
    await store.addPoolDailyTokens(pool.id, day, 12);
    await store.addPoolMemberDailyTokens(pool.id, owner.id, day, 7);
    expect(await store.getPoolDailyTokens(pool.id, day)).toBe(12);
    expect(await store.getPoolMemberDailyTokens(pool.id, owner.id, day)).toBe(7);
    expect(JSON.stringify(await store.getPoolDailyTokens(pool.id, day))).not.toMatch(/hi|prompt|hello/);
  });
});

describe("gateway pool fair-use", () => {
  const cookieHeaders = (cookie: string) => ({ Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" });

  async function makePool(
    app: ReturnType<typeof makeApp>["app"],
    env: ReturnType<typeof makeApp>["env"],
    cookie: string,
    body: Record<string, unknown> = { name: "Squad" },
  ) {
    const res = await app.request("/v1/pools", { method: "POST", headers: cookieHeaders(cookie), body: JSON.stringify(body) }, env);
    return (await json<{ pool: { id: string } }>(res)).pool;
  }

  async function poolKey(
    app: ReturnType<typeof makeApp>["app"],
    env: ReturnType<typeof makeApp>["env"],
    cookie: string,
    poolId: string,
  ) {
    const res = await app.request("/v1/api-keys", { method: "POST", headers: cookieHeaders(cookie), body: JSON.stringify({ pool_id: poolId }) }, env);
    return (await json<{ key: string }>(res)).key;
  }

  async function drainLease(
    app: ReturnType<typeof makeApp>["app"],
    env: ReturnType<typeof makeApp>["env"],
    auth: Record<string, string>,
    hostId: string,
  ) {
    for (let i = 0; i < 40; i++) {
      const leased = await json<{ job: { id: string } | null }>(
        await app.request("/v1/host/lease", { method: "POST", headers: auth, body: JSON.stringify({ host_id: hostId }) }, env),
      );
      if (leased.job?.id) return leased.job.id;
      await new Promise((r) => setTimeout(r, 25));
    }
    return "";
  }

  async function attachHost(
    app: ReturnType<typeof makeApp>["app"],
    env: ReturnType<typeof makeApp>["env"],
    cookie: string,
    poolId: string,
  ) {
    const token = (await json<{ token: string }>(await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env))).token;
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const reg = await app.request(
      "/v1/host/register",
      { method: "POST", headers: auth, body: JSON.stringify({ sell_idle: true, os: "linux", hostname: "box", runner: "llamacpp", models: ["neuronpool-tiny-chat"], pool_id: poolId }) },
      env,
    );
    const host = (await json<{ host: { id: string } }>(reg)).host;
    return { token, auth, host };
  }

  const chatBody = { model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "hi" }], max_tokens: 100 };

  function estimatedTokens(): number {
    return estimatePromptTokens(chatBody);
  }

  it("returns 429 pool_quota_exceeded with reset_at after the pool cap", async () => {
    const { app, env, store } = makeApp();
    const { cookie } = await signup(app, env, "cap@example.com");
    const pool = await makePool(app, env, cookie);
    await attachHost(app, env, cookie, pool.id);
    const apiKey = await poolKey(app, env, cookie, pool.id);
    await store.updatePool(pool.id, { daily_token_quota: estimatedTokens() - 1 }, Date.now());

    const res = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "X-NeuronPool-Route": "pool" },
        body: JSON.stringify(chatBody),
      },
      env,
    );
    expect(res.status).toBe(429);
    expect(res.headers.get("Retry-After")).toBeTruthy();
    const payload = await json<{ error: { code: string; reset_at: number; hint: string } }>(res);
    expect(payload.error.code).toBe(POOL_QUOTA_EXCEEDED);
    expect(payload.error.reset_at).toBeGreaterThan(Math.floor(Date.now() / 1000));
    expect(payload.error.hint.toLowerCase()).toContain("self-host");
    expect(JSON.stringify(payload)).not.toMatch(/"hi"|prompt text|response content/i);
  });

  it("sets X-NeuronPool-Quota-Warning at 80% on an allowed pool job", async () => {
    const { app, env, store } = makeApp();
    const { cookie } = await signup(app, env, "warn@example.com");
    const pool = await makePool(app, env, cookie);
    const { auth, host } = await attachHost(app, env, cookie, pool.id);
    const apiKey = await poolKey(app, env, cookie, pool.id);
    await store.updatePool(pool.id, { daily_token_quota: estimatedTokens() }, Date.now());

    const pending = app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "X-NeuronPool-Route": "pool" },
        body: JSON.stringify(chatBody),
      },
      env,
    );
    const jobId = await drainLease(app, env, auth, host.id);
    expect(jobId).toBeTruthy();
    await app.request(
      `/v1/host/jobs/${jobId}/complete`,
      { method: "POST", headers: auth, body: JSON.stringify({ result: { id: jobId, choices: [{ message: { role: "assistant", content: "ok" } }] }, usage: { prompt_tokens: 1, completion_tokens: 1 } }) },
      env,
    );
    const res = await pending;
    expect(res.status).toBe(200);
    expect(res.headers.get(POOL_QUOTA_WARNING_HEADER)).toBe("80");
  });

  it("returns 429 pool_busy when the pool concurrency cap is full", async () => {
    const { app, env, store } = makeApp();
    const { cookie } = await signup(app, env, "busy@example.com");
    const pool = await makePool(app, env, cookie);
    const { auth, host } = await attachHost(app, env, cookie, pool.id);
    const apiKey = await poolKey(app, env, cookie, pool.id);
    await store.updatePool(pool.id, { max_concurrency: 1 }, Date.now());

    const pending = app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "X-NeuronPool-Route": "pool" },
        body: JSON.stringify(chatBody),
      },
      env,
    );
    const jobId = await drainLease(app, env, auth, host.id);
    expect(jobId).toBeTruthy();

    const busy = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "X-NeuronPool-Route": "pool" },
        body: JSON.stringify(chatBody),
      },
      env,
    );
    expect(busy.status).toBe(429);
    expect(await json(busy)).toMatchObject({ error: { code: POOL_BUSY, hint: POOL_BUSY_HINT } });
    expect(busy.headers.get("Retry-After")).toBe(String(POOL_BUSY_RETRY_AFTER_SEC));

    await app.request(
      `/v1/host/jobs/${jobId}/complete`,
      { method: "POST", headers: auth, body: JSON.stringify({ result: { id: jobId, choices: [{ message: { role: "assistant", content: "ok" } }] }, usage: { prompt_tokens: 1, completion_tokens: 1 } }) },
      env,
    );
    expect((await pending).status).toBe(200);
  });

  it("returns 429 pool_member_quota when the member daily cap is exceeded", async () => {
    const { app, env, store } = makeApp();
    const { cookie } = await signup(app, env, "membercap@example.com");
    const pool = await makePool(app, env, cookie);
    await attachHost(app, env, cookie, pool.id);
    const apiKey = await poolKey(app, env, cookie, pool.id);
    await store.updatePool(
      pool.id,
      { daily_token_quota: 1_000_000, member_daily_tokens: estimatedTokens() - 1 },
      Date.now(),
    );

    const res = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "X-NeuronPool-Route": "pool" },
        body: JSON.stringify(chatBody),
      },
      env,
    );
    expect(res.status).toBe(429);
    expect(await json(res)).toMatchObject({ error: { code: POOL_MEMBER_QUOTA } });
  });

  it("does not apply pool quotas to billed public traffic", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "public@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-public-quota", Date.now());
    const pool = await makePool(app, env, cookie);
    await store.updatePool(pool.id, { daily_token_quota: 1 }, Date.now());
    const token = (await json<{ token: string }>(await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${(await signup(app, env, "computers@example.com")).cookie}` } }, env))).token;
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const reg = await app.request(
      "/v1/host/register",
      { method: "POST", headers: auth, body: JSON.stringify({ sell_idle: true, os: "linux", hostname: "box", runner: "llamacpp", models: ["neuronpool-tiny-chat"] }) },
      env,
    );
    const host = (await json<{ host: { id: string } }>(reg)).host;
    const apiKey = (await json<{ key: string }>(await app.request("/v1/api-keys", { method: "POST", headers: cookieHeaders(cookie), body: "{}" }, env))).key;

    const pending = app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "X-NeuronPool-Route": "public" },
        body: JSON.stringify(chatBody),
      },
      env,
    );
    const jobId = await drainLease(app, env, auth, host.id);
    expect(jobId).toBeTruthy();
    await app.request(
      `/v1/host/jobs/${jobId}/complete`,
      { method: "POST", headers: auth, body: JSON.stringify({ result: { id: jobId, choices: [{ message: { role: "assistant", content: "ok" } }] }, usage: { prompt_tokens: 1, completion_tokens: 1 } }) },
      env,
    );
    expect((await pending).status).toBe(200);
  });

  it("releases pool quota when chat job creation fails after admission", async () => {
    const { app, env, store } = makeApp();
    const now = Date.now();
    const { cookie, body } = await signup(app, env, "chat-quota-release@example.com");
    const pool = await makePool(app, env, cookie, { name: "Release" });
    const { host } = await attachHost(app, env, cookie, pool.id);
    store.hostRoutingLoad = async () => [{ host_id: host.id, in_flight: 1_000, last_assigned_at: null }];
    const apiKey = await poolKey(app, env, cookie, pool.id);

    const res = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "X-NeuronPool-Route": "pool" },
        body: JSON.stringify(chatBody),
      },
      env,
    );
    expect(res.status).toBe(429);
    expect(await json(res)).toMatchObject({ error: { message: "Every computer is busy. Try again in 10 seconds.", type: "server_error", code: "overloaded" } });
    expect(await store.getPoolDailyTokens(pool.id, utcDayId(now))).toBe(0);
    expect(await store.listJobsForAccount(body.account.id, 0, 10)).toEqual([]);
  });
});
