import { describe, expect, it } from "vitest";
import { json, makeApp, signup, verifySsoDomain } from "../test-helpers";

function cookieHeaders(cookie: string) {
  return { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" };
}

function scimHeaders(token: string) {
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
}

describe("SCIM 2.0", () => {
  async function seedOrgWithToken() {
    const { app, env, store } = makeApp();
    const { cookie } = await signup(app, env, "owner@example.com");
    const { org } = await json<{ org: { id: string; slug: string } }>(
      await app.request(
        "/v1/orgs",
        { method: "POST", headers: cookieHeaders(cookie), body: JSON.stringify({ name: "Acme" }) },
        env,
      ),
    );
    const minted = await json<{ token: string; prefix: string; created_at: number }>(
      await app.request(`/v1/orgs/${org.id}/scim/token`, { method: "POST", headers: cookieHeaders(cookie) }, env),
    );
    expect(minted.token.startsWith("np_scim_")).toBe(true);
    await verifySsoDomain(store, org.id, "acme.test");
    return { app, env, store, cookie, org, token: minted.token, minted };
  }

  it("lists created_at on GET /v1/orgs/:id/scim", async () => {
    const now = 1_700_000_000_000;
    const { app, env } = makeApp({ now: () => now });
    const { cookie } = await signup(app, env, "owner@example.com");
    const { org } = await json<{ org: { id: string } }>(
      await app.request(
        "/v1/orgs",
        { method: "POST", headers: cookieHeaders(cookie), body: JSON.stringify({ name: "Acme" }) },
        env,
      ),
    );
    const empty = await json<{ configured: boolean; prefix: string | null; created_at: number | null }>(
      await app.request(`/v1/orgs/${org.id}/scim`, { headers: cookieHeaders(cookie) }, env),
    );
    expect(empty).toEqual({ configured: false, prefix: null, created_at: null });

    const minted = await json<{ token: string; prefix: string; created_at: number }>(
      await app.request(`/v1/orgs/${org.id}/scim/token`, { method: "POST", headers: cookieHeaders(cookie) }, env),
    );
    expect(minted.created_at).toBe(now);

    const listed = await json<{ configured: boolean; prefix: string | null; created_at: number | null }>(
      await app.request(`/v1/orgs/${org.id}/scim`, { headers: cookieHeaders(cookie) }, env),
    );
    expect(listed).toEqual({ configured: true, prefix: minted.prefix, created_at: now });
    expect(JSON.stringify(listed)).not.toContain(minted.token);
    expect(JSON.stringify(listed)).not.toContain("token_hash");
  });

  it("creates, filters, patches, and deactivates a user (Okta-shaped)", async () => {
    const { app, env, store, org, token } = await seedOrgWithToken();
    await signup(app, env, "alice@acme.test");

    const created = await app.request(
      "/scim/v2/Users",
      {
        method: "POST",
        headers: scimHeaders(token),
        body: JSON.stringify({
          schemas: ["urn:ietf:params:scim:schemas:core:2.0:User"],
          userName: "alice@acme.test",
          active: true,
          emails: [{ value: "alice@acme.test", primary: true }],
          externalId: "okta-alice",
        }),
      },
      env,
    );
    expect(created.status).toBe(201);
    const user = await json<{ id: string; userName: string; active: boolean }>(created);
    expect(user).toMatchObject({ userName: "alice@acme.test", active: true });
    expect(created.headers.get("location")).toBe(`/scim/v2/Users/${user.id}`);

    const createdAudit = await store.listAuditLog({ action: "org.scim.user.create" });
    expect(createdAudit).toHaveLength(1);
    expect(createdAudit[0]).toMatchObject({
      org_id: org.id,
      actor_type: "scim",
      actor_id: token.slice(0, 16),
      target_type: "scim_user",
      target_id: user.id,
    });
    expect(JSON.stringify(createdAudit)).not.toContain(token);

    const filtered = await json<{ totalResults: number; Resources: Array<{ userName: string }> }>(
      await app.request(`/scim/v2/Users?filter=${encodeURIComponent('userName eq "alice@acme.test"')}`, { headers: scimHeaders(token) }, env),
    );
    expect(filtered.totalResults).toBe(1);
    expect(filtered.Resources[0]?.userName).toBe("alice@acme.test");

    const miss = await json<{ totalResults: number }>(
      await app.request(`/scim/v2/Users?filter=${encodeURIComponent('userName eq "missing@acme.test"')}`, { headers: scimHeaders(token) }, env),
    );
    expect(miss.totalResults).toBe(0);
    expect(await store.listAuditLog({ action: "org.scim.user.create" })).toHaveLength(1);

    const account = await store.getAccountByEmail("alice@acme.test");
    expect(account).toBeTruthy();
    const session = await store.createSession(account!.id, 1, 60_000);
    await store.createApiKey({
      id: "k1",
      account_id: account!.id,
      name: "cli",
      prefix: "sk-neuronpool-01",
      key_hash: "kh1",
      created_at: 1,
    });

    const patch = await app.request(
      `/scim/v2/Users/${user.id}`,
      {
        method: "PATCH",
        headers: scimHeaders(token),
        body: JSON.stringify({
          schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"],
          Operations: [{ op: "Replace", path: "active", value: false }],
        }),
      },
      env,
    );
    expect(patch.status).toBe(200);
    expect(await json<{ active: boolean }>(patch)).toMatchObject({ active: false });
    const patchAudit = await store.listAuditLog({ action: "org.scim.user.patch" });
    expect(patchAudit).toHaveLength(1);
    expect(patchAudit[0]).toMatchObject({
      org_id: org.id,
      actor_type: "scim",
      actor_id: token.slice(0, 16),
      target_id: user.id,
    });
    expect(JSON.stringify(patchAudit)).not.toContain(token);
    expect(await store.getSession(session.id)).toBeNull();
    expect((await store.listApiKeys(account!.id))[0]?.revoked_at).toBeTruthy();

    const login = await app.request(
      "/v1/auth/login",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "alice@acme.test", password: "password1234" }),
      },
      env,
    );
    expect(login.status).toBe(403);
    expect(await json<{ error: string }>(login)).toMatchObject({ error: "sso_required" });
  });

  it("maps group membership to org roles and rejects a bad bearer token", async () => {
    const { app, env, store, org, token } = await seedOrgWithToken();
    const created = await json<{ id: string }>(
      await app.request(
        "/scim/v2/Users",
        {
          method: "POST",
          headers: scimHeaders(token),
          body: JSON.stringify({ userName: "bob@acme.test", active: true }),
        },
        env,
      ),
    );
    const group = await json<{ id: string; displayName: string }>(
      await app.request(
        "/scim/v2/Groups",
        {
          method: "POST",
          headers: scimHeaders(token),
          body: JSON.stringify({
            schemas: ["urn:ietf:params:scim:schemas:core:2.0:Group"],
            displayName: "Admins",
            members: [{ value: created.id }],
          }),
        },
        env,
      ),
    );
    expect(group.displayName).toBe("Admins");
    const groupAudit = await store.listAuditLog({ action: "org.scim.group.create" });
    expect(groupAudit).toHaveLength(1);
    expect(groupAudit[0]).toMatchObject({
      org_id: org.id,
      actor_type: "scim",
      actor_id: token.slice(0, 16),
      target_type: "scim_group",
      target_id: group.id,
    });
    expect(JSON.stringify(groupAudit)).not.toContain(token);
    const account = await store.getAccountByEmail("bob@acme.test");
    expect(await store.getOrgMembership(org.id, account!.id)).toMatchObject({ role: "admin" });

    const patched = await app.request(
      `/scim/v2/Groups/${group.id}`,
      {
        method: "PATCH",
        headers: scimHeaders(token),
        body: JSON.stringify({
          Operations: [{ op: "remove", path: `members[value eq "${created.id}"]` }],
        }),
      },
      env,
    );
    expect(patched.status).toBe(200);
    expect(await store.getOrgMembership(org.id, account!.id)).toMatchObject({ role: "member" });
    const groupPatchAudit = await store.listAuditLog({ action: "org.scim.group.patch" });
    expect(groupPatchAudit).toHaveLength(1);
    expect(groupPatchAudit[0]).toMatchObject({
      org_id: org.id,
      actor_type: "scim",
      actor_id: token.slice(0, 16),
      target_id: group.id,
    });

    const beforeCreates = (await store.listAuditLog({ action: "org.scim.user.create" })).length;
    const unauth = await app.request("/scim/v2/Users", { headers: { Authorization: "Bearer nope" } }, env);
    expect(unauth.status).toBe(401);
    const unauthPost = await app.request(
      "/scim/v2/Users",
      { method: "POST", headers: { Authorization: "Bearer nope", "Content-Type": "application/json" }, body: "{}" },
      env,
    );
    expect(unauthPost.status).toBe(401);
    expect(await store.listAuditLog({ action: "org.scim.user.create" })).toHaveLength(beforeCreates);
  });

  it("revokes org host tokens and clears host tags when a group change demotes a user to auditor", async () => {
    const { app, env, store, org, token } = await seedOrgWithToken();
    await signup(app, env, "carol@acme.test");
    const created = await json<{ id: string }>(
      await app.request(
        "/scim/v2/Users",
        { method: "POST", headers: scimHeaders(token), body: JSON.stringify({ userName: "carol@acme.test", active: true }) },
        env,
      ),
    );
    const carol = await store.getAccountByEmail("carol@acme.test");
    expect(await store.getOrgMembership(org.id, carol!.id)).toMatchObject({ role: "member" });
    const carolCookie = (await store.createSession(carol!.id, Date.now(), 3_600_000)).id;

    const minted = await json<{ token: string }>(
      await app.request("/v1/host-tokens", { method: "POST", headers: cookieHeaders(carolCookie), body: JSON.stringify({ org_id: org.id }) }, env),
    );
    const register = (hostname: string) =>
      app.request(
        "/v1/host/register",
        {
          method: "POST",
          headers: { Authorization: `Bearer ${minted.token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ os: "linux", hostname, runner: "llamacpp", models: ["llamacpp"] }),
        },
        env,
      );
    const registered = await register("carol-box");
    expect(registered.status).toBe(200);
    const hostId = (await json<{ host: { id: string } }>(registered)).host.id;
    expect((await store.getHost(hostId))?.org_id).toBe(org.id);

    const group = await json<{ id: string }>(
      await app.request(
        "/scim/v2/Groups",
        { method: "POST", headers: scimHeaders(token), body: JSON.stringify({ schemas: ["urn:ietf:params:scim:schemas:core:2.0:Group"], displayName: "Auditors" }) },
        env,
      ),
    );
    const patched = await app.request(
      `/scim/v2/Groups/${group.id}`,
      { method: "PATCH", headers: scimHeaders(token), body: JSON.stringify({ Operations: [{ op: "add", path: "members", value: [{ value: created.id }] }] }) },
      env,
    );
    expect(patched.status).toBe(200);
    expect(await store.getOrgMembership(org.id, carol!.id)).toMatchObject({ role: "auditor" });

    const tokens = (await store.listHostTokens(carol!.id)).filter((t) => t.org_id === org.id);
    expect(tokens.length).toBeGreaterThan(0);
    expect(tokens.every((t) => t.revoked_at != null)).toBe(true);
    expect((await store.getHost(hostId))?.org_id ?? null).toBeNull();
    expect((await register("carol-box-2")).status).toBe(401);
  });

  it("refuses to provision or deactivate an address outside the verified domain", async () => {
    const { app, env, store, token } = await seedOrgWithToken();
    await signup(app, env, "victim@example.net");
    const victim = await store.getAccountByEmail("victim@example.net");
    const apiKey = await json<{ key: string }>(
      await app.request(
        "/v1/api-keys",
        {
          method: "POST",
          headers: cookieHeaders((await signup(app, env, "victim2@example.net")).cookie),
          body: JSON.stringify({ name: "k" }),
        },
        env,
      ),
    );
    expect(apiKey.key).toBeTruthy();
    const res = await app.request(
      "/scim/v2/Users",
      { method: "POST", headers: scimHeaders(token), body: JSON.stringify({ userName: "victim@example.net", active: false }) },
      env,
    );
    expect(res.status).toBe(403);
    expect(await store.listScimUsersByAccount(victim!.id)).toHaveLength(0);
    const login = await app.request(
      "/v1/auth/login",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "victim@example.net", password: "password1234" }),
      },
      env,
    );
    expect(login.status).toBe(200);
  });

  it("blocks password login when the org enforces SSO", async () => {
    const { app, env, store, cookie, org } = await seedOrgWithToken();
    await app.request(
      `/v1/orgs/${org.id}/sso`,
      {
        method: "PUT",
        headers: cookieHeaders(cookie),
        body: JSON.stringify({
          type: "oidc",
          issuer: "https://idp.example.test",
          client_id: "client-1",
        }),
      },
      env,
    );
    await verifySsoDomain(store, org.id, "example.com");
    const member = await store.createAccount("member@example.com", (await store.getAccountByEmail("owner@example.com"))!.password_hash, 1);
    await store.addOrgMember({ org_id: org.id, account_id: member.id, role: "member", created_at: 1 });
    await store.upsertOrgSsoConfig({ ...(await store.getOrgSsoConfig(org.id))!, enforced: 1 });
    const login = await app.request(
      "/v1/auth/login",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "member@example.com", password: "password1234" }),
      },
      env,
    );
    expect(login.status).toBe(403);
    expect(await json<{ error: string }>(login)).toMatchObject({ error: "sso_required" });
  });
});
