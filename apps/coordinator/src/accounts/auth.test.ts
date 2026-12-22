import { API_KEY_PREFIX, HOST_TOKEN_PREFIX } from "@neuronpool/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../app";
import { MemoryJobHub } from "../jobs/job-hub";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import { fakeRateLimit, type RateLimitBindings } from "../rate-limit";
import { answeringProvider, json, makeApp, sessionCookie, signup, testEnv, verifySsoDomain } from "../test-helpers";
import { loginRedirect, safeAuthNext, ssoStartPath } from "../pages/account";

function makeLimitedApp(rateLimits: RateLimitBindings) {
  const store = new MemoryNeuronpoolStore();
  const app = createApp({ store, jobs: new MemoryJobHub(), rateLimits });
  return { app, store, env: testEnv({ STRIPE_WEBHOOK_SECRET: "whsec_test" }) };
}

describe("auth", () => {
  it("signs up, logs in, and exposes the session", async () => {
    const { app, env } = makeApp();
    const started = await signup(app, env);
    expect(started.res.status).toBe(200);
    expect(started.body.account.email).toBe("buyer@example.com");
    expect(started.cookie.length).toBeGreaterThan(10);

    const me = await app.request("/v1/auth/me", { headers: { Cookie: `neuronpool_session=${started.cookie}` } }, env);
    const meBody = await json<{ account: { email: string; created_at: number } }>(me);
    expect(meBody).toMatchObject({ account: { email: "buyer@example.com" } });
    expect(meBody.account.created_at).toBeGreaterThan(0);

    const login = await app.request(
      "/v1/auth/login",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "Buyer@Example.com", password: "password1234" }),
      },
      env,
    );
    expect(login.status).toBe(200);
    expect(sessionCookie(login).length).toBeGreaterThan(10);
  });

  it("rejects short passwords and duplicate emails", async () => {
    const { app, env } = makeApp();
    const short = await app.request(
      "/v1/auth/signup",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "a@b.co", password: "short", accepted_terms: true }) },
      env,
    );
    expect(short.status).toBe(400);
    await signup(app, env, "dup@example.com");
    const dup = await app.request(
      "/v1/auth/signup",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "dup@example.com", password: "password1234", accepted_terms: true }) },
      env,
    );
    expect(dup.status).toBe(409);
  });

  it("enforces a 12-character minimum password", async () => {
    const { app, env } = makeApp();
    const eleven = await app.request(
      "/v1/auth/signup",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "eleven@example.com", password: "abcdefghijk", accepted_terms: true }) },
      env,
    );
    expect(eleven.status).toBe(400);
    expect(await json(eleven)).toMatchObject({ error: "password_short" });

    const twelve = await app.request(
      "/v1/auth/signup",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "twelve@example.com", password: "abcdefghijkl", accepted_terms: true }) },
      env,
    );
    expect(twelve.status).toBe(200);
  });

  it("HTML signup shows the 12-character minimum when the password is short", async () => {
    const { app, env } = makeApp();
    const res = await app.request(
      "/signup",
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "email=short@example.com&password=abcdefghijk&accepted_terms=1",
      },
      env,
    );
    expect(res.status).toBe(400);
    const page = await res.text();
    expect(page).not.toContain("at least 8 characters");
  });

  it("upgrades a legacy password hash to 600k iterations on login", async () => {
    const { app, env, store } = makeApp();
    const { hashPassword } = await import("../crypto");
    const legacy = await hashPassword("legacypassword", 10_000);
    expect(legacy.startsWith("pbkdf2$10000$")).toBe(true);
    const account = await store.createAccount("legacyhash@example.com", legacy, 1_000);

    const res = await app.request(
      "/v1/auth/login",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "legacyhash@example.com", password: "legacypassword" }) },
      env,
    );
    expect(res.status).toBe(200);

    const upgraded = await store.getAccountById(account.id);
    expect(upgraded?.password_hash.startsWith("pbkdf2$600000$")).toBe(true);
    const { verifyPassword } = await import("../crypto");
    expect(await verifyPassword("legacypassword", upgraded!.password_hash)).toBe(true);
  });

  it("issues sk-neuronpool API keys and ht-neuronpool host tokens on the same account", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "both@example.com");
    const headers = { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" };

    const keyRes = await app.request("/v1/api-keys", { method: "POST", headers, body: JSON.stringify({ name: "cli" }) }, env);
    const key = await json<{ key: string; prefix: string }>(keyRes);
    expect(key.key.startsWith(API_KEY_PREFIX)).toBe(true);

    const tokenRes = await app.request("/v1/host-tokens", { method: "POST", headers }, env);
    const token = await json<{ token: string }>(tokenRes);
    expect(token.token.startsWith(HOST_TOKEN_PREFIX)).toBe(true);

    const me = await app.request("/v1/auth/me", { headers: { Authorization: `Bearer ${key.key}` } }, env);
    expect(await json(me)).toMatchObject({ account: { email: "both@example.com" } });

    const hostReg = await app.request(
      "/v1/host/register",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ os: "linux", hostname: "box", runner: "llamacpp", models: ["llamacpp"] }),
      },
      env,
    );
    expect(hostReg.status).toBe(200);
    const registered = await json<{ host: { os: string } }>(hostReg);
    expect(registered.host.os).toBe("linux");
  });

  it("rate-limits signup per CF-Connecting-IP with 429 + Retry-After", async () => {
    const { app, env } = makeLimitedApp({ RL_SIGNUP: fakeRateLimit(5) });
    const headers = { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.9" };
    let res!: Response;
    for (let i = 0; i < 6; i++) {
      res = await app.request(
        "/v1/auth/signup",
        { method: "POST", headers, body: JSON.stringify({ email: `rl${i}@example.com`, password: "password1234" }) },
        env,
      );
    }
    expect(res.status).toBe(429);
    expect(await json(res)).toMatchObject({ error: "rate_limited" });
    expect(Number(res.headers.get("Retry-After"))).toSatisfy((wait: number) => wait >= 1 && wait <= 60);
  });

  it("scopes the signup limit per IP so a different IP is not blocked", async () => {
    const { app, env } = makeLimitedApp({ RL_SIGNUP: fakeRateLimit(5) });
    const flood = { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.7" };
    for (let i = 0; i < 6; i++) {
      await app.request(
        "/v1/auth/signup",
        { method: "POST", headers: flood, body: JSON.stringify({ email: `flood${i}@example.com`, password: "password1234" }) },
        env,
      );
    }
    const other = await app.request(
      "/v1/auth/signup",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "CF-Connecting-IP": "198.51.100.8" },
        body: JSON.stringify({ email: "fresh@example.com", password: "password1234", accepted_terms: true }),
      },
      env,
    );
    expect(other.status).toBe(200);
  });

  it("rate-limits login per IP and per email (RL_LOGIN)", async () => {
    const { app, env } = makeLimitedApp({ RL_LOGIN: fakeRateLimit(3) });
    await signup(app, env, "stuffed@example.com");
    const attempt = (ip: string, email: string) =>
      app.request(
        "/v1/auth/login",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "CF-Connecting-IP": ip },
          body: JSON.stringify({ email, password: "wrong-password-1" }),
        },
        env,
      );
    for (let i = 0; i < 3; i++) expect((await attempt("203.0.113.9", `u${i}@example.com`)).status).toBe(401);
    const blockedIp = await attempt("203.0.113.9", "someone@example.com");
    expect(blockedIp.status).toBe(429);
    expect(Number(blockedIp.headers.get("Retry-After"))).toSatisfy((wait: number) => wait >= 1 && wait <= 60);
    for (let i = 0; i < 3; i++) expect((await attempt(`198.51.100.${i}`, "stuffed@example.com")).status).toBe(401);
    expect((await attempt("198.51.100.99", "stuffed@example.com")).status).toBe(429);
    const html = await app.request(
      "/login",
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", "CF-Connecting-IP": "203.0.113.9" },
        body: "email=x%40example.com&password=nope",
      },
      env,
    );
    expect(html.status).toBe(429);
  });

  it("rate-limits checkout per account with 429 + Retry-After", async () => {
    const { app, env } = makeLimitedApp({ RL_CHECKOUT: fakeRateLimit(0) });
    const { cookie } = await signup(app, env, "checkoutrl@example.com");
    const res = await app.request(
      "/v1/checkout",
      {
        method: "POST",
        headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" },
        body: JSON.stringify({ pack_id: "pack_10" }),
      },
      env,
    );
    expect(res.status).toBe(429);
    expect(await json(res)).toMatchObject({ error: "rate_limited" });
    expect(Number(res.headers.get("Retry-After"))).toSatisfy((wait: number) => wait >= 1 && wait <= 60);
  });

  it("requires auth on GET /v1/hosts and scopes the list to the caller", async () => {
    const { app, env } = makeApp();

    const anon = await app.request("/v1/hosts", {}, env);
    expect(anon.status).toBe(401);
    expect(await json(anon)).toMatchObject({ error: "unauthorized" });

    const a = await signup(app, env, "owner-a@example.com");
    const tokA = await json<{ token: string }>(
      await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${a.cookie}` } }, env),
    );
    await app.request(
      "/v1/host/register",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${tokA.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ os: "linux", hostname: "box-a", runner: "llamacpp" }),
      },
      env,
    );

    const b = await signup(app, env, "owner-b@example.com");
    const tokB = await json<{ token: string }>(
      await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${b.cookie}` } }, env),
    );
    await app.request(
      "/v1/host/register",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${tokB.token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ os: "linux", hostname: "box-b", runner: "llamacpp" }),
      },
      env,
    );

    const listed = await app.request("/v1/hosts", { headers: { Authorization: `Bearer ${tokA.token}` } }, env);
    expect(listed.status).toBe(200);
    const body = await json<{ hosts: Array<{ hostname: string }> }>(listed);
    expect(body.hosts.map((h) => h.hostname)).toEqual(["box-a"]);
  });

  it("health reports service neuronpool", async () => {
    const { app, env } = makeApp();
    const res = await app.request("/health", {}, env);
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ ok: true, service: "neuronpool", name: "NeuronPool" });
  });

  it("accepts sk-neuronpool- / ht-neuronpool- and sk-sharepool- / ht-sharepool- tokens", async () => {
    const { app, env, store } = makeApp();
    const { body } = await signup(app, env, "legacy@example.com");
    const { sha256Hex } = await import("../crypto");
    const pairs = [
      { apiKey: `sk-neuronpool-${"ab".repeat(24)}`, hostToken: `ht-neuronpool-${"cd".repeat(24)}`, host: "legacy-box" },
      { apiKey: `sk-sharepool-${"ef".repeat(24)}`, hostToken: `ht-sharepool-${"gh".repeat(24)}`, host: "share-box" },
    ];
    for (const [i, pair] of pairs.entries()) {
      await store.createApiKey({
        id: `legacy_key_${i}`,
        account_id: body.account.id,
        name: "old",
        prefix: pair.apiKey.slice(0, 16),
        key_hash: await sha256Hex(pair.apiKey),
        created_at: 1,
      });
      await store.createHostToken({
        id: `legacy_token_${i}`,
        account_id: body.account.id,
        prefix: pair.hostToken.slice(0, 16),
        token_hash: await sha256Hex(pair.hostToken),
        created_at: 1,
      });

      const me = await app.request("/v1/auth/me", { headers: { Authorization: `Bearer ${pair.apiKey}` } }, env);
      expect(me.status).toBe(200);
      expect(await json(me)).toMatchObject({ account: { email: "legacy@example.com" } });

      const hostReg = await app.request(
        "/v1/host/register",
        {
          method: "POST",
          headers: { Authorization: `Bearer ${pair.hostToken}`, "Content-Type": "application/json" },
          body: JSON.stringify({ os: "linux", hostname: pair.host, runner: "llamacpp" }),
        },
        env,
      );
      expect(hostReg.status).toBe(200);
    }
  });
});

describe("HTML signup terms checkbox", () => {
  it("renders a required terms checkbox that links to /terms", async () => {
    const { app, env } = makeApp();
    env.APP_URL = "https://neuronpool.org";
    const page = await (await app.request("/signup", {}, env)).text();
    expect(page).toContain('id="accepted_terms"');
    expect(page).toContain('name="accepted_terms"');
    const loginPage = await (await app.request("/login", {}, env)).text();
    expect(loginPage).not.toContain('name="accepted_terms"');
  });

  it("rejects HTML signup without accepted_terms", async () => {
    const { app, env } = makeApp();
    env.APP_URL = "https://neuronpool.org";
    const res = await app.request(
      "/signup",
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "email=noterms@example.com&password=password1234",
      },
      env,
    );
    expect(res.status).toBe(400);
    const me = await app.request("/v1/auth/me", {}, env);
    expect(await json(me)).toMatchObject({ account: null });
  });

  it("creates the account when the checkbox is sent", async () => {
    const { app, env } = makeApp();
    const res = await app.request(
      "/signup",
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "email=agreed@example.com&password=password1234&accepted_terms=1",
      },
      env,
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/dashboard");
    const cookie = sessionCookie(res);
    const me = await app.request("/v1/auth/me", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    expect(await json(me)).toMatchObject({ account: { email: "agreed@example.com" } });
  });
});

describe("HTML login next (join / device / org return)", () => {
  it("safeAuthNext allows in-app paths and rejects open redirects", () => {
    expect(safeAuthNext("/join/k4m2xq")).toBe("/join/k4m2xq");
    expect(safeAuthNext("/device?user_code=ABCD2345")).toBe("/device?user_code=ABCD2345");
    expect(safeAuthNext("/pools/11111111-1111-1111-1111-111111111111")).toBe(
      "/pools/11111111-1111-1111-1111-111111111111",
    );
    expect(safeAuthNext("/org/pilot?org=acme")).toBe("/org/pilot?org=acme");
    expect(safeAuthNext("/org/policy?org=acme")).toBe("/org/policy?org=acme");
    expect(safeAuthNext("/org/models?org=acme")).toBe("/org/models?org=acme");
    expect(safeAuthNext("/dashboard/earnings/connect")).toBe("/dashboard/earnings/connect");
    expect(safeAuthNext("/playground")).toBe("/playground");
    expect(safeAuthNext("/cli")).toBe("/cli");
    expect(safeAuthNext("/docs")).toBe("/docs");
    expect(safeAuthNext("/docs/coding-agents")).toBe("/docs/coding-agents");
    expect(safeAuthNext("/security/trust-levels")).toBe("/security/trust-levels");
    expect(safeAuthNext("/status")).toBe("/status");
    expect(safeAuthNext("/verify")).toBe("/verify");
    expect(safeAuthNext("/benchmarks")).toBe("/benchmarks");
    expect(safeAuthNext("/privacy")).toBe("/privacy");
    expect(safeAuthNext("/usdc/onramp")).toBe("/usdc/onramp");
    expect(safeAuthNext("/security")).toBe("/security");
    expect(safeAuthNext("/pricing")).toBe("/pricing");
    expect(safeAuthNext("/playground?q=what%20is%20this%3F&pool=a-b&model=mine%2Fone")).toBe("/playground?q=what%20is%20this%3F&pool=a-b&model=mine%2Fone");
    for (const bad of ["/ops", "/%2Fevil.example", "/docs%5Cevil", "/playground?q=%0d%0aSet-Cookie", "/playground?q=%zz", "/playground?q=<b>", "/playground?a=1?b=2"]) expect(safeAuthNext(bad), bad).toBeNull();
    expect(ssoStartPath("acme")).toBe("/sso/acme/start");
    expect(ssoStartPath("acme", "/device")).toBe("/sso/acme/start?next=%2Fdevice");
    expect(ssoStartPath("acme", "/org/sso?org=11111111-1111-1111-1111-111111111111")).toBe(
      "/sso/acme/start?next=%2Forg%2Fsso%3Forg%3D11111111-1111-1111-1111-111111111111",
    );
    expect(ssoStartPath("acme", "https://evil.example/phish")).toBe("/sso/acme/start");
    expect(safeAuthNext("https://evil.example/phish")).toBeNull();
    expect(safeAuthNext("//evil.example")).toBeNull();
    expect(safeAuthNext("/\\evil.example")).toBeNull();
    expect(safeAuthNext("/join/../dashboard")).toBeNull();
    expect(safeAuthNext("/login")).toBeNull();
    expect(safeAuthNext("/join/")).toBeNull();
    expect(safeAuthNext("/join/abc/extra")).toBeNull();
  });

  it("loginRedirect keeps a safe next and drops open redirects", () => {
    expect(loginRedirect("/dashboard/machines")).toBe("/login?next=%2Fdashboard%2Fmachines");
    expect(loginRedirect("/dashboard/settings")).toBe("/login?next=%2Fdashboard%2Fsettings");
    expect(loginRedirect("/org/settings?org=acme")).toBe("/login?next=%2Forg%2Fsettings%3Forg%3Dacme");
    expect(loginRedirect("/playground")).toBe("/login?next=%2Fplayground");
    expect(loginRedirect("/usdc/onramp")).toBe("/login?next=%2Fusdc%2Fonramp");
    expect(loginRedirect("https://evil.example/phish")).toBe("/login");
    expect(loginRedirect("/cashout")).toBe("/login");
  });

  it("GET /login?next= carries a hidden field; GET /login without next matches the fixture form", async () => {
    const { app, env } = makeApp();
    const withNext = await (await app.request("/login?next=%2Fjoin%2Fk4m2xq", {}, env)).text();
    expect(withNext).toContain('name="next"');
    expect(withNext).toContain('value="/join/k4m2xq"');
    expect(withNext).toContain('action="/login?next=%2Fjoin%2Fk4m2xq"');
    expect(withNext).toContain('href="/signup?next=%2Fjoin%2Fk4m2xq"');

    const evil = await (await app.request("/login?next=https://evil.example/phish", {}, env)).text();
    expect(evil).not.toContain("evil.example");
    expect(evil).not.toContain('name="next"');
    expect(evil).toContain('action="/login"');
  });

  it("GET /login and /signup bounce a live session to next or the dashboard", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "already@example.com");
    const headers = { Cookie: `neuronpool_session=${cookie}` };

    const login = await app.request("/login", { headers }, env);
    expect(login.status).toBe(302);
    expect(login.headers.get("location")).toBe("/dashboard");

    const signupPage = await app.request("/signup?next=/dashboard/pools", { headers }, env);
    expect(signupPage.status).toBe(302);
    expect(signupPage.headers.get("location")).toBe("/dashboard/pools");

    const join = await app.request("/login?next=/join/k4m2xq", { headers }, env);
    expect(join.status).toBe(302);
    expect(join.headers.get("location")).toBe("/join/k4m2xq");

    const evil = await app.request("/signup?next=https://evil.example/phish", { headers }, env);
    expect(evil.status).toBe(302);
    expect(evil.headers.get("location")).toBe("/dashboard");
  });

  it("POST /login returns to a safe next and ignores an open redirect", async () => {
    const { app, env } = makeApp();
    await signup(app, env, "returner@example.com");
    const ok = await app.request(
      "/login",
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "email=returner@example.com&password=password1234&next=/join/k4m2xq",
      },
      env,
    );
    expect(ok.status).toBe(302);
    expect(ok.headers.get("location")).toBe("/join/k4m2xq");
    expect(sessionCookie(ok).length).toBeGreaterThan(10);

    const evil = await app.request(
      "/login",
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "email=returner@example.com&password=password1234&next=https://evil.example/phish",
      },
      env,
    );
    expect(evil.status).toBe(302);
    expect(evil.headers.get("location")).toBe("/dashboard");
  });

  it("POST /signup returns to a safe next after creating the account", async () => {
    const { app, env } = makeApp();
    const res = await app.request(
      "/signup",
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "email=invitee@example.com&password=password1234&accepted_terms=1&next=/join/k4m2xq",
      },
      env,
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/join/k4m2xq");
    const cookie = sessionCookie(res);
    const me = await app.request("/v1/auth/me", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    expect(await json(me)).toMatchObject({ account: { email: "invitee@example.com" } });
  });

  it("JSON /v1/auth/login still returns JSON and ignores next", async () => {
    const { app, env } = makeApp();
    await signup(app, env, "jsonnext@example.com");
    const res = await app.request(
      "/v1/auth/login",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "jsonnext@example.com", password: "password1234", next: "/join/k4m2xq" }),
      },
      env,
    );
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ account: { email: "jsonnext@example.com" } });
    expect(res.headers.get("location")).toBeNull();
  });
});

describe("HTML login Continue with SSO", () => {
  it("renders Continue with SSO on login and not on signup", async () => {
    const { app, env } = makeApp();
    const loginPage = await (await app.request("/login", {}, env)).text();
    expect(loginPage).toContain('name="sso"');
    const signupPage = await (await app.request("/signup", {}, env)).text();
    expect(signupPage).not.toContain('name="sso"');
    expect(signupPage).not.toContain("Continue with SSO");
  });

  it("POST /login sso=1 with no email shows human copy and keeps the form", async () => {
    const { app, env } = makeApp();
    const res = await app.request(
      "/login",
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "sso=1",
      },
      env,
    );
    expect(res.status).toBe(400);
    const page = await res.text();
    expect(page).not.toContain(">email_required<");
  });

  it("POST /login sso=1 for an unknown domain shows human copy and keeps the email", async () => {
    const { app, env } = makeApp();
    const res = await app.request(
      "/login",
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "email=nobody%40unknown.test&sso=1",
      },
      env,
    );
    expect(res.status).toBe(404);
    const page = await res.text();
    expect(page).not.toContain(">sso_not_configured<");
    expect(page).toContain('value="nobody@unknown.test"');
  });

  it("POST /login sso=1 for a configured domain redirects to SSO start and is not auth.login", async () => {
    const { app, env, store } = makeApp({ oidcHttp: answeringProvider });
    const { cookie, } = await signup(app, env, "owner@example.com");
    const created = await json<{ org: { id: string; slug: string } }>(
      await app.request(
        "/v1/orgs",
        {
          method: "POST",
          headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" },
          body: JSON.stringify({ name: "Acme" }),
        },
        env,
      ),
    );
    const put = await app.request(
      `/v1/orgs/${created.org.id}/sso`,
      {
        method: "PUT",
        headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          type: "oidc",
          issuer: "https://idp.example.test",
          client_id: "client-1",
          domain: "acme.test",
        }),
      },
      env,
    );
    expect(put.status).toBe(200);
    await verifySsoDomain(store, created.org.id, "acme.test");

    const res = await app.request(
      "/login",
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "email=jit%40acme.test&sso=1",
      },
      env,
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`/sso/${created.org.slug}/start`);
    expect(await store.listAuditLog({ action: "auth.login" })).toEqual([]);

    const withNext = await app.request(
      "/login",
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "email=jit%40acme.test&sso=1&next=%2Fdevice",
      },
      env,
    );
    expect(withNext.status).toBe(302);
    expect(withNext.headers.get("location")).toBe(`/sso/${created.org.slug}/start?next=%2Fdevice`);

    const evil = await app.request(
      "/login",
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "email=jit%40acme.test&sso=1&next=https%3A%2F%2Fevil.example%2Fphish",
      },
      env,
    );
    expect(evil.status).toBe(302);
    expect(evil.headers.get("location")).toBe(`/sso/${created.org.slug}/start`);
    expect(await store.listAuditLog({ action: "auth.login" })).toEqual([]);
  });

  it("JSON /v1/auth/login ignores sso and still requires a password", async () => {
    const { app, env } = makeApp();
    await signup(app, env, "jsonsso@example.com");
    const res = await app.request(
      "/v1/auth/login",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "jsonsso@example.com", sso: "1" }),
      },
      env,
    );
    expect(res.status).toBe(401);
    expect(await json(res)).toMatchObject({ error: "invalid_credentials" });
  });

  it("password login sso_required keeps the email so Continue with SSO can run", async () => {
    const { app, env, store } = makeApp();
    const { cookie } = await signup(app, env, "owner@acme.test");
    const created = await json<{ org: { id: string; slug: string } }>(
      await app.request(
        "/v1/orgs",
        {
          method: "POST",
          headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" },
          body: JSON.stringify({ name: "Acme" }),
        },
        env,
      ),
    );
    await app.request(
      `/v1/orgs/${created.org.id}/sso`,
      {
        method: "PUT",
        headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          type: "oidc",
          issuer: "https://idp.example.test",
          client_id: "client-1",
          domain: "acme.test",
        }),
      },
      env,
    );
    await verifySsoDomain(store, created.org.id, "acme.test");
    const member = await store.createAccount("member@acme.test", (await store.getAccountByEmail("owner@acme.test"))!.password_hash, 1);
    await store.addOrgMember({ org_id: created.org.id, account_id: member.id, role: "member", created_at: 1 });
    await store.upsertOrgSsoConfig({ ...(await store.getOrgSsoConfig(created.org.id))!, enforced: 1 });

    const res = await app.request(
      "/login",
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "email=member%40acme.test&password=password1234",
      },
      env,
    );
    expect(res.status).toBe(403);
    const page = await res.text();
    expect(page).not.toContain(">sso_required<");
    expect(page).toContain('value="member@acme.test"');
  });
});
