import { timeCopy as formatWhen } from "../time-zone";
import fs from "node:fs";
import path from "node:path";
import { API_KEY_PREFIX } from "@neuronpool/shared";
import { describe, expect, it } from "vitest";
import { utcDayId } from "./pool-quota";
import { json, makeApp, signup } from "../test-helpers";

function cookieHeaders(cookie: string) {
  return { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" };
}

async function createPool(
  app: ReturnType<typeof makeApp>["app"],
  env: ReturnType<typeof makeApp>["env"],
  cookie: string,
  body: Record<string, unknown> = { name: "Squad" },
) {
  return app.request("/v1/pools", { method: "POST", headers: cookieHeaders(cookie), body: JSON.stringify(body) }, env);
}

async function hostToken(
  app: ReturnType<typeof makeApp>["app"],
  env: ReturnType<typeof makeApp>["env"],
  cookie: string,
) {
  const res = await app.request("/v1/host-tokens", { method: "POST", headers: cookieHeaders(cookie) }, env);
  return (await json<{ token: string }>(res)).token;
}

async function registerHost(
  app: ReturnType<typeof makeApp>["app"],
  env: ReturnType<typeof makeApp>["env"],
  token: string,
  body: Record<string, unknown>,
) {
  return app.request(
    "/v1/host/register",
    { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify(body) },
    env,
  );
}

async function createApiKey(
  app: ReturnType<typeof makeApp>["app"],
  env: ReturnType<typeof makeApp>["env"],
  cookie: string,
  body: Record<string, unknown>,
) {
  return app.request("/v1/api-keys", { method: "POST", headers: cookieHeaders(cookie), body: JSON.stringify(body) }, env);
}

describe("pools CRUD", () => {
  it("creates a pool with the creator as owner and lists it with the owner role", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "owner@example.com");

    const res = await createPool(app, env, cookie, { name: "Squad", routing_mode: "pool", allow_public_spend: true });
    expect(res.status).toBe(201);
    const { pool } = await json<{ pool: { id: string; name: string; routing_mode: string; allow_public_spend: number } }>(res);
    expect(pool).toMatchObject({
      name: "Squad",
      routing_mode: "pool",
      allow_public_spend: 1,
      daily_token_quota: 1_000_000,
      member_daily_tokens: 2_000_000,
      max_concurrency: 4,
    });

    const list = await app.request("/v1/pools", { headers: cookieHeaders(cookie) }, env);
    const { pools } = await json<{ pools: Array<{ id: string; role: string }> }>(list);
    expect(pools).toHaveLength(1);
    expect(pools[0]).toMatchObject({ id: pool.id, role: "owner" });
  });

  it("defaults routing_mode and rejects an invalid one", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "owner@example.com");

    const ok = await createPool(app, env, cookie, { name: "Defaults" });
    const { pool } = await json<{ pool: { routing_mode: string; allow_public_spend: number } }>(ok);
    expect(pool).toMatchObject({ routing_mode: "prefer-pool", allow_public_spend: 0 });

    const bad = await createPool(app, env, cookie, { name: "Bad", routing_mode: "bogus" });
    expect(bad.status).toBe(400);
    expect(await json<{ error: string }>(bad)).toMatchObject({ error: "invalid_routing_mode" });

    const noName = await createPool(app, env, cookie, { name: "  " });
    expect(noName.status).toBe(400);
    expect(await json<{ error: string }>(noName)).toMatchObject({ error: "invalid_name" });
  });

  it("requires authentication", async () => {
    const { app, env } = makeApp();
    const anon = await app.request(
      "/v1/pools",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "x" }) },
      env,
    );
    expect(anon.status).toBe(401);
    expect((await app.request("/v1/pools", {}, env)).status).toBe(401);
  });

  it("authenticates via a managing key as well as session, and refuses an ordinary key", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "keyed@example.com");
    const make = async (manage: boolean) =>
      (await json<{ key: string }>(await app.request("/v1/api-keys", { method: "POST", headers: cookieHeaders(cookie), body: JSON.stringify({ name: "cli", manage }) }, env))).key;
    const plain = await make(false);
    const refused = await app.request("/v1/pools", { method: "POST", headers: { Authorization: `Bearer ${plain}`, "Content-Type": "application/json" }, body: JSON.stringify({ name: "ViaKey" }) }, env);
    expect(refused.status).toBe(401);
    const key = await make(true);
    expect(key.startsWith(API_KEY_PREFIX)).toBe(true);

    const res = await app.request(
      "/v1/pools",
      { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify({ name: "ViaKey" }) },
      env,
    );
    expect(res.status).toBe(201);
    const list = await app.request("/v1/pools", { headers: { Authorization: `Bearer ${key}` } }, env);
    expect((await json<{ pools: unknown[] }>(list)).pools).toHaveLength(1);
  });

  it("returns pool detail with members and hosts to a member and 404 to a non-member", async () => {
    const { app, env, store } = makeApp();
    const { cookie: ownerCookie, body: ownerBody } = await signup(app, env, "owner@example.com");
    const { cookie: strangerCookie } = await signup(app, env, "stranger@example.com");

    const { pool } = await json<{ pool: { id: string } }>(await createPool(app, env, ownerCookie, { name: "Detail" }));
    const hardware = { arch: "x64", gpus: [{ vendor: "nvidia", model: "NVIDIA GeForce RTX 4090", vram_gb: 24 }] };
    await store.upsertHost({
      id: "host_detail",
      account_id: ownerBody.account.id,
      os: "linux",
      hostname: "gpu1",
      runner: "llamacpp",
      models_json: '["llamacpp"]',
      hardware_json: JSON.stringify(hardware),
      arch: "x64",
      last_heartbeat_at: 1,
      created_at: 1,
      updated_at: 1,
    });
    await store.addPoolHost(pool.id, "host_detail", 1);

    const asOwner = await app.request(`/v1/pools/${pool.id}`, { headers: cookieHeaders(ownerCookie) }, env);
    expect(asOwner.status).toBe(200);
    const detail = await json<{
      pool: { id: string; role: string };
      members: Array<{ role: string }>;
      hosts: Array<{
        id: string;
        account_id: string | null;
        hostname: string | null;
        os: string | null;
        runner: string | null;
        arch: string | null;
        hardware: unknown;
        models: string[];
        max_concurrency: number;
        last_heartbeat_at: number | null;
        revoked_at: number | null;
        created_at: number | null;
        online: boolean;
      }>;
      counts: { members: number; hosts: number; online_hosts: number };
      usage: {
        window_days: number;
        since: number;
        until: number;
        members: Array<{ account_id: string; jobs: number; prompt_tokens: number; completion_tokens: number; total_tokens: number; email?: string }>;
      };
      quota: { used: number; daily_token_quota: number; member_daily_tokens: number; max_concurrency: number };
    }>(asOwner);
    expect(detail.pool).toMatchObject({ id: pool.id, role: "owner" });
    expect(detail.members).toHaveLength(1);
    expect(detail.counts).toMatchObject({ members: 1, hosts: 1, online_hosts: 0 });
    expect(detail.usage).toMatchObject({ window_days: 7, members: [] });
    expect(detail.usage.until).toBeGreaterThan(detail.usage.since);
    expect(detail.usage.until - detail.usage.since).toBe(7 * 24 * 60 * 60 * 1000);
    expect(detail.quota).toEqual({
      used: 0,
      daily_token_quota: 1_000_000,
      member_daily_tokens: 2_000_000,
      max_concurrency: 4,
    });
    expect(detail.hosts).toEqual([
      {
        id: "host_detail",
        account_id: ownerBody.account.id,
        hostname: "gpu1",
        name: "gpu1",
        os: "linux",
        runner: "llamacpp",
        arch: "x64",
        hardware,
        models: ["llamacpp"],
        max_concurrency: 1,
        last_heartbeat_at: 1,
        revoked_at: null,
        created_at: 1,
        online: false,
        paused: false,
      },
    ]);

    const asStranger = await app.request(`/v1/pools/${pool.id}`, { headers: cookieHeaders(strangerCookie) }, env);
    expect(asStranger.status).toBe(404);
    expect(await app.request(`/v1/pools/does-not-exist`, { headers: cookieHeaders(ownerCookie) }, env)).toMatchObject({ status: 404 });
    void store;
  });

  it("leaves out a removed computer in GET /v1/pools/:id", async () => {
    const now = 9_000;
    const { app, env, store } = makeApp({ now: () => now });
    const { cookie: ownerCookie, body: ownerBody } = await signup(app, env, "revoke-pool-host@example.com");
    const { pool } = await json<{ pool: { id: string } }>(await createPool(app, env, ownerCookie, { name: "Revoke Host" }));
    await store.upsertHost({
      id: "host_pool_revoked",
      account_id: ownerBody.account.id,
      os: "linux",
      hostname: "gone-box",
      runner: "llamacpp",
      models_json: '["llamacpp"]',
      last_heartbeat_at: now,
      created_at: 1,
      updated_at: 1,
    });
    await store.addPoolHost(pool.id, "host_pool_revoked", 1);
    expect(await store.revokeHost("host_pool_revoked", ownerBody.account.id, now)).toBe(true);

    const detail = await json<{
      hosts: Array<{
        id: string;
        last_heartbeat_at: number | null;
        revoked_at: number | null;
        created_at: number | null;
        online: boolean;
      }>;
      counts: { online_hosts: number };
    }>(await app.request(`/v1/pools/${pool.id}`, { headers: cookieHeaders(ownerCookie) }, env));
    expect(detail.hosts).toEqual([]);
    expect(detail.counts.online_hosts).toBe(0);
  });

  it("lists 7-day member usage and today's quota on GET /v1/pools/:id without emails", async () => {
    const now = Date.now();
    const { app, env, store } = makeApp({ now: () => now });
    const { cookie: ownerCookie, body: ownerBody } = await signup(app, env, "usage-owner@example.com");
    const { body: memberBody } = await signup(app, env, "usage-member@example.com");
    const { pool } = await json<{ pool: { id: string } }>(await createPool(app, env, ownerCookie, { name: "Usage" }));
    await store.addPoolMember({
      pool_id: pool.id,
      account_id: memberBody.account.id,
      role: "member",
      created_at: 1,
    });
    await store.insertPoolUsage({
      id: "u_live",
      pool_id: pool.id,
      account_id: ownerBody.account.id,
      host_id: null,
      model: "llamacpp",
      prompt_tokens: 10,
      completion_tokens: 20,
      created_at: now - 24 * 60 * 60 * 1000,
    });
    await store.insertPoolUsage({
      id: "u_member",
      pool_id: pool.id,
      account_id: memberBody.account.id,
      host_id: null,
      model: "llamacpp",
      prompt_tokens: 3,
      completion_tokens: 4,
      created_at: now - 2 * 24 * 60 * 60 * 1000,
    });
    await store.insertPoolUsage({
      id: "u_old",
      pool_id: pool.id,
      account_id: ownerBody.account.id,
      host_id: null,
      model: "llamacpp",
      prompt_tokens: 99,
      completion_tokens: 99,
      created_at: now - 8 * 24 * 60 * 60 * 1000,
    });
    await store.addPoolDailyTokens(pool.id, utcDayId(now), 30);

    const detail = await json<{
      usage: {
        window_days: number;
        since: number;
        until: number;
        members: Array<{ account_id: string; jobs: number; prompt_tokens: number; completion_tokens: number; total_tokens: number; email?: string }>;
      };
      quota: { used: number };
    }>(await app.request(`/v1/pools/${pool.id}`, { headers: cookieHeaders(ownerCookie) }, env));
    expect(detail.usage).toEqual({
      window_days: 7,
      since: now - 7 * 24 * 60 * 60 * 1000,
      until: now,
      members: [
        {
          account_id: ownerBody.account.id,
          jobs: 1,
          prompt_tokens: 10,
          completion_tokens: 20,
          total_tokens: 30,
        },
        {
          account_id: memberBody.account.id,
          jobs: 1,
          prompt_tokens: 3,
          completion_tokens: 4,
          total_tokens: 7,
        },
      ],
    });
    expect(detail.usage.members.every((m) => m.email === undefined)).toBe(true);
    expect(JSON.stringify(detail.usage)).not.toMatch(/usage-owner@|usage-member@/);
    expect(detail.quota.used).toBe(30);
  });

  it("lets owner/admin PATCH but forbids a plain member and 404s a non-member", async () => {
    const { app, env, store } = makeApp();
    const { cookie: ownerCookie } = await signup(app, env, "owner@example.com");
    const { cookie: memberCookie, body: memberBody } = await signup(app, env, "member@example.com");
    const { cookie: strangerCookie } = await signup(app, env, "stranger@example.com");

    const { pool } = await json<{ pool: { id: string } }>(await createPool(app, env, ownerCookie, { name: "Patchable" }));
    await store.addPoolMember({ pool_id: pool.id, account_id: memberBody.account.id, role: "member", created_at: 1 });

    const asOwner = await app.request(
      `/v1/pools/${pool.id}`,
      { method: "PATCH", headers: cookieHeaders(ownerCookie), body: JSON.stringify({ name: "Renamed", allow_public_spend: true }) },
      env,
    );
    expect(asOwner.status).toBe(200);
    expect(await json<{ pool: { name: string; allow_public_spend: number } }>(asOwner)).toMatchObject({
      pool: { name: "Renamed", allow_public_spend: 1 },
    });

    const badMode = await app.request(
      `/v1/pools/${pool.id}`,
      { method: "PATCH", headers: cookieHeaders(ownerCookie), body: JSON.stringify({ routing_mode: "nope" }) },
      env,
    );
    expect(badMode.status).toBe(400);

    const asMember = await app.request(
      `/v1/pools/${pool.id}`,
      { method: "PATCH", headers: cookieHeaders(memberCookie), body: JSON.stringify({ name: "Nope" }) },
      env,
    );
    expect(asMember.status).toBe(403);

    const asStranger = await app.request(
      `/v1/pools/${pool.id}`,
      { method: "PATCH", headers: cookieHeaders(strangerCookie), body: JSON.stringify({ name: "Nope" }) },
      env,
    );
    expect(asStranger.status).toBe(404);
  });

  it("lets an admin PATCH", async () => {
    const { app, env, store } = makeApp();
    const { cookie: ownerCookie } = await signup(app, env, "owner@example.com");
    const { cookie: adminCookie, body: adminBody } = await signup(app, env, "admin@example.com");
    const { pool } = await json<{ pool: { id: string } }>(await createPool(app, env, ownerCookie, { name: "AdminPool" }));
    await store.addPoolMember({ pool_id: pool.id, account_id: adminBody.account.id, role: "admin", created_at: 1 });

    const res = await app.request(
      `/v1/pools/${pool.id}`,
      { method: "PATCH", headers: cookieHeaders(adminCookie), body: JSON.stringify({ name: "AdminRenamed" }) },
      env,
    );
    expect(res.status).toBe(200);
    expect(await json<{ pool: { name: string } }>(res)).toMatchObject({ pool: { name: "AdminRenamed" } });
  });

  it("deletes a pool as owner and detaches its hosts; non-owners cannot delete", async () => {
    const { app, env, store } = makeApp();
    const { cookie: ownerCookie, body: ownerBody } = await signup(app, env, "owner@example.com");
    const { cookie: adminCookie, body: adminBody } = await signup(app, env, "admin@example.com");

    const { pool } = await json<{ pool: { id: string } }>(await createPool(app, env, ownerCookie, { name: "Doomed" }));
    await store.addPoolMember({ pool_id: pool.id, account_id: adminBody.account.id, role: "admin", created_at: 1 });

    await store.upsertHost({
      id: "host_x",
      account_id: ownerBody.account.id,
      os: "linux",
      hostname: "box",
      runner: "llamacpp",
      models_json: '["llamacpp"]',
      last_heartbeat_at: 1,
      created_at: 1,
      updated_at: 1,
    });
    await store.addPoolHost(pool.id, "host_x", 1);
    expect(await store.listPoolHosts(pool.id)).toEqual(["host_x"]);

    const asAdmin = await app.request(`/v1/pools/${pool.id}`, { method: "DELETE", headers: cookieHeaders(adminCookie) }, env);
    expect(asAdmin.status).toBe(403);

    const asOwner = await app.request(`/v1/pools/${pool.id}`, { method: "DELETE", headers: cookieHeaders(ownerCookie) }, env);
    expect(asOwner.status).toBe(200);
    expect(await store.getPool(pool.id)).toBeNull();
    expect(await store.listPoolHosts(pool.id)).toEqual([]);
    expect(await store.getHost("host_x")).not.toBeNull();

    const again = await app.request(`/v1/pools/${pool.id}`, { method: "DELETE", headers: cookieHeaders(ownerCookie) }, env);
    expect(again.status).toBe(404);
  });

  it("refuses to delete a pool while a pool job is still running", async () => {
    const { app, env, store } = makeApp();
    const { cookie: ownerCookie, body: ownerBody } = await signup(app, env, "busy-owner@example.com");
    const { pool } = await json<{ pool: { id: string } }>(await createPool(app, env, ownerCookie, { name: "Busy" }));
    await store.createJob({
      id: "job_busy",
      buyer_account_id: ownerBody.account.id,
      host_id: null,
      model: "neuronpool-tiny-chat",
      status: "running",
      request_json: "{}",
      created_at: 1,
      updated_at: 1,
      pool_id: pool.id,
      billable: 0,
    } as Parameters<typeof store.createJob>[0]);
    const busy = await app.request(`/v1/pools/${pool.id}`, { method: "DELETE", headers: cookieHeaders(ownerCookie) }, env);
    expect(busy.status).toBe(409);
    expect(await json<{ error: string }>(busy)).toMatchObject({ error: "pool_busy" });
    expect(await store.getPool(pool.id)).not.toBeNull();
  });
});

describe("pool invites", () => {
  it("lets an owner mint a code with a join url and lists it", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "owner@example.com");
    const { pool } = await json<{ pool: { id: string } }>(await createPool(app, env, cookie, { name: "Invitable" }));

    const res = await app.request(
      `/v1/pools/${pool.id}/invites`,
      { method: "POST", headers: cookieHeaders(cookie), body: JSON.stringify({ max_uses: 3, expires_in_hours: 24, role: "admin" }) },
      env,
    );
    expect(res.status).toBe(201);
    const { invite } = await json<{
      invite: { id: string; code: string; role: string; max_uses: number; uses: number; expires_at: number; url: string };
    }>(res);
    expect(invite).toMatchObject({ role: "admin", max_uses: 3, uses: 0 });
    expect(invite.code).toMatch(/^[a-z0-9]+$/);
    expect(invite.url).toBe(`${env.APP_URL}/join/${invite.code}`);
    expect(invite.expires_at).toBeGreaterThan(0);

    const list = await app.request(`/v1/pools/${pool.id}/invites`, { headers: cookieHeaders(cookie) }, env);
    expect(list.status).toBe(200);
    const { invites } = await json<{ invites: Array<{ id: string }> }>(list);
    expect(invites.map((i) => i.id)).toEqual([invite.id]);
  });

  it("defaults role to member and unlimited uses, and validates inputs", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "owner@example.com");
    const { pool } = await json<{ pool: { id: string } }>(await createPool(app, env, cookie, { name: "Defaults" }));

    const ok = await app.request(
      `/v1/pools/${pool.id}/invites`,
      { method: "POST", headers: cookieHeaders(cookie), body: JSON.stringify({}) },
      env,
    );
    expect(ok.status).toBe(201);
    expect(await json<{ invite: { role: string; max_uses: number | null; expires_at: number | null } }>(ok)).toMatchObject({
      invite: { role: "member", max_uses: null, expires_at: null },
    });

    for (const [body, error] of [
      [{ role: "owner" }, "invalid_role"],
      [{ role: "nope" }, "invalid_role"],
      [{ max_uses: 0 }, "invalid_max_uses"],
      [{ max_uses: -2 }, "invalid_max_uses"],
      [{ expires_in_hours: 0 }, "invalid_expiry"],
      [{ expires_in_hours: -1 }, "invalid_expiry"],
    ] as const) {
      const res = await app.request(
        `/v1/pools/${pool.id}/invites`,
        { method: "POST", headers: cookieHeaders(cookie), body: JSON.stringify(body) },
        env,
      );
      expect(res.status).toBe(400);
      expect(await json<{ error: string }>(res)).toMatchObject({ error });
    }
  });

  it("lets an admin mint but forbids a plain member and 404s a non-member", async () => {
    const { app, env, store } = makeApp();
    const { cookie: ownerCookie } = await signup(app, env, "owner@example.com");
    const { cookie: adminCookie, body: adminBody } = await signup(app, env, "admin@example.com");
    const { cookie: memberCookie, body: memberBody } = await signup(app, env, "member@example.com");
    const { cookie: strangerCookie } = await signup(app, env, "stranger@example.com");
    const { pool } = await json<{ pool: { id: string } }>(await createPool(app, env, ownerCookie, { name: "Roles" }));
    await store.addPoolMember({ pool_id: pool.id, account_id: adminBody.account.id, role: "admin", created_at: 1 });
    await store.addPoolMember({ pool_id: pool.id, account_id: memberBody.account.id, role: "member", created_at: 1 });

    expect((await app.request(`/v1/pools/${pool.id}/invites`, { method: "POST", headers: cookieHeaders(adminCookie), body: "{}" }, env)).status).toBe(201);
    expect((await app.request(`/v1/pools/${pool.id}/invites`, { method: "POST", headers: cookieHeaders(memberCookie), body: "{}" }, env)).status).toBe(403);
    expect((await app.request(`/v1/pools/${pool.id}/invites`, { headers: cookieHeaders(memberCookie) }, env)).status).toBe(403);
    expect((await app.request(`/v1/pools/${pool.id}/invites`, { method: "POST", headers: cookieHeaders(strangerCookie), body: "{}" }, env)).status).toBe(404);

    const anon = await app.request(`/v1/pools/${pool.id}/invites`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" }, env);
    expect(anon.status).toBe(401);
  });

  it("revokes an invite and 404s a second revoke or unknown id", async () => {
    const { app, env, store } = makeApp();
    const { cookie } = await signup(app, env, "owner@example.com");
    const { pool } = await json<{ pool: { id: string } }>(await createPool(app, env, cookie, { name: "Revokable" }));
    const { invite } = await json<{ invite: { id: string; code: string } }>(
      await app.request(`/v1/pools/${pool.id}/invites`, { method: "POST", headers: cookieHeaders(cookie), body: "{}" }, env),
    );

    const revoke = await app.request(`/v1/pools/${pool.id}/invites/${invite.id}`, { method: "DELETE", headers: cookieHeaders(cookie) }, env);
    expect(revoke.status).toBe(200);
    expect(await store.getPoolInviteByCode(invite.code)).toMatchObject({ revoked_at: expect.any(Number) });

    const again = await app.request(`/v1/pools/${pool.id}/invites/${invite.id}`, { method: "DELETE", headers: cookieHeaders(cookie) }, env);
    expect(again.status).toBe(404);
    const unknown = await app.request(`/v1/pools/${pool.id}/invites/does-not-exist`, { method: "DELETE", headers: cookieHeaders(cookie) }, env);
    expect(unknown.status).toBe(404);
  });
});

async function createInvite(
  app: ReturnType<typeof makeApp>["app"],
  env: ReturnType<typeof makeApp>["env"],
  cookie: string,
  poolId: string,
  body: Record<string, unknown> = {},
) {
  const res = await app.request(
    `/v1/pools/${poolId}/invites`,
    { method: "POST", headers: cookieHeaders(cookie), body: JSON.stringify(body) },
    env,
  );
  return json<{ invite: { id: string; code: string; role: string } }>(res).then((b) => b.invite);
}

describe("pool join", () => {
  it("adds the caller as a member and is idempotent on a second join", async () => {
    const { app, env, store } = makeApp();
    const { cookie: ownerCookie } = await signup(app, env, "owner@example.com");
    const { cookie: friendCookie, body: friend } = await signup(app, env, "friend@example.com");
    const { pool } = await json<{ pool: { id: string } }>(await createPool(app, env, ownerCookie, { name: "Squad" }));
    const invite = await createInvite(app, env, ownerCookie, pool.id, { role: "admin" });

    const first = await app.request(
      "/v1/pools/join",
      { method: "POST", headers: cookieHeaders(friendCookie), body: JSON.stringify({ code: invite.code }) },
      env,
    );
    expect(first.status).toBe(200);
    expect(await json<{ pool: { id: string; role: string }; joined: boolean }>(first)).toMatchObject({
      pool: { id: pool.id, role: "admin" },
      joined: true,
    });
    expect(await store.getPoolMembership(pool.id, friend.account.id)).toMatchObject({ role: "admin" });
    expect(await store.getPoolInviteByCode(invite.code)).toMatchObject({ uses: 1 });

    const second = await app.request(
      "/v1/pools/join",
      { method: "POST", headers: cookieHeaders(friendCookie), body: JSON.stringify({ code: invite.code }) },
      env,
    );
    expect(second.status).toBe(200);
    expect(await json<{ joined: boolean }>(second)).toMatchObject({ joined: false });
    expect(await store.getPoolInviteByCode(invite.code)).toMatchObject({ uses: 1 });
  });

  it("returns 410 for a used-up code and 410 for an expired code", async () => {
    let clock = 1_000;
    const { app, env } = makeApp({ now: () => clock });
    const { cookie: ownerCookie } = await signup(app, env, "owner@example.com");
    const { cookie: aCookie } = await signup(app, env, "a@example.com");
    const { cookie: bCookie } = await signup(app, env, "b@example.com");
    const { pool } = await json<{ pool: { id: string } }>(await createPool(app, env, ownerCookie, { name: "Capped" }));

    const capped = await createInvite(app, env, ownerCookie, pool.id, { max_uses: 1 });
    const first = await app.request("/v1/pools/join", { method: "POST", headers: cookieHeaders(aCookie), body: JSON.stringify({ code: capped.code }) }, env);
    expect(first.status).toBe(200);
    const usedUp = await app.request("/v1/pools/join", { method: "POST", headers: cookieHeaders(bCookie), body: JSON.stringify({ code: capped.code }) }, env);
    expect(usedUp.status).toBe(410);
    expect(await json<{ error: string }>(usedUp)).toMatchObject({ error: "invite_used_up" });

    const expiring = await createInvite(app, env, ownerCookie, pool.id, { expires_in_hours: 1 });
    clock = 1_000 + 2 * 60 * 60 * 1000;
    const expired = await app.request("/v1/pools/join", { method: "POST", headers: cookieHeaders(bCookie), body: JSON.stringify({ code: expiring.code }) }, env);
    expect(expired.status).toBe(410);
    expect(await json<{ error: string }>(expired)).toMatchObject({ error: "invite_expired" });
  });

  it("returns 410 for a revoked code, 404 for an unknown code, and 401 when anonymous", async () => {
    const { app, env } = makeApp();
    const { cookie: ownerCookie } = await signup(app, env, "owner@example.com");
    const { cookie: friendCookie } = await signup(app, env, "friend@example.com");
    const { pool } = await json<{ pool: { id: string } }>(await createPool(app, env, ownerCookie, { name: "Revoked" }));
    const invite = await createInvite(app, env, ownerCookie, pool.id, {});
    await app.request(`/v1/pools/${pool.id}/invites/${invite.id}`, { method: "DELETE", headers: cookieHeaders(ownerCookie) }, env);

    const revoked = await app.request("/v1/pools/join", { method: "POST", headers: cookieHeaders(friendCookie), body: JSON.stringify({ code: invite.code }) }, env);
    expect(revoked.status).toBe(410);
    expect(await json<{ error: string }>(revoked)).toMatchObject({ error: "invite_revoked" });

    const unknown = await app.request("/v1/pools/join", { method: "POST", headers: cookieHeaders(friendCookie), body: JSON.stringify({ code: "nope" }) }, env);
    expect(unknown.status).toBe(404);

    const anon = await app.request("/v1/pools/join", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: invite.code }) }, env);
    expect(anon.status).toBe(401);
  });
});

describe("join page", () => {
  it("names the pool to an anonymous visitor, with a way in that comes back to the invite", async () => {
    const { app, env } = makeApp();
    const { cookie: ownerCookie } = await signup(app, env, "owner@example.com");
    const { pool } = await json<{ pool: { id: string } }>(await createPool(app, env, ownerCookie, { name: "Landing" }));
    const invite = await createInvite(app, env, ownerCookie, pool.id, {});

    const res = await app.request(`/join/${invite.code}`, { redirect: "manual" }, env);
    expect(res.status).toBe(200);
    const next = encodeURIComponent(`/join/${invite.code}`);
    const page = await res.text();
    expect(page).toContain("Landing");
    expect(page).toContain(`href="/signup?next=${next}"`);
    expect(page).toContain(`href="/login?next=${next}"`);
    expect((await app.request("/join/NOPE-NOPE", {}, env)).status).toBe(404);
    const loginPage = await (await app.request(`/login?next=${next}`, {}, env)).text();
    expect(loginPage).toContain(`value="/join/${invite.code}"`);
  });

  it("shows a confirm form to a signed-in visitor and joins on POST", async () => {
    const { app, env, store } = makeApp();
    const { cookie: ownerCookie } = await signup(app, env, "owner@example.com");
    const { cookie: friendCookie, body: friend } = await signup(app, env, "friend@example.com");
    const { pool } = await json<{ pool: { id: string } }>(await createPool(app, env, ownerCookie, { name: "Squad" }));
    const invite = await createInvite(app, env, ownerCookie, pool.id, {});

    const page = await app.request(`/join/${invite.code}`, { headers: { Cookie: `neuronpool_session=${friendCookie}` } }, env);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Join Squad");
    expect(html).toContain(`action="/join/${invite.code}"`);
    expect(html).toContain("You join as");
    expect(html).toContain("Member");
    expect(html).not.toContain("max_uses");
    expect(html).not.toContain("expires_at");

    const post = await app.request(
      `/join/${invite.code}`,
      { method: "POST", headers: { Cookie: `neuronpool_session=${friendCookie}` }, redirect: "manual" },
      env,
    );
    expect(post.status).toBe(302);
    expect(post.headers.get("location")).toBe(`/pools/${pool.id}`);
    expect(await store.getPoolMembership(pool.id, friend.account.id)).toMatchObject({ role: "member" });

    const already = await app.request(`/join/${invite.code}`, { headers: { Cookie: `neuronpool_session=${friendCookie}` } }, env);
    expect(already.status).toBe(200);
    const alreadyHtml = await already.text();
    expect(alreadyHtml).not.toContain("You join as");
    expect(alreadyHtml).not.toMatch(/\bas member\b/);
    expect(alreadyHtml).not.toContain("0/∞");
    expect(alreadyHtml).toContain(`href="/pools/${pool.id}"`);
  });

  it("shows uses and expiry on a live invite confirm page", async () => {
    const clock = 1_710_000_000_000;
    const { app, env } = makeApp({ now: () => clock });
    const { cookie: ownerCookie } = await signup(app, env, "owner@example.com");
    const { cookie: friendCookie } = await signup(app, env, "friend@example.com");
    const { pool } = await json<{ pool: { id: string } }>(await createPool(app, env, ownerCookie, { name: "Capped" }));
    const minted = await app.request(
      `/v1/pools/${pool.id}/invites`,
      { method: "POST", headers: cookieHeaders(ownerCookie), body: JSON.stringify({ max_uses: 5, expires_in_hours: 24 }) },
      env,
    );
    const { invite } = await json<{ invite: { code: string; uses: number; max_uses: number; expires_at: number } }>(minted);
    expect(invite.max_uses).toBe(5);

    const res = await app.request(`/join/${invite.code}`, { headers: { Cookie: `neuronpool_session=${friendCookie}` } }, env);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Join Capped");
    expect(html).toContain(formatWhen(invite.expires_at!));
    expect(html).not.toContain("0/∞");
    expect(html).not.toContain("max_uses");
    expect(html).not.toContain("expires_at");
  });

  it("renders an invalid page for an unknown code", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "owner@example.com");
    const res = await app.request(`/join/nope`, { headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    expect(res.status).toBe(404);
    const html = await res.text();
    expect(html).toContain('data-invite-reason="invalid_code"');
    expect(html).not.toContain(">nope<");
    expect(html).not.toMatch(/<h1>[^<]*invalid_code/);
    expect(html).not.toContain("Join this pool");
  });

  it("renders an expired page for an expired invite", async () => {
    let clock = 1_000;
    const { app, env } = makeApp({ now: () => clock });
    const { cookie: ownerCookie } = await signup(app, env, "owner@example.com");
    const { cookie: friendCookie } = await signup(app, env, "friend@example.com");
    const { pool } = await json<{ pool: { id: string } }>(await createPool(app, env, ownerCookie, { name: "Capped" }));
    const invite = await createInvite(app, env, ownerCookie, pool.id, { expires_in_hours: 1 });
    clock = 1_000 + 2 * 60 * 60 * 1000;

    const res = await app.request(`/join/${invite.code}`, { headers: { Cookie: `neuronpool_session=${friendCookie}` } }, env);
    expect(res.status).toBe(410);
    const html = await res.text();
    expect(html).toContain('data-invite-reason="invite_expired"');
    expect(html).not.toMatch(/<h1>[^<]*invite_expired/);
    expect(html).not.toContain("Join Capped");
  });

  it("renders a used-up page after the invite hits max uses", async () => {
    const { app, env } = makeApp();
    const { cookie: ownerCookie } = await signup(app, env, "owner@example.com");
    const { cookie: aCookie } = await signup(app, env, "a@example.com");
    const { cookie: bCookie } = await signup(app, env, "b@example.com");
    const { pool } = await json<{ pool: { id: string } }>(await createPool(app, env, ownerCookie, { name: "Capped" }));
    const invite = await createInvite(app, env, ownerCookie, pool.id, { max_uses: 1 });
    const first = await app.request(
      "/v1/pools/join",
      { method: "POST", headers: cookieHeaders(aCookie), body: JSON.stringify({ code: invite.code }) },
      env,
    );
    expect(first.status).toBe(200);

    const res = await app.request(`/join/${invite.code}`, { headers: { Cookie: `neuronpool_session=${bCookie}` } }, env);
    expect(res.status).toBe(410);
    const html = await res.text();
    expect(html).toContain('data-invite-reason="invite_used_up"');
    expect(html).not.toMatch(/<h1>[^<]*invite_used_up/);
    expect(html).not.toContain("Join Capped");
  });

  it("renders a revoked page for a revoked invite", async () => {
    const { app, env } = makeApp();
    const { cookie: ownerCookie } = await signup(app, env, "owner@example.com");
    const { cookie: friendCookie } = await signup(app, env, "friend@example.com");
    const { pool } = await json<{ pool: { id: string } }>(await createPool(app, env, ownerCookie, { name: "Revoked" }));
    const invite = await createInvite(app, env, ownerCookie, pool.id, {});
    await app.request(`/v1/pools/${pool.id}/invites/${invite.id}`, { method: "DELETE", headers: cookieHeaders(ownerCookie) }, env);

    const res = await app.request(`/join/${invite.code}`, { headers: { Cookie: `neuronpool_session=${friendCookie}` } }, env);
    expect(res.status).toBe(410);
    const html = await res.text();
    expect(html).toContain('data-invite-reason="invite_revoked"');
    expect(html).not.toMatch(/<h1>[^<]*invite_revoked/);
    expect(html).not.toContain("Join Revoked");
  });

  it("names the reason when an HTML join POST hits an expired invite", async () => {
    let clock = 1_000;
    const { app, env } = makeApp({ now: () => clock });
    const { cookie: ownerCookie } = await signup(app, env, "owner@example.com");
    const { cookie: friendCookie } = await signup(app, env, "friend@example.com");
    const { pool } = await json<{ pool: { id: string } }>(await createPool(app, env, ownerCookie, { name: "Capped" }));
    const invite = await createInvite(app, env, ownerCookie, pool.id, { expires_in_hours: 1 });
    clock = 1_000 + 2 * 60 * 60 * 1000;

    const res = await app.request(
      `/join/${invite.code}`,
      { method: "POST", headers: { Cookie: `neuronpool_session=${friendCookie}` } },
      env,
    );
    expect(res.status).toBe(410);
    const html = await res.text();
    expect(html).toContain('data-invite-reason="invite_expired"');
    expect(html).not.toMatch(/<h1>[^<]*invite_expired/);
  });
});

describe("pool membership management", () => {
  it("lets a member leave but blocks an owner from leaving without transfer", async () => {
    const { app, env, store } = makeApp();
    const { cookie: ownerCookie, body: owner } = await signup(app, env, "owner@example.com");
    const { cookie: memberCookie, body: member } = await signup(app, env, "member@example.com");
    const { pool } = await json<{ pool: { id: string } }>(await createPool(app, env, ownerCookie, { name: "Squad" }));
    await store.addPoolMember({ pool_id: pool.id, account_id: member.account.id, role: "member", created_at: 1 });

    const ownerLeave = await app.request(`/v1/pools/${pool.id}/members/${owner.account.id}`, { method: "DELETE", headers: cookieHeaders(ownerCookie) }, env);
    expect(ownerLeave.status).toBe(409);
    expect(await json<{ error: string }>(ownerLeave)).toMatchObject({ error: "transfer_required" });

    const memberLeave = await app.request(`/v1/pools/${pool.id}/members/${member.account.id}`, { method: "DELETE", headers: cookieHeaders(memberCookie) }, env);
    expect(memberLeave.status).toBe(200);
    expect(await json<{ left: boolean }>(memberLeave)).toMatchObject({ left: true });
    expect(await store.getPoolMembership(pool.id, member.account.id)).toBeNull();
  });

  it("revokes a member's pool keys when they leave or are removed", async () => {
    const { app, env, store } = makeApp();
    const { cookie: ownerCookie } = await signup(app, env, "owner@example.com");
    const { cookie: leaverCookie, body: leaver } = await signup(app, env, "leaver@example.com");
    const { cookie: kickedCookie, body: kicked } = await signup(app, env, "kicked@example.com");
    const { pool } = await json<{ pool: { id: string } }>(await createPool(app, env, ownerCookie, { name: "Squad" }));
    await store.addPoolMember({ pool_id: pool.id, account_id: leaver.account.id, role: "member", created_at: 1 });
    await store.addPoolMember({ pool_id: pool.id, account_id: kicked.account.id, role: "member", created_at: 1 });
    const leaverKey = (await json<{ key: string }>(await createApiKey(app, env, leaverCookie, { pool_id: pool.id }))).key;
    const leaverPlain = (await json<{ key: string }>(await createApiKey(app, env, leaverCookie, {}))).key;
    const kickedKey = (await json<{ key: string }>(await createApiKey(app, env, kickedCookie, { pool_id: pool.id }))).key;
    const balance = (key: string) => app.request("/v1/balance", { headers: { Authorization: `Bearer ${key}` } }, env);

    await app.request(`/v1/pools/${pool.id}/members/${leaver.account.id}`, { method: "DELETE", headers: cookieHeaders(leaverCookie) }, env);
    await app.request(`/v1/pools/${pool.id}/members/${kicked.account.id}`, { method: "DELETE", headers: cookieHeaders(ownerCookie) }, env);

    expect((await balance(leaverKey)).status).toBe(401);
    expect((await balance(kickedKey)).status).toBe(401);
    expect((await balance(leaverPlain)).status).toBe(200);
  });

  it("lets an admin remove a member but not another admin or the owner", async () => {
    const { app, env, store } = makeApp();
    const { cookie: ownerCookie, body: owner } = await signup(app, env, "owner@example.com");
    const { cookie: adminCookie, body: admin } = await signup(app, env, "admin@example.com");
    const { body: admin2 } = await signup(app, env, "admin2@example.com");
    const { body: member } = await signup(app, env, "member@example.com");
    const { pool } = await json<{ pool: { id: string } }>(await createPool(app, env, ownerCookie, { name: "Squad" }));
    await store.addPoolMember({ pool_id: pool.id, account_id: admin.account.id, role: "admin", created_at: 1 });
    await store.addPoolMember({ pool_id: pool.id, account_id: admin2.account.id, role: "admin", created_at: 1 });
    await store.addPoolMember({ pool_id: pool.id, account_id: member.account.id, role: "member", created_at: 1 });

    const removeMember = await app.request(`/v1/pools/${pool.id}/members/${member.account.id}`, { method: "DELETE", headers: cookieHeaders(adminCookie) }, env);
    expect(removeMember.status).toBe(200);
    expect(await store.getPoolMembership(pool.id, member.account.id)).toBeNull();

    expect((await app.request(`/v1/pools/${pool.id}/members/${admin2.account.id}`, { method: "DELETE", headers: cookieHeaders(adminCookie) }, env)).status).toBe(403);
    expect((await app.request(`/v1/pools/${pool.id}/members/${owner.account.id}`, { method: "DELETE", headers: cookieHeaders(adminCookie) }, env)).status).toBe(403);
  });

  it("404s when the pool or target is not visible/known", async () => {
    const { app, env, store } = makeApp();
    const { cookie: ownerCookie } = await signup(app, env, "owner@example.com");
    const { cookie: strangerCookie } = await signup(app, env, "stranger@example.com");
    const { body: ghost } = await signup(app, env, "ghost@example.com");
    const { pool } = await json<{ pool: { id: string } }>(await createPool(app, env, ownerCookie, { name: "Squad" }));

    expect((await app.request(`/v1/pools/${pool.id}/members/${ghost.account.id}`, { method: "DELETE", headers: cookieHeaders(strangerCookie) }, env)).status).toBe(404);
    expect((await app.request(`/v1/pools/${pool.id}/members/${ghost.account.id}`, { method: "DELETE", headers: cookieHeaders(ownerCookie) }, env)).status).toBe(404);
    void store;
  });

  it("lets an owner/admin change roles and rejects invalid or forbidden changes", async () => {
    const { app, env, store } = makeApp();
    const { cookie: ownerCookie } = await signup(app, env, "owner@example.com");
    const { cookie: adminCookie, body: admin } = await signup(app, env, "admin@example.com");
    const { cookie: memberCookie, body: member } = await signup(app, env, "member@example.com");
    const { pool } = await json<{ pool: { id: string } }>(await createPool(app, env, ownerCookie, { name: "Squad" }));
    await store.addPoolMember({ pool_id: pool.id, account_id: admin.account.id, role: "admin", created_at: 1 });
    await store.addPoolMember({ pool_id: pool.id, account_id: member.account.id, role: "member", created_at: 1 });

    const promote = await app.request(`/v1/pools/${pool.id}/members/${member.account.id}`, { method: "PATCH", headers: cookieHeaders(ownerCookie), body: JSON.stringify({ role: "admin" }) }, env);
    expect(promote.status).toBe(200);
    expect(await json<{ member: { role: string } }>(promote)).toMatchObject({ member: { role: "admin" } });
    expect(await store.getPoolMembership(pool.id, member.account.id)).toMatchObject({ role: "admin" });

    const demote = (as: string) => app.request(`/v1/pools/${pool.id}/members/${member.account.id}`, { method: "PATCH", headers: cookieHeaders(as), body: JSON.stringify({ role: "member" }) }, env);
    expect((await demote(adminCookie)).status).toBe(403);
    expect((await demote(ownerCookie)).status).toBe(200);

    expect((await app.request(`/v1/pools/${pool.id}/members/${member.account.id}`, { method: "PATCH", headers: cookieHeaders(ownerCookie), body: JSON.stringify({ role: "boss" }) }, env)).status).toBe(400);
    expect((await app.request(`/v1/pools/${pool.id}/members/${admin.account.id}`, { method: "PATCH", headers: cookieHeaders(memberCookie), body: JSON.stringify({ role: "member" }) }, env)).status).toBe(403);
  });

  it("transfers ownership so the old owner can then leave", async () => {
    const { app, env, store } = makeApp();
    const { cookie: ownerCookie, body: owner } = await signup(app, env, "owner@example.com");
    const { cookie: adminCookie, body: admin } = await signup(app, env, "admin@example.com");
    const { pool } = await json<{ pool: { id: string } }>(await createPool(app, env, ownerCookie, { name: "Squad" }));
    await store.addPoolMember({ pool_id: pool.id, account_id: admin.account.id, role: "admin", created_at: 1 });

    expect((await app.request(`/v1/pools/${pool.id}/members/${admin.account.id}`, { method: "PATCH", headers: cookieHeaders(adminCookie), body: JSON.stringify({ role: "owner" }) }, env)).status).toBe(403);

    const transfer = await app.request(`/v1/pools/${pool.id}/members/${admin.account.id}`, { method: "PATCH", headers: cookieHeaders(ownerCookie), body: JSON.stringify({ role: "owner" }) }, env);
    expect(transfer.status).toBe(200);
    expect(await store.getPoolMembership(pool.id, admin.account.id)).toMatchObject({ role: "owner" });
    expect(await store.getPoolMembership(pool.id, owner.account.id)).toMatchObject({ role: "admin" });
    expect(await store.getPool(pool.id)).toMatchObject({ owner_account_id: admin.account.id });

    const leave = await app.request(`/v1/pools/${pool.id}/members/${owner.account.id}`, { method: "DELETE", headers: cookieHeaders(ownerCookie) }, env);
    expect(leave.status).toBe(200);
    expect(await store.getPoolMembership(pool.id, owner.account.id)).toBeNull();
  });
});

describe("pool join via host token", () => {
  it("lets a host token redeem an invite as its owning account", async () => {
    const { app, env, store } = makeApp();
    const { cookie: ownerCookie } = await signup(app, env, "owner@example.com");
    const { cookie: friendCookie, body: friend } = await signup(app, env, "friend@example.com");
    const { pool } = await json<{ pool: { id: string } }>(await createPool(app, env, ownerCookie, { name: "Squad" }));
    const invite = await createInvite(app, env, ownerCookie, pool.id, {});
    const token = await hostToken(app, env, friendCookie);

    const res = await app.request(
      "/v1/pools/join",
      { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ code: invite.code }) },
      env,
    );
    expect(res.status).toBe(200);
    expect(await json<{ pool: { id: string }; joined: boolean }>(res)).toMatchObject({ pool: { id: pool.id }, joined: true });
    expect(await store.getPoolMembership(pool.id, friend.account.id)).toMatchObject({ role: "member" });
  });
});

describe("host register pool attach", () => {
  it("attaches the host to a pool its owner belongs to", async () => {
    const { app, env, store } = makeApp();
    const { cookie } = await signup(app, env, "owner@example.com");
    const { pool } = await json<{ pool: { id: string } }>(await createPool(app, env, cookie, { name: "Squad" }));
    const token = await hostToken(app, env, cookie);

    const res = await registerHost(app, env, token, {
      os: "linux",
      hostname: "gpu1",
      runner: "llamacpp",
      models: ["llamacpp"],
      pool_id: pool.id,
    });
    expect(res.status).toBe(200);
    const { host } = await json<{ host: { id: string; pool_id: string | null } }>(res);
    expect(host.pool_id).toBe(pool.id);
    expect(await store.listPoolHosts(pool.id)).toContain(host.id);
  });

  it("rejects a pool_id whose account is not a member with 403 and does not attach", async () => {
    const { app, env, store } = makeApp();
    const { cookie: ownerCookie } = await signup(app, env, "owner@example.com");
    const { cookie: strangerCookie } = await signup(app, env, "stranger@example.com");
    const { pool } = await json<{ pool: { id: string } }>(await createPool(app, env, ownerCookie, { name: "Private" }));
    const strangerToken = await hostToken(app, env, strangerCookie);

    const res = await registerHost(app, env, strangerToken, {
      os: "linux",
      hostname: "gpu2",
      runner: "llamacpp",
      models: ["llamacpp"],
      pool_id: pool.id,
    });
    expect(res.status).toBe(403);
    expect(await store.listPoolHosts(pool.id)).toEqual([]);
  });

  it("registers without a pool_id exactly as before", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "solo@example.com");
    const token = await hostToken(app, env, cookie);
    const res = await registerHost(app, env, token, { os: "linux", hostname: "solo", runner: "llamacpp", models: ["llamacpp"] });
    expect(res.status).toBe(200);
    expect(await json<{ host: { pool_id: string | null } }>(res)).toMatchObject({ host: { pool_id: null } });
  });
});

describe("pool host attach endpoint", () => {
  it("attaches a caller-owned host and rejects non-members and foreign hosts", async () => {
    const { app, env, store } = makeApp();
    const { cookie: ownerCookie } = await signup(app, env, "owner@example.com");
    const { cookie: strangerCookie } = await signup(app, env, "stranger@example.com");
    const { pool } = await json<{ pool: { id: string } }>(await createPool(app, env, ownerCookie, { name: "Squad" }));
    const token = await hostToken(app, env, ownerCookie);
    const reg = await registerHost(app, env, token, { os: "linux", hostname: "gpu1", runner: "llamacpp", models: ["llamacpp"] });
    const { host } = await json<{ host: { id: string } }>(reg);

    const asStranger = await app.request(
      `/v1/pools/${pool.id}/hosts`,
      { method: "POST", headers: cookieHeaders(strangerCookie), body: JSON.stringify({ host_id: host.id }) },
      env,
    );
    expect(asStranger.status).toBe(404);

    const ok = await app.request(
      `/v1/pools/${pool.id}/hosts`,
      { method: "POST", headers: cookieHeaders(ownerCookie), body: JSON.stringify({ host_id: host.id }) },
      env,
    );
    expect(ok.status).toBe(200);
    expect(await json<{ attached: boolean }>(ok)).toMatchObject({ attached: true });
    expect(await store.listPoolHosts(pool.id)).toContain(host.id);

    const again = await app.request(
      `/v1/pools/${pool.id}/hosts`,
      { method: "POST", headers: cookieHeaders(ownerCookie), body: JSON.stringify({ host_id: host.id }) },
      env,
    );
    expect(again.status).toBe(200);
    expect(await json<{ attached: boolean }>(again)).toMatchObject({ attached: false });

    const unknown = await app.request(
      `/v1/pools/${pool.id}/hosts`,
      { method: "POST", headers: cookieHeaders(ownerCookie), body: JSON.stringify({ host_id: "nope" }) },
      env,
    );
    expect(unknown.status).toBe(404);
  });
});

describe("pool-scoped api keys", () => {
  it("creates a key scoped to a pool the caller belongs to and lists the pool", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "owner@example.com");
    const { pool } = await json<{ pool: { id: string } }>(await createPool(app, env, cookie, { name: "Squad" }));

    const res = await createApiKey(app, env, cookie, { name: "cli", pool_id: pool.id });
    expect(res.status).toBe(200);
    const created = await json<{ id: string; pool_id: string | null; key: string }>(res);
    expect(created.pool_id).toBe(pool.id);

    const list = await app.request("/v1/api-keys", { headers: cookieHeaders(cookie) }, env);
    const { keys } = await json<{
      keys: Array<{ id: string; pool_id: string | null; pool: { id: string; name: string } | null }>;
    }>(list);
    const scoped = keys.find((k) => k.id === created.id);
    expect(scoped?.pool_id).toBe(pool.id);
    expect(scoped?.pool).toMatchObject({ id: pool.id, name: "Squad" });
  });

  it("rejects a pool_id the caller is not a member of with 403", async () => {
    const { app, env, store } = makeApp();
    const { cookie: ownerCookie } = await signup(app, env, "owner@example.com");
    const { cookie: strangerCookie } = await signup(app, env, "stranger@example.com");
    const { pool } = await json<{ pool: { id: string } }>(await createPool(app, env, ownerCookie, { name: "Private" }));

    const res = await createApiKey(app, env, strangerCookie, { name: "sneaky", pool_id: pool.id });
    expect(res.status).toBe(403);
    expect(await store.listApiKeys((await store.getAccountByEmail("stranger@example.com"))!.id)).toEqual([]);
  });

  it("still creates an unscoped key (pool_id null) with no pool_id", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "owner@example.com");
    const res = await createApiKey(app, env, cookie, { name: "plain" });
    expect(res.status).toBe(200);
    expect(await json<{ pool_id: string | null }>(res)).toMatchObject({ pool_id: null });

    const list = await app.request("/v1/api-keys", { headers: cookieHeaders(cookie) }, env);
    const { keys } = await json<{ keys: Array<{ pool_id: string | null; pool: unknown }> }>(list);
    expect(keys[0]).toMatchObject({ pool_id: null, pool: null });
  });
});

describe("api key pools migration 0010", () => {
  const sql = fs.readFileSync(path.resolve("apps/coordinator/migrations/0010_api_key_pools.sql"), "utf8");

  it("adds a nullable pool_id column referencing pools", () => {
    expect(sql).toMatch(/ALTER TABLE api_keys ADD COLUMN pool_id TEXT REFERENCES pools\(id\)/);
  });
});

describe("pools migration 0006", () => {
  const sql = fs.readFileSync(path.resolve("apps/coordinator/migrations/0006_pools.sql"), "utf8");

  it("creates pools, pool_members, and pool_hosts with the expected constraints", () => {
    expect(sql).toMatch(/CREATE TABLE pools/);
    expect(sql).toMatch(/routing_mode TEXT NOT NULL DEFAULT 'prefer-pool' CHECK \(routing_mode IN \('pool', 'self', 'public', 'prefer-pool'\)\)/);
    expect(sql).toMatch(/allow_public_spend INTEGER NOT NULL DEFAULT 0/);
    expect(sql).toMatch(/CREATE TABLE pool_members/);
    expect(sql).toMatch(/role TEXT NOT NULL CHECK \(role IN \('owner', 'admin', 'member'\)\)/);
    expect(sql).toMatch(/PRIMARY KEY \(pool_id, account_id\)/);
    expect(sql).toMatch(/CREATE TABLE pool_hosts/);
    expect(sql).toMatch(/PRIMARY KEY \(pool_id, host_id\)/);
  });
});

describe("pool invites migration 0008", () => {
  const sql = fs.readFileSync(path.resolve("apps/coordinator/migrations/0008_pool_invites.sql"), "utf8");

  it("creates pool_invites with a unique code and role/uses constraints", () => {
    expect(sql).toMatch(/CREATE TABLE pool_invites/);
    expect(sql).toMatch(/code TEXT NOT NULL UNIQUE/);
    expect(sql).toMatch(/role TEXT NOT NULL DEFAULT 'member' CHECK \(role IN \('admin', 'member'\)\)/);
    expect(sql).toMatch(/uses INTEGER NOT NULL DEFAULT 0/);
    expect(sql).toMatch(/pool_id TEXT NOT NULL REFERENCES pools\(id\)/);
    expect(sql).toMatch(/created_by TEXT NOT NULL REFERENCES accounts\(id\)/);
  });
});
