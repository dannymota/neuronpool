import { describe, expect, it } from "vitest";
import { json, makeApp, signup } from "../test-helpers";

function cookieHeaders(cookie: string) {
  return { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" };
}

type App = ReturnType<typeof makeApp>["app"];
type Env = ReturnType<typeof makeApp>["env"];

async function createOrg(app: App, env: Env, cookie: string, body: Record<string, unknown> = { name: "Acme" }) {
  return app.request("/v1/orgs", { method: "POST", headers: cookieHeaders(cookie), body: JSON.stringify(body) }, env);
}

async function seedMember(
  store: ReturnType<typeof makeApp>["store"],
  orgId: string,
  accountId: string,
  role: "owner" | "admin" | "member" | "auditor",
) {
  await store.addOrgMember({ org_id: orgId, account_id: accountId, role, created_at: 1 });
}

describe("orgs CRUD", () => {
  it("creates an org with the creator as owner and lists it with the owner role", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "owner@example.com");

    const res = await createOrg(app, env, cookie, { name: "Acme", region: " US " });
    expect(res.status).toBe(201);
    const { org } = await json<{ org: { id: string; name: string; slug: string; region: string; role: string } }>(res);
    expect(org).toMatchObject({ name: "Acme", region: "us", role: "owner" });
    expect(org.slug).toBe("acme");

    const list = await app.request("/v1/orgs", { headers: cookieHeaders(cookie) }, env);
    const { orgs } = await json<{ orgs: Array<{ id: string; role: string }> }>(list);
    expect(orgs).toHaveLength(1);
    expect(orgs[0]).toMatchObject({ id: org.id, role: "owner" });
  });

  it("gives nobody a plan by asking, and rejects a blank name", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "owner@example.com");

    const ok = await createOrg(app, env, cookie, { name: "Defaults" });
    expect((await json<{ org: { region: string | null } }>(ok)).org).toMatchObject({ region: null });

    const asked = await json<{ org: { id: string } }>(await createOrg(app, env, cookie, { name: "Bad", plan: "enterprise" }));
    expect(asked.org).not.toHaveProperty("plan");

    const noName = await createOrg(app, env, cookie, { name: "  " });
    expect(noName.status).toBe(400);
    expect(await json<{ error: string }>(noName)).toMatchObject({ error: "invalid_name" });
  });

  it("generates a unique slug when the derived one collides", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "owner@example.com");

    const first = await json<{ org: { slug: string } }>(await createOrg(app, env, cookie, { name: "Acme" }));
    const second = await json<{ org: { slug: string } }>(await createOrg(app, env, cookie, { name: "Acme" }));
    expect(first.org.slug).toBe("acme");
    expect(second.org.slug).not.toBe("acme");
    expect(second.org.slug.startsWith("acme-")).toBe(true);
  });

  it("requires authentication", async () => {
    const { app, env } = makeApp();
    const anon = await app.request(
      "/v1/orgs",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "x" }) },
      env,
    );
    expect(anon.status).toBe(401);
    expect((await app.request("/v1/orgs", {}, env)).status).toBe(401);
  });

  it("authenticates via a managing key as well as session, and refuses an ordinary key", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "keyed@example.com");
    const make = async (manage: boolean) =>
      (await json<{ key: string }>(await app.request("/v1/api-keys", { method: "POST", headers: cookieHeaders(cookie), body: JSON.stringify({ name: "cli", manage }) }, env))).key;
    const plain = await make(false);
    const refused = await app.request("/v1/orgs", { method: "POST", headers: { Authorization: `Bearer ${plain}`, "Content-Type": "application/json" }, body: JSON.stringify({ name: "ViaKey" }) }, env);
    expect(refused.status).toBe(401);
    const key = await make(true);

    const res = await app.request(
      "/v1/orgs",
      { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify({ name: "ViaKey" }) },
      env,
    );
    expect(res.status).toBe(201);
  });

  it("returns org detail to a member and 404 to a non-member", async () => {
    const { app, env } = makeApp();
    const { cookie: ownerCookie } = await signup(app, env, "owner@example.com");
    const { cookie: strangerCookie } = await signup(app, env, "stranger@example.com");

    const { org } = await json<{ org: { id: string } }>(await createOrg(app, env, ownerCookie, { name: "Detail" }));

    const asOwner = await app.request(`/v1/orgs/${org.id}`, { headers: cookieHeaders(ownerCookie) }, env);
    expect(asOwner.status).toBe(200);
    const detail = await json<{ org: { role: string }; members: Array<{ role: string }>; counts: { members: number } }>(asOwner);
    expect(detail.org).toMatchObject({ role: "owner" });
    expect(detail.counts.members).toBe(1);

    const asStranger = await app.request(`/v1/orgs/${org.id}`, { headers: cookieHeaders(strangerCookie) }, env);
    expect(asStranger.status).toBe(404);
    expect((await app.request(`/v1/orgs/missing`, { headers: cookieHeaders(ownerCookie) }, env)).status).toBe(404);
  });
});

describe("orgs RBAC — PATCH org", () => {
  it("lets owner and admin PATCH; forbids member/auditor; 404s a non-member", async () => {
    const { app, env, store } = makeApp();
    const { cookie: ownerCookie } = await signup(app, env, "owner@example.com");
    const { cookie: adminCookie, body: admin } = await signup(app, env, "admin@example.com");
    const { cookie: memberCookie, body: member } = await signup(app, env, "member@example.com");
    const { cookie: auditorCookie, body: auditor } = await signup(app, env, "auditor@example.com");
    const { cookie: strangerCookie } = await signup(app, env, "stranger@example.com");

    const { org } = await json<{ org: { id: string } }>(await createOrg(app, env, ownerCookie, { name: "Patchable" }));
    await seedMember(store, org.id, admin.account.id, "admin");
    await seedMember(store, org.id, member.account.id, "member");
    await seedMember(store, org.id, auditor.account.id, "auditor");

    const asOwner = await app.request(`/v1/orgs/${org.id}`, { method: "PATCH", headers: cookieHeaders(ownerCookie), body: JSON.stringify({ name: "Renamed" }) }, env);
    expect(asOwner.status).toBe(200);
    expect(await json<{ org: { name: string } }>(asOwner)).toMatchObject({ org: { name: "Renamed" } });

    const asAdmin = await app.request(`/v1/orgs/${org.id}`, { method: "PATCH", headers: cookieHeaders(adminCookie), body: JSON.stringify({ name: "AdminRenamed" }) }, env);
    expect(asAdmin.status).toBe(200);

    for (const cookie of [memberCookie, auditorCookie]) {
      const res = await app.request(`/v1/orgs/${org.id}`, { method: "PATCH", headers: cookieHeaders(cookie), body: JSON.stringify({ name: "Nope" }) }, env);
      expect(res.status).toBe(403);
    }

    const asStranger = await app.request(`/v1/orgs/${org.id}`, { method: "PATCH", headers: cookieHeaders(strangerCookie), body: JSON.stringify({ name: "Nope" }) }, env);
    expect(asStranger.status).toBe(404);
  });
});

describe("orgs RBAC — members", () => {
  it("lets owner add any role; admin can add member/auditor but not admin/owner", async () => {
    const { app, env, store } = makeApp();
    const { cookie: ownerCookie } = await signup(app, env, "owner@example.com");
    const { cookie: adminCookie, body: admin } = await signup(app, env, "admin@example.com");
    const { body: target1 } = await signup(app, env, "t1@example.com");
    const { body: target2 } = await signup(app, env, "t2@example.com");
    const { body: target3 } = await signup(app, env, "t3@example.com");

    const { org } = await json<{ org: { id: string } }>(await createOrg(app, env, ownerCookie, { name: "Members" }));
    await seedMember(store, org.id, admin.account.id, "admin");

    const ownerAddsAdmin = await app.request(`/v1/orgs/${org.id}/members`, { method: "POST", headers: cookieHeaders(ownerCookie), body: JSON.stringify({ account_id: target1.account.id, role: "admin" }) }, env);
    expect(ownerAddsAdmin.status).toBe(201);
    expect(await json<{ member: { role: string } }>(ownerAddsAdmin)).toMatchObject({ member: { role: "admin" } });

    const adminAddsMember = await app.request(`/v1/orgs/${org.id}/members`, { method: "POST", headers: cookieHeaders(adminCookie), body: JSON.stringify({ account_id: target2.account.id, role: "member" }) }, env);
    expect(adminAddsMember.status).toBe(201);
    const adminAddsAuditor = await app.request(`/v1/orgs/${org.id}/members`, { method: "POST", headers: cookieHeaders(adminCookie), body: JSON.stringify({ account_id: target3.account.id, role: "auditor" }) }, env);
    expect(adminAddsAuditor.status).toBe(201);

    const adminAddsAdmin = await app.request(`/v1/orgs/${org.id}/members`, { method: "POST", headers: cookieHeaders(adminCookie), body: JSON.stringify({ account_id: target2.account.id, role: "admin" }) }, env);
    expect(adminAddsAdmin.status).toBe(403);
  });

  it("validates the target account and role on add", async () => {
    const { app, env } = makeApp();
    const { cookie: ownerCookie } = await signup(app, env, "owner@example.com");
    const { org } = await json<{ org: { id: string } }>(await createOrg(app, env, ownerCookie, { name: "Validate" }));

    const badRole = await app.request(`/v1/orgs/${org.id}/members`, { method: "POST", headers: cookieHeaders(ownerCookie), body: JSON.stringify({ account_id: "x", role: "boss" }) }, env);
    expect(badRole.status).toBe(400);
    expect(await json<{ error: string }>(badRole)).toMatchObject({ error: "invalid_role" });

    const noAccount = await app.request(`/v1/orgs/${org.id}/members`, { method: "POST", headers: cookieHeaders(ownerCookie), body: JSON.stringify({ role: "member" }) }, env);
    expect(noAccount.status).toBe(400);

    const unknown = await app.request(`/v1/orgs/${org.id}/members`, { method: "POST", headers: cookieHeaders(ownerCookie), body: JSON.stringify({ account_id: "no-such", role: "member" }) }, env);
    expect(unknown.status).toBe(404);
    expect(await json<{ error: string }>(unknown)).toMatchObject({ error: "unknown_account" });

    const { cookie: memberCookie, body: member } = await signup(app, env, "member@example.com");
    await app.request(`/v1/orgs/${org.id}/members`, { method: "POST", headers: cookieHeaders(ownerCookie), body: JSON.stringify({ account_id: member.account.id, role: "member" }) }, env);
    const asMember = await app.request(`/v1/orgs/${org.id}/members`, { method: "POST", headers: cookieHeaders(memberCookie), body: JSON.stringify({ account_id: "whoever", role: "member" }) }, env);
    expect(asMember.status).toBe(403);
  });

  it("removes members with the role matrix and guards the last owner", async () => {
    const { app, env, store } = makeApp();
    const { cookie: ownerCookie, body: owner } = await signup(app, env, "owner@example.com");
    const { cookie: adminCookie, body: admin } = await signup(app, env, "admin@example.com");
    const { body: admin2 } = await signup(app, env, "admin2@example.com");
    const { body: member } = await signup(app, env, "member@example.com");

    const { org } = await json<{ org: { id: string } }>(await createOrg(app, env, ownerCookie, { name: "Removals" }));
    await seedMember(store, org.id, admin.account.id, "admin");
    await seedMember(store, org.id, admin2.account.id, "admin");
    await seedMember(store, org.id, member.account.id, "member");

    const ownerLeaves = await app.request(`/v1/orgs/${org.id}/members/${owner.account.id}`, { method: "DELETE", headers: cookieHeaders(ownerCookie) }, env);
    expect(ownerLeaves.status).toBe(409);
    expect(await json<{ error: string }>(ownerLeaves)).toMatchObject({ error: "last_owner" });

    const adminRemovesOwner = await app.request(`/v1/orgs/${org.id}/members/${owner.account.id}`, { method: "DELETE", headers: cookieHeaders(adminCookie) }, env);
    expect(adminRemovesOwner.status).toBe(403);

    const adminRemovesAdmin = await app.request(`/v1/orgs/${org.id}/members/${admin2.account.id}`, { method: "DELETE", headers: cookieHeaders(adminCookie) }, env);
    expect(adminRemovesAdmin.status).toBe(403);

    const adminRemovesMember = await app.request(`/v1/orgs/${org.id}/members/${member.account.id}`, { method: "DELETE", headers: cookieHeaders(adminCookie) }, env);
    expect(adminRemovesMember.status).toBe(200);
    expect(await json<{ removed: boolean }>(adminRemovesMember)).toMatchObject({ removed: true });

    const adminLeaves = await app.request(`/v1/orgs/${org.id}/members/${admin.account.id}`, { method: "DELETE", headers: cookieHeaders(adminCookie) }, env);
    expect(adminLeaves.status).toBe(200);
    expect(await json<{ left: boolean }>(adminLeaves)).toMatchObject({ left: true });
  });

  it("changes roles with transfer + last-owner guards", async () => {
    const { app, env, store } = makeApp();
    const { cookie: ownerCookie, body: owner } = await signup(app, env, "owner@example.com");
    const { cookie: adminCookie, body: admin } = await signup(app, env, "admin@example.com");
    const { body: member } = await signup(app, env, "member@example.com");

    const { org } = await json<{ org: { id: string } }>(await createOrg(app, env, ownerCookie, { name: "Roles" }));
    await seedMember(store, org.id, admin.account.id, "admin");
    await seedMember(store, org.id, member.account.id, "member");

    const adminPromotes = await app.request(`/v1/orgs/${org.id}/members/${member.account.id}`, { method: "PATCH", headers: cookieHeaders(adminCookie), body: JSON.stringify({ role: "admin" }) }, env);
    expect(adminPromotes.status).toBe(403);
    const adminSetsAuditor = await app.request(`/v1/orgs/${org.id}/members/${member.account.id}`, { method: "PATCH", headers: cookieHeaders(adminCookie), body: JSON.stringify({ role: "auditor" }) }, env);
    expect(adminSetsAuditor.status).toBe(200);
    expect(await json<{ member: { role: string } }>(adminSetsAuditor)).toMatchObject({ member: { role: "auditor" } });

    const ownerPromotes = await app.request(`/v1/orgs/${org.id}/members/${member.account.id}`, { method: "PATCH", headers: cookieHeaders(ownerCookie), body: JSON.stringify({ role: "owner" }) }, env);
    expect(ownerPromotes.status).toBe(200);
    expect(await store.countOrgOwners(org.id)).toBe(2);

    const demoteOriginal = await app.request(`/v1/orgs/${org.id}/members/${owner.account.id}`, { method: "PATCH", headers: cookieHeaders(ownerCookie), body: JSON.stringify({ role: "admin" }) }, env);
    expect(demoteOriginal.status).toBe(200);
    expect(await store.countOrgOwners(org.id)).toBe(1);

    const { cookie: memberCookie2 } = await login(app, env, "member@example.com");
    const demoteLast = await app.request(`/v1/orgs/${org.id}/members/${member.account.id}`, { method: "PATCH", headers: cookieHeaders(memberCookie2), body: JSON.stringify({ role: "admin" }) }, env);
    expect(demoteLast.status).toBe(409);
    expect(await json<{ error: string }>(demoteLast)).toMatchObject({ error: "last_owner" });
  });
});

describe("org-scoped key/pool creation (RBAC)", () => {
  it("gates org-scoped API keys on non-auditor membership", async () => {
    const { app, env, store } = makeApp();
    const { cookie: ownerCookie } = await signup(app, env, "owner@example.com");
    const { cookie: memberCookie, body: member } = await signup(app, env, "member@example.com");
    const { cookie: auditorCookie, body: auditor } = await signup(app, env, "auditor@example.com");
    const { cookie: strangerCookie } = await signup(app, env, "stranger@example.com");

    const { org } = await json<{ org: { id: string } }>(await createOrg(app, env, ownerCookie, { name: "Keys" }));
    await seedMember(store, org.id, member.account.id, "member");
    await seedMember(store, org.id, auditor.account.id, "auditor");

    const asMember = await app.request("/v1/api-keys", { method: "POST", headers: cookieHeaders(memberCookie), body: JSON.stringify({ name: "k", org_id: org.id }) }, env);
    expect(asMember.status).toBe(200);
    expect(await json<{ org_id: string }>(asMember)).toMatchObject({ org_id: org.id });

    const asAuditor = await app.request("/v1/api-keys", { method: "POST", headers: cookieHeaders(auditorCookie), body: JSON.stringify({ name: "k", org_id: org.id }) }, env);
    expect(asAuditor.status).toBe(403);

    const asStranger = await app.request("/v1/api-keys", { method: "POST", headers: cookieHeaders(strangerCookie), body: JSON.stringify({ name: "k", org_id: org.id }) }, env);
    expect(asStranger.status).toBe(403);

    const personal = await app.request("/v1/api-keys", { method: "POST", headers: cookieHeaders(strangerCookie), body: JSON.stringify({ name: "k" }) }, env);
    expect(personal.status).toBe(200);
    expect(await json<{ org_id: string | null }>(personal)).toMatchObject({ org_id: null });
  });

  it("gates org-scoped pools on non-auditor membership", async () => {
    const { app, env, store } = makeApp();
    const { cookie: ownerCookie } = await signup(app, env, "owner@example.com");
    const { cookie: memberCookie, body: member } = await signup(app, env, "member@example.com");
    const { cookie: auditorCookie, body: auditor } = await signup(app, env, "auditor@example.com");

    const { org } = await json<{ org: { id: string } }>(await createOrg(app, env, ownerCookie, { name: "Pools" }));
    await seedMember(store, org.id, member.account.id, "member");
    await seedMember(store, org.id, auditor.account.id, "auditor");

    const asMember = await app.request("/v1/pools", { method: "POST", headers: cookieHeaders(memberCookie), body: JSON.stringify({ name: "P", org_id: org.id }) }, env);
    expect(asMember.status).toBe(201);
    expect(await json<{ pool: { org_id: string } }>(asMember)).toMatchObject({ pool: { org_id: org.id } });

    const asAuditor = await app.request("/v1/pools", { method: "POST", headers: cookieHeaders(auditorCookie), body: JSON.stringify({ name: "P", org_id: org.id }) }, env);
    expect(asAuditor.status).toBe(403);

    const personal = await app.request("/v1/pools", { method: "POST", headers: cookieHeaders(ownerCookie), body: JSON.stringify({ name: "Personal" }) }, env);
    expect(personal.status).toBe(201);
    expect(await json<{ pool: { org_id: string | null } }>(personal)).toMatchObject({ pool: { org_id: null } });
  });
});

describe("org policy CRUD", () => {
  it("lets owner PUT/GET a versioned policy; member may GET; auditor cannot PUT", async () => {
    const { app, env, store } = makeApp();
    const { cookie: ownerCookie } = await signup(app, env, "pol-owner@example.com");
    const { cookie: memberCookie, body: member } = await signup(app, env, "pol-member@example.com");
    const { cookie: auditorCookie, body: auditor } = await signup(app, env, "pol-auditor@example.com");
    const { org } = await json<{ org: { id: string } }>(await createOrg(app, env, ownerCookie, { name: "PolicyCo" }));
    await seedMember(store, org.id, member.account.id, "member");
    await seedMember(store, org.id, auditor.account.id, "auditor");

    const empty = await app.request(`/v1/orgs/${org.id}/policy`, { headers: cookieHeaders(ownerCookie) }, env);
    expect(empty.status).toBe(200);
    expect(await json<{ policy: null }>(empty)).toEqual({ policy: null });

    const put = await app.request(
      `/v1/orgs/${org.id}/policy`,
      {
        method: "PUT",
        headers: cookieHeaders(ownerCookie),
        body: JSON.stringify({ models: { allow: ["neuronpool-tiny-chat"] }, max_tokens: 256 }),
      },
      env,
    );
    expect(put.status).toBe(200);
    expect((await json<{ policy: { version: number; doc: { max_tokens: number } } }>(put)).policy).toMatchObject({
      version: 1,
      doc: { max_tokens: 256 },
    });

    const asMember = await app.request(`/v1/orgs/${org.id}/policy`, { headers: cookieHeaders(memberCookie) }, env);
    expect(asMember.status).toBe(200);
    expect((await json<{ policy: { version: number } }>(asMember)).policy.version).toBe(1);

    const asAuditor = await app.request(
      `/v1/orgs/${org.id}/policy`,
      { method: "PUT", headers: cookieHeaders(auditorCookie), body: JSON.stringify({ max_tokens: 1 }) },
      env,
    );
    expect(asAuditor.status).toBe(403);

    const bad = await app.request(
      `/v1/orgs/${org.id}/policy`,
      { method: "PUT", headers: cookieHeaders(ownerCookie), body: JSON.stringify({ max_tokens: 0 }) },
      env,
    );
    expect(bad.status).toBe(400);
    expect(await json<{ error: string }>(bad)).toMatchObject({ error: "invalid_policy" });
  });
});

describe("org residency — allowed_countries", () => {
  it("owner/admin set, normalise, and clear the list; member/auditor get 403", async () => {
    const { app, env, store } = makeApp();
    const { cookie: ownerCookie } = await signup(app, env, "res-owner@example.com");
    const { cookie: adminCookie, body: admin } = await signup(app, env, "res-admin@example.com");
    const { cookie: memberCookie, body: member } = await signup(app, env, "res-member@example.com");
    const { cookie: auditorCookie, body: auditor } = await signup(app, env, "res-auditor@example.com");
    const { org } = await json<{ org: { id: string; allowed_countries: string[] } }>(await createOrg(app, env, ownerCookie, { name: "Residency" }));
    expect(org.allowed_countries).toEqual([]);
    await seedMember(store, org.id, admin.account.id, "admin");
    await seedMember(store, org.id, member.account.id, "member");
    await seedMember(store, org.id, auditor.account.id, "auditor");

    const asOwner = await app.request(`/v1/orgs/${org.id}`, { method: "PATCH", headers: cookieHeaders(ownerCookie), body: JSON.stringify({ allowed_countries: ["de", " FR ", "DE"] }) }, env);
    expect(asOwner.status).toBe(200);
    expect((await json<{ org: { allowed_countries: string[] } }>(asOwner)).org.allowed_countries).toEqual(["DE", "FR"]);
    expect((await store.getOrg(org.id))?.allowed_countries_json).toBe(JSON.stringify(["DE", "FR"]));

    const asAdmin = await app.request(`/v1/orgs/${org.id}`, { method: "PATCH", headers: cookieHeaders(adminCookie), body: JSON.stringify({ allowed_countries: "IE, NL" }) }, env);
    expect(asAdmin.status).toBe(200);
    expect((await json<{ org: { allowed_countries: string[] } }>(asAdmin)).org.allowed_countries).toEqual(["IE", "NL"]);

    const detail = await json<{ org: { allowed_countries: string[] } }>(await app.request(`/v1/orgs/${org.id}`, { headers: cookieHeaders(memberCookie) }, env));
    expect(detail.org.allowed_countries).toEqual(["IE", "NL"]);
    await app.request(`/v1/orgs/${org.id}`, { method: "PATCH", headers: cookieHeaders(ownerCookie), body: JSON.stringify({ name: "Still pinned" }) }, env);
    expect((await store.getOrg(org.id))?.allowed_countries_json).toBe(JSON.stringify(["IE", "NL"]));

    for (const cookie of [memberCookie, auditorCookie]) {
      const res = await app.request(`/v1/orgs/${org.id}`, { method: "PATCH", headers: cookieHeaders(cookie), body: JSON.stringify({ allowed_countries: ["US"] }) }, env);
      expect(res.status).toBe(403);
    }
    expect((await store.getOrg(org.id))?.allowed_countries_json).toBe(JSON.stringify(["IE", "NL"]));

    for (const cleared of [[], "", null]) {
      await app.request(`/v1/orgs/${org.id}`, { method: "PATCH", headers: cookieHeaders(ownerCookie), body: JSON.stringify({ allowed_countries: ["GB"] }) }, env);
      const res = await app.request(`/v1/orgs/${org.id}`, { method: "PATCH", headers: cookieHeaders(ownerCookie), body: JSON.stringify({ allowed_countries: cleared }) }, env);
      expect(res.status).toBe(200);
      expect((await json<{ org: { allowed_countries: string[] } }>(res)).org.allowed_countries).toEqual([]);
      expect((await store.getOrg(org.id))?.allowed_countries_json).toBeNull();
    }
  });

  it("rejects anything that is not an assigned ISO 3166-1 alpha-2 code", async () => {
    const { app, env, store } = makeApp();
    const { cookie } = await signup(app, env, "iso-owner@example.com");
    const { org } = await json<{ org: { id: string } }>(await createOrg(app, env, cookie, { name: "ISO", allowed_countries: ["DE"] }));
    expect((await store.getOrg(org.id))?.allowed_countries_json).toBe(JSON.stringify(["DE"]));

    for (const bad of [["DEU"], ["XX"], ["D"], ["EU"], [42], "Germany", { DE: true }]) {
      const res = await app.request(`/v1/orgs/${org.id}`, { method: "PATCH", headers: cookieHeaders(cookie), body: JSON.stringify({ allowed_countries: bad }) }, env);
      expect(res.status).toBe(400);
      expect(await json<{ error: string }>(res)).toMatchObject({ error: "invalid_countries" });
    }
    const trailing = await app.request(`/v1/orgs/${org.id}`, { method: "PATCH", headers: cookieHeaders(cookie), body: JSON.stringify({ allowed_countries: "DE, FR," }) }, env);
    expect(trailing.status).toBe(200);
    expect((await store.getOrg(org.id))?.allowed_countries_json).toBe(JSON.stringify(["DE", "FR"]));

    const badCreate = await createOrg(app, env, cookie, { name: "Bad", allowed_countries: ["ZZ"] });
    expect(badCreate.status).toBe(400);
    expect(await json<{ error: string }>(badCreate)).toMatchObject({ error: "invalid_countries" });
  });
});

describe("org private models — /v1/orgs/:id/models", () => {
  const gguf = {
    url: "https://s3.example.test/acme/acme-secure-8b.gguf?X-Amz-Signature=cafe",
    sha256: "ab".repeat(32),
    size: 4_200_000_000,
    source: "s3",
  };

  it("owner creates (201) then updates (200); GET lists hash/size but never the URL", async () => {
    const { app, env, store } = makeApp();
    const { cookie: ownerCookie } = await signup(app, env, "pm-owner@example.com");
    const { cookie: memberCookie, body: member } = await signup(app, env, "pm-member@example.com");
    const { org } = await json<{ org: { id: string } }>(await createOrg(app, env, ownerCookie, { name: "Models" }));
    await seedMember(store, org.id, member.account.id, "member");

    const created = await app.request(
      `/v1/orgs/${org.id}/models/acme-secure-8b`,
      { method: "PUT", headers: cookieHeaders(ownerCookie), body: JSON.stringify({ context_length: 8192, artifacts: { gguf: { ...gguf, sha256: gguf.sha256.toUpperCase() } } }) },
      env,
    );
    expect(created.status).toBe(201);
    const createdBody = await json<{ model: { model_id: string; context_length: number; visibility: string; artifacts: { gguf?: { sha256: string; size: number; source: string; url?: string } } } }>(created);
    expect(createdBody.model).toMatchObject({ model_id: "acme-secure-8b", context_length: 8192, visibility: "private" });
    expect(createdBody.model.artifacts.gguf).toEqual({ sha256: gguf.sha256, size: gguf.size, source: "s3" });
    expect(JSON.stringify(createdBody)).not.toContain("X-Amz-Signature");
    const row = await store.getOrgModel(org.id, "acme-secure-8b");
    expect(row).toMatchObject({ context_length: 8192, visibility: "private" });
    expect(JSON.parse(row!.artifacts_json)).toEqual({ gguf: gguf });

    const updated = await app.request(
      `/v1/orgs/${org.id}/models/acme-secure-8b`,
      { method: "PUT", headers: cookieHeaders(ownerCookie), body: JSON.stringify({ context_length: "16384", visibility: "public" }) },
      env,
    );
    expect(updated.status).toBe(200);
    expect((await json<{ model: { context_length: number; visibility: string } }>(updated)).model).toMatchObject({ context_length: 16384, visibility: "public" });
    expect(JSON.parse((await store.getOrgModel(org.id, "acme-secure-8b"))!.artifacts_json)).toEqual({ gguf: gguf });

    const cleared = await app.request(
      `/v1/orgs/${org.id}/models/acme-secure-8b`,
      { method: "PUT", headers: cookieHeaders(ownerCookie), body: JSON.stringify({ artifacts: {} }) },
      env,
    );
    expect(cleared.status).toBe(200);
    expect((await store.getOrgModel(org.id, "acme-secure-8b"))!.artifacts_json).toBe("{}");

    const modelAudit = await store.listAuditLog({ action: "org.model.update" });
    expect(modelAudit).toHaveLength(3);
    expect(modelAudit.every((e) => e.org_id === org.id && e.target_type === "model" && e.target_id === "acme-secure-8b")).toBe(true);
    expect(JSON.stringify(modelAudit)).not.toContain("X-Amz-Signature");

    const listed = await app.request(`/v1/orgs/${org.id}/models`, { headers: cookieHeaders(memberCookie) }, env);
    expect(listed.status).toBe(200);
    const { models } = await json<{ models: Array<{ model_id: string; context_length: number; artifacts: Record<string, unknown> }> }>(listed);
    expect(models).toEqual([{ org_id: org.id, model_id: "acme-secure-8b", context_length: 16384, visibility: "public", artifacts: {} }]);
  });

  it("gates writes to owner/admin, 404s non-members, and validates the body", async () => {
    const { app, env, store } = makeApp();
    const { cookie: ownerCookie } = await signup(app, env, "gate-owner@example.com");
    const { cookie: adminCookie, body: admin } = await signup(app, env, "gate-admin@example.com");
    const { cookie: memberCookie, body: member } = await signup(app, env, "gate-member@example.com");
    const { cookie: auditorCookie, body: auditor } = await signup(app, env, "gate-auditor@example.com");
    const { cookie: strangerCookie } = await signup(app, env, "gate-stranger@example.com");
    const { org } = await json<{ org: { id: string } }>(await createOrg(app, env, ownerCookie, { name: "Gated" }));
    await seedMember(store, org.id, admin.account.id, "admin");
    await seedMember(store, org.id, member.account.id, "member");
    await seedMember(store, org.id, auditor.account.id, "auditor");

    const put = (cookie: string, modelId: string, body: unknown) =>
      app.request(`/v1/orgs/${org.id}/models/${modelId}`, { method: "PUT", headers: cookieHeaders(cookie), body: JSON.stringify(body) }, env);

    expect((await put(adminCookie, "admin-model", { context_length: 4096 })).status).toBe(201);
    for (const cookie of [memberCookie, auditorCookie]) {
      expect((await put(cookie, "member-model", { context_length: 4096 })).status).toBe(403);
    }
    expect(await store.getOrgModel(org.id, "member-model")).toBeNull();
    expect((await put(strangerCookie, "stranger-model", { context_length: 4096 })).status).toBe(404);
    expect((await app.request(`/v1/orgs/${org.id}/models`, { headers: cookieHeaders(strangerCookie) }, env)).status).toBe(404);
    expect((await app.request(`/v1/orgs/${org.id}/models`, {}, env)).status).toBe(401);
    expect((await store.listAuditLog({ action: "org.model.update" })).map((e) => e.target_id)).toEqual(["admin-model"]);

    const expectError = async (res: Response, error: string) => {
      expect(res.status).toBe(400);
      expect(await json<{ error: string }>(res)).toMatchObject({ error });
    };
    await expectError(await put(ownerCookie, "has%20space", { context_length: 4096 }), "invalid_model_id");
    await expectError(await put(ownerCookie, "acme%2Fsecure", { context_length: 4096 }), "invalid_model_id");
    await expectError(await put(ownerCookie, "ok-id", {}), "invalid_context_length");
    await expectError(await put(ownerCookie, "ok-id", { context_length: 0 }), "invalid_context_length");
    await expectError(await put(ownerCookie, "ok-id", { context_length: 2.5 }), "invalid_context_length");
    await expectError(await put(ownerCookie, "ok-id", { context_length: 4096, visibility: "hidden" }), "invalid_visibility");
    const badArtifacts: unknown[] = [
      [],
      { ggfu: { ...gguf } },
      { gguf: { ...gguf, url: "http://plain.example.test/m.gguf" } },
      { gguf: { ...gguf, url: "s3://bucket/m.gguf" } },
      { gguf: { ...gguf, sha256: "dead" } },
      { gguf: { ...gguf, size: 0 } },
      { gguf: { ...gguf, size: "big" } },
      { gguf: { ...gguf, source: "ftp" } },
      { mlx: "https://s3.example.test/m.tar" },
    ];
    for (const artifacts of badArtifacts) {
      await expectError(await put(ownerCookie, "ok-id", { context_length: 4096, artifacts }), "invalid_artifacts");
    }
    expect(await store.getOrgModel(org.id, "ok-id")).toBeNull();

    const ok = await put(ownerCookie, "ok-id", { context_length: 4096, artifacts: { mlx: { url: gguf.url, sha256: gguf.sha256, size: "1024" } } });
    expect(ok.status).toBe(201);
    expect((await json<{ model: { artifacts: { mlx: { size: number; source: null } } } }>(ok)).model.artifacts.mlx).toEqual({ sha256: gguf.sha256, size: 1024, source: null });
  });

  it("DELETE removes one row for owner/admin, 404s unknown ids and non-members, and is audited once", async () => {
    const { app, env, store } = makeApp();
    const { cookie: ownerCookie } = await signup(app, env, "del-owner@example.com");
    const { cookie: adminCookie, body: admin } = await signup(app, env, "del-admin@example.com");
    const { cookie: memberCookie, body: member } = await signup(app, env, "del-member@example.com");
    const { cookie: auditorCookie, body: auditor } = await signup(app, env, "del-auditor@example.com");
    const { cookie: strangerCookie } = await signup(app, env, "del-stranger@example.com");
    const { org } = await json<{ org: { id: string } }>(await createOrg(app, env, ownerCookie, { name: "Deletable" }));
    await seedMember(store, org.id, admin.account.id, "admin");
    await seedMember(store, org.id, member.account.id, "member");
    await seedMember(store, org.id, auditor.account.id, "auditor");

    const put = (modelId: string) =>
      app.request(`/v1/orgs/${org.id}/models/${modelId}`, { method: "PUT", headers: cookieHeaders(ownerCookie), body: JSON.stringify({ context_length: 4096, artifacts: { gguf } }) }, env);
    const del = (cookie: string | null, modelId: string) =>
      app.request(`/v1/orgs/${org.id}/models/${modelId}`, { method: "DELETE", headers: cookie ? cookieHeaders(cookie) : {} }, env);
    expect((await put("acme-secure-8b")).status).toBe(201);
    expect((await put("acme-keep-8b")).status).toBe(201);

    for (const cookie of [memberCookie, auditorCookie]) {
      expect((await del(cookie, "acme-secure-8b")).status).toBe(403);
    }
    expect((await del(strangerCookie, "acme-secure-8b")).status).toBe(404);
    expect((await del(null, "acme-secure-8b")).status).toBe(401);
    expect((await store.listOrgModels(org.id)).map((m) => m.model_id)).toEqual(["acme-keep-8b", "acme-secure-8b"]);
    expect((await del(ownerCookie, "never-written")).status).toBe(404);

    const removed = await del(adminCookie, "acme-secure-8b");
    expect(removed.status).toBe(200);
    expect(await json<{ ok: boolean; removed: boolean }>(removed)).toEqual({ ok: true, removed: true });
    expect(await store.getOrgModel(org.id, "acme-secure-8b")).toBeNull();
    expect((await store.listOrgModels(org.id)).map((m) => m.model_id)).toEqual(["acme-keep-8b"]);
    const listed = await json<{ models: Array<{ model_id: string }> }>(
      await app.request(`/v1/orgs/${org.id}/models`, { headers: cookieHeaders(memberCookie) }, env),
    );
    expect(listed.models.map((m) => m.model_id)).toEqual(["acme-keep-8b"]);

    const again = await del(ownerCookie, "acme-secure-8b");
    expect(again.status).toBe(404);
    expect(await json<{ error: string }>(again)).toMatchObject({ error: "not_found" });
    expect(await store.getOrgModel(org.id, "acme-keep-8b")).not.toBeNull();

    const deleteAudit = await store.listAuditLog({ action: "org.model.delete" });
    expect(deleteAudit).toHaveLength(1);
    expect(deleteAudit[0]).toMatchObject({ org_id: org.id, target_type: "model", target_id: "acme-secure-8b" });
    expect(JSON.stringify(deleteAudit)).not.toContain("X-Amz-Signature");
    expect((await store.listAuditLog({ action: "org.model.update" })).map((e) => e.target_id)).toEqual(["acme-secure-8b", "acme-keep-8b"]);
  });
});

async function login(app: App, env: Env, email: string, password = "password1234") {
  const res = await app.request(
    "/v1/auth/login",
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password }) },
    env,
  );
  const cookies =
    typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [res.headers.get("set-cookie") ?? ""];
  let cookie = "";
  for (const c of cookies) {
    const m = c.match(/neuronpool_session=([^;]+)/);
    if (m?.[1]) cookie = m[1];
  }
  return { cookie };
}

describe("private model overlays cannot shadow the public catalog", () => {
  it("PUT with a public catalog id is refused with 409 model_id_conflict", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "pm-conflict@example.com");
    const { org } = await json<{ org: { id: string } }>(await createOrg(app, env, cookie, { name: "Conflict" }));
    const res = await app.request(
      `/v1/orgs/${org.id}/models/neuronpool-tiny-chat`,
      { method: "PUT", headers: cookieHeaders(cookie), body: JSON.stringify({ context_length: 8192 }) },
      env,
    );
    expect(res.status).toBe(409);
    expect((await json<{ error: string }>(res)).error).toBe("model_id_conflict");
    const list = await app.request(`/v1/orgs/${org.id}/models`, { headers: cookieHeaders(cookie) }, env);
    expect((await json<{ models: unknown[] }>(list)).models).toEqual([]);
  });
});

describe("member removal revokes org host access", () => {
  async function orgHostToken(app: App, env: Env, cookie: string, orgId?: string) {
    const res = await app.request(
      "/v1/host-tokens",
      { method: "POST", headers: cookieHeaders(cookie), body: orgId ? JSON.stringify({ org_id: orgId }) : undefined },
      env,
    );
    expect(res.status).toBe(200);
    return (await json<{ token: string }>(res)).token;
  }

  async function registerWith(app: App, env: Env, token: string, hostname: string) {
    const res = await app.request(
      "/v1/host/register",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ os: "linux", hostname, runner: "llamacpp", models: ["llamacpp"] }),
      },
      env,
    );
    return res;
  }

  it("DELETE member and leaving both revoke org tokens and clear host tags for that org only", async () => {
    const { app, env, store } = makeApp();
    const owner = await signup(app, env, "owner@example.com");
    const member = await signup(app, env, "member@example.com");
    const { org } = await json<{ org: { id: string } }>(await createOrg(app, env, owner.cookie, { name: "Acme", plan: "enterprise" }));
    const { org: other } = await json<{ org: { id: string } }>(await createOrg(app, env, owner.cookie, { name: "Other", plan: "enterprise" }));
    await seedMember(store, org.id, member.body.account.id, "member");
    await seedMember(store, other.id, member.body.account.id, "member");

    const acmeToken = await orgHostToken(app, env, member.cookie, org.id);
    const otherToken = await orgHostToken(app, env, member.cookie, other.id);
    const personalToken = await orgHostToken(app, env, member.cookie);
    const ownerToken = await orgHostToken(app, env, owner.cookie, org.id);
    const acmeHost = (await json<{ host: { id: string } }>(await registerWith(app, env, acmeToken, "acme-box"))).host.id;
    const otherHost = (await json<{ host: { id: string } }>(await registerWith(app, env, otherToken, "other-box"))).host.id;
    const ownerHost = (await json<{ host: { id: string } }>(await registerWith(app, env, ownerToken, "owner-box"))).host.id;
    expect((await store.getHost(acmeHost))?.org_id).toBe(org.id);

    const removed = await app.request(`/v1/orgs/${org.id}/members/${member.body.account.id}`, { method: "DELETE", headers: cookieHeaders(owner.cookie) }, env);
    expect(removed.status).toBe(200);
    expect((await store.getHost(acmeHost))?.org_id ?? null).toBeNull();
    expect((await registerWith(app, env, acmeToken, "acme-box-2")).status).toBe(401);
    expect((await store.getHost(otherHost))?.org_id).toBe(other.id);
    expect((await registerWith(app, env, otherToken, "other-box")).status).toBe(200);
    expect((await registerWith(app, env, personalToken, "own-box")).status).toBe(200);
    expect((await store.getHost(ownerHost))?.org_id).toBe(org.id);
    expect((await registerWith(app, env, ownerToken, "owner-box")).status).toBe(200);
    const tokens = await store.listHostTokens(member.body.account.id);
    expect(tokens.filter((t) => t.revoked_at !== null).map((t) => t.org_id)).toEqual([org.id]);

    const left = await app.request(`/v1/orgs/${other.id}/members/${member.body.account.id}`, { method: "DELETE", headers: cookieHeaders(member.cookie) }, env);
    expect(await json<{ ok: boolean; left: boolean }>(left)).toEqual({ ok: true, left: true });
    expect((await store.getHost(otherHost))?.org_id ?? null).toBeNull();
    expect((await registerWith(app, env, otherToken, "other-box-2")).status).toBe(401);
    expect((await registerWith(app, env, personalToken, "own-box")).status).toBe(200);
  });
});

describe("demotion to auditor revokes org host access", () => {
  it("clears the member's org-scoped host tokens and host tags, like removal does", async () => {
    const { app, env, store } = makeApp();
    const { cookie: ownerCookie } = await signup(app, env, "demote-owner@example.com");
    const { cookie: memberCookie, body: member } = await signup(app, env, "demote-member@example.com");
    const { org } = await json<{ org: { id: string } }>(await createOrg(app, env, ownerCookie, { name: "Demote" }));
    await seedMember(store, org.id, member.account.id, "member");
    const tokenRes = await app.request(
      "/v1/host-tokens",
      { method: "POST", headers: cookieHeaders(memberCookie), body: JSON.stringify({ org_id: org.id }) },
      env,
    );
    expect(tokenRes.status).toBe(200);
    const demote = await app.request(
      `/v1/orgs/${org.id}/members/${member.account.id}`,
      { method: "PATCH", headers: cookieHeaders(ownerCookie), body: JSON.stringify({ role: "auditor" }) },
      env,
    );
    expect(demote.status).toBeLessThan(300);
    const tokens = await store.listHostTokens(member.account.id);
    expect(tokens.filter((t) => t.org_id === org.id).every((t) => t.revoked_at != null)).toBe(true);
  });
});
