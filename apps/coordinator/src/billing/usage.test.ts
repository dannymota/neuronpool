import { describe, expect, it } from "vitest";
import { json, makeApp, signup } from "../test-helpers";
import type { Bindings, Job } from "../types";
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

async function createKey(app: App, env: Bindings, cookie: string): Promise<{ id: string; key: string }> {
  const res = await app.request(
    "/v1/api-keys",
    { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: "{}" },
    env,
  );
  return json<{ id: string; key: string }>(res);
}

describe("GET /v1/pricing (public catalog pricing)", () => {
  it("returns per-model pricing from the catalog without auth", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const res = await app.request("/v1/pricing", {}, env);
    expect(res.status).toBe(200);
    const body = await json<{ object: string; data: Array<{ id: string; pricing: { input_microusd_per_token: number; output_microusd_per_token: number } }> }>(res);
    expect(body.object).toBe("list");

    const catalog = await store.listEnabledModels();
    expect(body.data.map((m) => m.id).sort()).toEqual(catalog.map((m) => m.id).sort());

    const tiny = body.data.find((m) => m.id === "neuronpool-tiny-chat");
    expect(tiny?.pricing).toEqual({ input_microusd_per_token: 1000, output_microusd_per_token: 2000, input_microusd_per_million_tokens: 1000, output_microusd_per_million_tokens: 2000 });
  });

  it("does not leak any secrets or PII", async () => {
    const { app, env } = makeApp({ now: () => NOW });
    const body = JSON.stringify(await json(await app.request("/v1/pricing", {}, env)));
    expect(body).not.toMatch(/sk-neuronpool-[A-Za-z0-9]/);
    expect(body).not.toMatch(/email/);
  });
});

describe("GET /v1/balance", () => {
  it("returns buyer credits and host earnings for a session", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const { cookie, body } = await signup(app, env, "balance@example.com");
    await store.insertLedger({ id: "l1", account_id: body.account.id, amount_microusd: 5_000_000, reason: "credit_pack", job_id: null, idempotency_key: "k1", created_at: NOW });
    await store.insertLedger({ id: "l2", account_id: body.account.id, amount_microusd: 1_250_000, reason: "host_earn", job_id: null, idempotency_key: "k2", created_at: NOW });

    const res = await app.request("/v1/balance", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({
      credits_microusd: 5_000_000,
      host_earnings_microusd: 1_250_000,
      host_held_microusd: 0,
    });
  });

  it("authenticates via an API key too", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const { cookie, body } = await signup(app, env, "balkey@example.com");
    await store.insertLedger({ id: "l1", account_id: body.account.id, amount_microusd: 3_000_000, reason: "credit_pack", job_id: null, idempotency_key: "k1", created_at: NOW });
    const { key } = await createKey(app, env, cookie);

    const res = await app.request("/v1/balance", { headers: { Authorization: `Bearer ${key}` } }, env);
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({
      credits_microusd: 3_000_000,
      host_earnings_microusd: 0,
      host_held_microusd: 0,
    });
  });

  it("lists the 7-day holdback separately from cashable host earnings", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const { cookie, body } = await signup(app, env, "held@example.com");
    await store.insertLedger({
      id: "l_released",
      account_id: body.account.id,
      amount_microusd: 2_000_000,
      reason: "host_earn",
      job_id: null,
      idempotency_key: "k_released",
      created_at: NOW,
    });
    await store.insertLedger({
      id: "l_held",
      account_id: body.account.id,
      amount_microusd: 750_000,
      reason: "host_earn_held",
      job_id: "job_held",
      idempotency_key: "k_held",
      created_at: NOW,
    });

    const res = await app.request("/v1/balance", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({
      credits_microusd: 0,
      host_earnings_microusd: 2_000_000,
      host_held_microusd: 750_000,
    });
  });

  it("rejects unauthenticated callers with 401", async () => {
    const { app, env } = makeApp({ now: () => NOW });
    const res = await app.request("/v1/balance", {}, env);
    expect(res.status).toBe(401);
    expect(await json(res)).toMatchObject({ error: "unauthorized" });
  });
});

describe("GET /v1/usage", () => {
  async function seedAccountWithJobs(store: MemoryNeuronpoolStore, accountId: string) {
    await store.createJob(completedJob({ id: "j_recent_1", buyer_account_id: accountId, created_at: NOW - DAY, completed_at: NOW - DAY, prompt_tokens: 10, completion_tokens: 20, gross_microusd: 500 }));
    await store.createJob(completedJob({ id: "j_recent_2", buyer_account_id: accountId, created_at: NOW - 2 * DAY, completed_at: NOW - 2 * DAY, prompt_tokens: 5, completion_tokens: 7, gross_microusd: 250 }));
    await store.createJob(completedJob({ id: "j_old", buyer_account_id: accountId, created_at: NOW - 90 * DAY, completed_at: NOW - 90 * DAY, prompt_tokens: 1000, completion_tokens: 1000, gross_microusd: 999999 }));
    await store.createJob(completedJob({ id: "j_queued", buyer_account_id: accountId, status: "queued", host_id: null, prompt_tokens: null, completion_tokens: null, gross_microusd: null, created_at: NOW - 1000, completed_at: null }));
  }

  it("aggregates the account's completed usage over the default 30-day window", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const { cookie, body } = await signup(app, env, "usage@example.com");
    await seedAccountWithJobs(store, body.account.id);

    const res = await app.request("/v1/usage", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    expect(res.status).toBe(200);
    const usage = await json<{
      window: { since: number; until: number };
      totals: { jobs: number; prompt_tokens: number; completion_tokens: number; total_tokens: number; spend_microusd: number };
      jobs: Array<{ id: string; model: string; status: string; prompt_tokens: number | null; completion_tokens: number | null; gross_microusd: number | null }>;
    }>(res);

    expect(usage.window).toEqual({ since: NOW - 30 * DAY, until: NOW });
    expect(usage.totals).toEqual({ jobs: 2, prompt_tokens: 15, completion_tokens: 27, total_tokens: 42, spend_microusd: 750 });
    expect(usage.jobs.map((j) => j.id)).toEqual(["j_queued", "j_recent_1", "j_recent_2"]);
    expect(usage.jobs.every((j) => j.id !== "j_old")).toBe(true);
  });

  it("honors an explicit since window", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const { cookie, body } = await signup(app, env, "window@example.com");
    await seedAccountWithJobs(store, body.account.id);

    const since = NOW - 36 * 60 * 60 * 1000;
    const res = await app.request(`/v1/usage?since=${since}`, { headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    const usage = await json<{ window: { since: number }; totals: { jobs: number; spend_microusd: number }; jobs: Array<{ id: string }> }>(res);
    expect(usage.window.since).toBe(since);
    expect(usage.totals).toMatchObject({ jobs: 1, spend_microusd: 500 });
    expect(usage.jobs.map((j) => j.id)).toEqual(["j_queued", "j_recent_1"]);
  });

  it("clamps limit and never returns another account's jobs", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const { cookie, body } = await signup(app, env, "isolated@example.com");
    const other = await signup(app, env, "other@example.com");
    await seedAccountWithJobs(store, body.account.id);
    await store.createJob(completedJob({ id: "j_other", buyer_account_id: other.body.account.id, created_at: NOW - DAY, completed_at: NOW - DAY }));

    const res = await app.request("/v1/usage?limit=1", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    const usage = await json<{ jobs: Array<{ id: string }> }>(res);
    expect(usage.jobs).toHaveLength(1);
    expect(usage.jobs[0]!.id).toBe("j_queued");

    const full = await app.request("/v1/usage", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    const fullUsage = await json<{ jobs: Array<{ id: string }> }>(full);
    expect(fullUsage.jobs.some((j) => j.id === "j_other")).toBe(false);
  });

  it("authenticates via an API key and rejects anonymous callers", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const { cookie, body } = await signup(app, env, "usagekey@example.com");
    await seedAccountWithJobs(store, body.account.id);
    const { key } = await createKey(app, env, cookie);

    const keyed = await app.request("/v1/usage", { headers: { Authorization: `Bearer ${key}` } }, env);
    expect(keyed.status).toBe(200);
    expect((await json<{ totals: { jobs: number } }>(keyed)).totals.jobs).toBe(2);

    const anon = await app.request("/v1/usage", {}, env);
    expect(anon.status).toBe(401);
    expect(await json(anon)).toMatchObject({ error: "unauthorized" });
  });

  it("never leaks prompt or response content", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const { cookie, body } = await signup(app, env, "noleak@example.com");
    await store.createJob(
      completedJob({
        id: "j_secret",
        buyer_account_id: body.account.id,
        request_json: JSON.stringify({ messages: [{ role: "user", content: "SECRET_PROMPT" }] }),
        result_json: JSON.stringify({ choices: [{ message: { content: "SECRET_RESULT" } }] }),
        created_at: NOW - DAY,
        completed_at: NOW - DAY,
      }),
    );
    const res = await app.request("/v1/usage", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    const raw = JSON.stringify(await json(res));
    expect(raw).not.toContain("SECRET_PROMPT");
    expect(raw).not.toContain("SECRET_RESULT");
  });
});

describe("DELETE /v1/api-keys/:id (owner-gated revoke)", () => {
  it("revokes the caller's own key and is idempotent", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const { cookie, body } = await signup(app, env, "revoke@example.com");
    const { id, key } = await createKey(app, env, cookie);

    expect((await app.request("/v1/balance", { headers: { Authorization: `Bearer ${key}` } }, env)).status).toBe(200);

    const del = await app.request(`/v1/api-keys/${id}`, { method: "DELETE", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    expect(del.status).toBe(200);
    expect(await json(del)).toEqual({ ok: true, id });

    const listed = (await store.listApiKeys(body.account.id)).find((k) => k.id === id);
    expect(listed?.revoked_at).toBe(NOW);
    expect((await app.request("/v1/balance", { headers: { Authorization: `Bearer ${key}` } }, env)).status).toBe(401);

    const again = await app.request(`/v1/api-keys/${id}`, { method: "DELETE", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    expect(again.status).toBe(404);
  });

  it("does not let another account revoke a key it does not own", async () => {
    const { app, env } = makeApp({ now: () => NOW });
    const owner = await signup(app, env, "owner-key@example.com");
    const attacker = await signup(app, env, "attacker@example.com");
    const { id } = await createKey(app, env, owner.cookie);

    const del = await app.request(`/v1/api-keys/${id}`, { method: "DELETE", headers: { Cookie: `neuronpool_session=${attacker.cookie}` } }, env);
    expect(del.status).toBe(404);
  });

  it("rejects unauthenticated revocation with 401", async () => {
    const { app, env } = makeApp({ now: () => NOW });
    const { cookie } = await signup(app, env, "unauth-revoke@example.com");
    const { id } = await createKey(app, env, cookie);
    const del = await app.request(`/v1/api-keys/${id}`, { method: "DELETE" }, env);
    expect(del.status).toBe(401);
  });
});

describe("host-token auth for balance + usage (neuronpool earnings)", () => {
  it("lets the agent's host token read its own account's balance and earnings, not what the owner asked; revoked tokens are refused", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "earner@example.com");
    const minted = await json<{ id: string; token: string }>(
      await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env),
    );
    const asHost = { Authorization: `Bearer ${minted.token}` };
    const balance = await app.request("/v1/balance", { headers: asHost }, env);
    expect(balance.status).toBe(200);
    expect(await json<Record<string, unknown>>(balance)).toHaveProperty("host_earnings_microusd");
    expect((await app.request("/v1/host/earnings", { headers: asHost }, env)).status).toBe(200);
    expect((await app.request("/v1/usage", { headers: asHost }, env)).status).toBe(401);

    await app.request(`/v1/host-tokens/${minted.id}`, { method: "DELETE", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    expect((await app.request("/v1/balance", { headers: asHost }, env)).status).toBe(401);
  });
});
