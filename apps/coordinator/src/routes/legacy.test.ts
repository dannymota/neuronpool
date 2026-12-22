import { describe, expect, it } from "vitest";
import { creditAccount } from "../billing/metering";
import { utcDayId } from "../pools/pool-quota";
import { chatToLegacyCompletion, completionsToChat, embeddingsToChat, promptToMessages, toEmbeddingsResponse } from "./legacy";
import { EMBEDDING_MODEL_ID } from "../catalog";
import { json, makeApp, signup } from "../test-helpers";

async function linuxHost(
  app: ReturnType<typeof makeApp>["app"],
  env: ReturnType<typeof makeApp>["env"],
  cookie: string,
  models: string[] = ["neuronpool-tiny-chat"],
  poolId?: string,
) {
  const tokenRes = await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
  const token = (await json<{ token: string }>(tokenRes)).token;
  const reg = await app.request(
    "/v1/host/register",
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ sell_idle: true, os: "linux",
        hostname: `box-${models.join("-")}-${Math.random().toString(16).slice(2, 8)}`,
        runner: "llamacpp",
        models,
        ...(poolId ? { pool_id: poolId } : {}),
      }),
    },
    env,
  );
  const host = (await json<{ host: { id: string } }>(reg)).host;
  return { token, host };
}

async function apiKey(app: ReturnType<typeof makeApp>["app"], env: ReturnType<typeof makeApp>["env"], cookie: string) {
  const keyRes = await app.request(
    "/v1/api-keys",
    { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: "{}" },
    env,
  );
  return (await json<{ key: string }>(keyRes)).key;
}

async function leaseJob(
  app: ReturnType<typeof makeApp>["app"],
  env: ReturnType<typeof makeApp>["env"],
  auth: Record<string, string>,
  hostId: string,
) {
  for (let i = 0; i < 40; i++) {
    const leased = await json<{ job: { id: string; request?: unknown } | null }>(
      await app.request("/v1/host/lease", { method: "POST", headers: auth, body: JSON.stringify({ host_id: hostId }) }, env),
    );
    if (leased.job?.id) return leased.job;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("job was never leased");
}

async function createPool(
  app: ReturnType<typeof makeApp>["app"],
  env: ReturnType<typeof makeApp>["env"],
  cookie: string,
  body: Record<string, unknown> = { name: "Agents" },
) {
  return (
    await json<{ pool: { id: string } }>(
      await app.request(
        "/v1/pools",
        {
          method: "POST",
          headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
        env,
      ),
    )
  ).pool;
}

async function mintKey(
  app: ReturnType<typeof makeApp>["app"],
  env: ReturnType<typeof makeApp>["env"],
  cookie: string,
  opts: { poolId?: string; orgId?: string } = {},
) {
  return (
    await json<{ key: string }>(
      await app.request(
        "/v1/api-keys",
        {
          method: "POST",
          headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" },
          body: JSON.stringify({
            ...(opts.poolId ? { pool_id: opts.poolId } : {}),
            ...(opts.orgId ? { org_id: opts.orgId } : {}),
          }),
        },
        env,
      ),
    )
  ).key;
}

describe("legacy completions translation", () => {
  it("maps a string prompt onto a single user chat message", () => {
    expect(promptToMessages("hello world")).toEqual([{ role: "user", content: "hello world" }]);
    expect(promptToMessages(["hello", " ", "world"])).toEqual([{ role: "user", content: "hello world" }]);
    expect(promptToMessages("")).toBeNull();
    expect(promptToMessages([])).toBeNull();
    expect(promptToMessages(null)).toBeNull();
  });

  it("builds an internal chat request from a completions body", () => {
    expect(completionsToChat({ model: "neuronpool-tiny-chat", prompt: "hi", max_tokens: 16, stream: false })).toEqual({
      model: "neuronpool-tiny-chat",
      messages: [{ role: "user", content: "hi" }],
      stream: false,
      max_tokens: 16,
      temperature: undefined,
    });
  });

  it("translates a chat.completion into the OpenAI text_completion shape", () => {
    const out = chatToLegacyCompletion(
      {
        id: "job_1",
        created: 1_700_000_000,
        model: "neuronpool-tiny-chat",
        choices: [{ message: { content: "hello" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
      },
      "neuronpool-tiny-chat",
    );
    expect(out).toEqual({
      id: "job_1",
      object: "text_completion",
      created: 1_700_000_000,
      model: "neuronpool-tiny-chat",
      choices: [{ text: "hello", index: 0, logprobs: null, finish_reason: "stop" }],
      usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
    });
  });
});

describe("POST /v1/completions (legacy → chat round-trip)", () => {
  it("translates prompt → chat job → text_completion", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "legacy-cmpl@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed", Date.now());
    const { token, host } = await linuxHost(app, env, cookie);
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const key = await apiKey(app, env, cookie);

    const pending = app.request(
      "/v1/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", prompt: "hello world", max_tokens: 32 }),
      },
      env,
    );

    const leased = await leaseJob(app, env, auth, host.id);
    const queued = await store.getJob(leased.id);
    const forwarded = JSON.parse(queued!.request_json) as { messages: Array<{ role: string; content: string }>; model: string };
    expect(forwarded.model).toBe("neuronpool-tiny-chat");
    expect(forwarded.messages).toEqual([{ role: "user", content: "hello world" }]);

    await app.request(
      `/v1/host/jobs/${leased.id}/complete`,
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          result: {
            id: leased.id,
            object: "chat.completion",
            created: 1_700_000_000,
            model: "neuronpool-tiny-chat",
            choices: [{ index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
          },
          usage: { prompt_tokens: 3, completion_tokens: 1 },
        }),
      },
      env,
    );

    const res = await pending;
    expect(res.status).toBe(200);
    const completion = await json<{
      object: string;
      model: string;
      choices: Array<{ text: string; finish_reason: string; logprobs: null }>;
      usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
    }>(res);
    expect(completion.object).toBe("text_completion");
    expect(completion.model).toBe("neuronpool-tiny-chat");
    expect(completion.choices[0]).toMatchObject({ text: "hello", finish_reason: "stop", logprobs: null });
    expect(completion.usage).toEqual({ prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 });
  });

  it("rejects a missing prompt with prompt_required", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "legacy-empty@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-empty", Date.now());
    const key = await apiKey(app, env, cookie);
    const res = await app.request(
      "/v1/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat" }),
      },
      env,
    );
    expect(res.status).toBe(400);
    expect(await json(res)).toMatchObject({ error: { code: "prompt_required", type: "invalid_request_error" } });
  });

  it("rejects an invalid API key", async () => {
    const { app, env } = makeApp();
    const res = await app.request(
      "/v1/completions",
      {
        method: "POST",
        headers: { Authorization: "Bearer sk-neuronpool-not-real", "Content-Type": "application/json" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", prompt: "hi" }),
      },
      env,
    );
    expect(res.status).toBe(401);
    expect(await json(res)).toMatchObject({ error: { code: "invalid_api_key" } });
  });
});

describe("legacy embeddings translation", () => {
  it("wraps input as an embedding-flagged chat job", () => {
    expect(embeddingsToChat({ model: EMBEDDING_MODEL_ID, input: "hello" })).toMatchObject({
      model: EMBEDDING_MODEL_ID,
      messages: [{ role: "user", content: "hello" }],
      embedding: true,
      input: "hello",
      stream: false,
    });
    expect(embeddingsToChat({ input: "" })).toBeNull();
  });

  it("reshapes a chat.completion wrapping embedding JSON", () => {
    const out = toEmbeddingsResponse(
      {
        object: "chat.completion",
        model: EMBEDDING_MODEL_ID,
        choices: [
          {
            message: {
              content: JSON.stringify({
                object: "list",
                data: [{ object: "embedding", embedding: [0.1, 0.2], index: 0 }],
              }),
            },
          },
        ],
        usage: { prompt_tokens: 3, total_tokens: 3 },
      },
      EMBEDDING_MODEL_ID,
    );
    expect(out).toMatchObject({
      object: "list",
      model: EMBEDDING_MODEL_ID,
      data: [{ object: "embedding", embedding: [0.1, 0.2], index: 0 }],
      usage: { prompt_tokens: 3, total_tokens: 3 },
    });
  });
});

describe("POST /v1/embeddings", () => {
  it("rejects a non-embedding catalog model with a clear error", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "embed-deny@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-deny", Date.now());
    await linuxHost(app, env, cookie, ["neuronpool-tiny-chat"]);
    const key = await apiKey(app, env, cookie);
    const res = await app.request(
      "/v1/embeddings",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", input: "hello" }),
      },
      env,
    );
    expect(res.status).toBe(400);
    expect(await json(res)).toMatchObject({ error: { code: "model_not_embedding", type: "invalid_request_error" } });
  });

  it("returns 503 when only chat hosts are online for an embedding model", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "embed-nohost@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-nohost", Date.now());
    await linuxHost(app, env, cookie, ["neuronpool-tiny-chat"]);
    const key = await apiKey(app, env, cookie);
    const res = await app.request(
      "/v1/embeddings",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: EMBEDDING_MODEL_ID, input: "hello" }),
      },
      env,
    );
    expect(res.status).toBe(503);
    expect(await json(res)).toMatchObject({ error: { code: "no_hosts" } });
  });

  it("routes only to hosts advertising the embedding model and returns the OpenAI embeddings shape", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "embed-ok@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-ok", Date.now());
    const chat = await linuxHost(app, env, cookie, ["neuronpool-tiny-chat"]);
    const embed = await linuxHost(app, env, cookie, [EMBEDDING_MODEL_ID]);
    const chatAuth = { Authorization: `Bearer ${chat.token}`, "Content-Type": "application/json" };
    const embedAuth = { Authorization: `Bearer ${embed.token}`, "Content-Type": "application/json" };
    const key = await apiKey(app, env, cookie);

    const pending = app.request(
      "/v1/embeddings",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: EMBEDDING_MODEL_ID, input: "hello vectors" }),
      },
      env,
    );

    const chatLease = await json<{ job: { id: string } | null }>(
      await app.request("/v1/host/lease", { method: "POST", headers: chatAuth, body: JSON.stringify({ host_id: chat.host.id }) }, env),
    );
    expect(chatLease.job).toBeNull();

    const leased = await leaseJob(app, env, embedAuth, embed.host.id);
    const queued = await store.getJob(leased.id);
    const forwarded = JSON.parse(queued!.request_json) as { embedding?: boolean; input?: string; model: string };
    expect(forwarded.model).toBe(EMBEDDING_MODEL_ID);
    expect(forwarded.embedding).toBe(true);
    expect(forwarded.input).toBe("hello vectors");

    await app.request(
      `/v1/host/jobs/${leased.id}/complete`,
      {
        method: "POST",
        headers: embedAuth,
        body: JSON.stringify({
          result: {
            object: "list",
            data: [{ object: "embedding", embedding: [0.1, 0.2, 0.3], index: 0 }],
            model: EMBEDDING_MODEL_ID,
            usage: { prompt_tokens: 3, total_tokens: 3 },
          },
          usage: { prompt_tokens: 3, completion_tokens: 0 },
        }),
      },
      env,
    );

    const res = await pending;
    expect(res.status).toBe(200);
    const payload = await json<{
      object: string;
      model: string;
      data: Array<{ object: string; embedding: number[]; index: number }>;
      usage: { prompt_tokens: number; total_tokens: number };
    }>(res);
    expect(payload.object).toBe("list");
    expect(payload.model).toBe(EMBEDDING_MODEL_ID);
    expect(payload.data[0]).toEqual({ object: "embedding", embedding: [0.1, 0.2, 0.3], index: 0 });
    expect(payload.usage).toEqual({ prompt_tokens: 3, total_tokens: 3 });
  });

  it("routes a pool-scoped key onto a free pool job and returns X-NeuronPool-Pool", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "embed-pool@example.com");
    const pool = await createPool(app, env, cookie);
    const { token, host } = await linuxHost(app, env, cookie, [EMBEDDING_MODEL_ID], pool.id);
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const key = await mintKey(app, env, cookie, { poolId: pool.id });
    expect(await store.getBalance(body.account.id)).toBe(0);

    const pending = app.request(
      "/v1/embeddings",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "X-NeuronPool-Route": "pool" },
        body: JSON.stringify({ model: EMBEDDING_MODEL_ID, input: "hello vectors" }),
      },
      env,
    );

    const leased = await leaseJob(app, env, auth, host.id);
    await app.request(
      `/v1/host/jobs/${leased.id}/complete`,
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          result: {
            object: "list",
            data: [{ object: "embedding", embedding: [0.1, 0.2], index: 0 }],
            model: EMBEDDING_MODEL_ID,
            usage: { prompt_tokens: 2, total_tokens: 2 },
          },
          usage: { prompt_tokens: 2, completion_tokens: 0 },
        }),
      },
      env,
    );

    const res = await pending;
    expect(res.status).toBe(200);
    expect(res.headers.get("X-NeuronPool-Pool")).toBe(pool.id);
    expect(await store.getBalance(body.account.id)).toBe(0);
    const usage = await store.listPoolUsage(pool.id, 0);
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({ pool_id: pool.id, model: EMBEDDING_MODEL_ID });
  });

  it("does not bill public when a strict org's empty pool opted into public spend", async () => {
    const { app, env, store } = makeApp();
    const now = Date.now();
    const { cookie, body } = await signup(app, env, "embed-strict@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-embed-strict", now);

    const org = await store.createOrg({
      id: "org_strict_embed",
      slug: "strict-embed",
      name: "Strict Embed",
      plan: "enterprise",
      region: "auto",
      allowed_countries_json: null,
      strict_pool: 1,
      created_at: now,
    });
    await store.addOrgMember({ org_id: org.id, account_id: body.account.id, role: "owner", created_at: now });

    const pool = await createPool(app, env, cookie, { name: "Empty", allow_public_spend: true, org_id: org.id });
    await linuxHost(app, env, cookie, [EMBEDDING_MODEL_ID]);

    const orgKey = await mintKey(app, env, cookie, { poolId: pool.id, orgId: org.id });
    const prefer = await app.request(
      "/v1/embeddings",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${orgKey}`,
          "Content-Type": "application/json",
          "X-NeuronPool-Route": "prefer-pool",
        },
        body: JSON.stringify({ model: EMBEDDING_MODEL_ID, input: "hi" }),
      },
      env,
    );
    expect(prefer.status).toBe(400);
    expect(await json(prefer)).toMatchObject({ error: { code: "strict_pool_required" } });

    const implicit = await app.request(
      "/v1/embeddings",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${orgKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: EMBEDDING_MODEL_ID, input: "hi" }),
      },
      env,
    );
    expect(implicit.status).toBe(503);
    expect(await json(implicit)).toMatchObject({ error: { code: "no_pool_hosts" } });

    const poolOnlyKey = await mintKey(app, env, cookie, { poolId: pool.id });
    const forcedPublic = await app.request(
      "/v1/embeddings",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${poolOnlyKey}`,
          "Content-Type": "application/json",
          "X-NeuronPool-Route": "public",
        },
        body: JSON.stringify({ model: EMBEDDING_MODEL_ID, input: "hi" }),
      },
      env,
    );
    expect(forcedPublic.status).toBe(400);
    expect(await json(forcedPublic)).toMatchObject({ error: { code: "strict_pool_required" } });

    expect(await store.getBalance(body.account.id)).toBe(10_000_000);
    expect(await store.listJobsForAccount(body.account.id, 0, 10)).toEqual([]);
  });

  it("releases pool quota when embedding job creation fails after admission", async () => {
    const { app, env, store } = makeApp();
    const now = Date.now();
    const { cookie, body } = await signup(app, env, "embed-quota-release@example.com");
    const pool = await createPool(app, env, cookie, { name: "Release" });
    const { host } = await linuxHost(app, env, cookie, [EMBEDDING_MODEL_ID], pool.id);
    store.hostRoutingLoad = async () => [{ host_id: host.id, in_flight: 1_000, last_assigned_at: null }];
    const key = await mintKey(app, env, cookie, { poolId: pool.id });

    const res = await app.request(
      "/v1/embeddings",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "X-NeuronPool-Route": "pool" },
        body: JSON.stringify({ model: EMBEDDING_MODEL_ID, input: "hi" }),
      },
      env,
    );
    expect(res.status).toBe(429);
    expect(await json(res)).toMatchObject({ error: { message: "Every computer is busy. Try again in 10 seconds.", type: "server_error", code: "overloaded" } });
    expect(await store.getPoolDailyTokens(pool.id, utcDayId(now))).toBe(0);
    expect(await store.listJobsForAccount(body.account.id, 0, 10)).toEqual([]);
  });
});

describe("POST /v1/completions pool routing", () => {
  it("routes a pool-scoped key onto a free pool job and returns X-NeuronPool-Pool", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "cmpl-pool@example.com");
    const pool = await createPool(app, env, cookie);
    const { token, host } = await linuxHost(app, env, cookie, ["neuronpool-tiny-chat"], pool.id);
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const key = await mintKey(app, env, cookie, { poolId: pool.id });
    expect(await store.getBalance(body.account.id)).toBe(0);

    const pending = app.request(
      "/v1/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "X-NeuronPool-Route": "pool" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", prompt: "hello world", max_tokens: 32 }),
      },
      env,
    );

    const leased = await leaseJob(app, env, auth, host.id);
    await app.request(
      `/v1/host/jobs/${leased.id}/complete`,
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          result: {
            id: leased.id,
            object: "chat.completion",
            created: 1_700_000_000,
            model: "neuronpool-tiny-chat",
            choices: [{ index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
          },
          usage: { prompt_tokens: 3, completion_tokens: 1 },
        }),
      },
      env,
    );

    const res = await pending;
    expect(res.status).toBe(200);
    expect(res.headers.get("X-NeuronPool-Pool")).toBe(pool.id);
    expect(await store.getBalance(body.account.id)).toBe(0);
    const usage = await store.listPoolUsage(pool.id, 0);
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({ pool_id: pool.id, model: "neuronpool-tiny-chat" });
  });
});
