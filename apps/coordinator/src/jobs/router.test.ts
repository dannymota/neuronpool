import { openString, sealString, type SealedEnvelope } from "@neuronpool/shared";
import { x25519 } from "@noble/curves/ed25519.js";
import { describe, expect, it } from "vitest";
import { expireStale } from "../app";
import { creditAccount } from "../billing/metering";
import { json, makeApp, signup } from "../test-helpers";

async function linuxHost(app: ReturnType<typeof makeApp>["app"], env: ReturnType<typeof makeApp>["env"], cookie: string, model = "neuronpool-tiny-chat") {
  const tokenRes = await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
  const token = (await json<{ token: string }>(tokenRes)).token;
  const reg = await app.request(
    "/v1/host/register",
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ sell_idle: true, os: "linux", hostname: "box", runner: "llamacpp", models: [model] }),
    },
    env,
  );
  const host = (await json<{ host: { id: string } }>(reg)).host;
  return { token, host };
}

describe("job router", () => {
  it("leases a queued job to an online linux host and enforces concurrency 1", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env);
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed", Date.now());
    const { token, host } = await linuxHost(app, env, cookie);
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

    const keyRes = await app.request(
      "/v1/api-keys",
      { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: "{}" },
      env,
    );
    const apiKey = (await json<{ key: string }>(keyRes)).key;

    const pending = app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );

    let job1: { job: { id: string } | null } = { job: null };
    for (let i = 0; i < 40; i++) {
      const lease1 = await app.request(
        "/v1/host/lease",
        { method: "POST", headers: auth, body: JSON.stringify({ host_id: host.id }) },
        env,
      );
      job1 = await json<{ job: { id: string } | null }>(lease1);
      if (job1.job?.id) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(job1.job?.id).toBeTruthy();

    const lease2 = await app.request("/v1/host/lease", { method: "POST", headers: auth, body: JSON.stringify({ host_id: host.id }) }, env);
    expect((await json<{ job: null }>(lease2)).job).toBeNull();

    await app.request(
      `/v1/host/jobs/${job1.job!.id}/complete`,
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          result: { id: job1.job!.id, choices: [{ message: { role: "assistant", content: "hello" } }] },
          usage: { prompt_tokens: 4, completion_tokens: 2 },
        }),
      },
      env,
    );
    const completion = await pending;
    expect(completion.status).toBe(200);
    const payload = await json<{ choices: Array<{ message: { content: string } }> }>(completion);
    expect(payload.choices[0]?.message.content).toBe("hello");
  });

  it("streams chat completions through the lease path", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "stream@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-stream", Date.now());
    const { token, host } = await linuxHost(app, env, cookie);
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const keyRes = await app.request(
      "/v1/api-keys",
      { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: "{}" },
      env,
    );
    const apiKey = (await json<{ key: string }>(keyRes)).key;
    const pending = app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", stream: true, messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    let jobId = "";
    for (let i = 0; i < 40; i++) {
      const leased = await json<{ job: { id: string } | null }>(
        await app.request("/v1/host/lease", { method: "POST", headers: auth, body: JSON.stringify({ host_id: host.id }) }, env),
      );
      if (leased.job?.id) {
        jobId = leased.job.id;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(jobId).toBeTruthy();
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
    expect(text).toContain("hel");
    expect(text).toContain("[DONE]");
  });

  it("does not lease to an offline host", async () => {
    let now = 5_000_000;
    const { app, env, store } = makeApp({ now: () => now });
    const { cookie, body } = await signup(app, env, "off@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed", now);
    const { token, host } = await linuxHost(app, env, cookie);
    now += 46_000;
    const lease = await app.request(
      "/v1/host/lease",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ host_id: host.id }),
      },
      env,
    );
    expect((await json<{ job: null }>(lease)).job).toBeNull();
  });

  it("requeues a stale lease so another pull can take the job", async () => {
    let now = 8_000_000;
    const { app, env, store } = makeApp({ now: () => now });
    const { cookie, body } = await signup(app, env, "requeue@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed", now);
    const { token, host } = await linuxHost(app, env, cookie);
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const keyRes = await app.request(
      "/v1/api-keys",
      { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: "{}" },
      env,
    );
    const apiKey = (await json<{ key: string }>(keyRes)).key;
    const pending = app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    let jobId = "";
    for (let i = 0; i < 40; i++) {
      const leased = await json<{ job: { id: string } | null }>(
        await app.request("/v1/host/lease", { method: "POST", headers: auth, body: JSON.stringify({ host_id: host.id }) }, env),
      );
      if (leased.job?.id) {
        jobId = leased.job.id;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(jobId).toBeTruthy();
    await store.updateJob(jobId, { lease_expires_at: now + 1 }, now);
    now += 2;
    expect(await expireStale(store, now)).toBe(1);
    expect((await store.getJob(jobId))?.status).toBe("queued");
    const again = await json<{ job: { id: string } | null }>(
      await app.request("/v1/host/lease", { method: "POST", headers: auth, body: JSON.stringify({ host_id: host.id }) }, env),
    );
    expect(again.job?.id).toBe(jobId);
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
    expect((await pending).status).toBe(200);
  });

  it("returns 402 with checkout hint and 503 when no host advertises the model", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "quota@example.com");
    await linuxHost(app, env, (await signup(app, env, "quota-seller@example.com")).cookie);
    const keyRes = await app.request(
      "/v1/api-keys",
      { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: "{}" },
      env,
    );
    const apiKey = (await json<{ key: string }>(keyRes)).key;
    const poor = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    expect(poor.status).toBe(402);
    expect(await json(poor)).toMatchObject({
      error: { type: "insufficient_quota", code: "insufficient_credits", message: expect.stringContaining("Not enough credits. This request can cost up to $") },
    });

    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-quota", Date.now());
    const none = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "gpt-oss-20b", messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    expect(none.status).toBe(503);
    expect(await json(none)).toMatchObject({ error: { code: "no_hosts", type: "server_error" } });
  });

  it("leases neuronpool-tiny-chat to an online macos mlx host", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "macbuyer@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-mlx", Date.now());
    const tokenRes = await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    const token = (await json<{ token: string }>(tokenRes)).token;
    const reg = await app.request(
      "/v1/host/register",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ sell_idle: true, os: "macos", hostname: "mac", runner: "mlx", models: ["neuronpool-tiny-chat"] }),
      },
      env,
    );
    const host = (await json<{ host: { id: string; runner: string } }>(reg)).host;
    expect(host.runner).toBe("mlx");
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

    const keyRes = await app.request(
      "/v1/api-keys",
      { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: "{}" },
      env,
    );
    const apiKey = (await json<{ key: string }>(keyRes)).key;

    const pending = app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );

    let leased: { job: { id: string } | null } = { job: null };
    for (let i = 0; i < 40; i++) {
      const lease = await app.request(
        "/v1/host/lease",
        { method: "POST", headers: auth, body: JSON.stringify({ host_id: host.id }) },
        env,
      );
      leased = await json<{ job: { id: string } | null }>(lease);
      if (leased.job?.id) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(leased.job?.id).toBeTruthy();

    await app.request(
      `/v1/host/jobs/${leased.job!.id}/complete`,
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          result: { id: leased.job!.id, choices: [{ message: { role: "assistant", content: "mlx-hi" } }] },
          usage: { prompt_tokens: 2, completion_tokens: 2 },
        }),
      },
      env,
    );
    const completion = await pending;
    expect(completion.status).toBe(200);
    expect((await json<{ choices: Array<{ message: { content: string } }> }>(completion)).choices[0]?.message.content).toBe(
      "mlx-hi",
    );
  });

  it("returns 404 model_not_found (OpenAI shape) for a model outside the catalog", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "unknown@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-unknown", Date.now());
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
        body: JSON.stringify({ model: "totally-made-up-model", messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    expect(res.status).toBe(404);
    expect(await json(res)).toMatchObject({
      error: { code: "model_not_found", type: "invalid_request_error" },
    });
  });
});

describe("pool routing", () => {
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

  it("runs a pool job for free even with zero buyer credits", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "poolfree@example.com");
    const pool = await makePool(app, env, cookie);
    const token = (await json<{ token: string }>(await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env))).token;
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const reg = await app.request(
      "/v1/host/register",
      { method: "POST", headers: auth, body: JSON.stringify({ sell_idle: true, os: "linux", hostname: "box", runner: "llamacpp", models: ["neuronpool-tiny-chat"], pool_id: pool.id }) },
      env,
    );
    const host = (await json<{ host: { id: string } }>(reg)).host;
    const apiKey = await poolKey(app, env, cookie, pool.id);

    expect(await store.getBalance(body.account.id)).toBe(0);

    const pending = app.request(
      "/v1/chat/completions",
      { method: "POST", headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" }, body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "hi" }] }) },
      env,
    );
    const jobId = await drainLease(app, env, auth, host.id);
    expect(jobId).toBeTruthy();
    await app.request(
      `/v1/host/jobs/${jobId}/complete`,
      { method: "POST", headers: auth, body: JSON.stringify({ result: { id: jobId, choices: [{ message: { role: "assistant", content: "yo" } }] }, usage: { prompt_tokens: 3, completion_tokens: 2 } }) },
      env,
    );
    const res = await pending;
    expect(res.status).toBe(200);
    expect((await json<{ choices: Array<{ message: { content: string } }> }>(res)).choices[0]?.message.content).toBe("yo");
    expect(await store.getBalance(body.account.id)).toBe(0);
  });

  it("records pool_usage and returns the X-NeuronPool-Pool header on a completed pool job", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "poolusage@example.com");
    const pool = await makePool(app, env, cookie);
    const token = (await json<{ token: string }>(await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env))).token;
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const reg = await app.request(
      "/v1/host/register",
      { method: "POST", headers: auth, body: JSON.stringify({ sell_idle: true, os: "linux", hostname: "box", runner: "llamacpp", models: ["neuronpool-tiny-chat"], pool_id: pool.id }) },
      env,
    );
    const host = (await json<{ host: { id: string } }>(reg)).host;
    const apiKey = await poolKey(app, env, cookie, pool.id);

    const pending = app.request(
      "/v1/chat/completions",
      { method: "POST", headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "X-NeuronPool-Route": "pool" }, body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "hi" }] }) },
      env,
    );
    const jobId = await drainLease(app, env, auth, host.id);
    expect(jobId).toBeTruthy();
    await app.request(
      `/v1/host/jobs/${jobId}/complete`,
      { method: "POST", headers: auth, body: JSON.stringify({ result: { id: jobId, choices: [{ message: { role: "assistant", content: "ok" } }] }, usage: { prompt_tokens: 7, completion_tokens: 4 } }) },
      env,
    );
    const res = await pending;
    expect(res.status).toBe(200);
    expect(res.headers.get("X-NeuronPool-Pool")).toBe(pool.id);

    const usage = await store.listPoolUsage(pool.id, 0);
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({
      pool_id: pool.id,
      account_id: body.account.id,
      host_id: host.id,
      model: "neuronpool-tiny-chat",
      prompt_tokens: 7,
      completion_tokens: 4,
    });
  });

  it("sets the X-NeuronPool-Pool header on a streamed pool job", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "poolstream@example.com");
    const pool = await makePool(app, env, cookie);
    const token = (await json<{ token: string }>(await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env))).token;
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const reg = await app.request(
      "/v1/host/register",
      { method: "POST", headers: auth, body: JSON.stringify({ sell_idle: true, os: "linux", hostname: "box", runner: "llamacpp", models: ["neuronpool-tiny-chat"], pool_id: pool.id }) },
      env,
    );
    const host = (await json<{ host: { id: string } }>(reg)).host;
    const apiKey = await poolKey(app, env, cookie, pool.id);

    const pending = app.request(
      "/v1/chat/completions",
      { method: "POST", headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" }, body: JSON.stringify({ model: "neuronpool-tiny-chat", stream: true, messages: [{ role: "user", content: "hi" }] }) },
      env,
    );
    const jobId = await drainLease(app, env, auth, host.id);
    expect(jobId).toBeTruthy();
    await app.request(`/v1/host/jobs/${jobId}/push`, { method: "POST", headers: auth, body: JSON.stringify({ content: "hi" }) }, env);
    await app.request(
      `/v1/host/jobs/${jobId}/complete`,
      { method: "POST", headers: auth, body: JSON.stringify({ result: { id: jobId, choices: [{ message: { role: "assistant", content: "hi" } }] }, usage: { prompt_tokens: 1, completion_tokens: 1 } }) },
      env,
    );
    const res = await pending;
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(res.headers.get("X-NeuronPool-Pool")).toBe(pool.id);
  });

  it("routes an explicit self request to the caller's own host for free", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "selffree@example.com");
    const token = (await json<{ token: string }>(await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env))).token;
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
      { method: "POST", headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "X-NeuronPool-Route": "self" }, body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "hi" }] }) },
      env,
    );
    const jobId = await drainLease(app, env, auth, host.id);
    expect(jobId).toBeTruthy();
    await app.request(
      `/v1/host/jobs/${jobId}/complete`,
      { method: "POST", headers: auth, body: JSON.stringify({ result: { id: jobId, choices: [{ message: { role: "assistant", content: "self-hi" } }] }, usage: { prompt_tokens: 1, completion_tokens: 1 } }) },
      env,
    );
    const res = await pending;
    expect(res.status).toBe(200);
    expect(await store.getBalance(body.account.id)).toBe(0);
  });

  it("prefer-pool with no pool host and no credits returns 402 with pool_hosts_online 0", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "preferpool@example.com");
    await linuxHost(app, env, (await signup(app, env, "preferpool-seller@example.com")).cookie);
    const pool = await makePool(app, env, cookie, { name: "Squad", allow_public_spend: true });
    const apiKey = await poolKey(app, env, cookie, pool.id);

    const res = await app.request(
      "/v1/chat/completions",
      { method: "POST", headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" }, body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "hi" }] }) },
      env,
    );
    expect(res.status).toBe(402);
    expect(await json(res)).toMatchObject({ error: { type: "insufficient_quota", pool_hosts_online: 0 } });
  });

  it("does not spend on public when prefer-pool's pool disallows public spend", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "nospend@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-nospend", Date.now());
    const pool = await makePool(app, env, cookie, { name: "Squad" });
    const apiKey = await poolKey(app, env, cookie, pool.id);

    const token = (await json<{ token: string }>(await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env))).token;
    await app.request(
      "/v1/host/register",
      { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ sell_idle: true, os: "linux", hostname: "public-box", runner: "llamacpp", models: ["neuronpool-tiny-chat"] }) },
      env,
    );

    const res = await app.request(
      "/v1/chat/completions",
      { method: "POST", headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" }, body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "hi" }] }) },
      env,
    );
    expect(res.status).toBe(503);
    expect(await json(res)).toMatchObject({ error: { code: "no_pool_hosts", pool_hosts_online: 0 } });
    expect(await store.getBalance(body.account.id)).toBe(10_000_000);
  });
});

describe("sell-idle toggle", () => {
  it("lets a host owner opt in and back out; only the owner may toggle", async () => {
    const { app, env, store } = makeApp();
    const { cookie } = await signup(app, env, "idle-owner@example.com");
    const { host } = await linuxHost(app, env, cookie);
    const owner = { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" };

    const on = await app.request(
      `/v1/hosts/${host.id}/sell-idle`,
      { method: "POST", headers: owner, body: JSON.stringify({ sell_idle: true }) },
      env,
    );
    expect(on.status).toBe(200);
    expect(await json<{ host: { sell_idle: number } }>(on)).toMatchObject({ host: { id: host.id, sell_idle: 1 } });
    expect((await store.getHost(host.id))?.sell_idle).toBe(1);
    const listedOn = await json<{ hosts: Array<{ id: string; sell_idle: number }> }>(
      await app.request("/v1/hosts", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env),
    );
    expect(listedOn.hosts.find((h) => h.id === host.id)?.sell_idle).toBe(1);

    const off = await app.request(
      `/v1/hosts/${host.id}/sell-idle`,
      { method: "POST", headers: owner, body: JSON.stringify({ sell_idle: false }) },
      env,
    );
    expect(off.status).toBe(200);
    expect((await store.getHost(host.id))?.sell_idle).toBe(0);

    const { cookie: otherCookie } = await signup(app, env, "idle-stranger@example.com");
    const stranger = await app.request(
      `/v1/hosts/${host.id}/sell-idle`,
      { method: "POST", headers: { Cookie: `neuronpool_session=${otherCookie}`, "Content-Type": "application/json" }, body: "{}" },
      env,
    );
    expect(stranger.status).toBe(404);
    expect((await store.getHost(host.id))?.sell_idle).toBe(0);

    const anon = await app.request(
      `/v1/hosts/${host.id}/sell-idle`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" },
      env,
    );
    expect(anon.status).toBe(401);
  });
});

describe("/v1/models catalog", () => {
  it("lists only catalog models advertised by an online host, with pricing and provider count", async () => {
    const now = 2_000_000;
    const { app, env, store } = makeApp({ now: () => now });
    const { cookie } = await signup(app, env, "catalog@example.com");
    const tokenRes = await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    const token = (await json<{ token: string }>(tokenRes)).token;
    await app.request(
      "/v1/host/register",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ sell_idle: true, os: "linux", hostname: "box", runner: "llamacpp", models: ["gpt-oss-20b", "not-in-catalog"] }),
      },
      env,
    );

    const res = await app.request("/v1/models", {}, env);
    expect(res.status).toBe(200);
    const listed = await json<{
      object: string;
      data: Array<{ id: string; context_length: number; pricing: Record<string, number>; providers_online: number }>;
    }>(res);
    expect(listed.object).toBe("list");
    const ids = listed.data.map((m) => m.id);
    expect(ids).toEqual(["gpt-oss-20b"]);
    const gpt = listed.data[0]!;
    expect(gpt.context_length).toBe(32768);
    expect(gpt.providers_online).toBe(1);
    expect(gpt.pricing).toMatchObject({
      input_microusd_per_token: 15000,
      output_microusd_per_token: 70000,
      input: 0.015,
      output: 0.07,
    });
  });

  it("omits a catalog model whose only host has it installed but not resident", async () => {
    const now = 2_100_000;
    const { app, env } = makeApp({ now: () => now });
    const { cookie } = await signup(app, env, "cold-catalog@example.com");
    const tokenRes = await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    const token = (await json<{ token: string }>(tokenRes)).token;
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const reg = await app.request(
      "/v1/host/register",
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ sell_idle: true, os: "linux", hostname: "box", runner: "llamacpp", models: ["gpt-oss-20b"], resident: [] }),
      },
      env,
    );
    expect(reg.status).toBe(200);
    const host = (await json<{ host: { id: string } }>(reg)).host;

    const cold = await app.request("/v1/models", {}, env);
    expect((await json<{ data: Array<{ id: string }> }>(cold)).data.map((m) => m.id)).toEqual([]);

    await app.request(
      "/v1/host/heartbeat",
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ host_id: host.id, models: ["gpt-oss-20b"], resident: ["gpt-oss-20b"] }),
      },
      env,
    );
    const warm = await app.request("/v1/models", {}, env);
    const listed = await json<{ data: Array<{ id: string; providers_online: number }> }>(warm);
    expect(listed.data.map((m) => m.id)).toEqual(["gpt-oss-20b"]);
    expect(listed.data[0]?.providers_online).toBe(1);
  });

  it("omits catalog models whose only host is offline", async () => {
    let now = 3_000_000;
    const { app, env, store } = makeApp({ now: () => now });
    const { cookie } = await signup(app, env, "offline@example.com");
    const tokenRes = await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    const token = (await json<{ token: string }>(tokenRes)).token;
    await app.request(
      "/v1/host/register",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ sell_idle: true, os: "linux", hostname: "box", runner: "llamacpp", models: ["gpt-oss-20b"] }),
      },
      env,
    );
    now += 160_000;
    const res = await app.request("/v1/models", {}, env);
    expect((await json<{ data: unknown[] }>(res)).data).toEqual([]);
    void store;
  });
});

describe("reserve on max_tokens", () => {
  it("returns 402 when a large max_tokens reserve exceeds a small balance", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "f3-402@example.com");
    await creditAccount(store, body.account.id, 150, "credit_pack", "seed-f3", Date.now());
    const seller = await linuxHost(app, env, (await signup(app, env, "f3-seller@example.com")).cookie, "gpt-oss-20b");
    const keyRes = await app.request(
      "/v1/api-keys",
      { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: "{}" },
      env,
    );
    const apiKey = (await json<{ key: string }>(keyRes)).key;
    const big = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "gpt-oss-20b", max_tokens: 32000, messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    expect(big.status).toBe(402);
    expect(await json(big)).toMatchObject({ error: { type: "insufficient_quota" } });

    const small = app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "gpt-oss-20b", max_tokens: 1, messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    const auth = { Authorization: `Bearer ${seller.token}`, "Content-Type": "application/json" };
    let leased: string | null = null;
    for (let turn = 0; turn < 200 && !leased; turn += 1) {
      leased = (await json<{ job: { id: string } | null }>(await app.request("/v1/host/lease", { method: "POST", headers: auth, body: JSON.stringify({ host_id: seller.host.id }) }, env))).job?.id ?? null;
      if (!leased) await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(leased).not.toBeNull();
    await app.request(`/v1/host/jobs/${leased}/fail`, { method: "POST", headers: auth, body: JSON.stringify({ error: "engine_stopped" }) }, env);
    expect((await small).status).toBe(502);
  });

  it("forwards the capped max_tokens to the leased host", async () => {
    const now = 4_000_000;
    const { app, env, store } = makeApp({ now: () => now });
    const { cookie, body } = await signup(app, env, "f3-forward@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-f3-forward", now);
    const tokenRes = await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    const token = (await json<{ token: string }>(tokenRes)).token;
    const reg = await app.request(
      "/v1/host/register",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ sell_idle: true, os: "linux", hostname: "box", runner: "llamacpp", models: ["gpt-oss-20b"] }),
      },
      env,
    );
    const host = (await json<{ host: { id: string } }>(reg)).host;
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const keyRes = await app.request(
      "/v1/api-keys",
      { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: "{}" },
      env,
    );
    const apiKey = (await json<{ key: string }>(keyRes)).key;

    const pending = app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "gpt-oss-20b", max_tokens: 320_000, messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );

    let leased: { job: { id: string; request: { max_tokens?: number } } | null } = { job: null };
    for (let i = 0; i < 40; i++) {
      const res = await app.request("/v1/host/lease", { method: "POST", headers: auth, body: JSON.stringify({ host_id: host.id }) }, env);
      leased = await json<{ job: { id: string; request: { max_tokens?: number } } | null }>(res);
      if (leased.job?.id) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(leased.job?.request.max_tokens).toBe(32_768);

    await app.request(
      `/v1/host/jobs/${leased.job!.id}/complete`,
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          result: { id: leased.job!.id, choices: [{ message: { role: "assistant", content: "ok" } }] },
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
      },
      env,
    );
    expect((await pending).status).toBe(200);
  });
});

describe("sealed job payloads", () => {
  function b64(bytes: Uint8Array): string {
    let s = "";
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s);
  }

  async function sealedHost(
    app: ReturnType<typeof makeApp>["app"],
    env: ReturnType<typeof makeApp>["env"],
    cookie: string,
  ) {
    const sealPriv = x25519.utils.randomSecretKey();
    const sealPub = b64(x25519.getPublicKey(sealPriv));
    const tokenRes = await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    const token = (await json<{ token: string }>(tokenRes)).token;
    const reg = await app.request(
      "/v1/host/register",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ sell_idle: true, os: "linux",
          hostname: "sealed-box",
          runner: "llamacpp",
          models: ["neuronpool-tiny-chat"],
          seal_pubkey: sealPub,
        }),
      },
      env,
    );
    const host = (await json<{ host: { id: string } }>(reg)).host;
    return { token, host, sealPriv };
  }

  async function apiKeyFor(
    app: ReturnType<typeof makeApp>["app"],
    env: ReturnType<typeof makeApp>["env"],
    cookie: string,
  ) {
    const keyRes = await app.request(
      "/v1/api-keys",
      { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: "{}" },
      env,
    );
    return (await json<{ key: string }>(keyRes)).key;
  }

  it("seals the buyer request to the host key and relays sealed chunks back (stream)", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "sealed-stream@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-sealed-stream", Date.now());
    const { token, host, sealPriv } = await sealedHost(app, env, cookie);
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const apiKey = await apiKeyFor(app, env, cookie);

    const secret = "sealed-secret-prompt-xyz";
    const pending = app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", stream: true, messages: [{ role: "user", content: secret }] }),
      },
      env,
    );

    let leased: { job: { id: string; request: unknown } | null } = { job: null };
    for (let i = 0; i < 40; i++) {
      leased = await json<{ job: { id: string; request: unknown } | null }>(
        await app.request("/v1/host/lease", { method: "POST", headers: auth, body: JSON.stringify({ host_id: host.id }) }, env),
      );
      if (leased.job?.id) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const jobId = leased.job!.id;
    expect(jobId).toBeTruthy();

    const stored = await store.getJob(jobId);
    expect(stored?.request_json).not.toContain(secret);
    const envelope = JSON.parse(stored!.request_json) as { sealed: SealedEnvelope; coordinator_epk: string };
    expect(envelope.sealed.epk).toBeTruthy();
    expect(envelope.sealed.ct).toBeTruthy();
    expect(envelope.coordinator_epk).toBeTruthy();
    expect(stored?.assigned_host_id).toBe(host.id);

    const leaseReq = leased.job!.request as { sealed: SealedEnvelope; coordinator_epk: string };
    const openedRequest = JSON.parse(openString(sealPriv, leaseReq.sealed)) as { messages: Array<{ content: string }> };
    expect(openedRequest.messages[0]!.content).toBe(secret);

    const epk = leaseReq.coordinator_epk;
    await app.request(
      `/v1/host/jobs/${jobId}/push`,
      { method: "POST", headers: auth, body: JSON.stringify({ sealed: sealString(epk, "sealed-") }) },
      env,
    );
    await app.request(
      `/v1/host/jobs/${jobId}/push`,
      { method: "POST", headers: auth, body: JSON.stringify({ sealed: sealString(epk, "reply") }) },
      env,
    );
    const result = { id: jobId, object: "chat.completion", choices: [{ message: { role: "assistant", content: "sealed-reply" } }] };
    await app.request(
      `/v1/host/jobs/${jobId}/complete`,
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ sealed: sealString(epk, JSON.stringify(result)), usage: { prompt_tokens: 3, completion_tokens: 2 } }),
      },
      env,
    );

    const res = await pending;
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const text = await res.text();
    expect(text).toContain("sealed-");
    expect(text).toContain("reply");
    expect(text).toContain("[DONE]");

    const done = await store.getJob(jobId);
    expect(done?.result_json).not.toContain("sealed-reply");
    expect(done?.status).toBe("completed");
  });

  it("decrypts the sealed result for a non-streaming buyer", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "sealed-json@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-sealed-json", Date.now());
    const { token, host, sealPriv } = await sealedHost(app, env, (await signup(app, env, "computers@example.com")).cookie);
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const apiKey = await apiKeyFor(app, env, cookie);

    const pending = app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "X-NeuronPool-Route": "public" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "seal me" }] }),
      },
      env,
    );

    let jobId = "";
    let leaseReq: { sealed: SealedEnvelope; coordinator_epk: string } | null = null;
    for (let i = 0; i < 40; i++) {
      const leased = await json<{ job: { id: string; request: unknown } | null }>(
        await app.request("/v1/host/lease", { method: "POST", headers: auth, body: JSON.stringify({ host_id: host.id }) }, env),
      );
      if (leased.job?.id) {
        jobId = leased.job.id;
        leaseReq = leased.job.request as { sealed: SealedEnvelope; coordinator_epk: string };
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(jobId).toBeTruthy();
    expect(openString(sealPriv, leaseReq!.sealed)).toContain("seal me");

    const result = {
      id: jobId,
      object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content: "unsealed-answer" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 },
    };
    await app.request(
      `/v1/host/jobs/${jobId}/complete`,
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          sealed: sealString(leaseReq!.coordinator_epk, JSON.stringify(result)),
          usage: { prompt_tokens: 2, completion_tokens: 2 },
        }),
      },
      env,
    );

    const res = await pending;
    expect(res.status).toBe(200);
    const payload = await json<{ choices: Array<{ message: { content: string } }> }>(res);
    expect(payload.choices[0]?.message.content).toBe("unsealed-answer");
    const done = await store.getJob(jobId);
    expect(done?.result_json).not.toContain("unsealed-answer");
    expect(done?.gross_microusd).toBeTruthy();
  });

  it("keeps the unsealed path for a host without a seal key", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "legacy-host@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-legacy", Date.now());
    const tokenRes = await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    const token = (await json<{ token: string }>(tokenRes)).token;
    await app.request(
      "/v1/host/register",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ sell_idle: true, os: "linux", hostname: "legacy", runner: "llamacpp", models: ["neuronpool-tiny-chat"] }),
      },
      env,
    );
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const apiKey = await apiKeyFor(app, env, cookie);

    const pending = app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "plain hi" }] }),
      },
      env,
    );

    type LeaseReq = { messages?: Array<{ content: string }>; sealed?: unknown };
    const hostId = (await store.listHosts())[0]!.id;
    let jobId = "";
    let request: LeaseReq | null = null;
    for (let i = 0; i < 40; i++) {
      const leased = await json<{ job: { id: string; request: LeaseReq } | null }>(
        await app.request("/v1/host/lease", { method: "POST", headers: auth, body: JSON.stringify({ host_id: hostId }) }, env),
      );
      if (leased.job?.id) {
        jobId = leased.job.id;
        request = leased.job.request;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(jobId).toBeTruthy();
    expect(request!.sealed).toBeUndefined();
    expect(request!.messages?.[0]?.content).toBe("plain hi");
    const stored = await store.getJob(jobId);
    expect(stored?.assigned_host_id).toBe(hostId);

    await app.request(
      `/v1/host/jobs/${jobId}/complete`,
      { method: "POST", headers: auth, body: JSON.stringify({ result: { id: jobId, choices: [{ message: { role: "assistant", content: "plain-pong" } }] }, usage: { prompt_tokens: 1, completion_tokens: 1 } }) },
      env,
    );
    const res = await pending;
    expect((await json<{ choices: Array<{ message: { content: string } }> }>(res)).choices[0]?.message.content).toBe("plain-pong");
  });
});

describe("router v2: concurrency + scored assignment", () => {
  function b64(bytes: Uint8Array): string {
    let s = "";
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s);
  }

  async function apiKeyFor(
    app: ReturnType<typeof makeApp>["app"],
    env: ReturnType<typeof makeApp>["env"],
    cookie: string,
  ) {
    const res = await app.request(
      "/v1/api-keys",
      { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: "{}" },
      env,
    );
    return (await json<{ key: string }>(res)).key;
  }

  it("leases two jobs at once to a max_concurrency = 2 host", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "cc2@example.com");
    await creditAccount(store, body.account.id, 100_000_000, "credit_pack", "seed-cc2", Date.now());
    const { token, host } = await linuxHost(app, env, cookie);
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const stored = await store.getHost(host.id);
    await store.upsertHost({ ...stored!, max_concurrency: 2 });

    const apiKey = await apiKeyFor(app, env, cookie);
    const chat = () =>
      app.request(
        "/v1/chat/completions",
        {
          method: "POST",
          headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
          body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "hi" }] }),
        },
        env,
      );
    const pendingA = chat();
    const pendingB = chat();

    const leases: string[] = [];
    for (let i = 0; i < 80 && leases.length < 2; i++) {
      const leased = await json<{ job: { id: string } | null }>(
        await app.request("/v1/host/lease", { method: "POST", headers: auth, body: JSON.stringify({ host_id: host.id }) }, env),
      );
      if (leased.job?.id && !leases.includes(leased.job.id)) leases.push(leased.job.id);
      else await new Promise((r) => setTimeout(r, 20));
    }
    expect(leases).toHaveLength(2);
    const third = await json<{ job: { id: string } | null }>(
      await app.request("/v1/host/lease", { method: "POST", headers: auth, body: JSON.stringify({ host_id: host.id }) }, env),
    );
    expect(third.job).toBeNull();

    for (const jobId of leases) {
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
    }
    expect((await pendingA).status).toBe(200);
    expect((await pendingB).status).toBe(200);
  });

  it("assigns a public sealed job to the highest-scoring host", async () => {
    const { x25519 } = await import("@noble/curves/ed25519.js");
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "scored@example.com");
    await creditAccount(store, body.account.id, 100_000_000, "credit_pack", "seed-scored", Date.now());

    const computers = (await signup(app, env, "computers@example.com")).cookie;
    async function sealedHost(hostname: string) {
      const sealPriv = x25519.utils.randomSecretKey();
      const sealPub = b64(x25519.getPublicKey(sealPriv));
      const tokenRes = await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${computers}` } }, env);
      const token = (await json<{ token: string }>(tokenRes)).token;
      const reg = await app.request(
        "/v1/host/register",
        {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ sell_idle: true, os: "linux", hostname, runner: "llamacpp", models: ["neuronpool-tiny-chat"], seal_pubkey: sealPub }),
        },
        env,
      );
      const host = (await json<{ host: { id: string } }>(reg)).host;
      return { token, host, sealPriv };
    }

    const strong = await sealedHost("strong-box");
    const weak = await sealedHost("weak-box");
    await store.updateHostReputation(strong.host.id, { reputation: 85 }, Date.now());

    const apiKey = await apiKeyFor(app, env, cookie);
    const pending = app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "X-NeuronPool-Route": "public" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "route me" }] }),
      },
      env,
    );

    let jobId = "";
    for (let i = 0; i < 80; i++) {
      const latest = [...store.jobs.values()].at(-1);
      if (latest && latest.status === "queued") {
        jobId = latest.id;
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(jobId).toBeTruthy();
    const stored = await store.getJob(jobId);
    expect(stored?.assigned_host_id).toBe(strong.host.id);

    const weakAuth = { Authorization: `Bearer ${weak.token}`, "Content-Type": "application/json" };
    const weakLease = await json<{ job: { id: string } | null }>(
      await app.request("/v1/host/lease", { method: "POST", headers: weakAuth, body: JSON.stringify({ host_id: weak.host.id }) }, env),
    );
    expect(weakLease.job).toBeNull();

    const strongAuth = { Authorization: `Bearer ${strong.token}`, "Content-Type": "application/json" };
    let leaseReq: { sealed: SealedEnvelope; coordinator_epk: string } | null = null;
    for (let i = 0; i < 80; i++) {
      const leased = await json<{ job: { id: string; request: unknown } | null }>(
        await app.request("/v1/host/lease", { method: "POST", headers: strongAuth, body: JSON.stringify({ host_id: strong.host.id }) }, env),
      );
      if (leased.job?.id) {
        leaseReq = leased.job.request as { sealed: SealedEnvelope; coordinator_epk: string };
        break;
      }
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(leaseReq).not.toBeNull();
    expect(openString(strong.sealPriv, leaseReq!.sealed)).toContain("route me");

    const result = { id: jobId, object: "chat.completion", choices: [{ message: { role: "assistant", content: "scored-ok" } }] };
    await app.request(
      `/v1/host/jobs/${jobId}/complete`,
      {
        method: "POST",
        headers: strongAuth,
        body: JSON.stringify({ sealed: sealString(leaseReq!.coordinator_epk, JSON.stringify(result)), usage: { prompt_tokens: 2, completion_tokens: 2 } }),
      },
      env,
    );
    const res = await pending;
    expect(res.status).toBe(200);
    expect((await json<{ choices: Array<{ message: { content: string } }> }>(res)).choices[0]?.message.content).toBe("scored-ok");
  });
});

describe("early 429 under load", () => {
  it("returns 429 rather than queueing behind a computer that is taken", { timeout: 40_000 }, async () => {
    const { app, env, store } = makeApp({ firstTokenDeadlineMs: 30_000 });
    const { cookie, body } = await signup(app, env, "router-429@example.com");
    await creditAccount(store, body.account.id, 100_000_000, "credit_pack", "seed-r429", Date.now());
    const { token, host } = await linuxHost(app, env, (await signup(app, env, "computers@example.com")).cookie);
    const apiKey = (await json<{ key: string }>(
      await app.request(
        "/v1/api-keys",
        { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: "{}" },
        env,
      ),
    )).key;
    const chat = () =>
      app.request(
        "/v1/chat/completions",
        {
          method: "POST",
          headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "X-NeuronPool-Route": "public" },
          body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "hi" }] }),
        },
        env,
      );

    const pendingA = chat();
    for (let i = 0; i < 400; i++) {
      if ((await store.queueDepth("neuronpool-tiny-chat")) >= 1) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(await store.queueDepth("neuronpool-tiny-chat")).toBe(1);

    const second = await chat();
    expect(second.status).toBe(429);
    expect(second.headers.get("Retry-After")).toBeTruthy();

    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    {
      let jobId = "";
      for (let i = 0; i < 400; i++) {
        const leased = await json<{ job: { id: string } | null }>(
          await app.request("/v1/host/lease", { method: "POST", headers: auth, body: JSON.stringify({ host_id: host.id }) }, env),
        );
        if (leased.job?.id) {
          jobId = leased.job.id;
          break;
        }
        await new Promise((r) => setTimeout(r, 20));
      }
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
    }
    expect((await pendingA).status).toBe(200);
  });
});

describe("policy engine", () => {
  const cookieHeaders = (cookie: string) => ({ Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" });

  async function orgKey(
    app: ReturnType<typeof makeApp>["app"],
    env: ReturnType<typeof makeApp>["env"],
    store: ReturnType<typeof makeApp>["store"],
    email: string,
  ) {
    const { cookie, body } = await signup(app, env, email);
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", `seed-${email}`, Date.now());
    const org = (
      await json<{ org: { id: string } }>(
        await app.request("/v1/orgs", { method: "POST", headers: cookieHeaders(cookie), body: JSON.stringify({ name: "Acme" }) }, env),
      )
    ).org;
    const created = await json<{ key: string; id: string }>(
      await app.request(
        "/v1/api-keys",
        { method: "POST", headers: cookieHeaders(cookie), body: JSON.stringify({ name: "org", org_id: org.id }) },
        env,
      ),
    );
    return { cookie, org, apiKey: created.key, keyId: created.id };
  }

  it("returns 403 model_not_allowed when the org allowlist excludes the catalog model", async () => {
    const { app, env, store } = makeApp();
    const { cookie, org, apiKey } = await orgKey(app, env, store, "allowlist@example.com");
    const put = await app.request(
      `/v1/orgs/${org.id}/policy`,
      {
        method: "PUT",
        headers: cookieHeaders(cookie),
        body: JSON.stringify({ models: { allow: ["llama-3.2-1b-instruct"] } }),
      },
      env,
    );
    expect(put.status).toBe(200);
    expect((await json<{ policy: { version: number } }>(put)).policy.version).toBe(1);

    const res = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    expect(res.status).toBe(403);
    expect(await json(res)).toMatchObject({
      error: { code: "model_not_allowed", type: "invalid_request_error", reason: "model_not_allowed" },
    });
  });

  it("returns 403 policy_denied when the key is embeddings-only", async () => {
    const { app, env, store } = makeApp();
    const { cookie, org, apiKey, keyId } = await orgKey(app, env, store, "scope@example.com");
    const scoped = await app.request(
      `/v1/orgs/${org.id}/keys/${keyId}/scopes`,
      { method: "PUT", headers: cookieHeaders(cookie), body: JSON.stringify({ scopes: ["embeddings"] }) },
      env,
    );
    expect(scoped.status).toBe(200);

    const res = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    expect(res.status).toBe(403);
    expect(await json(res)).toMatchObject({
      error: { code: "policy_denied", type: "invalid_request_error", reason: "scope" },
    });
  });

  it("invokes the DLP hook and 403s a blocked prompt", async () => {
    let invoked = 0;
    const { defaultDlpHook } = await import("../accounts/policy");
    const { app, env, store } = makeApp({
      dlp: {
        async inspect(input) {
          invoked += 1;
          return defaultDlpHook.inspect(input);
        },
      },
    });
    const { cookie, org, apiKey } = await orgKey(app, env, store, "dlp@example.com");
    await app.request(
      `/v1/orgs/${org.id}/policy`,
      {
        method: "PUT",
        headers: cookieHeaders(cookie),
        body: JSON.stringify({ dlp: { rules: [{ id: "no-secret", pattern: "SECRET", action: "block" }] } }),
      },
      env,
    );

    const res = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "leak SECRET" }] }),
      },
      env,
    );
    expect(invoked).toBe(1);
    expect(res.status).toBe(403);
    expect(await json(res)).toMatchObject({
      error: { code: "policy_denied", type: "invalid_request_error", reason: "dlp" },
    });
  });
});

describe("unverifiable hosts at admission", () => {
  it("never pre-assigns a public billed job to an unverifiable host — the lease would refuse it and the buyer would wait out JOB_WAIT_MS", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "unverifiable-host@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-unverifiable", Date.now());
    const { host } = await linuxHost(app, env, cookie);
    await store.updateHostUnverifiable(host.id, 1, Date.now());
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
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "X-NeuronPool-Route": "public" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    expect(res.status).toBe(503);
    expect((await json<{ error: { message: string } }>(res)).error.message).toContain("No computer online has this model");
    expect(await store.queueDepth("neuronpool-tiny-chat")).toBe(0);
  });
});

describe("org policy min_trust is a routing floor", () => {
  it("a policy asking for hardware trust denies the org key's public jobs even without a header", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "policy-floor@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-floor", Date.now());
    await linuxHost(app, env, cookie);
    const orgRes = await app.request(
      "/v1/orgs",
      { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: JSON.stringify({ name: "Floor", plan: "enterprise" }) },
      env,
    );
    const { org } = await json<{ org: { id: string } }>(orgRes);
    const policy = await app.request(
      `/v1/orgs/${org.id}/policy`,
      { method: "PUT", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: JSON.stringify({ min_trust: "hardware" }) },
      env,
    );
    expect(policy.status).toBeLessThan(300);
    const keyRes = await app.request(
      "/v1/api-keys",
      { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: JSON.stringify({ name: "org", org_id: org.id }) },
      env,
    );
    const apiKey = (await json<{ key: string }>(keyRes)).key;
    const res = await app.request(
      "/v1/chat/completions",
      { method: "POST", headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" }, body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "hi" }] }) },
      env,
    );
    expect(res.status).toBe(503);
    expect((await json<{ error: { message: string } }>(res)).error.message).toContain("hardware");
  });
});

describe("org policy min_trust floor follows the pool's org for a pool-only key", () => {
  async function poolOnlyKeyUnderOrgFloor(email: string) {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, email);
    const headers = { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" };
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", `seed-${email}`, Date.now());
    await linuxHost(app, env, cookie);
    const orgRes = await app.request(
      "/v1/orgs",
      { method: "POST", headers, body: JSON.stringify({ name: "Floor", plan: "enterprise" }) },
      env,
    );
    const { org } = await json<{ org: { id: string } }>(orgRes);
    const policy = await app.request(
      `/v1/orgs/${org.id}/policy`,
      { method: "PUT", headers, body: JSON.stringify({ min_trust: "hardware" }) },
      env,
    );
    expect(policy.status).toBeLessThan(300);
    const poolRes = await app.request(
      "/v1/pools",
      { method: "POST", headers, body: JSON.stringify({ name: "Squad", org_id: org.id, allow_public_spend: true }) },
      env,
    );
    expect(poolRes.status).toBe(201);
    const { pool } = await json<{ pool: { id: string } }>(poolRes);
    const keyRes = await app.request(
      "/v1/api-keys",
      { method: "POST", headers, body: JSON.stringify({ name: "pool-only", pool_id: pool.id }) },
      env,
    );
    const apiKey = (await json<{ key: string }>(keyRes)).key;
    return { app, env, store, apiKey, accountId: body.account.id };
  }

  const chat = (apiKey: string, extra: Record<string, string> = {}) => ({
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", ...extra },
    body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "hi" }] }),
  });

  it("prefer-pool public fallback is held to the pool org's hardware floor", async () => {
    const { app, env, store, apiKey, accountId } = await poolOnlyKeyUnderOrgFloor("pool-only-floor@example.com");
    const res = await app.request("/v1/chat/completions", chat(apiKey), env);
    expect(res.status).toBe(503);
    expect((await json<{ error: { message: string } }>(res)).error.message).toBe("No computer online passes the \"hardware\" check. Try again later, or lower the check.");
    expect(await store.queueDepth("neuronpool-tiny-chat")).toBe(0);
    expect(await store.getBalance(accountId)).toBe(10_000_000);
  });

  it("an explicit X-NeuronPool-Route: public on the pool-only key hits the same floor", async () => {
    const { app, env, apiKey } = await poolOnlyKeyUnderOrgFloor("pool-only-floor-public@example.com");
    const res = await app.request("/v1/chat/completions", chat(apiKey, { "X-NeuronPool-Route": "public" }), env);
    expect(res.status).toBe(503);
    expect((await json<{ error: { message: string } }>(res)).error.message).toBe("No computer online passes the \"hardware\" check. Try again later, or lower the check.");
  });

  it("POST /v1/messages on the pool-only key is held to the pool org's floor", async () => {
    const { app, env, store, apiKey } = await poolOnlyKeyUnderOrgFloor("pool-only-floor-messages@example.com");
    const res = await app.request(
      "/v1/messages",
      {
        method: "POST",
        headers: { "x-api-key": apiKey, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", max_tokens: 64, messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] }),
      },
      env,
    );
    expect(res.status).toBe(503);
    const body = await json<{ type: string; error: { type: string; message: string } }>(res);
    expect(body.type).toBe("error");
    expect(body.error.type).toBe("api_error");
    expect(body.error.message).toBe("No computer online passes the \"hardware\" check. Try again later, or lower the check.");
    expect(await store.queueDepth("neuronpool-tiny-chat")).toBe(0);
  });

  it("POST /v1/responses on the pool-only key is held to the pool org's floor", async () => {
    const { app, env, store, apiKey } = await poolOnlyKeyUnderOrgFloor("pool-only-floor-responses@example.com");
    const res = await app.request(
      "/v1/responses",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", input: "hi", max_output_tokens: 32 }),
      },
      env,
    );
    expect(res.status).toBe(503);
    const body = await json<{ error: { type: string; message: string } }>(res);
    expect(body.error.type).toBe("server_error");
    expect(body.error.message).toBe("No computer online passes the \"hardware\" check. Try again later, or lower the check.");
    expect(await store.queueDepth("neuronpool-tiny-chat")).toBe(0);
  });

  it("POST /v1/completions on the pool-only key is held to the pool org's floor", async () => {
    const { app, env, store, apiKey } = await poolOnlyKeyUnderOrgFloor("pool-only-floor-completions@example.com");
    const res = await app.request(
      "/v1/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", prompt: "hi", max_tokens: 32 }),
      },
      env,
    );
    expect(res.status).toBe(503);
    const body = await json<{ error: { type: string; message: string } }>(res);
    expect(body.error.type).toBe("server_error");
    expect(body.error.message).toBe("No computer online passes the \"hardware\" check. Try again later, or lower the check.");
    expect(await store.queueDepth("neuronpool-tiny-chat")).toBe(0);
  });
});
