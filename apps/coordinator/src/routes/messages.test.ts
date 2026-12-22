import { describe, expect, it } from "vitest";
import { creditAccount } from "../billing/metering";
import { utcDayId } from "../pools/pool-quota";
import { json, makeApp, signup } from "../test-helpers";

async function linuxHost(app: ReturnType<typeof makeApp>["app"], env: ReturnType<typeof makeApp>["env"], cookie: string) {
  const tokenRes = await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
  const token = (await json<{ token: string }>(tokenRes)).token;
  const reg = await app.request(
    "/v1/host/register",
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ sell_idle: true, os: "linux", hostname: "box", runner: "llamacpp", models: ["neuronpool-tiny-chat"] }),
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

async function leaseJob(app: ReturnType<typeof makeApp>["app"], env: ReturnType<typeof makeApp>["env"], auth: Record<string, string>, hostId: string) {
  for (let i = 0; i < 40; i++) {
    const leased = await json<{ job: { id: string } | null }>(
      await app.request("/v1/host/lease", { method: "POST", headers: auth, body: JSON.stringify({ host_id: hostId }) }, env),
    );
    if (leased.job?.id) return leased.job.id;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("job was never leased");
}

describe("POST /v1/messages (Anthropic translation)", () => {
  it("translates a non-stream completion into an Anthropic message with usage", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "anthropic@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed", Date.now());
    const { token, host } = await linuxHost(app, env, cookie);
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const key = await apiKey(app, env, cookie);

    const pending = app.request(
      "/v1/messages",
      {
        method: "POST",
        headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "neuronpool-tiny-chat",
          max_tokens: 64,
          system: "You are terse.",
          messages: [{ role: "user", content: [{ type: "text", text: "hi from claude" }] }],
        }),
      },
      env,
    );

    const jobId = await leaseJob(app, env, auth, host.id);
    await app.request(
      `/v1/host/jobs/${jobId}/complete`,
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          result: { id: jobId, choices: [{ message: { role: "assistant", content: "hello" }, finish_reason: "stop" }] },
          usage: { prompt_tokens: 7, completion_tokens: 3 },
        }),
      },
      env,
    );

    const res = await pending;
    expect(res.status).toBe(200);
    const message = await json<{
      id: string;
      type: string;
      role: string;
      model: string;
      content: Array<{ type: string; text: string }>;
      stop_reason: string;
      usage: { input_tokens: number; output_tokens: number };
    }>(res);
    expect(message.type).toBe("message");
    expect(message.role).toBe("assistant");
    expect(message.model).toBe("neuronpool-tiny-chat");
    expect(message.content).toEqual([{ type: "text", text: "hello" }]);
    expect(message.stop_reason).toBe("end_turn");
    expect(message.usage).toEqual({ input_tokens: 7, output_tokens: 3 });
  });

  it("streams Anthropic SSE events in order (message_start … message_stop)", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "stream@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-stream", Date.now());
    const { token, host } = await linuxHost(app, env, cookie);
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const key = await apiKey(app, env, cookie);

    const pending = app.request(
      "/v1/messages",
      {
        method: "POST",
        headers: { "x-api-key": key, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "neuronpool-tiny-chat",
          max_tokens: 64,
          stream: true,
          messages: [{ role: "user", content: "hi" }],
        }),
      },
      env,
    );

    const jobId = await leaseJob(app, env, auth, host.id);
    await app.request(`/v1/host/jobs/${jobId}/push`, { method: "POST", headers: auth, body: JSON.stringify({ content: "hel" }) }, env);
    await app.request(`/v1/host/jobs/${jobId}/push`, { method: "POST", headers: auth, body: JSON.stringify({ content: "lo" }) }, env);
    await app.request(
      `/v1/host/jobs/${jobId}/complete`,
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          result: { id: jobId, choices: [{ message: { role: "assistant", content: "hello" } }] },
          usage: { prompt_tokens: 2, completion_tokens: 2 },
        }),
      },
      env,
    );

    const res = await pending;
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const text = await res.text();

    const order = ["message_start", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop"];
    let cursor = -1;
    for (const evt of order) {
      const at = text.indexOf(`event: ${evt}`);
      expect(at, `missing event ${evt}`).toBeGreaterThan(cursor);
      cursor = at;
    }

    expect(text).toContain('"type":"text_delta"');
    expect(text).toContain('"text":"hel"');
    expect(text).toContain('"text":"lo"');
    expect(text).toContain('"output_tokens":2');
  });

  it("returns a 404 Anthropic error for an unknown model", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "unknown@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-unknown", Date.now());
    const key = await apiKey(app, env, cookie);

    const res = await app.request(
      "/v1/messages",
      {
        method: "POST",
        headers: { "x-api-key": key, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "does-not-exist", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    expect(res.status).toBe(404);
    expect(await json(res)).toMatchObject({ type: "error", error: { type: "not_found_error", code: "model_not_found" } });
  });

  it("returns 400 messages_required before a min-trust 503 when messages are missing", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "nomsg-hw@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-nomsg-hw", Date.now());
    const key = await apiKey(app, env, cookie);

    const res = await app.request(
      "/v1/messages",
      {
        method: "POST",
        headers: {
          "x-api-key": key,
          "Content-Type": "application/json",
          "X-NeuronPool-Min-Trust": "hardware",
        },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", max_tokens: 16, messages: [] }),
      },
      env,
    );
    expect(res.status).toBe(400);
    expect(await json(res)).toMatchObject({
      type: "error",
      error: { type: "invalid_request_error", code: "messages_required" },
    });
  });

  it("returns 404 model_not_found before a min-trust 503 for an unknown model", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "unknown-hw@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-unknown-hw", Date.now());
    const key = await apiKey(app, env, cookie);

    const res = await app.request(
      "/v1/messages",
      {
        method: "POST",
        headers: {
          "x-api-key": key,
          "Content-Type": "application/json",
          "X-NeuronPool-Min-Trust": "hardware",
        },
        body: JSON.stringify({ model: "does-not-exist", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    expect(res.status).toBe(404);
    expect(await json(res)).toMatchObject({ type: "error", error: { type: "not_found_error", code: "model_not_found" } });
  });

  it("rejects missing or invalid API keys with an Anthropic authentication error", async () => {
    const { app, env } = makeApp();

    const missing = await app.request(
      "/v1/messages",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    expect(missing.status).toBe(401);
    expect(await json(missing)).toMatchObject({ type: "error", error: { type: "authentication_error" } });

    const bad = await app.request(
      "/v1/messages",
      {
        method: "POST",
        headers: { "x-api-key": "sk-neuronpool-not-real", "Content-Type": "application/json" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    expect(bad.status).toBe(401);
    expect(await json(bad)).toMatchObject({ type: "error", error: { type: "authentication_error" } });
  });

  it("returns 403 permission_error when the org allowlist excludes the model", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "policy-msg@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-policy-msg", Date.now());
    const org = (
      await json<{ org: { id: string } }>(
        await app.request(
          "/v1/orgs",
          { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: JSON.stringify({ name: "Acme" }) },
          env,
        ),
      )
    ).org;
    const key = (
      await json<{ key: string }>(
        await app.request(
          "/v1/api-keys",
          { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: JSON.stringify({ name: "k", org_id: org.id }) },
          env,
        ),
      )
    ).key;
    await app.request(
      `/v1/orgs/${org.id}/policy`,
      {
        method: "PUT",
        headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" },
        body: JSON.stringify({ models: { allow: ["llama-3.2-1b-instruct"] } }),
      },
      env,
    );

    const res = await app.request(
      "/v1/messages",
      {
        method: "POST",
        headers: { "x-api-key": key, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    expect(res.status).toBe(403);
    expect(await json(res)).toMatchObject({ type: "error", error: { type: "permission_error", code: "model_not_allowed" } });
  });

  it("routes a pool-scoped key onto a free pool job and returns X-NeuronPool-Pool", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "msg-pool@example.com");
    const pool = (
      await json<{ pool: { id: string } }>(
        await app.request(
          "/v1/pools",
          { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: JSON.stringify({ name: "Agents" }) },
          env,
        ),
      )
    ).pool;
    const tokenRes = await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    const token = (await json<{ token: string }>(tokenRes)).token;
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const reg = await app.request(
      "/v1/host/register",
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ sell_idle: true, os: "linux",
          hostname: "box",
          runner: "llamacpp",
          models: ["neuronpool-tiny-chat"],
          pool_id: pool.id,
        }),
      },
      env,
    );
    const host = (await json<{ host: { id: string } }>(reg)).host;
    const key = (
      await json<{ key: string }>(
        await app.request(
          "/v1/api-keys",
          {
            method: "POST",
            headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" },
            body: JSON.stringify({ pool_id: pool.id }),
          },
          env,
        ),
      )
    ).key;
    expect(await store.getBalance(body.account.id)).toBe(0);

    const pending = app.request(
      "/v1/messages",
      {
        method: "POST",
        headers: {
          "x-api-key": key,
          "Content-Type": "application/json",
          "X-NeuronPool-Route": "pool",
        },
        body: JSON.stringify({
          model: "neuronpool-tiny-chat",
          max_tokens: 16,
          messages: [{ role: "user", content: "ping" }],
        }),
      },
      env,
    );

    const jobId = await leaseJob(app, env, auth, host.id);
    await app.request(
      `/v1/host/jobs/${jobId}/complete`,
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          result: { id: jobId, choices: [{ message: { role: "assistant", content: "pong" }, finish_reason: "stop" }] },
          usage: { prompt_tokens: 3, completion_tokens: 1 },
        }),
      },
      env,
    );

    const res = await pending;
    expect(res.status).toBe(200);
    expect(res.headers.get("X-NeuronPool-Pool")).toBe(pool.id);
    const message = await json<{ content: Array<{ text: string }> }>(res);
    expect(message.content).toEqual([{ type: "text", text: "pong" }]);
    expect(await store.getBalance(body.account.id)).toBe(0);
    const usage = await store.listPoolUsage(pool.id, 0);
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({ pool_id: pool.id, model: "neuronpool-tiny-chat" });
  });

  it("sets X-NeuronPool-Pool on a streamed Anthropic pool job", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "msg-pool-stream@example.com");
    const pool = (
      await json<{ pool: { id: string } }>(
        await app.request(
          "/v1/pools",
          { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: JSON.stringify({ name: "Stream" }) },
          env,
        ),
      )
    ).pool;
    const tokenRes = await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    const token = (await json<{ token: string }>(tokenRes)).token;
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const reg = await app.request(
      "/v1/host/register",
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ sell_idle: true, os: "linux",
          hostname: "box",
          runner: "llamacpp",
          models: ["neuronpool-tiny-chat"],
          pool_id: pool.id,
        }),
      },
      env,
    );
    const host = (await json<{ host: { id: string } }>(reg)).host;
    const key = (
      await json<{ key: string }>(
        await app.request(
          "/v1/api-keys",
          {
            method: "POST",
            headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" },
            body: JSON.stringify({ pool_id: pool.id }),
          },
          env,
        ),
      )
    ).key;

    const pending = app.request(
      "/v1/messages",
      {
        method: "POST",
        headers: { "x-api-key": key, "Content-Type": "application/json", "X-NeuronPool-Route": "pool" },
        body: JSON.stringify({
          model: "neuronpool-tiny-chat",
          max_tokens: 16,
          stream: true,
          messages: [{ role: "user", content: "hi" }],
        }),
      },
      env,
    );
    const jobId = await leaseJob(app, env, auth, host.id);
    await app.request(`/v1/host/jobs/${jobId}/push`, { method: "POST", headers: auth, body: JSON.stringify({ content: "ok" }) }, env);
    await app.request(
      `/v1/host/jobs/${jobId}/complete`,
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          result: { id: jobId, choices: [{ message: { role: "assistant", content: "ok" } }] },
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
      },
      env,
    );
    const res = await pending;
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(res.headers.get("X-NeuronPool-Pool")).toBe(pool.id);
  });

  it("returns 503 no_pool_hosts when a strict pool route has no online host", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "msg-empty-pool@example.com");
    const pool = (
      await json<{ pool: { id: string } }>(
        await app.request(
          "/v1/pools",
          { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: JSON.stringify({ name: "Empty" }) },
          env,
        ),
      )
    ).pool;
    const key = (
      await json<{ key: string }>(
        await app.request(
          "/v1/api-keys",
          {
            method: "POST",
            headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" },
            body: JSON.stringify({ pool_id: pool.id }),
          },
          env,
        ),
      )
    ).key;

    const res = await app.request(
      "/v1/messages",
      {
        method: "POST",
        headers: { "x-api-key": key, "Content-Type": "application/json", "X-NeuronPool-Route": "pool" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    expect(res.status).toBe(503);
    expect(await json(res)).toMatchObject({ type: "error", error: { type: "api_error", code: "no_pool_hosts" } });
  });

  it("does not bill public when a strict org's empty pool opted into public spend", async () => {
    const { app, env, store } = makeApp();
    const now = Date.now();
    const { cookie, body } = await signup(app, env, "msg-strict@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-msg-strict", now);

    const org = await store.createOrg({
      id: "org_strict_msg",
      slug: "strict-msg",
      name: "Strict Msg",
      plan: "enterprise",
      region: "auto",
      allowed_countries_json: null,
      strict_pool: 1,
      created_at: now,
    });
    await store.addOrgMember({ org_id: org.id, account_id: body.account.id, role: "owner", created_at: now });

    const pool = (
      await json<{ pool: { id: string } }>(
        await app.request(
          "/v1/pools",
          {
            method: "POST",
            headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" },
            body: JSON.stringify({ name: "Empty", allow_public_spend: true, org_id: org.id }),
          },
          env,
        ),
      )
    ).pool;

    const { host } = await linuxHost(app, env, cookie);
    await store.updateHostReputation(host.id, { reputation: 80, probation: 0, quarantined: 0 }, now);

    const mintKey = async (opts: { poolId?: string; orgId?: string }) =>
      (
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

    const orgKey = await mintKey({ poolId: pool.id, orgId: org.id });
    const prefer = await app.request(
      "/v1/messages",
      {
        method: "POST",
        headers: {
          "x-api-key": orgKey,
          "Content-Type": "application/json",
          "X-NeuronPool-Route": "prefer-pool",
        },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    expect(prefer.status).toBe(400);
    expect(await json(prefer)).toMatchObject({ type: "error", error: { code: "strict_pool_required" } });

    const implicit = await app.request(
      "/v1/messages",
      {
        method: "POST",
        headers: { "x-api-key": orgKey, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    expect(implicit.status).toBe(503);
    expect(await json(implicit)).toMatchObject({ type: "error", error: { code: "no_pool_hosts" } });

    const poolOnlyKey = await mintKey({ poolId: pool.id });
    const forcedPublic = await app.request(
      "/v1/messages",
      {
        method: "POST",
        headers: {
          "x-api-key": poolOnlyKey,
          "Content-Type": "application/json",
          "X-NeuronPool-Route": "public",
        },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    expect(forcedPublic.status).toBe(400);
    expect(await json(forcedPublic)).toMatchObject({ type: "error", error: { code: "strict_pool_required" } });

    const fallback = await app.request(
      "/v1/messages",
      {
        method: "POST",
        headers: {
          "x-api-key": poolOnlyKey,
          "Content-Type": "application/json",
          "X-NeuronPool-Route": "prefer-pool",
        },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    expect(fallback.status).toBe(400);
    expect(await json(fallback)).toMatchObject({ type: "error", error: { code: "strict_pool_required" } });

    expect(await store.getBalance(body.account.id)).toBe(10_000_000);
    expect(await store.listJobsForAccount(body.account.id, 0, 10)).toEqual([]);
  });

  it("releases pool quota when job creation fails after admission", async () => {
    const { app, env, store } = makeApp();
    const now = Date.now();
    const { cookie, body } = await signup(app, env, "msg-quota-release@example.com");
    const pool = (
      await json<{ pool: { id: string } }>(
        await app.request(
          "/v1/pools",
          { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: JSON.stringify({ name: "Release" }) },
          env,
        ),
      )
    ).pool;
    const tokenRes = await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    const token = (await json<{ token: string }>(tokenRes)).token;
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const reg = await app.request(
      "/v1/host/register",
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ sell_idle: true, os: "linux",
          hostname: "box",
          runner: "llamacpp",
          models: ["neuronpool-tiny-chat"],
          pool_id: pool.id,
        }),
      },
      env,
    );
    const host = (await json<{ host: { id: string } }>(reg)).host;
    store.hostRoutingLoad = async () => [{ host_id: host.id, in_flight: 1_000, last_assigned_at: null }];
    const key = (
      await json<{ key: string }>(
        await app.request(
          "/v1/api-keys",
          {
            method: "POST",
            headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" },
            body: JSON.stringify({ pool_id: pool.id }),
          },
          env,
        ),
      )
    ).key;

    const res = await app.request(
      "/v1/messages",
      {
        method: "POST",
        headers: { "x-api-key": key, "Content-Type": "application/json", "X-NeuronPool-Route": "pool" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", max_tokens: 16, messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    expect(res.status).toBe(429);
    expect(await json(res)).toMatchObject({ type: "error", error: { message: "Every computer is busy. Try again in 10 seconds." } });
    expect(await store.getPoolDailyTokens(pool.id, utcDayId(now))).toBe(0);
    expect(await store.listJobsForAccount(body.account.id, 0, 10)).toEqual([]);
  });
});
