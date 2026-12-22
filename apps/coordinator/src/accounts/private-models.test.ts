import { x25519 } from "@noble/curves/ed25519.js";
import { describe, expect, it } from "vitest";
import { ARTIFACT_TTL_MS } from "../catalog";
import { sha256Hex } from "../crypto";
import { moveOn, orgOverlayHosts } from "../jobs/failover";
import { prepareChatJob } from "../http";
import { creditAccount } from "../billing/metering";
import { json, makeApp, signup, verifySsoDomain } from "../test-helpers";

const NOW = 5_000_000;

const artifacts = {
  gguf: {
    url: "https://s3.example.test/acme/acme-secure-8b.gguf?X-Amz-Signature=cafe",
    sha256: "aa".repeat(32),
    size: 2048,
    source: "s3" as const,
  },
};

function cookieHeaders(cookie: string) {
  return { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" };
}

async function seedTenant(ctx: ReturnType<typeof makeApp>, email: string, orgName: string, modelId: string) {
  const { app, env, store } = ctx;
  const { cookie } = await signup(app, env, email);
  const orgRes = await app.request(
    "/v1/orgs",
    { method: "POST", headers: cookieHeaders(cookie), body: JSON.stringify({ name: orgName, plan: "enterprise" }) },
    env,
  );
  const { org } = await json<{ org: { id: string } }>(orgRes);
  const keyRes = await app.request(
    "/v1/api-keys",
    { method: "POST", headers: cookieHeaders(cookie), body: JSON.stringify({ name: "org", org_id: org.id }) },
    env,
  );
  const { key } = await json<{ key: string }>(keyRes);
  const tokenRes = await app.request(
    "/v1/host-tokens",
    { method: "POST", headers: cookieHeaders(cookie), body: JSON.stringify({ org_id: org.id }) },
    env,
  );
  const token = (await json<{ token: string }>(tokenRes)).token;
  const register = await app.request(
    "/v1/host/register",
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ os: "linux", hostname: `${orgName}-box`, runner: "llamacpp", models: [modelId] }),
    },
    env,
  );
  const { host } = await json<{ host: { id: string } }>(register);
  expect((await store.getHost(host.id))?.org_id).toBe(org.id);

  const put = await app.request(
    `/v1/orgs/${org.id}/models/${modelId}`,
    { method: "PUT", headers: cookieHeaders(cookie), body: JSON.stringify({ context_length: 8192, artifacts }) },
    env,
  );
  expect(put.status).toBe(201);
  return { org, cookie, key, token, hostId: host.id };
}

describe("private model overlay written through the org route", () => {
  it("is listed for the org key at price 0 with context_length and hidden from other orgs", async () => {
    const ctx = makeApp({ now: () => NOW });
    const a = await seedTenant(ctx, "route-a@example.com", "RouteA", "acme-secure-8b");
    const b = await seedTenant(ctx, "route-b@example.com", "RouteB", "beta-secure-8b");

    const listedA = await ctx.app.request("/v1/models", { headers: { Authorization: `Bearer ${a.key}` } }, ctx.env);
    const bodyA = await json<{
      data: Array<{ id: string; context_length?: number; pricing: { input: number; output: number; input_microusd_per_token: number }; visibility?: string }>;
    }>(listedA);
    const privateA = bodyA.data.find((m) => m.id === "acme-secure-8b");
    expect(privateA).toMatchObject({
      id: "acme-secure-8b",
      pricing: { input_microusd_per_token: 0, input: 0, output: 0 },
      visibility: "private",
    });
    expect(privateA?.context_length).toBe(8192);
    expect(bodyA.data.map((m) => m.id)).not.toContain("beta-secure-8b");

    const listedB = await ctx.app.request("/v1/models", { headers: { Authorization: `Bearer ${b.key}` } }, ctx.env);
    const idsB = (await json<{ data: Array<{ id: string }> }>(listedB)).data.map((m) => m.id);
    expect(idsB).toContain("beta-secure-8b");
    expect(idsB).not.toContain("acme-secure-8b");

    const anon = await ctx.app.request("/v1/models", {}, ctx.env);
    const anonIds = (await json<{ data: Array<{ id: string }> }>(anon)).data.map((m) => m.id);
    expect(anonIds).not.toContain("acme-secure-8b");
    expect(anonIds).not.toContain("beta-secure-8b");
  });

  it("serves the artifact grant to the org's host and 404s another org's host", async () => {
    const ctx = makeApp({ now: () => NOW });
    const a = await seedTenant(ctx, "pull-a@example.com", "PullA", "acme-secure-8b");
    const b = await seedTenant(ctx, "pull-b@example.com", "PullB", "beta-secure-8b");

    const ok = await ctx.app.request(`/v1/catalog/acme-secure-8b/artifacts?platform=gguf&host_id=${a.hostId}`, {
      headers: { Authorization: `Bearer ${a.token}` },
    }, ctx.env);
    expect(ok.status).toBe(200);
    const grant = await json<{ url: string; sha256: string; size: number; source: string; expires_at: number }>(ok);
    expect(grant).toMatchObject({ sha256: artifacts.gguf.sha256, size: 2048, source: "s3" });
    expect(grant.url).toContain("X-Amz-Signature=cafe");
    expect(grant.expires_at).toBe(NOW + ARTIFACT_TTL_MS);

    const stranger = await ctx.app.request("/v1/catalog/acme-secure-8b/artifacts?platform=gguf", {
      headers: { Authorization: `Bearer ${b.token}` },
    }, ctx.env);
    expect(stranger.status).toBe(404);
  });

  it("re-upserting the row rotates the URL hosts receive and updates the listing", async () => {
    const ctx = makeApp({ now: () => NOW });
    const a = await seedTenant(ctx, "rotate-a@example.com", "RotateA", "acme-secure-8b");

    const rotated = await ctx.app.request(
      `/v1/orgs/${a.org.id}/models/acme-secure-8b`,
      {
        method: "PUT",
        headers: cookieHeaders(a.cookie),
        body: JSON.stringify({
          context_length: 16384,
          artifacts: { gguf: { ...artifacts.gguf, url: "https://s3.example.test/acme/acme-secure-8b.gguf?X-Amz-Signature=beef" } },
        }),
      },
      ctx.env,
    );
    expect(rotated.status).toBe(200);

    const grant = await json<{ url: string }>(
      await ctx.app.request(`/v1/catalog/acme-secure-8b/artifacts?platform=gguf&host_id=${a.hostId}`, {
        headers: { Authorization: `Bearer ${a.token}` },
      }, ctx.env),
    );
    expect(grant.url).toContain("X-Amz-Signature=beef");

    const listed = await json<{ data: Array<{ id: string; context_length?: number }> }>(
      await ctx.app.request("/v1/models", { headers: { Authorization: `Bearer ${a.key}` } }, ctx.env),
    );
    expect(listed.data.find((m) => m.id === "acme-secure-8b")?.context_length).toBe(16384);
    expect(listed.data.filter((m) => m.id === "acme-secure-8b")).toHaveLength(1);
  });

  it("deleting the row drops the id from /v1/models for the org key and hosts stop receiving its grant", async () => {
    const ctx = makeApp({ now: () => NOW });
    const a = await seedTenant(ctx, "delete-a@example.com", "DeleteA", "acme-secure-8b");
    const grantReq = () =>
      ctx.app.request(`/v1/catalog/acme-secure-8b/artifacts?platform=gguf&host_id=${a.hostId}`, {
        headers: { Authorization: `Bearer ${a.token}` },
      }, ctx.env);
    const del = () =>
      ctx.app.request(`/v1/orgs/${a.org.id}/models/acme-secure-8b`, { method: "DELETE", headers: cookieHeaders(a.cookie) }, ctx.env);

    expect((await grantReq()).status).toBe(200);
    expect((await del()).status).toBe(200);

    const listed = await json<{ data: Array<{ id: string }> }>(
      await ctx.app.request("/v1/models", { headers: { Authorization: `Bearer ${a.key}` } }, ctx.env),
    );
    expect(listed.data.map((m) => m.id)).not.toContain("acme-secure-8b");
    expect((await grantReq()).status).toBe(404);
    const overlay = await json<{ models: unknown[] }>(
      await ctx.app.request(`/v1/orgs/${a.org.id}/models`, { headers: cookieHeaders(a.cookie) }, ctx.env),
    );
    expect(overlay.models).toEqual([]);

    expect((await del()).status).toBe(404);
    expect((await grantReq()).status).toBe(404);
  });
});

describe("org-scoped host tokens", () => {
  it("refuses an org_id the caller is not a member of", async () => {
    const { app, env } = makeApp();
    const { cookie: ownerCookie } = await signup(app, env, "ht-owner@example.com");
    const { cookie: strangerCookie } = await signup(app, env, "ht-stranger@example.com");
    const orgRes = await app.request(
      "/v1/orgs",
      { method: "POST", headers: cookieHeaders(ownerCookie), body: JSON.stringify({ name: "Tokens", plan: "enterprise" }) },
      env,
    );
    const { org } = await json<{ org: { id: string } }>(orgRes);
    const refused = await app.request(
      "/v1/host-tokens",
      { method: "POST", headers: cookieHeaders(strangerCookie), body: JSON.stringify({ org_id: org.id }) },
      env,
    );
    expect(refused.status).toBe(403);
    const ok = await app.request(
      "/v1/host-tokens",
      { method: "POST", headers: cookieHeaders(ownerCookie), body: JSON.stringify({ org_id: org.id }) },
      env,
    );
    expect(ok.status).toBe(200);
  });
});

describe("host tokens from the Machines page", () => {
  it("the form can scope a token to an org the caller belongs to, and refuses a stranger's org", async () => {
    const { app, env, store } = makeApp();
    const { cookie: ownerCookie, body: owner } = await signup(app, env, "mt-owner@example.com");
    const { cookie: strangerCookie } = await signup(app, env, "mt-stranger@example.com");
    const { org } = await json<{ org: { id: string } }>(
      await app.request("/v1/orgs", { method: "POST", headers: cookieHeaders(ownerCookie), body: JSON.stringify({ name: "Machines", plan: "enterprise" }) }, env),
    );
    const form = { "Content-Type": "application/x-www-form-urlencoded", Origin: "https://neuronpool.example.test" };
    const ok = await app.request(
      "/host-tokens",
      { method: "POST", headers: { ...form, Cookie: `neuronpool_session=${ownerCookie}` }, body: `org_id=${org.id}` },
      env,
    );
    expect(ok.status).toBe(302);
    expect(ok.headers.get("location")).toBe("/dashboard/machines");
    const tokens = await store.listHostTokens(owner.account.id);
    expect(tokens.some((t) => t.org_id === org.id)).toBe(true);
    const refused = await app.request(
      "/host-tokens",
      { method: "POST", headers: { ...form, Cookie: `neuronpool_session=${strangerCookie}` }, body: `org_id=${org.id}` },
      env,
    );
    expect(refused.headers.get("location")).toBe("/dashboard/machines?flash=org_forbidden");
  });
});

type Ctx = ReturnType<typeof makeApp>;
const MODEL = "acme-secure-8b";

function hostAuth(token: string) {
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
}

function b64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

async function mintHostToken(ctx: Ctx, cookie: string, orgId?: string): Promise<string> {
  const res = await ctx.app.request(
    "/v1/host-tokens",
    { method: "POST", headers: cookieHeaders(cookie), body: orgId ? JSON.stringify({ org_id: orgId }) : undefined },
    ctx.env,
  );
  expect(res.status).toBe(200);
  return (await json<{ token: string }>(res)).token;
}

function registerHost(ctx: Ctx, token: string, body: Record<string, unknown>) {
  return ctx.app.request(
    "/v1/host/register",
    { method: "POST", headers: hostAuth(token), body: JSON.stringify({ os: "linux", runner: "llamacpp", models: [MODEL], ...body }) },
    ctx.env,
  );
}

async function registeredHostId(res: Response): Promise<string> {
  expect(res.status).toBe(200);
  return (await json<{ host: { id: string } }>(res)).host.id;
}

async function addMember(ctx: Ctx, ownerCookie: string, orgId: string, accountId: string) {
  const res = await ctx.app.request(
    `/v1/orgs/${orgId}/members`,
    { method: "POST", headers: cookieHeaders(ownerCookie), body: JSON.stringify({ account_id: accountId }) },
    ctx.env,
  );
  expect(res.status).toBe(201);
}

function grantFor(ctx: Ctx, token: string, hostId?: string) {
  const q = hostId ? `&host_id=${hostId}` : "";
  return ctx.app.request(`/v1/catalog/${MODEL}/artifacts?platform=gguf${q}`, { headers: { Authorization: `Bearer ${token}` } }, ctx.env);
}

async function overlayJob(ctx: Ctx, accountId: string, apiKey: string) {
  const account = await ctx.store.getAccountById(accountId);
  const key = await ctx.store.findApiKeyByHash(await sha256Hex(apiKey));
  return prepareChatJob(
    ctx.store,
    account!,
    { model: MODEL, messages: [{ role: "user", content: "org-secret-prompt" }] },
    NOW,
    undefined,
    { key: key!, routeMode: "public" },
  );
}

async function lease(ctx: Ctx, token: string, hostId: string) {
  const res = await ctx.app.request("/v1/host/lease", { method: "POST", headers: hostAuth(token), body: JSON.stringify({ host_id: hostId }) }, ctx.env);
  expect(res.status).toBe(200);
  return (await json<{ job: { id: string; request: Record<string, unknown> } | null }>(res)).job;
}

describe("org host tags require current membership", () => {
  it("register refuses an org token (or a stale tag) once the owner is no longer a non-auditor member", async () => {
    const ctx = makeApp({ now: () => NOW });
    const a = await seedTenant(ctx, "mem-owner@example.com", "MemOrg", MODEL);
    const m = await signup(ctx.app, ctx.env, "mem-member@example.com");
    await addMember(ctx, a.cookie, a.org.id, m.body.account.id);
    const token = await mintHostToken(ctx, m.cookie, a.org.id);

    const hostId = await registeredHostId(await registerHost(ctx, token, { hostname: "m-box" }));
    expect((await ctx.store.getHost(hostId))?.org_id).toBe(a.org.id);

    await ctx.store.removeOrgMember(a.org.id, m.body.account.id);
    const fresh = await registerHost(ctx, token, { hostname: "m-box-2" });
    expect(fresh.status).toBe(403);
    expect(await json<{ error: string }>(fresh)).toMatchObject({ error: "not_org_member" });
    expect((await registerHost(ctx, token, { host_id: hostId, hostname: "m-box" })).status).toBe(403);
    expect((await ctx.store.listHosts(m.body.account.id)).map((h) => h.id)).toEqual([hostId]);

    await ctx.store.addOrgMember({ org_id: a.org.id, account_id: m.body.account.id, role: "auditor", created_at: NOW });
    expect((await registerHost(ctx, token, { hostname: "m-box-3" })).status).toBe(403);
    await ctx.store.setOrgMemberRole(a.org.id, m.body.account.id, "member");
    expect((await registerHost(ctx, token, { hostname: "m-box-3" })).status).toBe(200);
  });

  it("the weights grant ignores a host tag whose owner has left the org", async () => {
    const ctx = makeApp({ now: () => NOW });
    const a = await seedTenant(ctx, "grant-owner@example.com", "GrantOrg", MODEL);
    const m = await signup(ctx.app, ctx.env, "grant-member@example.com");
    await addMember(ctx, a.cookie, a.org.id, m.body.account.id);
    const token = await mintHostToken(ctx, m.cookie, a.org.id);
    const hostId = await registeredHostId(await registerHost(ctx, token, { hostname: "m-box" }));
    expect((await grantFor(ctx, token, hostId)).status).toBe(200);
    expect((await grantFor(ctx, token)).status).toBe(200);

    await ctx.store.removeOrgMember(a.org.id, m.body.account.id);
    expect((await ctx.store.getHost(hostId))?.org_id).toBe(a.org.id);
    expect((await grantFor(ctx, token, hostId)).status).toBe(404);
    expect((await grantFor(ctx, token)).status).toBe(404);
    expect((await grantFor(ctx, a.token, a.hostId)).status).toBe(200);
  });

  it("the weights grant refuses an auditor — added as one or demoted to one — with and without host_id, until re-promoted", async () => {
    const ctx = makeApp({ now: () => NOW });
    const a = await seedTenant(ctx, "aud-owner@example.com", "AudOrg", MODEL);

    const x = await signup(ctx.app, ctx.env, "aud-x@example.com");
    const addedAsAuditor = await ctx.app.request(
      `/v1/orgs/${a.org.id}/members`,
      { method: "POST", headers: cookieHeaders(a.cookie), body: JSON.stringify({ account_id: x.body.account.id, role: "auditor" }) },
      ctx.env,
    );
    expect(addedAsAuditor.status).toBe(201);
    const xToken = await mintHostToken(ctx, x.cookie);
    const xHost = await registeredHostId(await registerHost(ctx, xToken, { hostname: "x-box" }));
    for (const res of [await grantFor(ctx, xToken), await grantFor(ctx, xToken, xHost)]) {
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain("X-Amz-Signature");
    }

    const m = await signup(ctx.app, ctx.env, "aud-m@example.com");
    await addMember(ctx, a.cookie, a.org.id, m.body.account.id);
    const orgToken = await mintHostToken(ctx, m.cookie, a.org.id);
    const personalToken = await mintHostToken(ctx, m.cookie);
    const hostId = await registeredHostId(await registerHost(ctx, orgToken, { hostname: "m-box" }));
    expect((await grantFor(ctx, personalToken)).status).toBe(200);
    expect((await grantFor(ctx, personalToken, hostId)).status).toBe(200);

    const demoted = await ctx.app.request(
      `/v1/orgs/${a.org.id}/members/${m.body.account.id}`,
      { method: "PATCH", headers: cookieHeaders(a.cookie), body: JSON.stringify({ role: "auditor" }) },
      ctx.env,
    );
    expect(demoted.status).toBe(200);
    expect((await ctx.store.listOrgsForAccount(m.body.account.id)).map((o) => o.id)).toContain(a.org.id);
    for (const res of [await grantFor(ctx, personalToken), await grantFor(ctx, personalToken, hostId)]) {
      expect(res.status).toBe(404);
      expect(await res.text()).not.toContain("X-Amz-Signature");
    }

    await ctx.store.setOrgMemberRole(a.org.id, m.body.account.id, "member");
    expect((await grantFor(ctx, personalToken)).status).toBe(200);
    expect((await grantFor(ctx, personalToken, hostId)).status).toBe(200);
  });

  it("removing a member through the org route revokes their org host tokens and clears their hosts' org tag", async () => {
    const ctx = makeApp({ now: () => NOW });
    const a = await seedTenant(ctx, "rm-owner@example.com", "RmOrg", MODEL);
    const m = await signup(ctx.app, ctx.env, "rm-member@example.com");
    await addMember(ctx, a.cookie, a.org.id, m.body.account.id);
    const orgToken = await mintHostToken(ctx, m.cookie, a.org.id);
    const personalToken = await mintHostToken(ctx, m.cookie);
    const hostId = await registeredHostId(await registerHost(ctx, orgToken, { hostname: "m-box" }));
    expect((await ctx.store.getHost(hostId))?.org_id).toBe(a.org.id);

    const removed = await ctx.app.request(`/v1/orgs/${a.org.id}/members/${m.body.account.id}`, { method: "DELETE", headers: cookieHeaders(a.cookie) }, ctx.env);
    expect(removed.status).toBe(200);

    expect((await ctx.store.getHost(hostId))?.org_id ?? null).toBeNull();
    expect((await registerHost(ctx, orgToken, { hostname: "m-box-2" })).status).toBe(401);
    expect((await ctx.store.listHostTokens(m.body.account.id)).map((t) => t.revoked_at !== null).sort()).toEqual([false, true]);
    expect((await grantFor(ctx, personalToken, hostId)).status).toBe(404);
    expect((await registerHost(ctx, personalToken, { host_id: hostId, hostname: "m-box" })).status).toBe(200);
    expect((await ctx.store.getHost(hostId))?.org_id ?? null).toBeNull();
    expect((await ctx.store.getHost(a.hostId))?.org_id).toBe(a.org.id);
    expect((await registerHost(ctx, a.token, { host_id: a.hostId, hostname: "RmOrg-box" })).status).toBe(200);
  });

  it("a SCIM deactivation revokes the user's org host tokens and clears their hosts' org tag", async () => {
    const ctx = makeApp({ now: () => NOW });
    const a = await seedTenant(ctx, "scim-owner@example.com", "ScimOrg", MODEL);
    const scim = await json<{ token: string }>(
      await ctx.app.request(`/v1/orgs/${a.org.id}/scim/token`, { method: "POST", headers: cookieHeaders(a.cookie) }, ctx.env),
    );
    await verifySsoDomain(ctx.store, a.org.id, "scim-org.test");
    const alice = await signup(ctx.app, ctx.env, "alice@scim-org.test");
    const created = await ctx.app.request(
      "/scim/v2/Users",
      {
        method: "POST",
        headers: hostAuth(scim.token),
        body: JSON.stringify({
          schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
          userName: "alice@scim-org.test",
          active: true,
          emails: [{ value: "alice@scim-org.test", primary: true }],
        }),
      },
      ctx.env,
    );
    expect(created.status).toBe(201);
    const user = await json<{ id: string }>(created);
    expect(await ctx.store.getOrgMembership(a.org.id, alice.body.account.id)).toMatchObject({ role: "member" });

    const aliceCookie = (await ctx.store.createSession(alice.body.account.id, Date.now(), 3_600_000)).id;
    const orgToken = await mintHostToken(ctx, aliceCookie, a.org.id);
    const hostId = await registeredHostId(await registerHost(ctx, orgToken, { hostname: "alice-box" }));
    expect((await ctx.store.getHost(hostId))?.org_id).toBe(a.org.id);

    const patch = await ctx.app.request(
      `/scim/v2/Users/${user.id}`,
      {
        method: "PATCH",
        headers: hostAuth(scim.token),
        body: JSON.stringify({
          schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
          Operations: [{ op: "Replace", path: "active", value: false }],
        }),
      },
      ctx.env,
    );
    expect(patch.status).toBe(200);
    expect((await ctx.store.getHost(hostId))?.org_id ?? null).toBeNull();
    expect((await registerHost(ctx, orgToken, { hostname: "alice-box-2" })).status).toBe(401);
    expect((await ctx.store.getHost(a.hostId))?.org_id).toBe(a.org.id);
  });
});

describe("re-registering with the org token tags an existing host", () => {
  it("tags an untagged host id, keeps the tag on a personal re-register, and admits the org's overlay job", async () => {
    const ctx = makeApp({ now: () => NOW });
    const { cookie, body } = await signup(ctx.app, ctx.env, "tag-owner@example.com");
    const { org } = await json<{ org: { id: string } }>(
      await ctx.app.request("/v1/orgs", { method: "POST", headers: cookieHeaders(cookie), body: JSON.stringify({ name: "TagOrg", plan: "enterprise" }) }, ctx.env),
    );
    const { key } = await json<{ key: string }>(
      await ctx.app.request("/v1/api-keys", { method: "POST", headers: cookieHeaders(cookie), body: JSON.stringify({ name: "org", org_id: org.id }) }, ctx.env),
    );
    expect(
      (await ctx.app.request(`/v1/orgs/${org.id}/models/${MODEL}`, { method: "PUT", headers: cookieHeaders(cookie), body: JSON.stringify({ context_length: 8192, artifacts }) }, ctx.env)).status,
    ).toBe(201);

    const personalToken = await mintHostToken(ctx, cookie);
    const hostId = await registeredHostId(await registerHost(ctx, personalToken, { hostname: "legacy-box" }));
    expect((await ctx.store.getHost(hostId))?.org_id ?? null).toBeNull();
    expect(await overlayJob(ctx, body.account.id, key)).toEqual({ ok: false, error: "no_hosts" });

    const orgToken = await mintHostToken(ctx, cookie, org.id);
    expect((await registerHost(ctx, orgToken, { host_id: hostId, hostname: "legacy-box" })).status).toBe(200);
    expect((await ctx.store.getHost(hostId))?.org_id).toBe(org.id);
    const admitted = await overlayJob(ctx, body.account.id, key);
    expect(admitted.ok).toBe(true);
    expect((await ctx.store.getJob((admitted as { jobId: string }).jobId))?.assigned_host_id).toBe(hostId);

    expect((await registerHost(ctx, personalToken, { host_id: hostId, hostname: "legacy-box" })).status).toBe(200);
    expect((await ctx.store.getHost(hostId))?.org_id).toBe(org.id);

    const { org: org2 } = await json<{ org: { id: string } }>(
      await ctx.app.request("/v1/orgs", { method: "POST", headers: cookieHeaders(cookie), body: JSON.stringify({ name: "TagOrgTwo", plan: "enterprise" }) }, ctx.env),
    );
    const org2Token = await mintHostToken(ctx, cookie, org2.id);
    expect((await registerHost(ctx, org2Token, { host_id: hostId, hostname: "legacy-box" })).status).toBe(200);
    expect((await ctx.store.getHost(hostId))?.org_id).toBe(org2.id);
  });
});

describe("overlay jobs on org hosts", () => {
  async function seedOrgWithKey(ctx: Ctx, email: string, name: string, visibility: "private" | "public" = "private") {
    const { cookie, body } = await signup(ctx.app, ctx.env, email);
    const { org } = await json<{ org: { id: string } }>(
      await ctx.app.request("/v1/orgs", { method: "POST", headers: cookieHeaders(cookie), body: JSON.stringify({ name, plan: "enterprise" }) }, ctx.env),
    );
    const { key } = await json<{ key: string }>(
      await ctx.app.request("/v1/api-keys", { method: "POST", headers: cookieHeaders(cookie), body: JSON.stringify({ name: "org", org_id: org.id }) }, ctx.env),
    );
    const put = await ctx.app.request(
      `/v1/orgs/${org.id}/models/${MODEL}`,
      { method: "PUT", headers: cookieHeaders(cookie), body: JSON.stringify({ context_length: 8192, artifacts, visibility }) },
      ctx.env,
    );
    expect(put.status).toBe(201);
    return { cookie, accountId: body.account.id, org, key };
  }

  it("lets another member's org-tagged host lease the org's private overlay job pinned to it", async () => {
    const ctx = makeApp({ now: () => NOW });
    const a = await seedOrgWithKey(ctx, "two-owner@example.com", "TwoMember");
    const b = await signup(ctx.app, ctx.env, "two-member@example.com");
    await addMember(ctx, a.cookie, a.org.id, b.body.account.id);

    const sealPriv = x25519.utils.randomSecretKey();
    const orgToken = await mintHostToken(ctx, b.cookie, a.org.id);
    const orgHost = await registeredHostId(await registerHost(ctx, orgToken, { hostname: "b-org-box", seal_pubkey: b64(x25519.getPublicKey(sealPriv)) }));
    const personalToken = await mintHostToken(ctx, b.cookie);
    const personalHost = await registeredHostId(await registerHost(ctx, personalToken, { hostname: "b-own-box" }));

    const prepared = await overlayJob(ctx, a.accountId, a.key);
    expect(prepared.ok).toBe(true);
    const jobId = (prepared as { jobId: string }).jobId;
    expect(await ctx.store.getJob(jobId)).toMatchObject({ billable: 0, pool_id: null, assigned_host_id: orgHost, status: "queued" });

    expect(await lease(ctx, personalToken, personalHost)).toBeNull();
    const leased = await lease(ctx, orgToken, orgHost);
    expect(leased?.id).toBe(jobId);
    expect(leased?.request).toHaveProperty("sealed");
    expect((await ctx.store.getJob(jobId))?.status).toBe("leased");
  });

  it("routing, failover and the lease all skip a tagged host whose owner is no longer a non-auditor member, even when the tag was never cleared", async () => {
    const ctx = makeApp({ now: () => NOW });
    const a = await seedOrgWithKey(ctx, "stale-owner@example.com", "StaleOrg");
    const m = await signup(ctx.app, ctx.env, "stale-member@example.com");
    await addMember(ctx, a.cookie, a.org.id, m.body.account.id);
    const orgToken = await mintHostToken(ctx, m.cookie, a.org.id);
    const hostId = await registeredHostId(await registerHost(ctx, orgToken, { hostname: "m-box" }));

    const pinned = await overlayJob(ctx, a.accountId, a.key);
    expect(pinned.ok).toBe(true);
    const jobId = (pinned as { jobId: string }).jobId;
    expect(await ctx.store.getJob(jobId)).toMatchObject({ assigned_host_id: hostId, org_id: a.org.id });

    const candidates = async () => (await orgOverlayHosts(ctx.store, a.org.id, await ctx.store.listHosts())).map((h) => h.id);
    expect(await candidates()).toEqual([hostId]);

    await ctx.store.removeOrgMember(a.org.id, m.body.account.id);
    expect((await ctx.store.getHost(hostId))?.org_id).toBe(a.org.id);
    expect(await candidates()).toEqual([]);
    expect(await lease(ctx, orgToken, hostId)).toBeNull();
    expect((await ctx.store.getJob(jobId))?.status).toBe("queued");
    expect(await overlayJob(ctx, a.accountId, a.key)).toEqual({ ok: false, error: "no_hosts" });
    expect(await moveOn(ctx.store, jobId, NOW)).toBeNull();

    await ctx.store.addOrgMember({ org_id: a.org.id, account_id: m.body.account.id, role: "auditor", created_at: NOW });
    expect(await candidates()).toEqual([]);
    expect(await lease(ctx, orgToken, hostId)).toBeNull();
    expect(await overlayJob(ctx, a.accountId, a.key)).toEqual({ ok: false, error: "no_hosts" });

    await ctx.store.setOrgMemberRole(a.org.id, m.body.account.id, "member");
    expect(await candidates()).toEqual([hostId]);
    expect((await lease(ctx, orgToken, hostId))?.id).toBe(jobId);
  });

  it("failover never re-pins an org job onto an idle tagged host whose owner has left the org, and does once they are back", async () => {
    const ctx = makeApp({ now: () => NOW });
    const a = await seedOrgWithKey(ctx, "fo-owner@example.com", "FailoverOrg");
    const m2 = await signup(ctx.app, ctx.env, "fo-member-2@example.com");
    await addMember(ctx, a.cookie, a.org.id, m2.body.account.id);
    const h2Token = await mintHostToken(ctx, m2.cookie, a.org.id);
    const h2 = await registeredHostId(await registerHost(ctx, h2Token, { hostname: "m2-box" }));

    const prepared = await overlayJob(ctx, a.accountId, a.key);
    expect(prepared.ok).toBe(true);
    const jobId = (prepared as { jobId: string }).jobId;
    expect(await ctx.store.getJob(jobId)).toMatchObject({ assigned_host_id: h2, org_id: a.org.id, status: "queued" });

    const m = await signup(ctx.app, ctx.env, "fo-member@example.com");
    await addMember(ctx, a.cookie, a.org.id, m.body.account.id);
    const hToken = await mintHostToken(ctx, m.cookie, a.org.id);
    const h = await registeredHostId(await registerHost(ctx, hToken, { hostname: "m-box" }));

    await ctx.store.removeOrgMember(a.org.id, m.body.account.id);
    expect((await ctx.store.getHost(h))?.org_id).toBe(a.org.id);
    expect(await moveOn(ctx.store, jobId, NOW)).toBeNull();
    expect((await ctx.store.getJob(jobId))?.assigned_host_id).toBe(h2);

    await ctx.store.addOrgMember({ org_id: a.org.id, account_id: m.body.account.id, role: "member", created_at: NOW });
    expect((await moveOn(ctx.store, jobId, NOW))?.id).toBe(h);
    expect(await ctx.store.getJob(jobId)).toMatchObject({ status: "queued", assigned_host_id: h });
    expect(await lease(ctx, h2Token, h2)).toBeNull();
    expect((await lease(ctx, hToken, h))?.id).toBe(jobId);
  });

  it("a host re-tagged into another org can no longer lease the first org's job pinned to it", async () => {
    const ctx = makeApp({ now: () => NOW });
    const a = await seedOrgWithKey(ctx, "retag-owner@example.com", "RetagA");
    const { org: orgB } = await json<{ org: { id: string } }>(
      await ctx.app.request("/v1/orgs", { method: "POST", headers: cookieHeaders(a.cookie), body: JSON.stringify({ name: "RetagB", plan: "enterprise" }) }, ctx.env),
    );
    expect(
      (await ctx.app.request(`/v1/orgs/${orgB.id}/models/${MODEL}`, { method: "PUT", headers: cookieHeaders(a.cookie), body: JSON.stringify({ context_length: 8192, artifacts }) }, ctx.env)).status,
    ).toBe(201);
    const x = await signup(ctx.app, ctx.env, "retag-x@example.com");
    await addMember(ctx, a.cookie, a.org.id, x.body.account.id);
    await addMember(ctx, a.cookie, orgB.id, x.body.account.id);
    const aToken = await mintHostToken(ctx, x.cookie, a.org.id);
    const bToken = await mintHostToken(ctx, x.cookie, orgB.id);
    const hostId = await registeredHostId(await registerHost(ctx, aToken, { hostname: "shared-box" }));

    const prepared = await overlayJob(ctx, a.accountId, a.key);
    expect(prepared.ok).toBe(true);
    const jobId = (prepared as { jobId: string }).jobId;
    expect(await ctx.store.getJob(jobId)).toMatchObject({ org_id: a.org.id, assigned_host_id: hostId, status: "queued" });

    expect((await registerHost(ctx, bToken, { host_id: hostId, hostname: "shared-box" })).status).toBe(200);
    expect((await ctx.store.getHost(hostId))?.org_id).toBe(orgB.id);
    expect(await lease(ctx, bToken, hostId)).toBeNull();
    expect((await ctx.store.getJob(jobId))?.status).toBe("queued");
    expect((await ctx.store.getJob(jobId))?.request_json).toContain("org-secret-prompt");
    expect(await moveOn(ctx.store, jobId, NOW)).toBeNull();
    await ctx.store.removeOrgMember(a.org.id, x.body.account.id);
    expect(await lease(ctx, bToken, hostId)).toBeNull();

    await ctx.store.addOrgMember({ org_id: a.org.id, account_id: x.body.account.id, role: "member", created_at: NOW });
    expect((await registerHost(ctx, aToken, { host_id: hostId, hostname: "shared-box" })).status).toBe(200);
    expect((await ctx.store.getHost(hostId))?.org_id).toBe(a.org.id);
    expect((await lease(ctx, aToken, hostId))?.id).toBe(jobId);
  });

  it("a strict_pool org's pool-routed overlay job through the gateway stays bound to its org when the pinned pool host is re-tagged", async () => {
    const ctx = makeApp({ now: () => NOW });
    const a = await seedOrgWithKey(ctx, "strict-owner@example.com", "StrictA");
    expect((await ctx.store.updateOrg(a.org.id, { strict_pool: 1 }))?.strict_pool).toBe(1);
    const { org: orgB } = await json<{ org: { id: string } }>(
      await ctx.app.request("/v1/orgs", { method: "POST", headers: cookieHeaders(a.cookie), body: JSON.stringify({ name: "StrictB", plan: "enterprise" }) }, ctx.env),
    );
    expect(
      (await ctx.app.request(`/v1/orgs/${orgB.id}/models/${MODEL}`, { method: "PUT", headers: cookieHeaders(a.cookie), body: JSON.stringify({ context_length: 8192, artifacts }) }, ctx.env)).status,
    ).toBe(201);
    const x = await signup(ctx.app, ctx.env, "strict-x@example.com");
    await addMember(ctx, a.cookie, a.org.id, x.body.account.id);
    await addMember(ctx, a.cookie, orgB.id, x.body.account.id);
    const aToken = await mintHostToken(ctx, x.cookie, a.org.id);
    const bToken = await mintHostToken(ctx, x.cookie, orgB.id);
    const hostId = await registeredHostId(await registerHost(ctx, aToken, { hostname: "strict-box" }));

    const { pool } = await json<{ pool: { id: string } }>(
      await ctx.app.request("/v1/pools", { method: "POST", headers: cookieHeaders(a.cookie), body: JSON.stringify({ name: "A pool", org_id: a.org.id }) }, ctx.env),
    );
    expect(await ctx.store.addPoolHost(pool.id, hostId, NOW)).toBe(true);

    const pending = ctx.app.request(
      "/v1/chat/completions",
      { method: "POST", headers: { Authorization: `Bearer ${a.key}`, "Content-Type": "application/json" }, body: JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "org-secret-prompt" }] }) },
      ctx.env,
    );
    let jobId = "";
    for (let i = 0; i < 40 && !jobId; i++) {
      jobId = (await ctx.store.listJobsForAccount(a.accountId, 0, 10))[0]?.id ?? "";
      if (!jobId) await new Promise((r) => setTimeout(r, 10));
    }
    expect(jobId).toBeTruthy();
    expect(await ctx.store.getJob(jobId)).toMatchObject({ pool_id: pool.id, org_id: a.org.id, billable: 0, assigned_host_id: hostId, status: "queued" });

    expect((await registerHost(ctx, bToken, { host_id: hostId, hostname: "strict-box" })).status).toBe(200);
    expect((await ctx.store.getHost(hostId))?.org_id).toBe(orgB.id);
    expect(await ctx.store.listPoolHosts(pool.id)).toContain(hostId);
    expect(await lease(ctx, bToken, hostId)).toBeNull();
    expect((await ctx.store.getJob(jobId))?.status).toBe("queued");
    expect(await moveOn(ctx.store, jobId, NOW)).toBeNull();
    await ctx.store.removeOrgMember(a.org.id, x.body.account.id);
    expect(await lease(ctx, bToken, hostId)).toBeNull();

    await ctx.store.addOrgMember({ org_id: a.org.id, account_id: x.body.account.id, role: "member", created_at: NOW });
    expect((await registerHost(ctx, aToken, { host_id: hostId, hostname: "strict-box" })).status).toBe(200);
    const leased = await lease(ctx, aToken, hostId);
    expect(leased?.id).toBe(jobId);
    expect(await ctx.store.getJob(jobId)).toMatchObject({ status: "leased", host_id: hostId, pool_id: pool.id });
    const done = await ctx.app.request(
      `/v1/host/jobs/${jobId}/complete`,
      { method: "POST", headers: hostAuth(aToken), body: JSON.stringify({ result: { id: jobId, choices: [{ message: { role: "assistant", content: "ok" } }] }, usage: { prompt_tokens: 1, completion_tokens: 1 } }) },
      ctx.env,
    );
    expect(done.status).toBe(200);
    const res = await pending;
    expect(res.status).toBe(200);
    expect(res.headers.get("X-NeuronPool-Pool")).toBe(pool.id);
  });

  it("pins an unsealed public-visibility overlay job to the org winner so an outside host cannot lease it, on assignment and on failover", async () => {
    const ctx = makeApp({ now: () => NOW });
    const a = await seedOrgWithKey(ctx, "pin-owner@example.com", "PinOrg", "public");
    await creditAccount(ctx.store, a.accountId, 10_000_000, "credit_pack", "seed-pin", NOW);
    const aToken = await mintHostToken(ctx, a.cookie, a.org.id);
    const aHost = await registeredHostId(await registerHost(ctx, aToken, { hostname: "a-keyless" }));
    const b = await signup(ctx.app, ctx.env, "pin-outsider@example.com");
    const bToken = await mintHostToken(ctx, b.cookie);
    const bHost = await registeredHostId(await registerHost(ctx, bToken, { hostname: "b-box" }));

    const prepared = await overlayJob(ctx, a.accountId, a.key);
    expect(prepared.ok).toBe(true);
    const jobId = (prepared as { jobId: string }).jobId;
    const job = await ctx.store.getJob(jobId);
    expect(job).toMatchObject({ billable: 1, assigned_host_id: aHost });
    expect(job?.request_json).toContain("org-secret-prompt");

    expect(await lease(ctx, bToken, bHost)).toBeNull();
    expect((await ctx.store.getJob(jobId))?.status).toBe("queued");

    expect(await moveOn(ctx.store, jobId, NOW)).toBeNull();
    const aHost2 = await registeredHostId(await registerHost(ctx, aToken, { hostname: "a-keyless-2" }));
    expect((await moveOn(ctx.store, jobId, NOW))?.id).toBe(aHost2);
    expect(await ctx.store.getJob(jobId)).toMatchObject({ status: "queued", assigned_host_id: aHost2 });
    expect(await lease(ctx, bToken, bHost)).toBeNull();
    expect((await lease(ctx, aToken, aHost2))?.id).toBe(jobId);
  });

  it("a billable public-visibility overlay job pinned to a member's org host stops leasing once that owner is removed, and leases again once re-added", async () => {
    const ctx = makeApp({ now: () => NOW });
    const a = await seedOrgWithKey(ctx, "pub-owner@example.com", "PubOrg", "public");
    await creditAccount(ctx.store, a.accountId, 10_000_000, "credit_pack", "seed-pub", NOW);
    const m = await signup(ctx.app, ctx.env, "pub-member@example.com");
    await addMember(ctx, a.cookie, a.org.id, m.body.account.id);
    const orgToken = await mintHostToken(ctx, m.cookie, a.org.id);
    const hostId = await registeredHostId(await registerHost(ctx, orgToken, { hostname: "pub-m-box" }));

    const prepared = await overlayJob(ctx, a.accountId, a.key);
    expect(prepared.ok).toBe(true);
    const jobId = (prepared as { jobId: string }).jobId;
    expect(await ctx.store.getJob(jobId)).toMatchObject({ billable: 1, org_id: a.org.id, assigned_host_id: hostId, status: "queued" });

    await ctx.store.removeOrgMember(a.org.id, m.body.account.id);
    expect((await ctx.store.getHost(hostId))?.org_id).toBe(a.org.id);
    expect(await lease(ctx, orgToken, hostId)).toBeNull();
    expect((await ctx.store.getJob(jobId))?.status).toBe("queued");
    await ctx.store.addOrgMember({ org_id: a.org.id, account_id: m.body.account.id, role: "auditor", created_at: NOW });
    expect(await lease(ctx, orgToken, hostId)).toBeNull();
    await ctx.store.setOrgMemberRole(a.org.id, m.body.account.id, "member");
    expect((await lease(ctx, orgToken, hostId))?.id).toBe(jobId);
    expect(await ctx.store.getJob(jobId)).toMatchObject({ status: "leased", host_id: hostId, billable: 1 });
  });
});
