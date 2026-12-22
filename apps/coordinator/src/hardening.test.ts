import { describe, expect, it } from "vitest";
import {
  HSTS_HEADER_VALUE,
  MAX_MESSAGES,
  MAX_QUESTION_BYTES,
  SECURITY_HEADERS,
  applySecurityHeaders,
  hasSessionCookie,
  inspectRequest,
  isChatPath,
  isCookieMutationPath,
  isCrossSiteRequest,
  isHttpsAppUrl,
  messageCount,
  originOf,
  securityHeaders,
} from "./hardening";
import { creditAccount } from "./billing/metering";
import { json, makeApp, signup, testEnv } from "./test-helpers";

const APP_URL = "https://neuronpool.example.test";

function baseInput(overrides: Partial<Parameters<typeof inspectRequest>[0]> = {}) {
  return {
    method: "POST",
    path: "/v1/api-keys",
    url: `${APP_URL}/v1/api-keys`,
    appUrl: APP_URL,
    contentLength: undefined,
    origin: undefined,
    secFetchSite: undefined,
    cookie: undefined,
    ...overrides,
  };
}

describe("hardening helpers", () => {
  it("counts messages and identifies chat / cookie-mutation paths", () => {
    expect(messageCount({ messages: [{ role: "user", content: "a" }, { role: "user", content: "b" }] })).toBe(2);
    expect(messageCount({ messages: [] })).toBe(0);
    expect(messageCount({})).toBe(0);
    expect(isChatPath("/v1/chat/completions")).toBe(true);
    expect(isChatPath("/v1/messages/")).toBe(true);
    expect(isChatPath("/v1/completions")).toBe(true);
    expect(isChatPath("/v1/responses")).toBe(true);
    expect(isChatPath("/v1/api-keys")).toBe(false);
    expect(isCookieMutationPath("POST", "/cashout")).toBe(true);
    expect(isCookieMutationPath("POST", "/logout")).toBe(true);
    expect(isCookieMutationPath("POST", "/v1/auth/logout")).toBe(true);
    expect(isCookieMutationPath("POST", "/login")).toBe(true);
    expect(isCookieMutationPath("POST", "/signup")).toBe(true);
    expect(isCookieMutationPath("POST", "/v1/auth/login")).toBe(true);
    expect(isCookieMutationPath("POST", "/v1/auth/signup")).toBe(true);
    expect(isCookieMutationPath("GET", "/login")).toBe(false);
    expect(isCookieMutationPath("POST", "/api-keys")).toBe(true);
    expect(isCookieMutationPath("POST", "/v1/api-keys")).toBe(true);
    expect(isCookieMutationPath("DELETE", "/v1/host-tokens/tok_1")).toBe(true);
    expect(isCookieMutationPath("POST", "/v1/pools")).toBe(true);
    expect(isCookieMutationPath("POST", "/pools")).toBe(true);
    expect(isCookieMutationPath("POST", "/pools/p1/split-mode")).toBe(true);
    expect(isCookieMutationPath("POST", "/usdc-payout")).toBe(true);
    expect(isCookieMutationPath("POST", "/auto-payout")).toBe(true);
    expect(isCookieMutationPath("POST", "/checkout")).toBe(true);
    expect(isCookieMutationPath("POST", "/v1/checkout")).toBe(true);
    expect(isCookieMutationPath("POST", "/connect/onboard")).toBe(true);
    expect(isCookieMutationPath("POST", "/v1/billing/invoice")).toBe(true);
    expect(isCookieMutationPath("POST", "/org/members")).toBe(true);
    expect(isCookieMutationPath("POST", "/org/pilot")).toBe(true);
    expect(isCookieMutationPath("POST", "/v1/orgs")).toBe(true);
    expect(isCookieMutationPath("PUT", "/v1/orgs/o1/policy")).toBe(true);
    expect(isCookieMutationPath("POST", "/v1/referral/apply")).toBe(true);
    expect(isCookieMutationPath("POST", "/v1/hosts/h1/revoke")).toBe(true);
    expect(isCookieMutationPath("POST", "/v1/hosts/h1/sell-idle")).toBe(true);
    expect(isCookieMutationPath("PATCH", "/v1/pools/p1")).toBe(true);
    expect(isCookieMutationPath("POST", "/join/abc")).toBe(true);
    expect(isCookieMutationPath("POST", "/device/approve")).toBe(true);
    expect(isCookieMutationPath("POST", "/device/deny")).toBe(true);
    expect(isCookieMutationPath("POST", "/v1/account/delete")).toBe(true);
    expect(isCookieMutationPath("GET", "/v1/account/export")).toBe(false);
    expect(isCookieMutationPath("GET", "/device")).toBe(false);
    expect(isCookieMutationPath("GET", "/v1/api-keys")).toBe(false);
    expect(isCookieMutationPath("GET", "/v1/host-tokens")).toBe(false);
    expect(isCookieMutationPath("POST", "/v1/chat/completions")).toBe(false);
    expect(isCookieMutationPath("POST", "/sso/acme/saml/acs")).toBe(false);
    expect(isCookieMutationPath("POST", "/scim/v2/Users")).toBe(false);
    expect(isCookieMutationPath("POST", "/v1/host/heartbeat")).toBe(false);
    expect(isCookieMutationPath("POST", "/v1/stripe/webhook")).toBe(false);
    expect(hasSessionCookie("neuronpool_session=abc")).toBe(true);
    expect(hasSessionCookie("other=1")).toBe(false);
  });

  it("treats a mismatching Origin or Sec-Fetch-Site: cross-site as cross-site", () => {
    expect(originOf(APP_URL)).toBe(APP_URL);
    expect(
      isCrossSiteRequest({
        url: `${APP_URL}/v1/api-keys`,
        appUrl: APP_URL,
        origin: "https://evil.example",
        secFetchSite: undefined,
      }),
    ).toBe(true);
    expect(
      isCrossSiteRequest({
        url: `${APP_URL}/v1/api-keys`,
        appUrl: APP_URL,
        origin: APP_URL,
        secFetchSite: undefined,
      }),
    ).toBe(false);
    expect(
      isCrossSiteRequest({
        url: `${APP_URL}/v1/api-keys`,
        appUrl: APP_URL,
        origin: undefined,
        secFetchSite: "cross-site",
      }),
    ).toBe(true);
    expect(
      isCrossSiteRequest({
        url: `${APP_URL}/v1/api-keys`,
        appUrl: APP_URL,
        origin: undefined,
        secFetchSite: "same-origin",
      }),
    ).toBe(false);
  });

  it("rejects oversized Content-Length and too many messages", () => {
    const chat = { path: "/v1/chat/completions", url: `${APP_URL}/v1/chat/completions` };
    const oversize = inspectRequest(baseInput({ ...chat, contentLength: String(MAX_QUESTION_BYTES + 1) }));
    expect(oversize?.status).toBe(413);
    expect(oversize?.body.error.message).toBe("payload_too_large");

    const okSize = inspectRequest(baseInput({ ...chat, contentLength: String(MAX_QUESTION_BYTES) }));
    expect(okSize).toBeNull();

    const tooMany = inspectRequest(
      baseInput({ path: "/v1/chat/completions", url: `${APP_URL}/v1/chat/completions` }),
      { messages: Array.from({ length: MAX_MESSAGES + 1 }, () => ({ role: "user", content: "x" })) },
    );
    expect(tooMany?.status).toBe(413);
    expect(tooMany?.body.error.message).toBe("too_many_messages");

    const okMessages = inspectRequest(
      baseInput({ path: "/v1/chat/completions", url: `${APP_URL}/v1/chat/completions` }),
      { messages: Array.from({ length: MAX_MESSAGES }, () => ({ role: "user", content: "x" })) },
    );
    expect(okMessages).toBeNull();
  });

  it("rejects cross-site cookie mutations and allows missing Origin", () => {
    const cookie = "neuronpool_session=sess";
    const cross = inspectRequest(baseInput({ cookie, origin: "https://evil.example" }));
    expect(cross?.status).toBe(403);
    expect(cross?.body.error.message).toBe("forbidden_origin");

    const same = inspectRequest(baseInput({ cookie, origin: APP_URL }));
    expect(same).toBeNull();

    const missing = inspectRequest(baseInput({ cookie }));
    expect(missing).toBeNull();

    const noCookie = inspectRequest(baseInput({ origin: "https://evil.example" }));
    expect(noCookie).toBeNull();

    const loginSwap = inspectRequest(
      baseInput({ path: "/login", url: `${APP_URL}/login`, cookie, origin: "https://evil.example" }),
    );
    expect(loginSwap?.status).toBe(403);
    const anonLogin = inspectRequest(
      baseInput({ path: "/login", url: `${APP_URL}/login`, origin: "https://evil.example" }),
    );
    expect(anonLogin?.status).toBe(403);
  });
});

describe("request hardening", () => {
  it("rejects an oversized body with 413", async () => {
    const { app, env } = makeApp();
    const body = "x".repeat(MAX_QUESTION_BYTES + 1);
    const res = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": String(MAX_QUESTION_BYTES + 1) },
        body,
      },
      env,
    );
    expect(res.status).toBe(413);
    expect(await json(res)).toMatchObject({
      error: { code: "payload_too_large", type: "invalid_request_error" },
    });
  });

  it("rejects more than 256 messages with 413", async () => {
    const { app, env } = makeApp();
    const res = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "neuronpool-tiny-chat",
          messages: Array.from({ length: MAX_MESSAGES + 1 }, (_, i) => ({ role: "user", content: `m${i}` })),
        }),
      },
      env,
    );
    expect(res.status).toBe(413);
    expect(await json(res)).toMatchObject({
      error: { code: "too_many_messages", type: "invalid_request_error" },
    });
  });

  it("rejects a cross-origin cookie POST with 403", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "csrf@example.com");
    const headers = {
      Cookie: `neuronpool_session=${cookie}`,
      "Content-Type": "application/json",
      Origin: "https://evil.example",
    };
    const keys = await app.request("/v1/api-keys", { method: "POST", headers, body: JSON.stringify({ name: "x" }) }, env);
    expect(keys.status).toBe(403);
    expect(await json(keys)).toMatchObject({
      error: { code: "forbidden_origin", type: "invalid_request_error" },
    });

    const cashout = await app.request("/cashout", { method: "POST", headers, body: "amount=1" }, env);
    expect(cashout.status).toBe(403);

    const logout = await app.request("/logout", { method: "POST", headers, body: "" }, env);
    expect(logout.status).toBe(403);

    const pools = await app.request(
      "/v1/pools",
      { method: "POST", headers: { ...headers, "Sec-Fetch-Site": "cross-site" }, body: JSON.stringify({ name: "Nope" }) },
      env,
    );
    expect(pools.status).toBe(403);

    const device = await app.request(
      "/device/approve",
      { method: "POST", headers, body: JSON.stringify({ user_code: "ABCD2345" }) },
      env,
    );
    expect(device.status).toBe(403);

    const del = await app.request(
      "/v1/account/delete",
      { method: "POST", headers, body: "{}" },
      env,
    );
    expect(del.status).toBe(403);

    const checkout = await app.request("/checkout", { method: "POST", headers, body: "pack_id=pack_10" }, env);
    expect(checkout.status).toBe(403);

    const connect = await app.request("/connect/onboard", { method: "POST", headers, body: "" }, env);
    expect(connect.status).toBe(403);

    const orgMembers = await app.request("/org/members", { method: "POST", headers, body: "email=x%40example.com" }, env);
    expect(orgMembers.status).toBe(403);

    const referral = await app.request(
      "/v1/referral/apply",
      { method: "POST", headers, body: JSON.stringify({ code: "steal" }) },
      env,
    );
    expect(referral.status).toBe(403);

    const revoke = await app.request("/v1/hosts/h1/revoke", { method: "POST", headers, body: "{}" }, env);
    expect(revoke.status).toBe(403);

    const login = await app.request("/login", { method: "POST", headers, body: "email=x%40example.com&password=x" }, env);
    expect(login.status).toBe(403);
    const signupPost = await app.request(
      "/signup",
      { method: "POST", headers, body: "email=x%40example.com&password=x" },
      env,
    );
    expect(signupPost.status).toBe(403);
    const jsonLogin = await app.request(
      "/v1/auth/login",
      { method: "POST", headers, body: JSON.stringify({ email: "x@example.com", password: "x" }) },
      env,
    );
    expect(jsonLogin.status).toBe(403);
  });

  it("does not origin-check IdP ACS, SCIM inbound, or the host-agent plane", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "idp@example.com");
    const headers = {
      Cookie: `neuronpool_session=${cookie}`,
      "Content-Type": "application/x-www-form-urlencoded",
      Origin: "https://idp.example",
    };
    const acs = await app.request("/sso/acme/saml/acs", { method: "POST", headers, body: "SAMLResponse=x" }, env);
    expect(acs.status).not.toBe(403);

    const scim = await app.request(
      "/scim/v2/Users",
      {
        method: "POST",
        headers: {
          Cookie: `neuronpool_session=${cookie}`,
          "Content-Type": "application/json",
          Origin: "https://idp.example",
        },
        body: "{}",
      },
      env,
    );
    expect(scim.status).not.toBe(403);

    const heartbeat = await app.request(
      "/v1/host/heartbeat",
      {
        method: "POST",
        headers: {
          Cookie: `neuronpool_session=${cookie}`,
          "Content-Type": "application/json",
          Origin: "https://host.example",
        },
        body: "{}",
      },
      env,
    );
    expect(heartbeat.status).not.toBe(403);
  });

  it("allows a same-origin cookie POST and a Bearer chat call from another origin", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "ok@example.com");
    const same = await app.request(
      "/v1/api-keys",
      {
        method: "POST",
        headers: {
          Cookie: `neuronpool_session=${cookie}`,
          "Content-Type": "application/json",
          Origin: APP_URL,
        },
        body: JSON.stringify({ name: "cli" }),
      },
      env,
    );
    expect(same.status).toBe(200);
    expect((await json<{ key: string }>(same)).key).toMatch(/^sk-/);

    const missingOrigin = await app.request(
      "/v1/api-keys",
      {
        method: "POST",
        headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" },
        body: JSON.stringify({ name: "curl" }),
      },
      env,
    );
    expect(missingOrigin.status).toBe(200);

    const chat = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer sk-neuronpool-not-a-real-key",
          "Content-Type": "application/json",
          Origin: "https://buyer.example",
        },
        body: JSON.stringify({
          model: "neuronpool-tiny-chat",
          messages: [{ role: "user", content: "hi" }],
        }),
      },
      env,
    );
    expect(chat.status).toBe(401);
  });
});

function expectBaseSecurityHeaders(res: Response) {
  expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
  expect(res.headers.get("X-Frame-Options")).toBe("DENY");
  expect(res.headers.get("Referrer-Policy")).toBe("strict-origin-when-cross-origin");
  expect(res.headers.get("Permissions-Policy")).toBe("camera=(), microphone=(), geolocation=(), payment=()");
}

function expectAllSecurityHeaders(res: Response) {
  expectBaseSecurityHeaders(res);
  expect(res.headers.get("Strict-Transport-Security")).toBe("max-age=31536000");
}

async function linuxHost(app: ReturnType<typeof makeApp>["app"], env: ReturnType<typeof makeApp>["env"], cookie: string) {
  const tokenRes = await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
  const token = (await json<{ token: string }>(tokenRes)).token;
  const reg = await app.request(
    "/v1/host/register",
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ sell_idle: true, os: "linux", hostname: "box", runner: "llamacpp", models: ["neuronpool-tiny-chat"] }),
    },
    env,
  );
  const host = (await json<{ host: { id: string } }>(reg)).host;
  return { token, host };
}

async function leaseJob(
  app: ReturnType<typeof makeApp>["app"],
  env: ReturnType<typeof makeApp>["env"],
  auth: Record<string, string>,
  hostId: string,
): Promise<string> {
  for (let i = 0; i < 40; i++) {
    const leased = await json<{ job: { id: string } | null }>(
      await app.request("/v1/host/lease", { method: "POST", headers: auth, body: JSON.stringify({ host_id: hostId }) }, env),
    );
    if (leased.job?.id) return leased.job.id;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("job was never leased");
}

describe("security headers (launch hardening)", () => {
  it("builds the header set from APP_URL: HSTS only on https", () => {
    expect(isHttpsAppUrl("https://neuronpool.example.test")).toBe(true);
    expect(isHttpsAppUrl("  HTTPS://neuronpool.example.test ")).toBe(true);
    expect(isHttpsAppUrl("http://127.0.0.1:8787")).toBe(false);
    expect(isHttpsAppUrl("http://localhost:8787")).toBe(false);
    expect(isHttpsAppUrl("")).toBe(false);
    expect(isHttpsAppUrl(undefined)).toBe(false);

    const https = securityHeaders("https://neuronpool.example.test");
    expect(https).toEqual({ ...SECURITY_HEADERS, "Strict-Transport-Security": HSTS_HEADER_VALUE });
    expect(https["Strict-Transport-Security"]).toBe("max-age=31536000");

    expect(securityHeaders("https://neuronpool.org/")["Strict-Transport-Security"]).toBe("max-age=31536000; includeSubDomains");

    const http = securityHeaders("http://127.0.0.1:8787");
    expect(http).toEqual({ ...SECURITY_HEADERS });
    expect("Strict-Transport-Security" in http).toBe(false);
    expect("Content-Security-Policy" in https).toBe(false);
  });

  it("sets headers in place on a mutable Response and keeps the body and existing headers", async () => {
    const res = new Response("ok", { status: 201, headers: { "Content-Type": "text/plain", "Inference-Id": "job-1" } });
    const out = applySecurityHeaders(res, "https://neuronpool.example.test");
    expect(out).toBe(res);
    expectAllSecurityHeaders(out);
    expect(out.headers.get("Inference-Id")).toBe("job-1");
    expect(out.status).toBe(201);
    expect(await out.text()).toBe("ok");
  });

  it("re-wraps an immutable Response without reading the body", async () => {
    const immutable = new Response("hello", { headers: { "Content-Type": "text/plain" } });
    Object.defineProperty(immutable, "headers", {
      value: new Proxy(immutable.headers, {
        get(target, prop, receiver) {
          if (prop === "set" || prop === "append" || prop === "delete") {
            return () => {
              throw new TypeError("immutable");
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }),
    });
    const out = applySecurityHeaders(immutable, "http://127.0.0.1:8787");
    expect(out).not.toBe(immutable);
    expectBaseSecurityHeaders(out);
    expect(out.headers.get("Strict-Transport-Security")).toBeNull();
    expect(out.headers.get("Content-Type")).toBe("text/plain");
    expect(await out.text()).toBe("hello");
  });

  it("sends all five headers on an HTML page", async () => {
    const { app, env } = makeApp();
    const res = await app.request("/", {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expectAllSecurityHeaders(res);
  });

  it("sends all five headers on JSON API responses, including auth errors and the hardening 413", async () => {
    const { app, env } = makeApp();
    const health = await app.request("/health", {}, env);
    expect(health.status).toBe(200);
    expect(health.headers.get("content-type")).toContain("application/json");
    expectAllSecurityHeaders(health);
    expect(await json(health)).toMatchObject({ ok: true });

    const unauthorized = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: "Bearer sk-neuronpool-not-a-real-key", "Content-Type": "application/json" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    expect(unauthorized.status).toBe(401);
    expectAllSecurityHeaders(unauthorized);

    const oversize = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": String(MAX_QUESTION_BYTES + 1) },
        body: "x".repeat(MAX_QUESTION_BYTES + 1),
      },
      env,
    );
    expect(oversize.status).toBe(413);
    expectAllSecurityHeaders(oversize);
  });

  it("sends all five headers on the onError 400 for a malformed JSON body", async () => {
    const { app, env } = makeApp();
    const res = await app.request(
      "/v1/auth/login",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: "{not json" },
      env,
    );
    expect(res.status).toBe(400);
    expect(await json(res)).toMatchObject({ error: { code: "invalid_json" } });
    expectAllSecurityHeaders(res);
  });

  it("sends all five headers on HTML and JSON 404s", async () => {
    const { app, env } = makeApp();
    const page = await app.request("/no/such/page", {}, env);
    expect(page.status).toBe(404);
    expect(page.headers.get("content-type")).toContain("text/html");
    expectAllSecurityHeaders(page);

    const api = await app.request("/v1/no/such/route", {}, env);
    expect(api.status).toBe(404);
    expect(api.headers.get("content-type")).toContain("application/json");
    expectAllSecurityHeaders(api);
    expect(await json(api)).toMatchObject({ error: { code: "unknown_url" } });
  });

  it("keeps CORS headers on a /v1 preflight and adds the security headers", async () => {
    const { app, env } = makeApp();
    const res = await app.request(
      "/v1/chat/completions",
      {
        method: "OPTIONS",
        headers: {
          Origin: "https://buyer.example",
          "Access-Control-Request-Method": "POST",
          "Access-Control-Request-Headers": "authorization,content-type",
        },
      },
      env,
    );
    expect(res.status).toBe(204);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(res.headers.get("Access-Control-Allow-Methods")).toContain("POST");
    expect(res.headers.get("Access-Control-Expose-Headers")).toContain("Inference-Id");
    expectAllSecurityHeaders(res);
  });

  it("sends all five headers on a streaming SSE response without touching the body", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "sec-headers-sse@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-sec-sse", Date.now());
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
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", Origin: "https://buyer.example" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", stream: true, messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    const jobId = await leaseJob(app, env, auth, host.id);
    await app.request(`/v1/host/jobs/${jobId}/push`, { method: "POST", headers: auth, body: JSON.stringify({ content: "hel" }) }, env);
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
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expectAllSecurityHeaders(res);
    expect(res.headers.get("Inference-Id")).toBe(jobId);
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    const text = await res.text();
    expect(text).toContain("hel");
    expect(text).toContain("[DONE]");
  });

  it("omits HSTS when APP_URL is http (local wrangler dev) but keeps the other four", async () => {
    const { app } = makeApp();
    const env = testEnv({ APP_URL: "http://127.0.0.1:8787" });
    const health = await app.request("/health", {}, env);
    expect(health.status).toBe(200);
    expectBaseSecurityHeaders(health);
    expect(health.headers.get("Strict-Transport-Security")).toBeNull();

    const page = await app.request("/", {}, env);
    expect(page.status).toBe(200);
    expectBaseSecurityHeaders(page);
    expect(page.headers.get("Strict-Transport-Security")).toBeNull();

    const missing = await app.request("/nope", {}, env);
    expect(missing.status).toBe(404);
    expectBaseSecurityHeaders(missing);
    expect(missing.headers.get("Strict-Transport-Security")).toBeNull();
  });
});
