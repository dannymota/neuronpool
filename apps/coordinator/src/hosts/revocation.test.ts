import { describe, expect, it } from "vitest";
import { json, makeApp, signup } from "../test-helpers";

const NOW = 5_000_000;

async function hostToken(app: ReturnType<typeof makeApp>["app"], env: ReturnType<typeof makeApp>["env"], cookie: string) {
  const res = await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
  return await json<{ id: string; token: string }>(res);
}

async function registerHost(
  app: ReturnType<typeof makeApp>["app"],
  env: ReturnType<typeof makeApp>["env"],
  token: string,
  hostname = "box",
) {
  const res = await app.request(
    "/v1/host/register",
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ os: "linux", hostname, runner: "llamacpp", models: ["llamacpp"] }),
    },
    env,
  );
  return (await json<{ host: { id: string } }>(res)).host.id;
}

describe("DELETE /v1/host-tokens/:id (owner-gated revoke)", () => {
  it("revokes the caller's own host token and is idempotent", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const { cookie, body } = await signup(app, env, "tok-revoke@example.com");
    const { id, token } = await hostToken(app, env, cookie);

    const beforeReg = await app.request(
      "/v1/host/register",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ os: "linux", hostname: "box", runner: "llamacpp" }),
      },
      env,
    );
    expect(beforeReg.status).toBe(200);

    const del = await app.request(`/v1/host-tokens/${id}`, { method: "DELETE", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    expect(del.status).toBe(200);
    expect(await json(del)).toEqual({ ok: true, id });

    const stored = (await store.listHostTokens(body.account.id)).find((t) => t.id === id);
    expect(stored?.revoked_at).toBe(NOW);

    const afterReg = await app.request(
      "/v1/host/register",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ os: "linux", hostname: "box2", runner: "llamacpp" }),
      },
      env,
    );
    expect(afterReg.status).toBe(401);

    const again = await app.request(`/v1/host-tokens/${id}`, { method: "DELETE", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    expect(again.status).toBe(404);
  });

  it("does not let another account revoke a token it does not own", async () => {
    const { app, env } = makeApp({ now: () => NOW });
    const owner = await signup(app, env, "tok-owner@example.com");
    const attacker = await signup(app, env, "tok-attacker@example.com");
    const { id } = await hostToken(app, env, owner.cookie);

    const del = await app.request(`/v1/host-tokens/${id}`, { method: "DELETE", headers: { Cookie: `neuronpool_session=${attacker.cookie}` } }, env);
    expect(del.status).toBe(404);
  });

  it("rejects unauthenticated host-token revocation with 401", async () => {
    const { app, env } = makeApp({ now: () => NOW });
    const { cookie } = await signup(app, env, "tok-unauth@example.com");
    const { id } = await hostToken(app, env, cookie);

    const del = await app.request(`/v1/host-tokens/${id}`, { method: "DELETE" }, env);
    expect(del.status).toBe(401);
  });
});

describe("POST /v1/hosts/:id/revoke (owner-gated per-host revoke)", () => {
  it("revokes a host, marks it offline, and refuses lease/heartbeat/register", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const { cookie } = await signup(app, env, "host-revoke@example.com");
    const { token } = await hostToken(app, env, cookie);
    const hostId = await registerHost(app, env, token, "revoke-me");
    await registerHost(app, env, token, "keep-me");
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

    const leaseBefore = await app.request("/v1/host/lease", { method: "POST", headers: auth, body: JSON.stringify({ host_id: hostId }) }, env);
    expect(leaseBefore.status).toBe(200);

    const revoke = await app.request(`/v1/hosts/${hostId}/revoke`, { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    expect(revoke.status).toBe(200);
    expect(await json(revoke)).toMatchObject({ ok: true, id: hostId });

    const stored = await store.getHost(hostId);
    expect(stored?.revoked_at).toBe(NOW);
    expect(stored?.last_heartbeat_at ?? null).toBeNull();

    const listed = await app.request("/v1/hosts", { headers: { Authorization: `Bearer ${token}` } }, env);
    const listBody = await json<{ hosts: Array<{ id: string; online: boolean }> }>(listed);
    expect(listBody.hosts.find((h) => h.id === hostId)?.online).toBe(false);

    const lease = await app.request("/v1/host/lease", { method: "POST", headers: auth, body: JSON.stringify({ host_id: hostId }) }, env);
    expect(lease.status).toBe(403);
    expect(await json(lease)).toMatchObject({ error: "host_revoked" });

    const beat = await app.request("/v1/host/heartbeat", { method: "POST", headers: auth, body: JSON.stringify({ host_id: hostId }) }, env);
    expect(beat.status).toBe(403);
    expect(await json(beat)).toMatchObject({ error: "host_revoked" });

    const reReg = await app.request(
      "/v1/host/register",
      { method: "POST", headers: auth, body: JSON.stringify({ host_id: hostId, os: "linux", hostname: "revoke-me", runner: "llamacpp" }) },
      env,
    );
    expect(reReg.status).toBe(403);
    expect(await json(reReg)).toMatchObject({ error: "host_revoked" });

    const again = await app.request(`/v1/hosts/${hostId}/revoke`, { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    expect(again.status).toBe(404);
  });

  it("excludes a revoked host from buyer eligibility so a job finds no host", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const { cookie, body } = await signup(app, env, "elig-revoke@example.com");
    await store.insertLedger({
      id: "l_elig",
      account_id: body.account.id,
      amount_microusd: 10_000_000,
      reason: "credit_pack",
      job_id: null,
      idempotency_key: "k_elig",
      created_at: NOW,
    });
    const { token } = await hostToken(app, env, cookie);
    const hostId = await registerHost(app, env, token, "solo");
    await app.request(
      "/v1/host/heartbeat",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ host_id: hostId, models: ["neuronpool-tiny-chat"] }),
      },
      env,
    );

    const keyRes = await app.request(
      "/v1/api-keys",
      { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: "{}" },
      env,
    );
    const apiKey = (await json<{ key: string }>(keyRes)).key;

    await app.request(`/v1/hosts/${hostId}/revoke`, { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);

    const chat = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    expect(chat.status).toBe(503);
    expect(await json(chat)).toMatchObject({ error: { code: "no_hosts" } });
  });

  it("does not let another account revoke a host it does not own", async () => {
    const { app, env } = makeApp({ now: () => NOW });
    const owner = await signup(app, env, "host-owner@example.com");
    const attacker = await signup(app, env, "host-attacker@example.com");
    const { token } = await hostToken(app, env, owner.cookie);
    const hostId = await registerHost(app, env, token, "owned");

    const revoke = await app.request(`/v1/hosts/${hostId}/revoke`, { method: "POST", headers: { Cookie: `neuronpool_session=${attacker.cookie}` } }, env);
    expect(revoke.status).toBe(404);
    expect(await json(revoke)).toMatchObject({ error: "unknown_host" });
  });

  it("rejects unauthenticated per-host revocation with 401", async () => {
    const { app, env } = makeApp({ now: () => NOW });
    const { cookie } = await signup(app, env, "host-unauth@example.com");
    const { token } = await hostToken(app, env, cookie);
    const hostId = await registerHost(app, env, token, "unauth");

    const revoke = await app.request(`/v1/hosts/${hostId}/revoke`, { method: "POST" }, env);
    expect(revoke.status).toBe(401);
  });
});
