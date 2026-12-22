import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createApp } from "./app";
import { MemoryJobHub } from "./jobs/job-hub";
import { MemoryNeuronpoolStore } from "./storage/memory-store";
import { json, signup, testEnv } from "./test-helpers";
import {
  fakeRateLimit,
  rateLimit,
  RATE_LIMIT_WINDOW_SEC,
  resolveRateLimit,
  consumeBuyerQuota,
  quotaWindowResetUnix,
  memoryQuotaCounter,
  estimateChatTokens,
  BUYER_RATE_LIMIT_HEADERS,
  DEFAULT_API_KEY_RPM,
  DEFAULT_API_KEY_TPM,
  type RateLimitBinding,
  type RateLimitBindings,
} from "./rate-limit";

function limitedApp(rateLimits: RateLimitBindings) {
  const store = new MemoryNeuronpoolStore();
  const app = createApp({ store, jobs: new MemoryJobHub(), rateLimits });
  return { app, store, env: testEnv({ STRIPE_WEBHOOK_SECRET: "whsec_test" }) };
}

describe("rate-limit (native binding)", () => {
  it("allows the first 5 and denies the 6th within the window", async () => {
    const binding = fakeRateLimit(5);
    const outcomes: boolean[] = [];
    for (let i = 0; i < 6; i++) {
      outcomes.push((await rateLimit(binding, "203.0.113.9", 60)).allowed);
    }
    expect(outcomes).toEqual([true, true, true, true, true, false]);
  });

  it("says how long until the window ends when denied, and 0 when allowed", async () => {
    for (let second = 0; second < 60; second += 1) {
      const now = 1_800_000_000_000 + second * 1_000 + 400;
      const binding = fakeRateLimit(1);
      expect(await rateLimit(binding, "k", 60, now)).toEqual({ allowed: true, retryAfterSec: 0 });
      const refused = await rateLimit(binding, "k", 60, now);
      expect(refused).toEqual({ allowed: false, retryAfterSec: 60 - second });
      expect(quotaWindowResetUnix(now)).toBe(Math.floor(now / 1_000) + refused.retryAfterSec);
    }
  });

  it("tracks limits per key independently", async () => {
    const binding = fakeRateLimit(1);
    expect((await rateLimit(binding, "a", 60)).allowed).toBe(true);
    expect((await rateLimit(binding, "b", 60)).allowed).toBe(true);
    expect((await rateLimit(binding, "a", 60)).allowed).toBe(false);
    expect((await rateLimit(binding, "b", 60)).allowed).toBe(false);
  });

  it("treats a missing binding as always-allowed (unit tests without the native binding)", async () => {
    const result = await rateLimit(undefined, "anything", 60);
    expect(result).toEqual({ allowed: true, retryAfterSec: 0 });
  });

  it("names the same window as the binding it stands for", () => {
    const config = readFileSync(new URL("../../../wrangler.jsonc", import.meta.url), "utf8");
    const periods = [...config.matchAll(/"name":\s*"(RL_[A-Z]+)"[^}]*?"period":\s*(\d+)/g)].map(([, name, period]) => [name, Number(period)]);
    expect(Object.fromEntries(periods)).toEqual(RATE_LIMIT_WINDOW_SEC);
  });

  describe("resolveRateLimit", () => {
    it("prefers an injected deps binding over env and returns the window", () => {
      const injected: RateLimitBinding = fakeRateLimit(5);
      const envBinding: RateLimitBinding = fakeRateLimit(5);
      const resolved = resolveRateLimit({ rateLimits: { RL_SIGNUP: injected } }, { RL_SIGNUP: envBinding }, "RL_SIGNUP");
      expect(resolved.binding).toBe(injected);
      expect(resolved.windowSec).toBe(60);
    });

    it("falls back to the env binding when deps has none", () => {
      const envBinding: RateLimitBinding = fakeRateLimit(5);
      const resolved = resolveRateLimit({}, { RL_CHECKOUT: envBinding }, "RL_CHECKOUT");
      expect(resolved.binding).toBe(envBinding);
      expect(resolved.windowSec).toBe(60);
    });

    it("yields an undefined binding when neither deps nor env provides one", () => {
      const resolved = resolveRateLimit({}, {}, "RL_API");
      expect(resolved.binding).toBeUndefined();
      expect(resolved.windowSec).toBe(60);
    });
  });
});

describe("rate-limit wiring", () => {
  it("returns an OpenAI-shaped 429 when an api key exceeds its request rate", async () => {
    const { app, env } = limitedApp({ RL_API: fakeRateLimit(0) });
    const { cookie } = await signup(app, env, "rpm@example.com");
    const keyRes = await app.request(
      "/v1/api-keys",
      { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: "{}" },
      env,
    );
    const apiKey = (await json<{ key: string }>(keyRes)).key;

    const res = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    expect(res.status).toBe(429);
    expect(await json(res)).toMatchObject({ error: { code: "rate_limit_exceeded", type: "rate_limit_exceeded" } });
    expect(Number(res.headers.get("Retry-After"))).toSatisfy((wait: number) => wait >= 1 && wait <= 60);
  });

  it("returns 429 + Retry-After when a host exceeds its lease rate", async () => {
    const { app, env } = limitedApp({ RL_LEASE: fakeRateLimit(0) });
    const { cookie } = await signup(app, env, "lease@example.com");
    const tokRes = await app.request(
      "/v1/host-tokens",
      { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } },
      env,
    );
    const token = (await json<{ token: string }>(tokRes)).token;
    const reg = await app.request(
      "/v1/host/register",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ os: "linux", hostname: "box", runner: "llamacpp", models: ["neuronpool-tiny-chat"] }),
      },
      env,
    );
    const host = (await json<{ host: { id: string } }>(reg)).host;

    const res = await app.request(
      "/v1/host/lease",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ host_id: host.id }),
      },
      env,
    );
    expect(res.status).toBe(429);
    expect(await json(res)).toMatchObject({ error: "rate_limited" });
    expect(Number(res.headers.get("Retry-After"))).toSatisfy((wait: number) => wait >= 1 && wait <= 60);
  });
});

describe("buyer rpm/tpm quota", () => {
  it("allows up to rpm then denies with remaining 0", async () => {
    const counter = memoryQuotaCounter();
    const now = 60_000;
    const first = await consumeBuyerQuota({ counter, keyId: "k", rpm: 2, tpm: 0, tokens: 1, now });
    const second = await consumeBuyerQuota({ counter, keyId: "k", rpm: 2, tpm: 0, tokens: 1, now });
    const third = await consumeBuyerQuota({ counter, keyId: "k", rpm: 2, tpm: 0, tokens: 1, now });
    expect(first).toMatchObject({ allowed: true, remainingRequests: 1, limitRequests: 2 });
    expect(second).toMatchObject({ allowed: true, remainingRequests: 0, limitRequests: 2 });
    expect(third).toMatchObject({ allowed: false, remainingRequests: 0, retryAfterSec: expect.any(Number) });
    expect(third.retryAfterSec).toBeGreaterThan(0);
  });

  it("treats rpm/tpm 0 and null as unlimited", async () => {
    const counter = memoryQuotaCounter();
    const now = 1_000;
    for (let i = 0; i < 5; i++) {
      const snap = await consumeBuyerQuota({ counter, keyId: "u", rpm: null, tpm: 0, tokens: 10_000, now });
      expect(snap.allowed).toBe(true);
      expect(snap.limitRequests).toBeNull();
      expect(snap.limitTokens).toBeNull();
    }
  });

  it("denies when estimated tokens exceed tpm", async () => {
    const counter = memoryQuotaCounter();
    const ask = (tokens: number) => consumeBuyerQuota({ counter, keyId: "t", rpm: 600, tpm: 10, tokens, now: 1_000 });
    expect(await ask(6)).toMatchObject({ allowed: true, remainingTokens: 4 });
    expect(await ask(6)).toMatchObject({ allowed: false, limitTokens: 10, remainingTokens: 4 });
    expect(await ask(3)).toMatchObject({ allowed: true, remainingTokens: 1 });
  });

  it("estimates chat tokens without depending on message text content", () => {
    const n = estimateChatTokens({ messages: [{ role: "user", content: "hi" }], max_tokens: 8 }, 8);
    expect(n).toBeGreaterThan(8);
    expect(DEFAULT_API_KEY_RPM).toBe(600);
    expect(DEFAULT_API_KEY_TPM).toBe(0);
  });
});

describe("rate-limit wiring (per-key rpm/tpm headers)", () => {
  async function mintKey(
    app: ReturnType<typeof createApp>,
    env: ReturnType<typeof testEnv>,
    cookie: string,
  ): Promise<{ id: string; key: string }> {
    const keyRes = await app.request(
      "/v1/api-keys",
      { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: "{}" },
      env,
    );
    return json<{ id: string; key: string }>(keyRes);
  }

  function chat(apiKey: string) {
    return {
      method: "POST" as const,
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "hi" }], max_tokens: 8 }),
    };
  }

  it("returns 429 + x-ratelimit-* when a key exceeds rpm", async () => {
    const store = new MemoryNeuronpoolStore();
    const app = createApp({ store, jobs: new MemoryJobHub() });
    const env = testEnv({ STRIPE_WEBHOOK_SECRET: "whsec_test" });
    const { cookie } = await signup(app, env, "t48.rpm@example.com");
    const minted = await mintKey(app, env, cookie);
    await store.setApiKeyLimits(minted.id, 1, 0);

    const first = await app.request("/v1/chat/completions", chat(minted.key), env);
    expect(first.status).not.toBe(429);
    expect(first.headers.get(BUYER_RATE_LIMIT_HEADERS.limitRequests)).toBe("1");
    expect(first.headers.get(BUYER_RATE_LIMIT_HEADERS.remainingRequests)).toBe("0");
    expect(first.headers.get(BUYER_RATE_LIMIT_HEADERS.resetRequests)).toMatch(/^\d+s$/);

    const second = await app.request("/v1/chat/completions", chat(minted.key), env);
    expect(second.status).toBe(429);
    expect(await json(second)).toMatchObject({ error: { code: "rate_limit_exceeded", type: "rate_limit_exceeded" } });
    expect(second.headers.get("Retry-After")).toBeTruthy();
    expect(second.headers.get(BUYER_RATE_LIMIT_HEADERS.limitRequests)).toBe("1");
    expect(second.headers.get(BUYER_RATE_LIMIT_HEADERS.remainingRequests)).toBe("0");
    expect(second.headers.get(BUYER_RATE_LIMIT_HEADERS.resetRequests)).toMatch(/^\d+s$/);
  });

  it("returns 429 + token x-ratelimit-* when a key exceeds tpm", async () => {
    const store = new MemoryNeuronpoolStore();
    const app = createApp({ store, jobs: new MemoryJobHub() });
    const env = testEnv({ STRIPE_WEBHOOK_SECRET: "whsec_test" });
    const { cookie } = await signup(app, env, "t48.tpm@example.com");
    const minted = await mintKey(app, env, cookie);
    await store.setApiKeyLimits(minted.id, 600, 4);
    const never = await app.request("/v1/chat/completions", chat(minted.key), env);
    expect(never.status).toBe(400);
    expect(await json(never)).toMatchObject({ error: { param: "max_tokens", message: expect.stringContaining("this key allows 4 a minute") } });

    await store.setApiKeyLimits(minted.id, 600, estimateChatTokens({ messages: [{ role: "user", content: "hi" }], max_tokens: 8 }, 8) + 5);
    await app.request("/v1/chat/completions", chat(minted.key), env);
    const res = await app.request("/v1/chat/completions", chat(minted.key), env);
    expect(res.status).toBe(429);
    expect(Number(res.headers.get(BUYER_RATE_LIMIT_HEADERS.remainingTokens))).toBeGreaterThan(0);
    expect(res.headers.get(BUYER_RATE_LIMIT_HEADERS.resetTokens)).toMatch(/^\d+s$/);
  });

  it("lets an unlimited key through (null rpm/tpm) and omits request/token limit headers", async () => {
    const store = new MemoryNeuronpoolStore();
    const app = createApp({ store, jobs: new MemoryJobHub() });
    const env = testEnv({ STRIPE_WEBHOOK_SECRET: "whsec_test" });
    const { cookie } = await signup(app, env, "t48.unlim@example.com");
    const minted = await mintKey(app, env, cookie);
    await store.setApiKeyLimits(minted.id, null, null);

    const res = await app.request("/v1/chat/completions", chat(minted.key), env);
    expect(res.status).not.toBe(429);
    expect(res.headers.get(BUYER_RATE_LIMIT_HEADERS.limitRequests)).toBeNull();
    expect(res.headers.get(BUYER_RATE_LIMIT_HEADERS.limitTokens)).toBeNull();
  });
});
