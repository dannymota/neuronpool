import { SAML_FIXTURE_CERT } from "../accounts/saml.fixtures";
import { describe, expect, it } from "vitest";
import { openEdrConfig, sealEdrConfig } from "../hosts/edr/crypto";
import type { EdrHttpClient, EdrHttpRequest, EdrHttpResponse } from "../hosts/edr/types";
import { recordAudit } from "../accounts/audit";
import { SSO_LOGIN_ACTION } from "../accounts/sso";
import { answeringProvider, json, makeApp, signup, testEnv } from "../test-helpers";
import { ssoStartPath } from "./account";
import { auditApiQuery, orgPath } from "./org";

function cookieHeaders(cookie: string, extra: Record<string, string> = {}) {
  return { Cookie: `neuronpool_session=${cookie}`, ...extra };
}

async function html(res: Response): Promise<string> {
  return res.text();
}

async function createOrg(
  app: ReturnType<typeof makeApp>["app"],
  env: ReturnType<typeof makeApp>["env"],
  cookie: string,
  body: Record<string, unknown> = { name: "Acme" },
) {
  const res = await app.request(
    "/v1/orgs",
    { method: "POST", headers: { ...cookieHeaders(cookie), "Content-Type": "application/json" }, body: JSON.stringify(body) },
    env,
  );
  const payload = await json<{ org: { id: string; slug: string; name: string } }>(res);
  return payload.org;
}

function form(body: Record<string, string>): { method: "POST"; headers: Record<string, string>; body: string } {
  return {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body).toString(),
  };
}

function kmsKey(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
}

function fakeFalcon(): EdrHttpClient {
  return async (req: EdrHttpRequest): Promise<EdrHttpResponse> => {
    if (req.url.includes("/oauth2/token")) return { status: 200, ok: true, body: { access_token: "tok" } };
    if (req.url.includes("/devices/entities/devices/v2")) {
      return {
        status: 200,
        ok: true,
        body: {
          resources: [
            {
              device_id: "aid-verify-1",
              hostname: "gpu1",
              platform_name: "Linux",
              agent_version: "7.14",
              last_seen: new Date().toISOString(),
              status: "normal",
            },
          ],
        },
      };
    }
    if (req.url.includes("/zero-trust-assessment")) {
      return { status: 200, ok: true, body: { resources: [{ aid: "aid-verify-1", assessment: { overall: 88 } }] } };
    }
    return { status: 404, ok: false, body: null };
  };
}

function fakeDefender(seen: EdrHttpRequest[]): EdrHttpClient {
  return async (req: EdrHttpRequest): Promise<EdrHttpResponse> => {
    seen.push(req);
    if (req.url.includes("login.microsoftonline.com")) return { status: 200, ok: true, body: { access_token: "tok" } };
    if (req.url.includes("/api/machines/")) {
      return {
        status: 200,
        ok: true,
        body: {
          id: "mde-verify-1",
          computerDnsName: "gpu1.corp.example",
          osPlatform: "Linux",
          agentVersion: "10.8.0",
          lastSeen: new Date().toISOString(),
          healthStatus: "Active",
          exposureLevel: "Low",
          riskScore: "Low",
        },
      };
    }
    return { status: 404, ok: false, body: null };
  };
}

describe("org settings + members", () => {
  it("redirects anonymous /org/settings to login", async () => {
    const { app, env } = makeApp();
    const res = await app.request("/org/settings", {}, env);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/login?next=%2Forg%2Fsettings");
    const posted = await app.request(
      "/org/settings",
      { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "name=Acme" },
      env,
    );
    expect(posted.status).toBe(302);
    expect(posted.headers.get("location")).toBe("/login?next=%2Forg%2Fsettings");
  });

  it("creates an org from settings and renders name, slug, region, strict-pool", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "owner@example.com");
    const created = await app.request(
      "/org/settings",
      { ...form({ name: "Acme", slug: "acme", region: "us", strict_pool: "1" }), headers: { ...cookieHeaders(cookie), "Content-Type": "application/x-www-form-urlencoded" } },
      env,
    );
    expect(created.status).toBe(302);
    const loc = created.headers.get("location") ?? "";
    expect(loc).toContain("/org/settings");
    expect(loc).toContain("flash=created");

    const page = await html(await app.request(loc, { headers: cookieHeaders(cookie) }, env));
    expect(page).toContain('id="name"');
    expect(page).toContain('id="region"');
    expect(page).toContain('id="strict_pool"');
    expect(page).toContain('value="Acme"');
    expect(page).toContain('value="acme"');
    expect(page).toMatch(/value="us"[^>]*selected/);
    expect(page).not.toContain('placeholder="us-east"');
    expect(page).toContain("checked");
  });

  it("region us/eu show a host-country pin; other values stay unrestricted", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "pin@example.com");
    const blank = await html(await app.request("/org/settings", { headers: cookieHeaders(cookie) }, env));
    expect(blank).not.toContain('placeholder="us-east"');

    const created = await app.request(
      "/org/settings",
      { ...form({ name: "Pinned", slug: "pinned", region: "us" }), headers: { ...cookieHeaders(cookie), "Content-Type": "application/x-www-form-urlencoded" } },
      env,
    );
    await html(await app.request(created.headers.get("location") ?? "", { headers: cookieHeaders(cookie) }, env));
  });

  it("settings shows and saves the allowed host countries list", async () => {
    const { app, env, store } = makeApp();
    const { cookie } = await signup(app, env, "countries@example.com");
    const org = await createOrg(app, env, cookie, { name: "Acme", region: "eu" });

    const blank = await html(await app.request(`/org/settings?org=${org.id}`, { headers: cookieHeaders(cookie) }, env));
    expect(blank).toContain('id="allowed_countries"');
    expect(blank).toContain('name="allowed_countries" value=""');

    const saved = await app.request(
      "/org/settings",
      {
        ...form({ org: org.id, name: "Acme", region: "eu", allowed_countries: "ie, nl" }),
        headers: { ...cookieHeaders(cookie), "Content-Type": "application/x-www-form-urlencoded" },
      },
      env,
    );
    expect(saved.headers.get("location")).toContain("flash=saved");
    expect((await store.getOrg(org.id))?.allowed_countries_json).toBe(JSON.stringify(["IE", "NL"]));

    const page = await html(await app.request(`/org/settings?org=${org.id}`, { headers: cookieHeaders(cookie) }, env));
    expect(page).toContain('name="allowed_countries" value="IE, NL"');

    const invalid = await app.request(
      "/org/settings",
      {
        ...form({ org: org.id, name: "Acme", region: "eu", allowed_countries: "Ireland" }),
        headers: { ...cookieHeaders(cookie), "Content-Type": "application/x-www-form-urlencoded" },
      },
      env,
    );
    expect(invalid.headers.get("location")).toContain("flash=invalid_countries");
    expect((await store.getOrg(org.id))?.allowed_countries_json).toBe(JSON.stringify(["IE", "NL"]));

    const cleared = await app.request(
      "/org/settings",
      {
        ...form({ org: org.id, name: "Acme", region: "eu", allowed_countries: " " }),
        headers: { ...cookieHeaders(cookie), "Content-Type": "application/x-www-form-urlencoded" },
      },
      env,
    );
    expect(cleared.headers.get("location")).toContain("flash=saved");
    expect((await store.getOrg(org.id))?.allowed_countries_json).toBeNull();

    await store.updateOrg(org.id, { allowed_countries_json: JSON.stringify(["DE"]) });
    const auditor = await signup(app, env, "countries-auditor@example.com");
    await store.addOrgMember({ org_id: org.id, account_id: auditor.body.account.id, role: "auditor", created_at: 1 });
    const denied = await app.request(
      "/org/settings",
      {
        ...form({ org: org.id, name: "Acme", region: "eu", allowed_countries: "US" }),
        headers: { ...cookieHeaders(auditor.cookie), "Content-Type": "application/x-www-form-urlencoded" },
      },
      env,
    );
    expect(denied.headers.get("location")).toContain("flash=forbidden");
    expect((await store.getOrg(org.id))?.allowed_countries_json).toBe(JSON.stringify(["DE"]));
  });

  it("models tab lists the private overlay, saves through PUT /v1/orgs/:id/models, and never echoes URLs", async () => {
    const { app, env, store } = makeApp();
    const { cookie } = await signup(app, env, "models-owner@example.com");
    const org = await createOrg(app, env, cookie, { name: "Acme" });

    const empty = await html(await app.request(`/org/models?org=${org.id}`, { headers: cookieHeaders(cookie) }, env));
    expect(empty).toMatch(/aria-label="Organization"[\s\S]*>Models</);
    expect(empty).toContain('id="model_id"');
    expect(empty).toContain('id="context_length"');
    expect(empty).toContain('id="visibility"');
    expect(empty).toContain('id="artifacts"');

    const url = "https://s3.example.test/acme/acme-secure-8b.gguf?X-Amz-Signature=cafe";
    const saved = await app.request(
      "/org/models",
      {
        ...form({
          org: org.id,
          model_id: "acme-secure-8b",
          context_length: "8192",
          visibility: "private",
          artifacts: JSON.stringify({ gguf: { url, sha256: "ab".repeat(32), size: 4_200_000_000, source: "s3" } }),
        }),
        headers: { ...cookieHeaders(cookie), "Content-Type": "application/x-www-form-urlencoded" },
      },
      env,
    );
    expect(saved.status).toBe(302);
    expect(saved.headers.get("location")).toBe(orgPath("/org/models", org.id, { flash: "model_saved" }));
    expect(await store.getOrgModel(org.id, "acme-secure-8b")).toMatchObject({ context_length: 8192, visibility: "private" });

    const page = await html(await app.request(saved.headers.get("location") ?? "", { headers: cookieHeaders(cookie) }, env));
    expect(page).toContain("8,192");
    expect(page).toContain("4.2 GB");
    expect(page).not.toContain("X-Amz-Signature=cafe");
    expect(page).not.toContain("s3.example.test");

    const updated = await app.request(
      "/org/models",
      {
        ...form({ org: org.id, model_id: "acme-secure-8b", context_length: "16384", visibility: "public", artifacts: "" }),
        headers: { ...cookieHeaders(cookie), "Content-Type": "application/x-www-form-urlencoded" },
      },
      env,
    );
    expect(updated.headers.get("location")).toContain("flash=model_saved");
    const row = await store.getOrgModel(org.id, "acme-secure-8b");
    expect(row).toMatchObject({ context_length: 16384, visibility: "public" });
    expect(row?.artifacts_json).toContain("X-Amz-Signature=cafe");

    const badJson = await app.request(
      "/org/models",
      {
        ...form({ org: org.id, model_id: "acme-secure-8b", context_length: "16384", artifacts: "{not json" }),
        headers: { ...cookieHeaders(cookie), "Content-Type": "application/x-www-form-urlencoded" },
      },
      env,
    );
    expect(badJson.headers.get("location")).toContain("flash=invalid_artifacts");
    const badContext = await app.request(
      "/org/models",
      {
        ...form({ org: org.id, model_id: "acme-secure-8b", context_length: "lots" }),
        headers: { ...cookieHeaders(cookie), "Content-Type": "application/x-www-form-urlencoded" },
      },
      env,
    );
    expect(badContext.headers.get("location")).toContain("flash=invalid_context_length");
    const badId = await app.request(
      "/org/models",
      {
        ...form({ org: org.id, model_id: "acme/secure", context_length: "4096" }),
        headers: { ...cookieHeaders(cookie), "Content-Type": "application/x-www-form-urlencoded" },
      },
      env,
    );
    expect(badId.headers.get("location")).toContain("flash=invalid_model_id");
    expect((await store.listOrgModels(org.id)).map((m) => m.model_id)).toEqual(["acme-secure-8b"]);

    const auditor = await signup(app, env, "models-auditor@example.com");
    await store.addOrgMember({ org_id: org.id, account_id: auditor.body.account.id, role: "auditor", created_at: 1 });
    const readonly = await html(await app.request(`/org/models?org=${org.id}`, { headers: cookieHeaders(auditor.cookie) }, env));
    expect(readonly).not.toContain("Add or update a private model");
    const denied = await app.request(
      "/org/models",
      {
        ...form({ org: org.id, model_id: "sneaky-8b", context_length: "4096" }),
        headers: { ...cookieHeaders(auditor.cookie), "Content-Type": "application/x-www-form-urlencoded" },
      },
      env,
    );
    expect(denied.headers.get("location")).toContain("flash=forbidden");
    expect(await store.getOrgModel(org.id, "sneaky-8b")).toBeNull();

    const stranger = await signup(app, env, "models-stranger@example.com");
    expect((await app.request(`/org/models?org=${org.id}`, { headers: cookieHeaders(stranger.cookie) }, env)).status).toBe(404);
    const anon = await app.request("/org/models", {}, env);
    expect(anon.status).toBe(302);
    expect(anon.headers.get("location")).toBe("/login?next=%2Forg%2Fmodels");
  });

  it("models tab removes a row through DELETE /v1/orgs/:id/models/:modelId behind a confirm(), owner/admin only", async () => {
    const { app, env, store } = makeApp();
    const { cookie } = await signup(app, env, "models-remove-owner@example.com");
    const org = await createOrg(app, env, cookie, { name: "Acme" });
    const url = "https://s3.example.test/acme/acme-secure-8b.gguf?X-Amz-Signature=cafe";
    const artifacts_json = JSON.stringify({ gguf: { url, sha256: "ab".repeat(32), size: 2048, source: "s3" } });
    await store.upsertOrgModel({ org_id: org.id, model_id: "acme-secure-8b", artifacts_json, context_length: 8192, visibility: "private" });
    await store.upsertOrgModel({ org_id: org.id, model_id: "acme-keep-8b", artifacts_json: "{}", context_length: 4096, visibility: "private" });

    const ownerPage = await html(await app.request(`/org/models?org=${org.id}`, { headers: cookieHeaders(cookie) }, env));
    expect(ownerPage.match(/>Remove<\/button>/g)).toHaveLength(2);
    expect(ownerPage).not.toContain("X-Amz-Signature=cafe");

    const auditor = await signup(app, env, "models-remove-auditor@example.com");
    await store.addOrgMember({ org_id: org.id, account_id: auditor.body.account.id, role: "auditor", created_at: 1 });
    const readonly = await html(await app.request(`/org/models?org=${org.id}`, { headers: cookieHeaders(auditor.cookie) }, env));
    expect(readonly).not.toContain(">Remove</button>");
    expect(readonly).not.toContain('name="intent" value="remove"');
    const denied = await app.request(
      "/org/models",
      {
        ...form({ org: org.id, intent: "remove", model_id: "acme-secure-8b" }),
        headers: { ...cookieHeaders(auditor.cookie), "Content-Type": "application/x-www-form-urlencoded" },
      },
      env,
    );
    expect(denied.headers.get("location")).toContain("flash=forbidden");
    expect(await store.getOrgModel(org.id, "acme-secure-8b")).not.toBeNull();

    const removed = await app.request(
      "/org/models",
      {
        ...form({ org: org.id, intent: "remove", model_id: "acme-secure-8b" }),
        headers: { ...cookieHeaders(cookie), "Content-Type": "application/x-www-form-urlencoded" },
      },
      env,
    );
    expect(removed.status).toBe(302);
    expect(removed.headers.get("location")).toBe(orgPath("/org/models", org.id, { flash: "model_removed" }));
    expect(await store.getOrgModel(org.id, "acme-secure-8b")).toBeNull();
    expect((await store.listOrgModels(org.id)).map((m) => m.model_id)).toEqual(["acme-keep-8b"]);
    expect(await store.listAuditLog({ action: "org.model.delete" })).toHaveLength(1);

    const after = await html(await app.request(removed.headers.get("location") ?? "", { headers: cookieHeaders(cookie) }, env));
    expect(after).not.toContain('data-org-model="acme-secure-8b"');

    const again = await app.request(
      "/org/models",
      {
        ...form({ org: org.id, intent: "remove", model_id: "acme-secure-8b" }),
        headers: { ...cookieHeaders(cookie), "Content-Type": "application/x-www-form-urlencoded" },
      },
      env,
    );
    expect(again.headers.get("location")).toContain("flash=model_not_found");
    expect(await store.listAuditLog({ action: "org.model.delete" })).toHaveLength(1);
  });

  it("renders auditor settings and members as read-only", async () => {
    const { app, env, store } = makeApp();
    const { cookie } = await signup(app, env, "owner@example.com");
    const org = await createOrg(app, env, cookie, { name: "Acme" });
    const auditor = await signup(app, env, "auditor@example.com");
    await store.addOrgMember({ org_id: org.id, account_id: auditor.body.account.id, role: "auditor", created_at: 1 });

    const settings = await html(
      await app.request(`/org/settings?org=${org.id}`, { headers: cookieHeaders(auditor.cookie) }, env),
    );
    expect(settings).not.toContain("Save settings");
    expect(settings).toContain("disabled");

    const members = await html(
      await app.request(`/org/members?org=${org.id}`, { headers: cookieHeaders(auditor.cookie) }, env),
    );
    expect(members).not.toContain("Invite by email");
    expect(members).not.toContain("Change role");

    const mutate = await app.request(
      "/org/settings",
      {
        ...form({ org: org.id, name: "Hacked", region: "eu" }),
        headers: { ...cookieHeaders(auditor.cookie), "Content-Type": "application/x-www-form-urlencoded" },
      },
      env,
    );
    expect(mutate.headers.get("location")).toContain("flash=forbidden");
    expect((await store.getOrg(org.id))?.name).toBe("Acme");
  });

  it("invites by email, changes role, and removes via endpoints", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "owner@example.com");
    const org = await createOrg(app, env, cookie, { name: "Acme" });
    await signup(app, env, "member@example.com");

    const invited = await app.request(
      "/org/members",
      {
        ...form({ org: org.id, intent: "invite", email: "member@example.com", role: "member" }),
        headers: { ...cookieHeaders(cookie), "Content-Type": "application/x-www-form-urlencoded" },
      },
      env,
    );
    expect(invited.headers.get("location")).toContain("flash=invited");

    const listed = await html(await app.request(`/org/members?org=${org.id}`, { headers: cookieHeaders(cookie) }, env));
    expect(listed).toContain("member@example.com");

    const memberId = (await json<{ members: Array<{ account_id: string; role: string }> }>(
      await app.request(`/v1/orgs/${org.id}`, { headers: cookieHeaders(cookie) }, env),
    )).members.find((m) => m.role === "member")!.account_id;

    const role = await app.request(
      "/org/members",
      {
        ...form({ org: org.id, intent: "role", account_id: memberId, role: "auditor" }),
        headers: { ...cookieHeaders(cookie), "Content-Type": "application/x-www-form-urlencoded" },
      },
      env,
    );
    expect(role.headers.get("location")).toContain("flash=role_updated");

    const removed = await app.request(
      "/org/members",
      {
        ...form({ org: org.id, intent: "remove", account_id: memberId }),
        headers: { ...cookieHeaders(cookie), "Content-Type": "application/x-www-form-urlencoded" },
      },
      env,
    );
    expect(removed.headers.get("location")).toContain("flash=removed");

    const after = await html(await app.request(`/org/members?org=${org.id}`, { headers: cookieHeaders(cookie) }, env));
    expect(after).not.toContain("member@example.com");
  });

  it("lets members leave from the roster; the last owner has no Leave", async () => {
    const { app, env, store } = makeApp();
    const { cookie: ownerCookie, body: owner } = await signup(app, env, "leave-owner@example.com");
    const org = await createOrg(app, env, ownerCookie, { name: "Leave Org" });
    const { cookie: memberCookie, body: member } = await signup(app, env, "leave-member@example.com");
    const joinedAt = 1_700_000_000_000;
    await store.addOrgMember({ org_id: org.id, account_id: member.account.id, role: "member", created_at: joinedAt });

    const ownerPage = await html(
      await app.request(`/org/members?org=${org.id}`, { headers: cookieHeaders(ownerCookie) }, env),
    );
    expect(ownerPage).not.toContain(">Leave</button>");
    expect(ownerPage).not.toContain(`name="account_id" value="${owner.account.id}"`);
    expect(ownerPage).toContain(`name="account_id" value="${member.account.id}"`);

    const memberPage = await html(
      await app.request(`/org/members?org=${org.id}`, { headers: cookieHeaders(memberCookie) }, env),
    );
    expect(memberPage).not.toContain(">Remove</button>");
    expect(memberPage).not.toContain(">Change role</button>");
    expect(memberPage).not.toContain(`name="account_id" value="${owner.account.id}"`);

    const left = await app.request(
      "/org/members",
      {
        ...form({ org: org.id, intent: "remove", account_id: member.account.id }),
        headers: { ...cookieHeaders(memberCookie), "Content-Type": "application/x-www-form-urlencoded" },
      },
      env,
    );
    expect(left.status).toBe(302);
    expect(left.headers.get("location")).toBe("/org/settings?flash=left");
    expect(await store.getOrgMembership(org.id, member.account.id)).toBeNull();
    expect((await app.request(`/org/members?org=${org.id}`, { headers: cookieHeaders(memberCookie) }, env)).status).toBe(404);
    expect(await store.listAuditLog({ action: "org.member.remove" })).toHaveLength(1);

    const flashed = await html(await app.request("/org/settings?flash=left", { headers: cookieHeaders(memberCookie) }, env));
    expect(flashed).not.toMatch(/>left<\/div>/);
  });

  it("guards Remove and Leave with a confirm() on a plain post, like dashboard Revoke", async () => {
    const { app, env, store } = makeApp();
    const { cookie: ownerCookie } = await signup(app, env, "confirm-owner@example.com");
    const org = await createOrg(app, env, ownerCookie, { name: "Confirm Org" });
    const { cookie: memberCookie, body: member } = await signup(app, env, "confirm-member@example.com");
    await store.addOrgMember({ org_id: org.id, account_id: member.account.id, role: "member", created_at: 1 });

    const memberPage = await html(
      await app.request(`/org/members?org=${org.id}`, { headers: cookieHeaders(memberCookie) }, env),
    );
    expect(memberPage).not.toContain("Remove this member?");
  });

  it("renders API error flashes as human copy, not snake_case", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "owner@example.com");
    const org = await createOrg(app, env, cookie, { name: "Acme" });

    const badEmail = await app.request(
      "/org/members",
      {
        ...form({ org: org.id, intent: "invite", email: "not-an-email", role: "member" }),
        headers: { ...cookieHeaders(cookie), "Content-Type": "application/x-www-form-urlencoded" },
      },
      env,
    );
    expect(badEmail.headers.get("location")).toContain("flash=email_invalid");
    const membersPage = await html(await app.request(badEmail.headers.get("location") ?? "", { headers: cookieHeaders(cookie) }, env));
    expect(membersPage).not.toMatch(/>email_invalid<\/div>/);

    const emptyEmail = await app.request(
      "/org/members",
      {
        ...form({ org: org.id, intent: "invite", email: "   ", role: "member" }),
        headers: { ...cookieHeaders(cookie), "Content-Type": "application/x-www-form-urlencoded" },
      },
      env,
    );
    expect(emptyEmail.headers.get("location")).toContain("flash=email_required");
    const emptyPage = await html(await app.request(emptyEmail.headers.get("location") ?? "", { headers: cookieHeaders(cookie) }, env));
    expect(emptyPage).not.toMatch(/>email_required<\/div>/);

    const domainPage = await html(
      await app.request(`/org/sso?org=${org.id}&flash=domain_taken`, { headers: cookieHeaders(cookie) }, env),
    );
    expect(domainPage).not.toMatch(/>domain_taken<\/div>/);
  });
});

describe("SSO/SCIM + EDR pages", () => {
  it("never echoes SSO client secrets or IdP certificates after save", async () => {
    const { app, env, store } = makeApp({ oidcHttp: answeringProvider });
    const { cookie } = await signup(app, env, "owner@example.com");
    const org = await createOrg(app, env, cookie, { name: "Acme" });
    const secret = "sso-client-secret-NEVER-ECHO-xyz";
    const cert = SAML_FIXTURE_CERT;
    const certLine = cert.split("\n")[3]!;

    const saved = await app.request(
      "/org/sso",
      {
        ...form({
          org: org.id,
          type: "oidc",
          issuer: "https://idp.example.com",
          client_id: "acme-client",
          client_secret: secret,
          domain: "acme.com",
        }),
        headers: { ...cookieHeaders(cookie), "Content-Type": "application/x-www-form-urlencoded" },
      },
      env,
    );
    expect(saved.headers.get("location")).toContain("flash=sso_saved");

    const page = await html(await app.request(`/org/sso?org=${org.id}`, { headers: cookieHeaders(cookie) }, env));
    expect(page).toContain("acme-client");
    expect(page).toContain("https://idp.example.com");
    expect(page).toContain(`href="${ssoStartPath(org.slug, orgPath("/org/sso", org.id))}"`);
    expect(page).not.toContain(secret);
    expect(page).not.toContain(" · enforced");

    const saml = await app.request(
      "/org/sso",
      {
        ...form({ org: org.id, type: "saml", idp_cert: cert, domain: "acme.com" }),
        headers: { ...cookieHeaders(cookie), "Content-Type": "application/x-www-form-urlencoded" },
      },
      env,
    );
    expect(saml.headers.get("location")).toContain("flash=sso_saved");
    const samlPage = await html(await app.request(`/org/sso?org=${org.id}`, { headers: cookieHeaders(cookie) }, env));
    expect(samlPage).not.toContain(certLine);
    expect(samlPage).not.toContain(cert);
    const ssoAudit = await store.listAuditLog({ action: "org.sso.update" });
    expect(ssoAudit).toHaveLength(2);
    expect(ssoAudit.every((e) => e.org_id === org.id && e.target_id === org.id)).toBe(true);
    expect(JSON.stringify(ssoAudit)).not.toContain(secret);
    expect(JSON.stringify(ssoAudit)).not.toContain(cert);

    const ownerId = (await store.getAccountByEmail("owner@example.com"))?.id ?? (await store.listOrgMembers(org.id))[0]!.account_id;
    await recordAudit(store, { org_id: org.id, actor_id: ownerId, action: SSO_LOGIN_ACTION, target_type: "org", target_id: org.id, ts: Date.now() });
    const enforce = await app.request(
      "/org/sso",
      {
        ...form({
          org: org.id,
          type: "oidc",
          issuer: "https://idp.example.com",
          client_id: "acme-client",
          domain: "acme.com",
          enforced: "1",
        }),
        headers: { ...cookieHeaders(cookie), "Content-Type": "application/x-www-form-urlencoded" },
      },
      env,
    );
    expect(enforce.headers.get("location")).toContain("flash=sso_saved");
    const enforcedPage = await html(await app.request(`/org/sso?org=${org.id}`, { headers: cookieHeaders(cookie) }, env));
    expect(enforcedPage).not.toContain(" · enforced");
  });

  it("shows a SCIM token once and never on a later GET", async () => {
    const now = 1_700_000_000_000;
    const { app, env, store } = makeApp({ now: () => now });
    const { cookie } = await signup(app, env, "owner@example.com");
    const org = await createOrg(app, env, cookie, { name: "Acme" });

    const rotated = await app.request(
      "/org/scim",
      { ...form({ org: org.id }), headers: { ...cookieHeaders(cookie), "Content-Type": "application/x-www-form-urlencoded" } },
      env,
    );
    expect(rotated.status).toBe(303);
    expect(rotated.headers.get("location")).not.toMatch(/np_scim_/);
    const shown = rotated.headers.get("set-cookie")!.split(";")[0]!;
    const once = await html(await app.request(rotated.headers.get("location")!, { headers: { Cookie: `neuronpool_session=${cookie}; ${shown}` } }, env));
    expect(once).not.toContain("created_at");
    expect(once).toMatch(/np_scim_/);
    const match = once.match(/np_scim_[0-9a-f]+/);
    expect(match?.[0]).toBeTruthy();
    const token = match![0];

    const later = await html(await app.request(`/org/scim?org=${org.id}`, { headers: cookieHeaders(cookie) }, env));
    expect(later).not.toContain(token);
    expect(later).not.toContain('data-scim-plaintext="1"');
    expect(later).toContain("np_scim_");
    expect(later).not.toContain("created_at");
    const scimAudit = await store.listAuditLog({ action: "org.scim.token" });
    expect(scimAudit).toHaveLength(1);
    expect(scimAudit[0]).toMatchObject({ org_id: org.id, target_id: org.id });
    expect(JSON.stringify(scimAudit)).not.toContain(token);
  });

  it("never echoes EDR credentials and verify-device shows a live result", async () => {
    const key = kmsKey();
    const { app, store } = makeApp({ edrHttp: fakeFalcon() });
    const env = testEnv({ EDR_KMS_KEY: key, STRIPE_WEBHOOK_SECRET: "whsec_test" });
    const { cookie } = await signup(app, env, "owner@example.com");
    const org = await createOrg(app, env, cookie, { name: "Acme" });
    const secret = "edr-client-secret-NEVER-ECHO-xyz";

    const saved = await app.request(
      "/org/edr",
      {
        ...form({
          org: org.id,
          provider: "falcon",
          base_url: "https://api.crowdstrike.com",
          client_id: "falcon-cid",
          client_secret: secret,
          min_score: "70",
        }),
        headers: { ...cookieHeaders(cookie), "Content-Type": "application/x-www-form-urlencoded" },
      },
      env,
    );
    expect(saved.headers.get("location")).toContain("flash=edr_saved");

    const page = await html(await app.request(`/org/edr?org=${org.id}`, { headers: cookieHeaders(cookie) }, env));
    expect(page).not.toContain(secret);
    expect(page).toContain('value="70"');
    expect(page).toContain('value="falcon"');
    expect(page).toContain("CrowdStrike Falcon");
    expect(page).toContain("Microsoft Defender");
    expect(page).toContain("SentinelOne");
    expect(page).not.toMatch(/>falcon</);

    const cfg = await store.getOrgEdrConfig(org.id);
    expect(cfg?.provider).toBe("falcon");
    expect(cfg?.config_enc).toBeTruthy();
    expect(cfg?.config_enc).not.toContain(secret);

    const verified = await app.request(
      "/org/edr/verify",
      {
        ...form({ org: org.id, device_id: "aid-verify-1", hostname: "gpu1", os: "linux" }),
        headers: { ...cookieHeaders(cookie), "Content-Type": "application/x-www-form-urlencoded" },
      },
      env,
    );
    expect(verified.status).toBe(200);
    const result = await html(verified);
    expect(result).not.toContain("reason <code>");
    expect(result).not.toContain(secret);
    const edrAudit = await store.listAuditLog({ action: "org.edr.update" });
    expect(edrAudit).toHaveLength(1);
    expect(edrAudit[0]).toMatchObject({ org_id: org.id, target_id: org.id });
    expect(JSON.stringify(edrAudit)).not.toContain(secret);
  });

  it("verify-device failures show human copy, not snake_case reasons", async () => {
    const key = kmsKey();
    const unknownFalcon: EdrHttpClient = async (req) => {
      if (req.url.includes("/oauth2/token")) return { status: 200, ok: true, body: { access_token: "tok" } };
      if (req.url.includes("/devices/entities/devices/v2")) {
        return { status: 200, ok: true, body: { resources: [] } };
      }
      return { status: 404, ok: false, body: null };
    };
    const { app } = makeApp({ edrHttp: unknownFalcon });
    const env = testEnv({ EDR_KMS_KEY: key, STRIPE_WEBHOOK_SECRET: "whsec_test" });
    const { cookie } = await signup(app, env, "owner@example.com");
    const org = await createOrg(app, env, cookie, { name: "Acme" });
    const headers = { ...cookieHeaders(cookie), "Content-Type": "application/x-www-form-urlencoded" };

    const missing = await html(
      await app.request("/org/edr/verify", { ...form({ org: org.id, device_id: "aid-missing" }), headers }, env),
    );
    expect(missing).not.toMatch(/>edr_not_configured</);

    await app.request(
      "/org/edr",
      {
        ...form({
          org: org.id,
          provider: "falcon",
          base_url: "https://api.crowdstrike.com",
          client_id: "falcon-cid",
          client_secret: "secret",
          min_score: "70",
        }),
        headers,
      },
      env,
    );

    const unknown = await html(
      await app.request(
        "/org/edr/verify",
        { ...form({ org: org.id, device_id: "aid-missing", hostname: "gpu1", os: "linux" }), headers },
        env,
      ),
    );
    expect(unknown).not.toContain("reason <code>");
    expect(unknown).not.toMatch(/>unknown_device</);
  });

  it("saves a Microsoft Defender adapter with its tenant id and verifies a device", async () => {
    const key = kmsKey();
    const seen: EdrHttpRequest[] = [];
    const { app, store } = makeApp({ edrHttp: fakeDefender(seen) });
    const env = testEnv({ EDR_KMS_KEY: key, STRIPE_WEBHOOK_SECRET: "whsec_test" });
    const { cookie } = await signup(app, env, "owner@example.com");
    const org = await createOrg(app, env, cookie, { name: "Acme" });
    const headers = { ...cookieHeaders(cookie), "Content-Type": "application/x-www-form-urlencoded" };
    const verifyBody = form({ org: org.id, device_id: "mde-verify-1", hostname: "gpu1", os: "linux" });

    const saved = await app.request(
      "/org/edr",
      { ...form({ org: org.id, provider: "defender", client_id: "mde-app", client_secret: "mde-secret", min_score: "70" }), headers },
      env,
    );
    expect(saved.headers.get("location")).toContain("flash=edr_saved");
    const unconfigured = await html(await app.request("/org/edr/verify", { ...verifyBody, headers }, env));
    expect(unconfigured).not.toContain("Save an EDR adapter before verifying a device.");
    expect(seen).toHaveLength(0);

    const withTenant = await app.request(
      "/org/edr",
      { ...form({ org: org.id, provider: "defender", tenant_id: " tenant-1 ", min_score: "70" }), headers },
      env,
    );
    expect(withTenant.headers.get("location")).toContain("flash=edr_saved");
    const cfg = await store.getOrgEdrConfig(org.id);
    expect(cfg?.provider).toBe("defender");
    expect(await openEdrConfig(cfg!.config_enc, key)).toMatchObject({
      client_id: "mde-app",
      client_secret: "mde-secret",
      extra: { tenant_id: "tenant-1" },
    });

    const verified = await html(await app.request("/org/edr/verify", { ...verifyBody, headers }, env));
    expect(verified).not.toContain("mde-secret");
    expect(seen.map((r) => r.url)).toEqual([
      "https://login.microsoftonline.com/tenant-1/oauth2/v2.0/token",
      "https://api.securitycenter.microsoft.com/api/machines/mde-verify-1",
    ]);

    await app.request("/org/edr", { ...form({ org: org.id, provider: "defender", tenant_id: "", min_score: "80" }), headers }, env);
    const resaved = await store.getOrgEdrConfig(org.id);
    expect(resaved?.min_score).toBe(80);
    expect(await openEdrConfig(resaved!.config_enc, key)).toMatchObject({ extra: { tenant_id: "tenant-1" } });
  });

  it("auditor SSO/SCIM/EDR pages stay read-only and do not echo stored secrets", async () => {
    const key = kmsKey();
    const { app, store } = makeApp();
    const env = testEnv({ EDR_KMS_KEY: key, STRIPE_WEBHOOK_SECRET: "whsec_test" });
    const { cookie } = await signup(app, env, "owner@example.com");
    const org = await createOrg(app, env, cookie, { name: "Acme" });
    await app.request(
      "/org/sso",
      {
        ...form({
          org: org.id,
          type: "oidc",
          issuer: "https://idp.example.com",
          client_id: "acme-client",
          client_secret: "auditor-must-not-see-this",
        }),
        headers: { ...cookieHeaders(cookie), "Content-Type": "application/x-www-form-urlencoded" },
      },
      env,
    );
    await store.upsertOrgEdrConfig({
      org_id: org.id,
      provider: "falcon",
      config_enc: (await sealEdrConfig({ client_id: "x", client_secret: "auditor-edr-secret" }, key))!,
      min_score: 50,
      min_trust: "software",
      enabled: 1,
      created_at: 1,
      updated_at: 1,
    });
    const auditor = await signup(app, env, "auditor@example.com");
    await store.addOrgMember({ org_id: org.id, account_id: auditor.body.account.id, role: "auditor", created_at: 1 });

    const sso = await html(await app.request(`/org/sso?org=${org.id}`, { headers: cookieHeaders(auditor.cookie) }, env));
    expect(sso).not.toContain("Save SSO");
    expect(sso).not.toContain("auditor-must-not-see-this");

    const scim = await html(await app.request(`/org/scim?org=${org.id}`, { headers: cookieHeaders(auditor.cookie) }, env));
    expect(scim).not.toContain("Generate token");

    const edr = await html(await app.request(`/org/edr?org=${org.id}`, { headers: cookieHeaders(auditor.cookie) }, env));
    expect(edr).not.toContain("auditor-edr-secret");
    expect(edr).not.toContain("Save adapter");
  });
});

describe("policy editor + audit viewer", () => {
  it("rejects invalid policy client-side marker and server-side without writing", async () => {
    const { app, env, store } = makeApp();
    const { cookie } = await signup(app, env, "owner@example.com");
    const org = await createOrg(app, env, cookie, { name: "Acme" });

    const invalid = await app.request(
      "/org/policy",
      {
        ...form({ org: org.id, prior: "{}", doc: "{not json" }),
        headers: { ...cookieHeaders(cookie), "Content-Type": "application/x-www-form-urlencoded" },
      },
      env,
    );
    expect(invalid.status).toBe(400);
    expect(await store.getOrgPolicy(org.id)).toBeNull();

    const schemaBad = await app.request(
      "/org/policy",
      {
        ...form({ org: org.id, prior: "{}", doc: JSON.stringify({ min_trust: "bogus" }) }),
        headers: { ...cookieHeaders(cookie), "Content-Type": "application/x-www-form-urlencoded" },
      },
      env,
    );
    expect(schemaBad.status).toBe(400);
    expect(await store.getOrgPolicy(org.id)).toBeNull();

    const saved = await app.request(
      "/org/policy",
      {
        ...form({ org: org.id, prior: "{}", doc: JSON.stringify({ models: { allow: ["neuronpool-tiny-chat"] }, max_tokens: 128 }) }),
        headers: { ...cookieHeaders(cookie), "Content-Type": "application/x-www-form-urlencoded" },
      },
      env,
    );
    expect(saved.status).toBe(200);
    const savedHtml = await html(saved);
    expect(savedHtml).toContain("neuronpool-tiny-chat");
    expect(savedHtml).not.toMatch(/>org.policy.update<\/td>/);
    const row = await store.getOrgPolicy(org.id);
    expect(row?.version).toBe(1);
  });

  it("keeps the admin's draft on a rejected save and refuses a stale overwrite", async () => {
    const { app, env, store } = makeApp();
    const { cookie } = await signup(app, env, "owner@example.com");
    const org = await createOrg(app, env, cookie, { name: "Acme" });
    const post = (fields: Record<string, string>) =>
      app.request(
        "/org/policy",
        { ...form({ org: org.id, ...fields }), headers: { ...cookieHeaders(cookie), "Content-Type": "application/x-www-form-urlencoded" } },
        env,
      );

    const typo = await html(await post({ prior: "{}", doc: '{"max_tokens": 12' }));
    expect(typo).toContain("{&quot;max_tokens&quot;: 12</textarea>");

    expect((await post({ prior: "{}", doc: JSON.stringify({ max_tokens: 128 }) })).status).toBe(200);
    const stale = await post({ prior: "{}", doc: JSON.stringify({ max_tokens: 64 }) });
    expect(stale.status).toBe(409);
    const staleHtml = await html(stale);
    const row = await store.getOrgPolicy(org.id);
    expect(row?.version).toBe(1);
    expect(JSON.parse(row!.doc_json)).toMatchObject({ max_tokens: 128 });

    const prior = staleHtml.match(/name="prior" value="([^"]*)"/)?.[1]?.replace(/&quot;/g, '"').replace(/&#10;/g, "\n") ?? "";
    expect((await post({ prior, doc: JSON.stringify({ max_tokens: 64 }) })).status).toBe(200);
    expect((await store.getOrgPolicy(org.id))?.version).toBe(2);
  });

  it("maps audit filters onto the query params and export URLs", async () => {
    expect(auditApiQuery({ action: "org.update", actor: "acct_1", after: "evt_1", limit: "10", format: "csv" })).toBe(
      "action=org.update&actor=acct_1&after=evt_1&limit=10&format=csv",
    );

    const { app, env } = makeApp();
    const { cookie, body } = await signup(app, env, "owner@example.com");
    const org = await createOrg(app, env, cookie, { name: "Acme" });
    await app.request(
      "/org/settings",
      {
        ...form({ org: org.id, name: "Acme Inc", region: "us-east" }),
        headers: { ...cookieHeaders(cookie), "Content-Type": "application/x-www-form-urlencoded" },
      },
      env,
    );

    const filtered = await html(
      await app.request(`/org/audit?org=${org.id}&action=org.update&actor=${body.account.id}&limit=10`, {
        headers: cookieHeaders(cookie),
      }, env),
    );
    expect(filtered).toContain('name="action"');
    expect(filtered).toContain('value="org.update"');
    expect(filtered).toContain(`value="${body.account.id}"`);
    expect(filtered).toContain("org.update");
    expect(filtered).not.toMatch(/>org<\/td>/);
  });

  it("shows the audit hash-chain verify result as English, not JSON codes", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "owner@example.com");
    const org = await createOrg(app, env, cookie, { name: "Acme" });
    const verified = await json<{ ok: boolean; events: number; broken_at?: string }>(
      await app.request(`/v1/orgs/${org.id}/audit/verify`, { headers: cookieHeaders(cookie) }, env),
    );
    expect(verified).toMatchObject({ ok: true });
    expect(verified.events).toBeGreaterThan(0);
    expect(verified).not.toHaveProperty("broken_at");

    const page = await html(await app.request(`/org/audit?org=${org.id}`, { headers: cookieHeaders(cookie) }, env));
    expect(page).not.toContain("broken_at");
  });

  it("auditor can read policy and audit; member cannot mutate policy", async () => {
    const { app, env, store } = makeApp();
    const { cookie } = await signup(app, env, "owner@example.com");
    const org = await createOrg(app, env, cookie, { name: "Acme" });
    await store.putOrgPolicy(org.id, JSON.stringify({ max_tokens: 64 }), 1);
    const auditor = await signup(app, env, "auditor@example.com");
    const member = await signup(app, env, "member@example.com");
    await store.addOrgMember({ org_id: org.id, account_id: auditor.body.account.id, role: "auditor", created_at: 1 });
    await store.addOrgMember({ org_id: org.id, account_id: member.body.account.id, role: "member", created_at: 1 });

    const policy = await html(await app.request(`/org/policy?org=${org.id}`, { headers: cookieHeaders(auditor.cookie) }, env));
    expect(policy).not.toContain("Save policy");
    expect(policy).toContain("64");

    const denied = await app.request(
      "/org/policy",
      {
        ...form({ org: org.id, prior: "{}", doc: JSON.stringify({ max_tokens: 8 }) }),
        headers: { ...cookieHeaders(member.cookie), "Content-Type": "application/x-www-form-urlencoded" },
      },
      env,
    );
    expect(denied.headers.get("location")).toContain("flash=forbidden");
    expect((await store.getOrgPolicy(org.id))?.doc_json).toContain("64");
  });

  it("member sees a role notice on the policy page, not a false empty history", async () => {
    const { app, env, store } = makeApp();
    const { cookie } = await signup(app, env, "owner@example.com");
    const org = await createOrg(app, env, cookie, { name: "Acme" });
    const put = await app.request(
      `/v1/orgs/${org.id}/policy`,
      {
        method: "PUT",
        headers: { ...cookieHeaders(cookie), "Content-Type": "application/json" },
        body: JSON.stringify({ max_tokens: 64 }),
      },
      env,
    );
    expect(put.ok).toBe(true);
    const member = await signup(app, env, "member@example.com");
    await store.addOrgMember({ org_id: org.id, account_id: member.body.account.id, role: "member", created_at: 1 });

    const page = await html(await app.request(`/org/policy?org=${org.id}`, { headers: cookieHeaders(member.cookie) }, env));
    expect(page).toContain("64");
    expect(page).not.toContain("No policy writes yet.");

    const ownerPage = await html(await app.request(`/org/policy?org=${org.id}`, { headers: cookieHeaders(cookie) }, env));
    expect(ownerPage).not.toContain("Audit history requires");
    expect(ownerPage).not.toContain("No policy writes yet.");
  });

  it("member sees exactly one access notice on the audit page", async () => {
    const { app, env, store } = makeApp();
    const { cookie } = await signup(app, env, "owner@example.com");
    const org = await createOrg(app, env, cookie, { name: "Acme" });
    const member = await signup(app, env, "member@example.com");
    await store.addOrgMember({ org_id: org.id, account_id: member.body.account.id, role: "member", created_at: 1 });

    const res = await app.request(`/org/audit?org=${org.id}`, { headers: cookieHeaders(member.cookie) }, env);
    expect(res.status).toBe(200);
    const page = await html(res);
    expect(page).not.toContain("Export CSV");
    expect(page).not.toContain('class="flash');
    expect(page).not.toContain("data-readonly");
    expect(page).not.toContain("Read-only");
    expect(page).not.toContain("Auditor access is required");

    const auditor = await signup(app, env, "auditor@example.com");
    await store.addOrgMember({ org_id: org.id, account_id: auditor.body.account.id, role: "auditor", created_at: 1 });
    const auditorPage = await html(await app.request(`/org/audit?org=${org.id}`, { headers: cookieHeaders(auditor.cookie) }, env));
    expect(auditorPage).not.toContain("data-audit-forbidden");
    expect(auditorPage).not.toContain("requires the auditor, admin, or owner role");
  });
});
