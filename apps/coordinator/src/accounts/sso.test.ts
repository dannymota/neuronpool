import { b64urlJson, buildSignedSamlResponse, exportSpkiPem } from "../test-idp";
import { describe, expect, it } from "vitest";
import { createApp } from "../app";
import { MemoryJobHub } from "../jobs/job-hub";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import {
  b64urlEncode,
  defaultOidcVerifier,
  emailFromClaims,
  jitProvision,
  pkceChallengeS256,
  samlSpEntityId,
  SSO_UNUSABLE_PASSWORD,
  verifySamlAssertion,
  type OidcHttp,
  type OidcVerifier,
} from "./sso";
import { json, sessionCookie, signup, testEnv, verifySsoDomain } from "../test-helpers";
import { loginRedirect } from "../pages/account";

const encoder = new TextEncoder();

function cookieHeaders(cookie: string) {
  return { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" };
}

async function signRs256Jwt(
  privateKey: CryptoKey,
  payload: Record<string, unknown>,
  header: Record<string, unknown> = { alg: "RS256", typ: "JWT", kid: "k1" },
): Promise<string> {
  const h = b64urlJson(header);
  const p = b64urlJson(payload);
  const signed = encoder.encode(`${h}.${p}`);
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, signed));
  return `${h}.${p}.${b64urlEncode(sig)}`;
}

async function generateRs256(): Promise<{ privateKey: CryptoKey; jwk: { kty?: string; kid?: string; n?: string; e?: string; alg?: string; use?: string } }> {
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  if (!("privateKey" in pair)) throw new Error("expected CryptoKeyPair");
  const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as {
    kty?: string;
    n?: string;
    e?: string;
    alg?: string;
  };
  return { privateKey: pair.privateKey, jwk: { ...jwk, kid: "k1", use: "sig" } };
}

function recordingOidcHttp(opts: {
  idToken: string;
  exchanges?: Array<{ code: string; verifier: string }>;
}): OidcHttp {
  const exchanges = opts.exchanges ?? [];
  return {
    async fetchDiscovery() {
      return {
        issuer: "https://idp.example.test",
        authorization_endpoint: "https://idp.example.test/authorize",
        token_endpoint: "https://idp.example.test/token",
        jwks_uri: "https://idp.example.test/jwks",
      };
    },
    async fetchJwks() {
      return { keys: [] };
    },
    async exchangeCode(_url, body) {
      exchanges.push({ code: body.get("code") ?? "", verifier: body.get("code_verifier") ?? "" });
      return { id_token: opts.idToken };
    },
  };
}

function makeSsoApp(opts: { oidcHttp?: OidcHttp; oidcVerifier?: OidcVerifier; now?: () => number } = {}) {
  const store = new MemoryNeuronpoolStore();
  const dns = new Map<string, string[]>();
  const app = createApp({
    store,
    jobs: new MemoryJobHub(),
    oidcHttp: opts.oidcHttp,
    oidcVerifier: opts.oidcVerifier,
    now: opts.now,
    dnsTxt: async (name) => dns.get(name) ?? [],
  });
  return { app, store, dns, env: testEnv() };
}

const HTML_ACCEPT = { Accept: "text/html" };

function begun(start: Response): { request: string; headers: { Cookie: string } } {
  const [, request = "", value = ""] = /neuronpool_sso_([^=]+)=(\w+)/.exec(start.headers.get("set-cookie") ?? "") ?? [];
  return { request, headers: { Cookie: `neuronpool_sso_${request}=${value}` } };
}

function finish(app: ReturnType<typeof createApp>, env: ReturnType<typeof testEnv>, answered: Response, start: Response): Promise<Response> {
  return Promise.resolve(app.request(answered.headers.get("location") ?? "", begun(start), env));
}

describe("OIDC id_token verification", () => {
  it("accepts a RS256 token with matching iss/aud/nonce and rejects tampering", async () => {
    const { privateKey, jwk } = await generateRs256();
    const now = 1_700_000_000_000;
    const payload = {
      sub: "user-1",
      email: "jit@acme.test",
      iss: "https://idp.example.test",
      aud: "client-1",
      nonce: "n-ok",
      exp: Math.floor(now / 1000) + 60,
    };
    const token = await signRs256Jwt(privateKey, payload);
    const jwks = { keys: [jwk] };

    const ok = await defaultOidcVerifier.verifyIdToken({
      idToken: token,
      issuer: "https://idp.example.test",
      audience: "client-1",
      nonce: "n-ok",
      jwks,
      now,
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.claims.email).toBe("jit@acme.test");

    const badNonce = await defaultOidcVerifier.verifyIdToken({
      idToken: token,
      issuer: "https://idp.example.test",
      audience: "client-1",
      nonce: "wrong",
      jwks,
      now,
    });
    expect(badNonce).toMatchObject({ ok: false, error: "bad_nonce" });

    const tampered = token.replace(/\.[^.]+\./, `.${b64urlJson({ ...payload, email: "x@y.z" })}.`);
    const badSig = await defaultOidcVerifier.verifyIdToken({
      idToken: tampered,
      issuer: "https://idp.example.test",
      audience: "client-1",
      nonce: "n-ok",
      jwks,
      now,
    });
    expect(badSig).toMatchObject({ ok: false, error: "bad_signature" });

    const none = `${b64urlJson({ alg: "none" })}.${b64urlJson(payload)}.`;
    expect(
      await defaultOidcVerifier.verifyIdToken({
        idToken: none,
        issuer: "https://idp.example.test",
        audience: "client-1",
        nonce: "n-ok",
        jwks,
        now,
      }),
    ).toMatchObject({ ok: false, error: "bad_alg" });
  });

  it("extracts a normalized email from claims", () => {
    expect(emailFromClaims({ sub: "1", iss: "i", aud: "a", exp: 1, email: "A@Acme.Test" })).toBe("a@acme.test");
    expect(emailFromClaims({ sub: "1", iss: "i", aud: "a", exp: 1 })).toBeNull();
  });
});

describe("OIDC PKCE", () => {
  it("produces an S256 challenge that is not the verifier", async () => {
    const verifier = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMN";
    const challenge = await pkceChallengeS256(verifier);
    expect(challenge).not.toBe(verifier);
    expect(challenge).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(await pkceChallengeS256(verifier)).toBe(challenge);
  });
});

describe("JIT provisioning", () => {
  it("creates the account once, adds the org membership, and reuses it", async () => {
    const store = new MemoryNeuronpoolStore();
    await store.createOrg({
      id: "org_jit",
      slug: "acme",
      name: "Acme",
      plan: "team",
      region: null,
      created_at: 1,
    });
    await verifySsoDomain(store, "org_jit", "acme.test");
    const first = await jitProvision(store, "org_jit", "JIT@acme.test", 10);
    expect(first.email).toBe("jit@acme.test");
    expect(first.password_hash).toBe(SSO_UNUSABLE_PASSWORD);
    expect(await store.getOrgMembership("org_jit", first.id)).toMatchObject({ role: "member" });

    const second = await jitProvision(store, "org_jit", "jit@acme.test", 20);
    expect(second.id).toBe(first.id);
    expect((await store.listOrgMembers("org_jit")).map((m) => m.account_id)).toEqual([first.id]);
  });

  it("refuses addresses outside the org's verified domain, even for existing accounts and members", async () => {
    const store = new MemoryNeuronpoolStore();
    await store.createOrg({ id: "org_evil", slug: "evil", name: "Evil", plan: "team", region: null, created_at: 1 });
    const victim = await store.createAccount("victim@example.com", "pbkdf2$1$x$y", 1);
    await expect(jitProvision(store, "org_evil", "victim@example.com", 5)).rejects.toMatchObject({
      code: "domain_not_verified",
    });
    await expect(jitProvision(store, "org_evil", "new@example.com", 5)).rejects.toMatchObject({
      code: "domain_not_verified",
    });
    await verifySsoDomain(store, "org_evil", "evil.test");
    await store.addOrgMember({ org_id: "org_evil", account_id: victim.id, role: "member", created_at: 2 });
    await expect(jitProvision(store, "org_evil", "victim@example.com", 5)).rejects.toMatchObject({
      code: "domain_not_verified",
    });
    expect(await store.getAccountByEmail("new@example.com")).toBeNull();
  });
});

describe("SSO takeover regression", () => {
  it("an org with its own IdP cannot sign in as an existing account outside its verified domain", async () => {
    const { app, store, env } = makeSsoApp({
      now: () => 1_000,
      oidcHttp: recordingOidcHttp({ idToken: "ok-token" }),
      oidcVerifier: {
        async verifyIdToken({ nonce }) {
          return {
            ok: true,
            claims: { sub: "x", email: "victim@example.com", nonce, iss: "https://idp.example.test", aud: "client-1", exp: 10 },
          };
        },
      },
    });
    await signup(app, env, "victim@example.com");
    const { cookie } = await signup(app, env, "attacker@evil.test");
    const { org } = await json<{ org: { id: string; slug: string } }>(
      await app.request("/v1/orgs", { method: "POST", headers: cookieHeaders(cookie), body: JSON.stringify({ name: "Evil" }) }, env),
    );
    await app.request(
      `/v1/orgs/${org.id}/sso`,
      {
        method: "PUT",
        headers: cookieHeaders(cookie),
        body: JSON.stringify({ type: "oidc", issuer: "https://idp.example.test", client_id: "client-1", domain: "evil.test" }),
      },
      env,
    );
    await verifySsoDomain(store, org.id, "evil.test");
    const start = await app.request(`/sso/${org.slug}/start`, {}, env);
    const state = new URL(start.headers.get("location") ?? "").searchParams.get("state");
    const cb = await app.request(`/sso/callback?code=c&state=${state}`, begun(start), env);
    expect(cb.status).toBe(403);
    expect(await json<{ error: string }>(cb)).toMatchObject({ error: "domain_not_verified" });
    expect(cb.headers.get("set-cookie") ?? "").not.toContain("neuronpool_session=");
  });

  it("claiming a domain does not route discovery until verified, and a verified domain can't be taken", async () => {
    const { app, store, dns, env } = makeSsoApp({ oidcHttp: recordingOidcHttp({ idToken: "" }) });
    const a = await signup(app, env, "owner@acme.test");
    const b = await signup(app, env, "squatter@evil.test");
    const orgA = (await json<{ org: { id: string } }>(
      await app.request("/v1/orgs", { method: "POST", headers: cookieHeaders(a.cookie), body: JSON.stringify({ name: "Acme" }) }, env),
    )).org;
    const orgB = (await json<{ org: { id: string } }>(
      await app.request("/v1/orgs", { method: "POST", headers: cookieHeaders(b.cookie), body: JSON.stringify({ name: "Squat" }) }, env),
    )).org;
    const put = (cookie: string, orgId: string) =>
      app.request(
        `/v1/orgs/${orgId}/sso`,
        {
          method: "PUT",
          headers: cookieHeaders(cookie),
          body: JSON.stringify({ type: "oidc", issuer: "https://idp.example.test", client_id: "c", domain: "acme.test" }),
        },
        env,
      );
    expect((await put(b.cookie, orgB.id)).status).toBe(200);
    const mine = await json<{ sso: { domain_verification: { name: string; value: string } } }>(await put(a.cookie, orgA.id));
    expect((await app.request("/sso/discover?email=x@acme.test", {}, env)).status).toBe(404);
    dns.set(mine.sso.domain_verification.name, [mine.sso.domain_verification.value]);
    const ok = await app.request(`/v1/orgs/${orgA.id}/sso/verify-domain`, { method: "POST", headers: cookieHeaders(a.cookie) }, env);
    expect(ok.status).toBe(200);
    const denied = await app.request(`/v1/orgs/${orgB.id}/sso/verify-domain`, { method: "POST", headers: cookieHeaders(b.cookie) }, env);
    expect(denied.status).toBe(422);
    expect((await store.getOrgSsoConfigByDomain("acme.test"))?.org_id).toBe(orgA.id);
    expect((await put(a.cookie, orgA.id)).status).toBe(200);
    expect((await store.getOrgSsoConfig(orgA.id))?.domain).toBe("acme.test");
  });

  it("rejects an invalid domain and lets ops force-verify with OPS_KEY", async () => {
    const { app, env: baseEnv } = makeSsoApp({ oidcHttp: recordingOidcHttp({ idToken: "" }) });
    const env = { ...baseEnv, OPS_KEY: "ops-secret" };
    const { cookie } = await signup(app, env, "owner@acme.test");
    const org = (await json<{ org: { id: string } }>(
      await app.request("/v1/orgs", { method: "POST", headers: cookieHeaders(cookie), body: JSON.stringify({ name: "Acme" }) }, env),
    )).org;
    const bad = await app.request(
      `/v1/orgs/${org.id}/sso`,
      { method: "PUT", headers: cookieHeaders(cookie), body: JSON.stringify({ type: "oidc", issuer: "https://idp.example.test", client_id: "c", domain: "not a domain" }) },
      env,
    );
    expect(bad.status).toBe(400);
    await app.request(
      `/v1/orgs/${org.id}/sso`,
      { method: "PUT", headers: cookieHeaders(cookie), body: JSON.stringify({ type: "oidc", issuer: "https://idp.example.test", client_id: "c", domain: "acme.test" }) },
      env,
    );
    const wrongKey = await app.request(
      `/v1/orgs/${org.id}/sso/verify-domain`,
      { method: "POST", headers: { Authorization: "Bearer nope", "Content-Type": "application/json" }, body: JSON.stringify({ force: true }) },
      env,
    );
    expect(wrongKey.status).toBe(401);
    const forced = await app.request(
      `/v1/orgs/${org.id}/sso/verify-domain`,
      { method: "POST", headers: { Authorization: "Bearer ops-secret", "Content-Type": "application/json" }, body: JSON.stringify({ force: true }) },
      env,
    );
    expect(forced.status).toBe(200);
    expect(await json<{ sso: { domain: string } }>(forced)).toMatchObject({ sso: { domain: "acme.test" } });
  });

  it("ignores an OIDC email the IdP marks unverified", () => {
    expect(
      emailFromClaims({ sub: "s", email: "a@acme.test", email_verified: false, iss: "i", aud: "a", exp: 1 }),
    ).toBeNull();
    expect(emailFromClaims({ sub: "s", email: "a@acme.test", email_verified: true, iss: "i", aud: "a", exp: 1 })).toBe(
      "a@acme.test",
    );
  });
});

describe("OIDC login flow", () => {
  it("redirects to the IdP with state, nonce, and PKCE, then JIT-logs in on callback", async () => {
    const exchanges: Array<{ code: string; verifier: string }> = [];
    const { app, store, dns, env } = makeSsoApp({
      now: () => 1_000,
      oidcHttp: recordingOidcHttp({ idToken: "ok-token", exchanges }),
      oidcVerifier: {
        async verifyIdToken({ idToken, nonce }) {
          if (idToken !== "ok-token") return { ok: false, error: "bad_signature" };
          return {
            ok: true,
            claims: {
              sub: "u1",
              email: "jit@acme.test",
              nonce,
              iss: "https://idp.example.test",
              aud: "client-1",
              exp: 10,
            },
          };
        },
      },
    });
    const { cookie } = await signup(app, env, "owner@example.com");
    const created = await json<{ org: { id: string; slug: string } }>(
      await app.request(
        "/v1/orgs",
        { method: "POST", headers: cookieHeaders(cookie), body: JSON.stringify({ name: "Acme" }) },
        env,
      ),
    );
    const put = await app.request(
      `/v1/orgs/${created.org.id}/sso`,
      {
        method: "PUT",
        headers: cookieHeaders(cookie),
        body: JSON.stringify({
          type: "oidc",
          issuer: "https://idp.example.test",
          client_id: "client-1",
          client_secret: "from-config",
          domain: "acme.test",
        }),
      },
      env,
    );
    expect(put.status).toBe(200);
    const publicCfg = await json<{
      sso: {
        has_client_secret: boolean;
        client_secret?: string;
        domain: string | null;
        domain_verified: boolean;
        pending_domain: string | null;
        domain_verification: { name: string; value: string } | null;
      };
    }>(put);
    expect(publicCfg.sso.has_client_secret).toBe(true);
    expect(publicCfg.sso.client_secret).toBeUndefined();
    expect(publicCfg.sso).toMatchObject({ domain: null, domain_verified: false, pending_domain: "acme.test" });
    const record = publicCfg.sso.domain_verification!;
    expect(record.name).toBe("_neuronpool-verify.acme.test");
    expect((await app.request("/sso/discover?email=jit@acme.test", {}, env)).status).toBe(404);

    const verifyPath = `/v1/orgs/${created.org.id}/sso/verify-domain`;
    const unverified = await app.request(verifyPath, { method: "POST", headers: cookieHeaders(cookie) }, env);
    expect(unverified.status).toBe(422);
    expect(await json<{ error: string }>(unverified)).toMatchObject({ error: "domain_unverified" });
    dns.set(record.name, ["unrelated", record.value]);
    const verified = await app.request(verifyPath, { method: "POST", headers: cookieHeaders(cookie) }, env);
    expect(verified.status).toBe(200);
    expect(await json<{ sso: { domain: string; domain_verified: boolean } }>(verified)).toMatchObject({
      sso: { domain: "acme.test", domain_verified: true },
    });

    const discover = await app.request("/sso/discover?email=jit@acme.test", {}, env);
    expect(discover.status).toBe(302);
    expect(discover.headers.get("location")).toBe(`/sso/${created.org.slug}/start`);

    const api = await app.request(
      "/v1/auth/sso",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "JIT@acme.test" }) },
      env,
    );
    expect(await json<{ redirect: string }>(api)).toMatchObject({ redirect: `/sso/${created.org.slug}/start` });

    const start = await app.request(`/sso/${created.org.slug}/start`, {}, env);
    expect(start.status).toBe(302);
    const loc = new URL(start.headers.get("location") ?? "", "https://idp.example.test");
    expect(loc.origin + loc.pathname).toBe("https://idp.example.test/authorize");
    expect(loc.searchParams.get("client_id")).toBe("client-1");
    expect(loc.searchParams.get("response_type")).toBe("code");
    expect(loc.searchParams.get("code_challenge_method")).toBe("S256");
    expect(loc.searchParams.get("code_challenge")).toBeTruthy();
    expect(loc.searchParams.get("nonce")).toBeTruthy();
    const state = loc.searchParams.get("state");
    expect(state).toBeTruthy();

    const cb = await app.request(`/sso/callback?code=auth-code&state=${state}`, begun(start), env);
    expect(cb.status).toBe(302);
    expect(cb.headers.get("location")).toBe("/dashboard");
    const session = sessionCookie(cb);
    expect(session.length).toBeGreaterThan(10);
    expect(exchanges).toHaveLength(1);
    expect(exchanges[0]?.code).toBe("auth-code");
    expect(exchanges[0]?.verifier.length).toBeGreaterThan(10);
    expect(exchanges[0]?.verifier).not.toBe(loc.searchParams.get("code_challenge"));

    const me = await json<{ account: { email: string; id: string } }>(
      await app.request("/v1/auth/me", { headers: { Cookie: `neuronpool_session=${session}` } }, env),
    );
    expect(me.account.email).toBe("jit@acme.test");
    const members = await store.listOrgMembers(created.org.id);
    expect(members.some((m) => m.account_id === me.account.id && m.role === "member")).toBe(true);
    const ssoAudit = await store.listAuditLog({ action: "auth.sso" });
    expect(ssoAudit).toHaveLength(1);
    expect(ssoAudit[0]).toMatchObject({
      actor_type: "account",
      actor_id: me.account.id,
      target_type: "account",
      target_id: me.account.id,
    });

    const start2 = await app.request(`/sso/${created.org.slug}/start`, {}, env);
    const loc2 = new URL(start2.headers.get("location") ?? "", "https://idp.example.test");
    const cb2 = await app.request(`/sso/callback?code=auth-code-2&state=${loc2.searchParams.get("state")}`, begun(start2), env);
    const me2 = await json<{ account: { id: string } }>(
      await app.request("/v1/auth/me", { headers: { Cookie: `neuronpool_session=${sessionCookie(cb2)}` } }, env),
    );
    expect(me2.account.id).toBe(me.account.id);
    expect(await store.getAccountByEmail("jit@acme.test")).toMatchObject({ id: me.account.id });
  });

  it("returns 401 for a bad signature or replayed/missing state", async () => {
    const { app, env, } = makeSsoApp({
      now: () => 1_000,
      oidcHttp: recordingOidcHttp({ idToken: "bad" }),
      oidcVerifier: {
        async verifyIdToken({ idToken }) {
          return idToken === "ok"
            ? {
                ok: true as const,
                claims: {
                  sub: "u",
                  email: "a@acme.test",
                  nonce: "n",
                  iss: "https://idp.example.test",
                  aud: "client-1",
                  exp: 10,
                },
              }
            : { ok: false as const, error: "bad_signature" };
        },
      },
    });
    const { cookie } = await signup(app, env, "owner@example.com");
    const { org } = await json<{ org: { id: string; slug: string } }>(
      await app.request(
        "/v1/orgs",
        { method: "POST", headers: cookieHeaders(cookie), body: JSON.stringify({ name: "Acme" }) },
        env,
      ),
    );
    await app.request(
      `/v1/orgs/${org.id}/sso`,
      {
        method: "PUT",
        headers: cookieHeaders(cookie),
        body: JSON.stringify({ type: "oidc", issuer: "https://idp.example.test", client_id: "client-1" }),
      },
      env,
    );

    const start = await app.request(`/sso/${org.slug}/start`, {}, env);
    const loc = new URL(start.headers.get("location") ?? "", "https://idp.example.test");
    const state = loc.searchParams.get("state");

    const bad = await app.request(`/sso/callback?code=x&state=${state}`, begun(start), env);
    expect(bad.status).toBe(401);
    expect(await json<{ error: string }>(bad)).toMatchObject({ error: "bad_signature" });

    const replay = await app.request(`/sso/callback?code=x&state=${state}`, begun(start), env);
    expect(replay.status).toBe(401);
    expect(await json<{ error: string }>(replay)).toMatchObject({ error: "invalid_state" });

    const missing = await app.request("/sso/callback?code=x&state=nope", {}, env);
    expect(missing.status).toBe(401);
  });

  it("404s SSO config GET/PUT for a non-member and forbids a member", async () => {
    const { app, env, } = makeSsoApp();
    const { cookie: owner } = await signup(app, env, "owner@example.com");
    const { cookie: member, body: mem } = await signup(app, env, "member@example.com");
    const { cookie: stranger } = await signup(app, env, "stranger@example.com");
    const { org } = await json<{ org: { id: string } }>(
      await app.request(
        "/v1/orgs",
        { method: "POST", headers: cookieHeaders(owner), body: JSON.stringify({ name: "Acme" }) },
        env,
      ),
    );
    await app.request(
      `/v1/orgs/${org.id}/members`,
      { method: "POST", headers: cookieHeaders(owner), body: JSON.stringify({ account_id: mem.account.id, role: "member" }) },
      env,
    );

    const asStranger = await app.request(`/v1/orgs/${org.id}/sso`, { headers: cookieHeaders(stranger) }, env);
    expect(asStranger.status).toBe(404);

    const asMember = await app.request(
      `/v1/orgs/${org.id}/sso`,
      { method: "PUT", headers: cookieHeaders(member), body: JSON.stringify({ type: "oidc", issuer: "https://idp.example.test", client_id: "c" }) },
      env,
    );
    expect(asMember.status).toBe(403);
  });
});

describe("SAML 2.0 SP", () => {
  async function rsaPair() {
    const pair = await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true,
      ["sign", "verify"],
    );
    if (!("privateKey" in pair)) throw new Error("expected CryptoKeyPair");
    return pair;
  }

  it("parses a signed fixture, accepts a valid assertion, and rejects unsigned/expired/bad-sig", async () => {
    const pair = await rsaPair();
    const pem = await exportSpkiPem(pair.publicKey);
    const now = Date.parse("2026-09-03T01:00:00.000Z");
    const audience = "https://neuronpool.example.test/sso/acme/saml/metadata";
    const xml = await buildSignedSamlResponse({
      privateKey: pair.privateKey,
      assertionId: "_assert-ok",
      nameId: "JIT@acme.test",
      audience,
      now,
    });
    const ok = await verifySamlAssertion({ xml, idpCertPem: pem, audience, now });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.email).toBe("jit@acme.test");

    const unsigned = xml.replace(/<ds:Signature[\s\S]*<\/ds:Signature>/, "");
    expect(await verifySamlAssertion({ xml: unsigned, idpCertPem: pem, audience, now })).toMatchObject({
      ok: false,
      error: "unsigned",
    });

    const expired = await verifySamlAssertion({ xml, idpCertPem: pem, audience, now: now + 10 * 60 * 1000 });
    expect(expired).toMatchObject({ ok: false, error: "expired" });

    const other = await rsaPair();
    const wrongPem = await exportSpkiPem(other.publicKey);
    expect(await verifySamlAssertion({ xml, idpCertPem: wrongPem, audience, now })).toMatchObject({
      ok: false,
      error: "bad_signature",
    });
  });

  it("rejects signature wrapping: forged content re-using a valid SignedInfo", async () => {
    const pair = await rsaPair();
    const pem = await exportSpkiPem(pair.publicKey);
    const now = Date.parse("2026-09-03T01:00:00.000Z");
    const audience = "https://neuronpool.example.test/sso/acme/saml/metadata";
    const legit = await buildSignedSamlResponse({
      privateKey: pair.privateKey,
      assertionId: "_assert-legit",
      nameId: "employee@acme.test",
      audience,
      now,
    });
    const signature = legit.match(/<ds:Signature[\s\S]*<\/ds:Signature>/)![0];
    const forged = legit.replace("employee@acme.test", "ceo@acme.test");
    const decoy = `<ds:Signature xmlns:ds="http://www.w3.org/2000/09/xmldsig#"><ds:DigestValue>AAAA</ds:DigestValue></ds:Signature>`;
    const wrapped = forged.replace(signature, `${decoy}${signature}`);
    expect(await verifySamlAssertion({ xml: wrapped, idpCertPem: pem, audience, now })).toMatchObject({ ok: false });

    expect(await verifySamlAssertion({ xml: forged, idpCertPem: pem, audience, now })).toMatchObject({
      ok: false,
      error: "bad_digest",
    });

    const twoAssertions = legit.replace(
      "</samlp:Response>",
      `<saml:Assertion ID="_evil"><saml:Subject><saml:NameID>ceo@acme.test</saml:NameID></saml:Subject></saml:Assertion></samlp:Response>`,
    );
    expect(await verifySamlAssertion({ xml: twoAssertions, idpCertPem: pem, audience, now })).toMatchObject({
      ok: false,
      error: "malformed",
    });

    const noAudience = legit.replace(/<saml:AudienceRestriction>[\s\S]*<\/saml:AudienceRestriction>/, "");
    expect(await verifySamlAssertion({ xml: noAudience, idpCertPem: pem, audience, now })).toMatchObject({ ok: false });
  });

  it("serves SP metadata, SP-initiated start, ACS JIT login, and rejects a replay", async () => {
    const pair = await rsaPair();
    const pem = await exportSpkiPem(pair.publicKey);
    const now = Date.parse("2026-09-03T01:00:00.000Z");
    const { app, store, env } = makeSsoApp({ now: () => now });
    const { cookie } = await signup(app, env, "owner@example.com");
    const { org } = await json<{ org: { id: string; slug: string } }>(
      await app.request(
        "/v1/orgs",
        { method: "POST", headers: cookieHeaders(cookie), body: JSON.stringify({ name: "Acme" }) },
        env,
      ),
    );
    const put = await app.request(
      `/v1/orgs/${org.id}/sso`,
      {
        method: "PUT",
        headers: cookieHeaders(cookie),
        body: JSON.stringify({
          type: "saml",
          issuer: "https://idp.example.test/sso",
          idp_cert: pem,
          domain: "acme.test",
        }),
      },
      env,
    );
    await verifySsoDomain(store, org.id, "acme.test");
    expect(put.status).toBe(200);
    expect(await json<{ sso: { type: string; has_idp_cert: boolean } }>(put)).toMatchObject({
      sso: { type: "saml", has_idp_cert: true },
    });

    const meta = await app.request(`/sso/${org.slug}/saml/metadata`, {}, env);
    expect(meta.status).toBe(200);
    const metaXml = await meta.text();
    expect(metaXml).toContain(samlSpEntityId(env.APP_URL, org.slug));
    expect(metaXml).toContain(`/sso/${org.slug}/saml/acs`);

    const start = await app.request(`/sso/${org.slug}/start`, {}, env);
    expect(start.status).toBe(302);
    const loc = new URL(start.headers.get("location") ?? "");
    expect(loc.origin + loc.pathname).toBe("https://idp.example.test/sso");
    expect(loc.searchParams.get("SAMLRequest")).toBeTruthy();
    expect(loc.searchParams.get("RelayState")).toBe(org.slug);

    const xml = await buildSignedSamlResponse({
      privateKey: pair.privateKey,
      assertionId: "_assert-login",
      inResponseTo: begun(start).request,
      nameId: "saml.user@acme.test",
      audience: samlSpEntityId(env.APP_URL, org.slug),
      now,
    });
    const encoded = btoa(xml);
    const answered = await app.request(
      `/sso/${org.slug}/saml/acs`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ SAMLResponse: encoded }) },
      env,
    );
    expect(answered.status).toBe(302);
    const acs = await finish(app, env, answered, start);
    expect(acs.status).toBe(302);
    expect(acs.headers.get("location")).toBe("/dashboard");
    const session = sessionCookie(acs);
    const me = await json<{ account: { email: string; id: string } }>(
      await app.request("/v1/auth/me", { headers: { Cookie: `neuronpool_session=${session}` } }, env),
    );
    expect(me.account.email).toBe("saml.user@acme.test");
    expect(await store.getOrgMembership(org.id, me.account.id)).toMatchObject({ role: "member" });
    const acsAudit = await store.listAuditLog({ action: "auth.sso" });
    expect(acsAudit).toHaveLength(1);
    expect(acsAudit[0]).toMatchObject({
      actor_type: "account",
      actor_id: me.account.id,
      org_id: org.id,
      target_id: me.account.id,
    });
    expect(JSON.stringify(acsAudit)).not.toContain(encoded);

    const replay = await app.request(
      `/sso/${org.slug}/saml/acs`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ SAMLResponse: encoded }) },
      env,
    );
    expect(replay.status).toBe(401);
    expect(await json<{ error: string }>(replay)).toMatchObject({ error: "replayed" });
  });
});


async function expectSsoHtmlError(res: Response, status: number, copy: string, code: string): Promise<string> {
  expect(res.status).toBe(status);
  expect(res.headers.get("content-type")).toContain("text/html");
  expect(res.headers.get("cache-control")).toBe("no-store");
  const page = await res.text();
  expect(page).toContain("Company Sign-In Failed");
  expect(page).toMatch(/href="\/login(?:\?next=[^"]+)?"/);
  expect(page).not.toContain(`>${code}<`);
  expect(page).not.toContain(`"error":"${code}"`);
  expect(page.trimStart().startsWith("{")).toBe(false);
  return page;
}

describe("HTML SSO hop failures", () => {
  it("discover unknown domain is JSON without Accept and HTML with text/html", async () => {
    const { app, env, } = makeSsoApp();
    const asJson = await app.request("/sso/discover?email=nobody@unknown.test", {}, env);
    expect(asJson.status).toBe(404);
    expect(await json<{ error: string }>(asJson)).toMatchObject({ error: "sso_not_configured" });

    const asHtml = await app.request("/sso/discover?email=nobody@unknown.test", { headers: HTML_ACCEPT }, env);
    const page = await expectSsoHtmlError(
      asHtml,
      404,
      "SSO is not configured. Sign in again, or ask your organization admin.",
      "sso_not_configured",
    );
    expect(page).not.toContain("No organization SSO is configured for that email domain.");
  });

  it("start missing org or missing config is HTML for browsers", async () => {
    const { app, env, } = makeSsoApp();
    const missingOrg = await app.request("/sso/no-such-org/start", { headers: HTML_ACCEPT }, env);
    await expectSsoHtmlError(missingOrg, 404, "That is not available.", "not_found");

    const { cookie } = await signup(app, env, "owner@example.com");
    const { org } = await json<{ org: { slug: string } }>(
      await app.request(
        "/v1/orgs",
        { method: "POST", headers: cookieHeaders(cookie), body: JSON.stringify({ name: "Acme" }) },
        env,
      ),
    );
    const missingCfg = await app.request(`/sso/${org.slug}/start`, { headers: HTML_ACCEPT }, env);
    await expectSsoHtmlError(
      missingCfg,
      404,
      "SSO is not configured. Sign in again, or ask your organization admin.",
      "sso_not_configured",
    );

    const asJson = await app.request(`/sso/${org.slug}/start`, {}, env);
    expect(asJson.status).toBe(404);
    expect(await json<{ error: string }>(asJson)).toMatchObject({ error: "sso_not_configured" });
  });

  it("callback invalid_state and bad_signature are HTML for browsers", async () => {
    const { app, env, } = makeSsoApp({
      now: () => 1_000,
      oidcHttp: recordingOidcHttp({ idToken: "bad" }),
      oidcVerifier: {
        async verifyIdToken() {
          return { ok: false as const, error: "bad_signature" };
        },
      },
    });
    const { cookie } = await signup(app, env, "owner@example.com");
    const { org } = await json<{ org: { id: string; slug: string } }>(
      await app.request(
        "/v1/orgs",
        { method: "POST", headers: cookieHeaders(cookie), body: JSON.stringify({ name: "Acme" }) },
        env,
      ),
    );
    await app.request(
      `/v1/orgs/${org.id}/sso`,
      {
        method: "PUT",
        headers: cookieHeaders(cookie),
        body: JSON.stringify({ type: "oidc", issuer: "https://idp.example.test", client_id: "client-1" }),
      },
      env,
    );

    const missing = await app.request("/sso/callback?code=x&state=nope", { headers: HTML_ACCEPT }, env);
    await expectSsoHtmlError(
      missing,
      401,
      "This sign-in link is expired or already used. Sign in again.",
      "invalid_state",
    );

    const start = await app.request(`/sso/${org.slug}/start`, {}, env);
    const loc = new URL(start.headers.get("location") ?? "", "https://idp.example.test");
    const state = loc.searchParams.get("state");
    const bad = await app.request(`/sso/callback?code=x&state=${state}`, { headers: { ...HTML_ACCEPT, ...begun(start).headers } }, env);
    await expectSsoHtmlError(
      bad,
      401,
      "The identity provider response could not be verified. Sign in again.",
      "bad_signature",
    );
  });

  it("ACS replay is HTML when Accept is text/html and JSON otherwise", async () => {
    const pair = await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true,
      ["sign", "verify"],
    );
    if (!("privateKey" in pair)) throw new Error("expected CryptoKeyPair");
    const pem = await exportSpkiPem(pair.publicKey);
    const now = Date.parse("2026-09-03T01:00:00.000Z");
    const { app, env, store } = makeSsoApp({ now: () => now });
    const { cookie } = await signup(app, env, "owner@example.com");
    const { org } = await json<{ org: { id: string; slug: string } }>(
      await app.request(
        "/v1/orgs",
        { method: "POST", headers: cookieHeaders(cookie), body: JSON.stringify({ name: "Acme" }) },
        env,
      ),
    );
    await app.request(
      `/v1/orgs/${org.id}/sso`,
      {
        method: "PUT",
        headers: cookieHeaders(cookie),
        body: JSON.stringify({
          type: "saml",
          issuer: "https://idp.example.test/sso",
          idp_cert: pem,
          domain: "acme.test",
        }),
      },
      env,
    );
    await verifySsoDomain(store, org.id, "acme.test");
    const xml = await buildSignedSamlResponse({
      privateKey: pair.privateKey,
      assertionId: "_assert-html-replay",
      inResponseTo: "_asked",
      nameId: "saml.html@acme.test",
      audience: samlSpEntityId(env.APP_URL, org.slug),
      now,
    });
    const encoded = btoa(xml);
    const first = await app.request(
      `/sso/${org.slug}/saml/acs`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ SAMLResponse: encoded }) },
      env,
    );
    expect(first.status).toBe(302);

    const replayJson = await app.request(
      `/sso/${org.slug}/saml/acs`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ SAMLResponse: encoded }) },
      env,
    );
    expect(replayJson.status).toBe(401);
    expect(await json<{ error: string }>(replayJson)).toMatchObject({ error: "replayed" });

    const replayHtml = await app.request(
      `/sso/${org.slug}/saml/acs`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "text/html" },
        body: JSON.stringify({ SAMLResponse: encoded }),
      },
      env,
    );
    await expectSsoHtmlError(replayHtml, 401, "This sign-in assertion was already used. Sign in again.", "replayed");
  });
});

describe("HTML SSO next", () => {
  it("OIDC start carries a same-app next through callback and drops open redirects", async () => {
    const exchanges: Array<{ code: string; verifier: string }> = [];
    const { app, env, store } = makeSsoApp({
      now: () => 1_000,
      oidcHttp: recordingOidcHttp({ idToken: "ok-token", exchanges }),
      oidcVerifier: {
        async verifyIdToken({ nonce }) {
          return {
            ok: true,
            claims: {
              sub: "u1",
              email: "jit@acme.test",
              nonce,
              iss: "https://idp.example.test",
              aud: "client-1",
              exp: 10,
            },
          };
        },
      },
    });
    const { cookie } = await signup(app, env, "owner@example.com");
    const { org } = await json<{ org: { id: string; slug: string } }>(
      await app.request(
        "/v1/orgs",
        { method: "POST", headers: cookieHeaders(cookie), body: JSON.stringify({ name: "Acme" }) },
        env,
      ),
    );
    await app.request(
      `/v1/orgs/${org.id}/sso`,
      {
        method: "PUT",
        headers: cookieHeaders(cookie),
        body: JSON.stringify({ type: "oidc", issuer: "https://idp.example.test", client_id: "client-1", domain: "acme.test" }),
      },
      env,
    );
    await verifySsoDomain(store, org.id, "acme.test");

    const discover = await app.request("/sso/discover?email=jit@acme.test&next=%2Fdevice", {}, env);
    expect(discover.headers.get("location")).toBe(`/sso/${org.slug}/start?next=%2Fdevice`);

    const start = await app.request(`/sso/${org.slug}/start?next=%2Fdevice`, {}, env);
    expect(start.status).toBe(302);
    const loc = new URL(start.headers.get("location") ?? "", "https://idp.example.test");
    const state = loc.searchParams.get("state") ?? "";
    expect(state).toContain(".");
    const cb = await app.request(`/sso/callback?code=auth-code&state=${encodeURIComponent(state)}`, begun(start), env);
    expect(cb.status).toBe(302);
    expect(cb.headers.get("location")).toBe("/device");

    const evilStart = await app.request(`/sso/${org.slug}/start?next=https%3A%2F%2Fevil.example%2Fphish`, {}, env);
    const evilLoc = new URL(evilStart.headers.get("location") ?? "", "https://idp.example.test");
    expect(evilLoc.searchParams.get("state") ?? "").not.toContain(".");
    const evilCb = await app.request(
      `/sso/callback?code=auth-code-2&state=${evilLoc.searchParams.get("state")}`,
      begun(evilStart),
      env,
    );
    expect(evilCb.headers.get("location")).toBe("/dashboard");

    const fail = await app.request(`/sso/${org.slug}/start?next=%2Fdevice`, { headers: HTML_ACCEPT }, env);
    const missing = await app.request("/sso/no-such-org/start?next=%2Fdevice", { headers: HTML_ACCEPT }, env);
    const page = await expectSsoHtmlError(missing, 404, "That is not available.", "not_found");
    expect(page).toContain(`href="${loginRedirect("/device")}"`);
    expect(fail.status).toBe(302);
  });

  it("SAML RelayState carries a same-app next through ACS", async () => {
    const pair = await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true,
      ["sign", "verify"],
    );
    if (!("privateKey" in pair)) throw new Error("expected CryptoKeyPair");
    const pem = await exportSpkiPem(pair.publicKey);
    const now = Date.parse("2026-09-03T01:00:00.000Z");
    const { app, env, store } = makeSsoApp({ now: () => now });
    const { cookie } = await signup(app, env, "owner@example.com");
    const { org } = await json<{ org: { id: string; slug: string } }>(
      await app.request(
        "/v1/orgs",
        { method: "POST", headers: cookieHeaders(cookie), body: JSON.stringify({ name: "Acme" }) },
        env,
      ),
    );
    await app.request(
      `/v1/orgs/${org.id}/sso`,
      {
        method: "PUT",
        headers: cookieHeaders(cookie),
        body: JSON.stringify({
          type: "saml",
          issuer: "https://idp.example.test/sso",
          idp_cert: pem,
          domain: "acme.test",
        }),
      },
      env,
    );
    await verifySsoDomain(store, org.id, "acme.test");

    const start = await app.request(`/sso/${org.slug}/start?next=%2Fdevice`, {}, env);
    const loc = new URL(start.headers.get("location") ?? "");
    expect(loc.searchParams.get("RelayState")).toBe("/device");

    const xml = await buildSignedSamlResponse({
      privateKey: pair.privateKey,
      assertionId: "_assert-next",
      inResponseTo: begun(start).request,
      nameId: "saml.next@acme.test",
      audience: samlSpEntityId(env.APP_URL, org.slug),
      now,
    });
    const encoded = btoa(xml);
    const answered = await app.request(
      `/sso/${org.slug}/saml/acs`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ SAMLResponse: encoded, RelayState: "/device" }),
      },
      env,
    );
    expect(answered.status).toBe(302);
    expect((await finish(app, env, answered, start)).headers.get("location")).toBe("/device");

    const evilXml = await buildSignedSamlResponse({
      privateKey: pair.privateKey,
      assertionId: "_assert-evil",
      inResponseTo: begun(start).request,
      nameId: "saml.evil@acme.test",
      audience: samlSpEntityId(env.APP_URL, org.slug),
      now,
    });
    const evilAcs = await app.request(
      `/sso/${org.slug}/saml/acs`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ SAMLResponse: btoa(evilXml), RelayState: "https://evil.example/phish" }),
      },
      env,
    );
    expect((await finish(app, env, evilAcs, start)).headers.get("location")).toBe("/dashboard");

    const replayHtml = await app.request(
      `/sso/${org.slug}/saml/acs`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "text/html" },
        body: JSON.stringify({ SAMLResponse: encoded, RelayState: "/device" }),
      },
      env,
    );
    const page = await expectSsoHtmlError(
      replayHtml,
      401,
      "This sign-in assertion was already used. Sign in again.",
      "replayed",
    );
    expect(page).toContain(`href="${loginRedirect("/device")}"`);
  });
});

