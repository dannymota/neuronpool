import { describe, expect, it } from "vitest";
import { json, makeApp, signup } from "../test-helpers";
import { API_KEY_CHANNELS, type Bindings, type Job } from "../types";
import type { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { createApp } from "../app";

type App = ReturnType<typeof createApp>;

const NOW = 1_700_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

function completedJob(overrides: Partial<Job>): Job {
  return {
    id: "job",
    buyer_account_id: "acct",
    host_id: "host_1",
    status: "completed",
    model: "neuronpool-tiny-chat",
    stream: 0,
    request_json: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "hi" }] }),
    result_json: JSON.stringify({ choices: [{ message: { content: "ok" } }] }),
    error: null,
    prompt_tokens: 10,
    completion_tokens: 20,
    gross_microusd: 500,
    lease_expires_at: null,
    created_at: NOW,
    updated_at: NOW,
    completed_at: NOW,
    ...overrides,
  };
}

async function createKey(
  app: App,
  env: Bindings,
  cookie: string,
  body: Record<string, unknown> = {},
): Promise<Response> {
  return app.request(
    "/v1/api-keys",
    {
      method: "POST",
      headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    },
    env,
  );
}

describe("POST /v1/api-keys channel attribution", () => {
  it("accepts and echoes an explicit channel", async () => {
    const { app, env } = makeApp({ now: () => NOW });
    const { cookie } = await signup(app, env, "chan-create@example.com");
    const res = await createKey(app, env, cookie, { channel: "openrouter" });
    expect(res.status).toBe(200);
    expect(await json<{ channel: string }>(res)).toMatchObject({ channel: "openrouter" });
  });

  it("defaults the channel to 'direct' when omitted", async () => {
    const { app, env } = makeApp({ now: () => NOW });
    const { cookie } = await signup(app, env, "chan-default@example.com");
    const res = await createKey(app, env, cookie);
    expect(res.status).toBe(200);
    expect(await json<{ channel: string }>(res)).toMatchObject({ channel: "direct" });
  });

  it("rejects an unknown channel with 400 and mints no key", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const { cookie, body } = await signup(app, env, "chan-bad@example.com");
    const res = await createKey(app, env, cookie, { channel: "totally-bogus" });
    expect(res.status).toBe(400);
    expect(await json(res)).toMatchObject({ error: "invalid_channel" });
    expect(await store.listApiKeys(body.account.id)).toEqual([]);
  });

  it("rejects vercel as a channel", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const { cookie, body } = await signup(app, env, "chan-dropped@example.com");
    const res = await createKey(app, env, cookie, { channel: "vercel" });
    expect(res.status).toBe(400);
    expect(await json(res)).toMatchObject({ error: "invalid_channel" });
    expect(await store.listApiKeys(body.account.id)).toEqual([]);
  });

  it("surfaces the channel in GET /v1/api-keys", async () => {
    const { app, env } = makeApp({ now: () => NOW });
    const { cookie } = await signup(app, env, "chan-list@example.com");
    await createKey(app, env, cookie, { channel: "poe" });
    await createKey(app, env, cookie);

    const res = await app.request("/v1/api-keys", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    const listed = await json<{ keys: Array<{ channel: string }> }>(res);
    expect(listed.keys.map((k) => k.channel).sort()).toEqual(["direct", "poe"]);
  });

  it("surfaces min_trust, rpm, and tpm in GET /v1/api-keys", async () => {
    const { app, env } = makeApp({ now: () => NOW });
    const { cookie } = await signup(app, env, "chan-limits@example.com");
    await createKey(app, env, cookie);

    const res = await app.request("/v1/api-keys", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    const listed = await json<{ keys: Array<{ min_trust: string; rpm: number; tpm: number; scopes: string[] }> }>(res);
    expect(listed.keys).toHaveLength(1);
    expect(listed.keys[0]).toMatchObject({ min_trust: "software", rpm: 600, tpm: 0, scopes: [] });
  });
});

describe("GET /v1/channels (ops per-channel report)", () => {
  async function seedChannelUsage(app: App, env: Bindings, store: MemoryNeuronpoolStore) {
    const or = await signup(app, env, "or-buyer@example.com");
    const poe = await signup(app, env, "poe-buyer@example.com");
    await createKey(app, env, or.cookie, { channel: "openrouter" });
    await createKey(app, env, poe.cookie, { channel: "poe" });

    await store.createJob(completedJob({ id: "or_recent", buyer_account_id: or.body.account.id, created_at: NOW - DAY, completed_at: NOW - DAY, prompt_tokens: 10, completion_tokens: 20, gross_microusd: 500 }));
    await store.createJob(completedJob({ id: "or_old", buyer_account_id: or.body.account.id, created_at: NOW - 90 * DAY, completed_at: NOW - 90 * DAY, prompt_tokens: 999, completion_tokens: 999, gross_microusd: 9_999 }));
    await store.createJob(completedJob({ id: "or_queued", buyer_account_id: or.body.account.id, status: "queued", host_id: null, prompt_tokens: null, completion_tokens: null, gross_microusd: null, created_at: NOW - 1000, completed_at: null }));
    await store.createJob(completedJob({ id: "poe_recent", buyer_account_id: poe.body.account.id, created_at: NOW - DAY, completed_at: NOW - DAY, prompt_tokens: 3, completion_tokens: 4, gross_microusd: 100 }));
    return { or, poe };
  }

  it("503s when OPS_KEY is unconfigured", async () => {
    const { app, env } = makeApp({ now: () => NOW });
    const res = await app.request("/v1/channels", {}, env);
    expect(res.status).toBe(503);
    expect(await json(res)).toMatchObject({ error: "ops_unconfigured" });
  });

  it("401s without the ops bearer key", async () => {
    const { app, env } = makeApp({ now: () => NOW });
    env.OPS_KEY = "ops-secret";
    const missing = await app.request("/v1/channels", {}, env);
    expect(missing.status).toBe(401);
    const wrong = await app.request("/v1/channels", { headers: { Authorization: "Bearer nope" } }, env);
    expect(wrong.status).toBe(401);
    expect(await json(wrong)).toMatchObject({ error: "unauthorized" });
  });

  it("aggregates settled spend + jobs per channel over the default 30-day window", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    env.OPS_KEY = "ops-secret";
    await seedChannelUsage(app, env, store);

    const res = await app.request("/v1/channels", { headers: { Authorization: "Bearer ops-secret" } }, env);
    expect(res.status).toBe(200);
    const body = await json<{
      window: { since: number; until: number };
      channels: Array<{ channel: string; keys: number; jobs: number; prompt_tokens: number; completion_tokens: number; total_tokens: number; spend_microusd: number }>;
    }>(res);

    expect(body.window).toEqual({ since: NOW - 30 * DAY, until: NOW });
    expect(body.channels).toEqual([
      { channel: "openrouter", keys: 1, jobs: 1, prompt_tokens: 10, completion_tokens: 20, total_tokens: 30, spend_microusd: 500 },
      { channel: "poe", keys: 1, jobs: 1, prompt_tokens: 3, completion_tokens: 4, total_tokens: 7, spend_microusd: 100 },
    ]);
  });

  it("honors an explicit since window", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    env.OPS_KEY = "ops-secret";
    await seedChannelUsage(app, env, store);

    const since = NOW + DAY;
    const res = await app.request(`/v1/channels?since=${since}`, { headers: { Authorization: "Bearer ops-secret" } }, env);
    const body = await json<{ channels: Array<{ channel: string; jobs: number; spend_microusd: number }> }>(res);
    expect(body.channels).toEqual([
      { channel: "openrouter", keys: 1, jobs: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, spend_microusd: 0 },
      { channel: "poe", keys: 1, jobs: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, spend_microusd: 0 },
    ]);
  });

  it("never leaks prompt/response content or PII", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    env.OPS_KEY = "ops-secret";
    const { cookie, body } = await signup(app, env, "leak-check@example.com");
    await createKey(app, env, cookie, { channel: "openrouter" });
    await store.createJob(
      completedJob({
        id: "leaky",
        buyer_account_id: body.account.id,
        request_json: JSON.stringify({ messages: [{ role: "user", content: "SECRET_PROMPT" }] }),
        result_json: JSON.stringify({ choices: [{ message: { content: "SECRET_RESULT" } }] }),
        created_at: NOW - DAY,
        completed_at: NOW - DAY,
      }),
    );

    const res = await app.request("/v1/channels", { headers: { Authorization: "Bearer ops-secret" } }, env);
    const raw = JSON.stringify(await json(res));
    expect(raw).not.toContain("SECRET_PROMPT");
    expect(raw).not.toContain("SECRET_RESULT");
    expect(raw).not.toContain("leak-check@example.com");
    expect(raw).not.toContain(body.account.id);
  });
});

describe("a question no computer can take", () => {
  it.each(API_KEY_CHANNELS)("tells a %s key what its side expects", async (channel) => {
    const { app, env } = makeApp({ now: () => NOW });
    const { cookie } = await signup(app, env, `chan-nobody-${channel}@example.com`);
    const { key } = await json<{ key: string }>(await createKey(app, env, cookie, { channel }));
    const asks = [
      ["/v1/chat/completions", { model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "hi" }] }],
      ["/v1/completions", { model: "neuronpool-tiny-chat", prompt: "hi" }],
      ["/v1/embeddings", { model: "nomic-embed-text", input: "hi" }],
    ] as const;
    for (const [path, body] of asks) {
      const res = await app.request(path, { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "X-NeuronPool-Route": "public" }, body: JSON.stringify(body) }, env);
      expect(res.status, path).toBe(channel === "direct" ? 503 : 429);
      expect(res.headers.get("Retry-After"), path).toBe(channel === "direct" ? null : "60");
      expect(await res.json(), path).toMatchObject({ error: { code: "no_hosts" } });
    }
  });
});
