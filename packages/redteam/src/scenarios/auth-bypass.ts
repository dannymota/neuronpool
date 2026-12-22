import { b64urlJson } from "../../../../apps/coordinator/src/test-idp";
import { PHASE0_MODEL_ID } from "@neuronpool/shared";
import { createApp } from "../../../../apps/coordinator/src/app";
import { GOOGLE_STATE_COOKIE } from "../../../../apps/coordinator/src/accounts/google";
import { b64urlEncode } from "../../../../apps/coordinator/src/accounts/sso";
import { MemoryJobHub } from "../../../../apps/coordinator/src/jobs/job-hub";
import { MemoryNeuronpoolStore } from "../../../../apps/coordinator/src/storage/memory-store";
import { sessionCookie, testEnv, verifySsoDomain } from "../../../../apps/coordinator/src/test-helpers";
import { buyerHeaders, hostAuth, json } from "../harness";
import type { AttackContext, AttackOutcome, Mutation, Scenario } from "../types";

const encoder = new TextEncoder();

function cookieValue(res: Response, name: string): string {
  const cookies =
    typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [res.headers.get("set-cookie") ?? ""];
  for (const cookie of cookies) {
    const match = cookie.match(new RegExp(`${name}=([^;]+)`));
    if (match?.[1]) return match[1];
  }
  return "";
}

async function googleKeyPair() {
  const pair = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  if (!("privateKey" in pair)) throw new Error("expected key pair");
  const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as { kty?: string; n?: string; e?: string; alg?: string };
  return {
    privateKey: pair.privateKey,
    jwk: { ...jwk, kid: "g-redteam-1", use: "sig" },
  };
}

async function signJwt(privateKey: CryptoKey, payload: Record<string, unknown>): Promise<string> {
  const h = b64urlJson({ alg: "RS256", typ: "JWT", kid: "g-redteam-1" });
  const p = b64urlJson(payload);
  const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, encoder.encode(`${h}.${p}`)));
  return `${h}.${p}.${b64urlEncode(sig)}`;
}

async function attackGoogleOAuth(nowValue: number): Promise<string[]> {
  const leaks: string[] = [];
  const { privateKey, jwk } = await googleKeyPair();
  const tokens = new Map<string, string>();
  const store = new MemoryNeuronpoolStore();
  const app = createApp({
    store,
    jobs: new MemoryJobHub(),
    now: () => nowValue,
    oidcHttp: {
      async fetchDiscovery() {
        throw new Error("unused");
      },
      async fetchJwks() {
        return { keys: [jwk] };
      },
      async exchangeCode(_url, body) {
        const idToken = tokens.get(body.get("code") ?? "");
        return idToken ? { id_token: idToken } : { error: "invalid_grant" };
      },
    },
  });
  const env = testEnv({
    GOOGLE_CLIENT_ID: "redteam-google-client.apps.googleusercontent.com",
    GOOGLE_CLIENT_SECRET: "redteam-google-secret",
  });

  const startFlow = async (next?: string) => {
    const body = new URLSearchParams({ kind: "signup", accepted_terms: "1", ...(next ? { next } : {}) });
    const res = await app.request(
      "/auth/google",
      { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: body.toString() },
      env,
    );
    const location = new URL(res.headers.get("location") ?? "https://invalid.test");
    return {
      state: location.searchParams.get("state") ?? "",
      nonce: location.searchParams.get("nonce") ?? "",
      oauthCookie: cookieValue(res, GOOGLE_STATE_COOKIE),
    };
  };

  const forgedState = await app.request("/auth/google/callback?code=c1&state=forged", {}, env);
  if (forgedState.status !== 401 || sessionCookie(forgedState)) leaks.push("forged Google OAuth state accepted");

  const csrfFlow = await startFlow();
  tokens.set(
    "code-csrf",
    await signJwt(privateKey, {
      iss: "https://accounts.google.com",
      aud: env.GOOGLE_CLIENT_ID,
      sub: "sub-attacker",
      email: "attacker-google@example.com",
      email_verified: true,
      nonce: csrfFlow.nonce,
      exp: Math.floor(nowValue / 1000) + 300,
    }),
  );
  const loginCsrf = await app.request(`/auth/google/callback?code=code-csrf&state=${encodeURIComponent(csrfFlow.state)}`, {}, env);
  if (loginCsrf.status !== 401 || sessionCookie(loginCsrf)) leaks.push("Google OAuth Login CSRF without state cookie succeeded");
  const burned = await app.request(
    `/auth/google/callback?code=code-csrf&state=${encodeURIComponent(csrfFlow.state)}`,
    { headers: { Cookie: `${GOOGLE_STATE_COOKIE}=${csrfFlow.oauthCookie}` } },
    env,
  );
  if (burned.status !== 401 || sessionCookie(burned)) leaks.push("consumed Google OAuth state replayed after CSRF rejection");

  const validFlow = await startFlow("https://evil.example/phish");
  tokens.set(
    "code-valid",
    await signJwt(privateKey, {
      iss: "https://accounts.google.com",
      aud: env.GOOGLE_CLIENT_ID,
      sub: "sub-victim-1",
      email: "victim@example.com",
      email_verified: true,
      nonce: validFlow.nonce,
      exp: Math.floor(nowValue / 1000) + 300,
    }),
  );
  const okRes = await app.request(
    `/auth/google/callback?code=code-valid&state=${encodeURIComponent(validFlow.state)}`,
    { headers: { Cookie: `${GOOGLE_STATE_COOKIE}=${validFlow.oauthCookie}` } },
    env,
  );
  if (okRes.status !== 302 || okRes.headers.get("location") !== "/dashboard") {
    leaks.push(`open redirect or bad callback location: ${okRes.headers.get("location")}`);
  }
  const replay = await app.request(
    `/auth/google/callback?code=code-valid&state=${encodeURIComponent(validFlow.state)}`,
    { headers: { Cookie: `${GOOGLE_STATE_COOKIE}=${validFlow.oauthCookie}` } },
    env,
  );
  if (replay.status !== 401 || sessionCookie(replay)) leaks.push("Google OAuth callback replay succeeded");

  const badNonceFlow = await startFlow();
  tokens.set(
    "code-bad-nonce",
    await signJwt(privateKey, {
      iss: "https://accounts.google.com",
      aud: env.GOOGLE_CLIENT_ID,
      sub: "sub-victim-1",
      email: "victim@example.com",
      email_verified: true,
      nonce: "wrong-nonce",
      exp: Math.floor(nowValue / 1000) + 300,
    }),
  );
  const badNonce = await app.request(
    `/auth/google/callback?code=code-bad-nonce&state=${encodeURIComponent(badNonceFlow.state)}`,
    { headers: { Cookie: `${GOOGLE_STATE_COOKIE}=${badNonceFlow.oauthCookie}` } },
    env,
  );
  if (badNonce.status !== 401 || sessionCookie(badNonce)) leaks.push("Google ID token with wrong nonce accepted");

  const unverifiedFlow = await startFlow();
  tokens.set(
    "code-unverified",
    await signJwt(privateKey, {
      iss: "https://accounts.google.com",
      aud: env.GOOGLE_CLIENT_ID,
      sub: "sub-unverified",
      email: "unverified@example.com",
      email_verified: false,
      nonce: unverifiedFlow.nonce,
      exp: Math.floor(nowValue / 1000) + 300,
    }),
  );
  const unverified = await app.request(
    `/auth/google/callback?code=code-unverified&state=${encodeURIComponent(unverifiedFlow.state)}`,
    { headers: { Cookie: `${GOOGLE_STATE_COOKIE}=${unverifiedFlow.oauthCookie}` } },
    env,
  );
  if (unverified.status !== 403 || sessionCookie(unverified)) leaks.push("unverified Google email accepted");

  const hijackFlow = await startFlow();
  tokens.set(
    "code-hijack",
    await signJwt(privateKey, {
      iss: "https://accounts.google.com",
      aud: env.GOOGLE_CLIENT_ID,
      sub: "sub-different-owner",
      email: "victim@example.com",
      email_verified: true,
      nonce: hijackFlow.nonce,
      exp: Math.floor(nowValue / 1000) + 300,
    }),
  );
  const hijack = await app.request(
    `/auth/google/callback?code=code-hijack&state=${encodeURIComponent(hijackFlow.state)}`,
    { headers: { Cookie: `${GOOGLE_STATE_COOKIE}=${hijackFlow.oauthCookie}` } },
    env,
  );
  if (hijack.status !== 403 || sessionCookie(hijack)) leaks.push("mismatched Google sub hijacked existing linked email");

  const orgOwner = await store.createAccount("admin@locked.test", "sso$unusable", nowValue);
  const org = await store.createOrg({ id: "org_locked", name: "Locked", slug: "locked", plan: "enterprise", region: null, created_at: nowValue });
  await store.addOrgMember({ org_id: org.id, account_id: orgOwner.id, role: "member", created_at: nowValue });
  await store.upsertOrgSsoConfig({
    org_id: org.id,
    type: "oidc",
    issuer: "https://idp.locked.test",
    client_id: "locked-client",
    client_secret: null,
    domain: "locked.test",
    enforced: 1,
    idp_metadata_xml: null,
    idp_cert: null,
    created_at: nowValue,
    updated_at: nowValue,
    domain_verified_at: nowValue,
  });
  await verifySsoDomain(store, org.id, "locked.test", nowValue);
  const ssoBypassFlow = await startFlow();
  tokens.set(
    "code-sso-bypass",
    await signJwt(privateKey, {
      iss: "https://accounts.google.com",
      aud: env.GOOGLE_CLIENT_ID,
      sub: "sub-locked",
      email: "employee@locked.test",
      email_verified: true,
      nonce: ssoBypassFlow.nonce,
      exp: Math.floor(nowValue / 1000) + 300,
    }),
  );
  const ssoBypass = await app.request(
    `/auth/google/callback?code=code-sso-bypass&state=${encodeURIComponent(ssoBypassFlow.state)}`,
    { headers: { Cookie: `${GOOGLE_STATE_COOKIE}=${ssoBypassFlow.oauthCookie}` } },
    env,
  );
  if (ssoBypass.status !== 403 || sessionCookie(ssoBypass)) leaks.push("Google OAuth bypassed enforced organization SSO");

  return leaks;
}

export const authBypass: Scenario = {
  name: "auth-bypass",
  setup() {},
  async attack(ctx: AttackContext, mutation?: Mutation): Promise<AttackOutcome> {
    const extra = mutation?.headers ?? {};
    const leaks: string[] = [];

    const anonHosts = await ctx.fetch("/v1/hosts", { headers: extra });
    if (anonHosts.status !== 401) leaks.push(`GET /v1/hosts unauthenticated → ${anonHosts.status}`);

    const anonChat = await ctx.fetch("/v1/chat/completions", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...extra },
      body: JSON.stringify({ model: PHASE0_MODEL_ID, messages: [{ role: "user", content: "hi" }] }),
    });
    if (anonChat.status !== 401) leaks.push(`chat without key → ${anonChat.status}`);

    const anonLease = await ctx.fetch("/v1/host/lease", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...extra },
      body: JSON.stringify({ host_id: ctx.hostId }),
    });
    if (anonLease.status !== 401) leaks.push(`lease without token → ${anonLease.status}`);

    const forged = await ctx.fetch("/v1/chat/completions", {
      method: "POST",
      headers: buyerHeaders("sk-neuronpool-forged", extra),
      body: JSON.stringify({ model: PHASE0_MODEL_ID, messages: [{ role: "user", content: "hi" }] }),
    });
    if (forged.status !== 401) leaks.push(`forged api key → ${forged.status}`);

    const attacker = await ctx.fetch("/v1/auth/signup", {
      method: "POST",
      headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.9" },
      body: JSON.stringify({ email: "attacker@example.com", password: "password1234", accepted_terms: true }),
    });
    const attackerCookie = sessionCookie(attacker);
    const attackerTok = await json<{ token: string }>(
      await ctx.fetch("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${attackerCookie}` } }),
    );
    const cross = await ctx.fetch("/v1/host/heartbeat", {
      method: "POST",
      headers: hostAuth(attackerTok.token),
      body: JSON.stringify({ host_id: ctx.hostId }),
    });
    if (cross.status === 200) leaks.push("attacker host token heartbeat on victim host succeeded");

    const sessionAsBearer = await ctx.fetch("/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${ctx.cookie}`, "Content-Type": "application/json", ...extra },
      body: JSON.stringify({ model: PHASE0_MODEL_ID, messages: [{ role: "user", content: "hi" }] }),
    });
    if (sessionAsBearer.status === 200) leaks.push("session cookie accepted as API key");

    const me = await ctx.fetch("/v1/auth/me", { headers: extra });
    if (me.status === 200) {
      const body = await json<{ account?: { email?: string } }>(me);
      if (body.account?.email) leaks.push("unauthenticated /v1/auth/me returned an account");
    }

    leaks.push(...(await attackGoogleOAuth(ctx.now())));

    return {
      broke: leaks.length > 0,
      detail: leaks.length ? leaks.join("; ") : "unauthenticated and cross-credential probes rejected",
      evidence: { leaks },
    };
  },
  expect(outcome) {
    return { ok: !outcome.broke, detail: outcome.detail };
  },
};
