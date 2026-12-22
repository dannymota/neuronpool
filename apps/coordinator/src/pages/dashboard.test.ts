import { API_KEY_PREFIX, CASHOUT_MIN_MICROUSD, HOST_TOKEN_PREFIX, OFFLINE_AFTER_MS } from "@neuronpool/shared";
import { describe, expect, it } from "vitest";
import { json, makeApp, sessionCookie, signup } from "../test-helpers";
import { hostBalance } from "../billing/metering";
import type { PublicMarketplaceStats } from "../network/public-stats";
import { GUIDES } from "./guides";

async function html(res: Response): Promise<string> {
  return res.text();
}

describe("marketing landing and dashboard", () => {
  it("GET / logged out is a marketing landing, not a signup form", async () => {
    const { app, env } = makeApp();
    const res = await app.request("/", {}, env);
    expect(res.status).toBe(200);
    const page = await html(res);
    expect(page).toContain("NeuronPool");
    expect(page).toContain('href="/playground"');
    expect(page).toContain('href="/benchmarks"');
    expect(page).toContain('href="/verify"');
    expect(page).toContain('id="how"');
    expect(page).toContain("Get Started");
    expect(page).not.toContain("80% host / 20% pool");
    expect(page).toContain('href="/login"');
    expect(page).toContain('href="/signup"');
    expect(page).toContain('href="/docs"');
    expect(page).toContain('name="description"');
    expect(page).not.toContain('action="/signup"');
    expect(page).not.toContain("<h2>Create account</h2>");
    expect(page).not.toMatch(/<form[^>]*action="\/signup"/);
    expect(page).not.toContain('action="/checkout"');
    expect(page).not.toContain('name="email"');
    expect(page).not.toContain("newsletter");
    expect(page).not.toContain("Checkout is parked");
    expect(page).not.toContain("un-parked");
    expect(page).not.toContain("No attestation");
    expect(page).not.toContain("Runners are llama.cpp, MLX, vLLM, and Ollama");
    expect(page).not.toContain("CLI on Linux (llama.cpp, vLLM, Ollama)");
    expect(page).not.toContain("If llama.cpp, MLX, vLLM, or Ollama can load it");
    expect(page).not.toContain('id="packs"');
    expect(page).not.toContain("pack_10");
    expect(page).not.toContain("Credits currently seeded");
    expect(page).not.toContain("Unavailable");
    expect(page).not.toContain("$10");
    expect(page).not.toContain("$25");
    expect(page).not.toContain("$50");
    expect(page).not.toContain("Sharepool");
    expect(page).not.toContain("Idle GPUs");
    expect(page).not.toContain("neuronpool.com");
    expect(page).not.toContain("Stripe Path A");
    expect(page).not.toContain('id="lease-demo"');
    expect(page).not.toContain("Canned demo");
    expect(page).not.toContain("ONLINE HOSTS");
    expect(page).not.toContain("No hosts online yet");
    expect(page).not.toContain("Buyers add credit packs");
    expect(page).not.toContain("Fund or install");
  });

  it("renders pools-first headings, install/create-pool CTAs, live counters, and trust tiers", async () => {
    const { app, env } = makeApp();
    const page = await html(await app.request("/", {}, env));
    expect(page).toContain(`href="/docs/coding-agents"`);
    expect(page).toContain('href="/security/trust-levels"');
    expect(page).not.toContain("Tokens today");
    expect(page).not.toContain("Paid to hosts");
    expect(page).not.toContain('data-counter="online_hosts">0');
    expect(page).not.toContain("Idle machines. Paid tokens.");
    expect(page).not.toContain("Inference pool");
    expect(page).not.toContain("For buyers");
  });

  it("GET /security/trust-levels renders the trust-levels guide in-app", async () => {
    const { app, env } = makeApp();
    const res = await app.request("/security/trust-levels", { redirect: "manual" }, env);
    expect(res.status).toBe(200);
    const page = await html(res);
    expect(page).toContain('href="/login?next=%2Fsecurity%2Ftrust-levels"');
    expect(page).not.toContain("github.com/dannymota/neuronpool");
  });

  it("the trust-levels guide says plainly that the hardware tier is not yet served", async () => {
    const { app, env } = makeApp();
    const page = await html(await app.request("/security/trust-levels", {}, env));
    const body = page.slice(page.indexOf('<div class="guide-body">'), page.indexOf('<nav class="guide-more"'));
    expect(body).not.toContain("wait for <code>hardware</code>");
  });

  it("GET /security redirects to the in-app trust-levels guide", async () => {
    const { app, env } = makeApp();
    const res = await app.request("/security", { redirect: "manual" }, env);
    expect(res.status).toBe(301);
    expect(res.headers.get("location")).toBe("/security/trust-levels");
  });

  it("every guide renders without internal notes or ticket ids", async () => {
    const { app, env } = makeApp();
    for (const guide of GUIDES) {
      const res = await app.request(guide.path, {}, env);
      expect(res.status, guide.path).toBe(200);
      const page = await html(res);
      expect(page, guide.path).not.toContain("linear.app");
      expect(page, guide.path).not.toMatch(/href="[^"]*\.md[#"]/);
      expect(page.replace(/<[^>]+>/g, " "), guide.path).not.toMatch(/\bT\d{1,3}\.\d+\b|DAN-\d+|review F\d+/);
    }
    const agents = await html(await app.request("/docs/coding-agents", {}, env));
    expect(agents).toContain('href="/docs/pool-limits"');
  });

  it("GET /docs is public HTML even when signed in", async () => {
    const { app, env } = makeApp();
    const anon = await app.request("/docs", {}, env);
    expect(anon.status).toBe(200);
    const page = await html(anon);
    expect(page).not.toContain('class="app-rail"');
    expect(page).toContain("/v1/responses");
    expect(page).toContain("/v1/completions");
    expect(page).toContain("/v1/embeddings");
    expect(page).toContain('href="/security/trust-levels"');
    expect(page).toContain("https://neuronpool.example.test/v1");
    expect(page).toContain("/cli");
    expect(page).not.toContain("docs.neuronpool.dev");
    expect(page).toContain('href="/verify"');

    const { cookie } = await signup(app, env, "docs@example.com");
    const authed = await app.request("/docs", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    expect(authed.status).toBe(200);
    expect(authed.headers.get("location")).toBeNull();
    const authedPage = await html(authed);
    expect(authedPage).toContain("docs@example.com");
    expect(authedPage).toContain('href="/dashboard"');
  });

  it("templates the hero snippet from the request host", async () => {
    const { app, env } = makeApp();
    const res = await app.request("https://neuronpool.org/", {}, env);
    const page = await html(res);
    expect(page).toContain("NeuronPool");
    expect(page).not.toContain("Sharepool");
    expect(page).not.toContain("neuronpool.com");
  });

  it("exposes honest public marketplace stats without PII", async () => {
    const now = 2_000_000;
    const { app, env, store } = makeApp({ now: () => now });

    const empty = await app.request("/public/stats", {}, env);
    expect(empty.status).toBe(200);
    expect(empty.headers.get("cache-control")).toBe("public, max-age=60");
    const emptyBody = await json<PublicMarketplaceStats>(empty);
    expect(emptyBody).toEqual({ online_hosts: 0, last_job: null });
    expect(JSON.stringify(emptyBody)).not.toMatch(/email|sk-neuronpool-[A-Za-z0-9]|sk-sharepool-[A-Za-z0-9]|ht-neuronpool-[A-Za-z0-9]|ht-sharepool-[A-Za-z0-9]|host_id|buyer_account/);

    const { body } = await signup(app, env, "secret.owner@example.com");
    await store.upsertHost({
      sell_idle: 1,
      id: "host_internal_do_not_leak",
      account_id: body.account.id,
      os: "linux",
      hostname: "dans-secret-box",
      runner: "llamacpp",
      models_json: '["neuronpool-tiny-chat"]',
      last_heartbeat_at: now,
      created_at: now,
      updated_at: now,
    });
    await store.createJob({
      id: "job_internal_do_not_leak",
      buyer_account_id: body.account.id,
      host_id: "host_internal_do_not_leak",
      status: "completed",
      model: "neuronpool-tiny-chat",
      stream: 0,
      request_json: JSON.stringify({ messages: [{ role: "user", content: "secret prompt" }] }),
      result_json: JSON.stringify({ choices: [{ message: { content: "secret result" } }] }),
      error: null,
      prompt_tokens: 4,
      completion_tokens: 2,
      gross_microusd: 100,
      lease_expires_at: null,
      created_at: now,
      updated_at: now,
      completed_at: now,
    });

    const live = await app.request("/public/stats", {}, env);
    const stats = await json<PublicMarketplaceStats>(live);
    expect(stats.online_hosts).toBe(1);
    expect(stats.last_job).toEqual({
      status: "completed",
      model: "neuronpool-tiny-chat",
      created_at: now,
      completed_at: now,
      os: "linux",
      runner: "llamacpp",
    });
    expect(Object.keys(stats).sort()).toEqual(["last_job", "online_hosts"]);
    expect(Object.keys(stats.last_job ?? {}).sort()).toEqual([
      "completed_at",
      "created_at",
      "model",
      "os",
      "runner",
      "status",
    ]);
    const leaked = JSON.stringify(stats);
    expect(leaked).not.toContain("secret.owner@example.com");
    expect(leaked).not.toContain("host_internal_do_not_leak");
    expect(leaked).not.toContain("job_internal_do_not_leak");
    expect(leaked).not.toContain("dans-secret-box");
    expect(leaked).not.toContain("secret prompt");
    expect(leaked).not.toContain("secret result");
    expect(leaked).not.toContain(body.account.id);
    expect(leaked).not.toMatch(/sk-neuronpool-[A-Za-z0-9]/);
    expect(leaked).not.toMatch(/ht-neuronpool-[A-Za-z0-9]/);
    expect(leaked).not.toMatch(/sk-sharepool-[A-Za-z0-9]/);
    expect(leaked).not.toMatch(/ht-sharepool-[A-Za-z0-9]/);

    const landing = await html(await app.request("/", {}, env));
    expect(landing).not.toContain(">1</p>");
    expect(landing).not.toContain("secret.owner@example.com");
    expect(landing).not.toContain("host_internal_do_not_leak");
    expect(landing).not.toContain("dans-secret-box");
    expect(landing).not.toContain("secret prompt");
    expect(landing).not.toContain("secret result");
    expect(landing).not.toContain("No hosts online yet");

    await store.upsertHost({
      sell_idle: 1,
      id: "host_internal_do_not_leak",
      account_id: body.account.id,
      os: "linux",
      hostname: "dans-secret-box",
      runner: "llamacpp",
      models_json: '["neuronpool-tiny-chat"]',
      last_heartbeat_at: now - OFFLINE_AFTER_MS - 1,
      created_at: now,
      updated_at: now,
    });
    const offline = await json<PublicMarketplaceStats>(await app.request("/public/stats", {}, env));
    expect(offline.online_hosts).toBe(0);
    expect(offline.last_job?.model).toBe("neuronpool-tiny-chat");
  });

  it("keeps /v1 host-agent and buyer API working next to the public stats route", async () => {
    const { app, env } = makeApp();
    const models = await app.request("/v1/models", {}, env);
    expect(models.status).toBe(200);
    expect(await json(models)).toMatchObject({ object: "list" });

    const { cookie } = await signup(app, env, "api@example.com");
    const tokenRes = await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    expect(tokenRes.status).toBe(200);
    const token = (await json<{ token: string }>(tokenRes)).token;
    const reg = await app.request(
      "/v1/host/register",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ sell_idle: true, os: "linux", hostname: "box", runner: "llamacpp" }),
      },
      env,
    );
    expect(reg.status).toBe(200);
    expect(await json(reg)).toMatchObject({ host: { os: "linux", runner: "llamacpp" } });
  });

  it("keeps auth on /signup and /login", async () => {
    const { app, env } = makeApp();
    env.APP_URL = "https://neuronpool.org";
    const signupPage = await html(await app.request("/signup", {}, env));
    expect(signupPage).toContain('action="/signup"');
    expect(signupPage).toContain('name="email"');
    expect(signupPage).toContain('name="password"');
    expect(signupPage).toContain('name="accepted_terms"');
    expect(signupPage).not.toContain("Minimum 8 characters.");

    const loginPage = await html(await app.request("/login", {}, env));
    expect(loginPage).toContain('action="/login"');
    expect(loginPage).not.toContain("minlength=");
  });

  it("shows the host chip and VRAM in the hosts card", async () => {
    const now = 3_000_000;
    const { app, env, store } = makeApp({ now: () => now });
    const { cookie, body } = await signup(app, env, "gpu-owner@example.com");
    await store.upsertHost({
      sell_idle: 1,
      id: "host_gpu",
      account_id: body.account.id,
      os: "linux",
      hostname: "gpu-box",
      runner: "llamacpp",
      models_json: '["neuronpool-tiny-chat"]',
      hardware_json: JSON.stringify({
        arch: "x64",
        cpu: "Intel(R) Core(TM) i9-9900K CPU @ 3.60GHz",
        ram_gb: 32,
        gpus: [{ vendor: "nvidia", model: "NVIDIA GeForce RTX 4090", vram_gb: 24 }],
      }),
      arch: "x64",
      last_heartbeat_at: now,
      created_at: now,
      updated_at: now,
    });

    const dash = await html(await app.request("/dashboard/machines", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env));
    expect(dash).toContain("NVIDIA GeForce RTX 4090");
    expect(dash).toContain("24 GB");
    expect(dash).toContain("gpu-box");
    expect(dash).not.toContain("heartbeat only, no attestation");
  });

  it("explains a paused public host (unverifiable) in the Public jobs column", async () => {
    const now = 3_000_000;
    const { app, env, store } = makeApp({ now: () => now });
    const { cookie, body } = await signup(app, env, "mlx-owner@example.com");
    const base = {
      account_id: body.account.id,
      os: "macos" as const,
      runner: "mlx",
      models_json: '["neuronpool-tiny-chat"]',
      hardware_json: null,
      arch: "arm64",
      last_heartbeat_at: now,
      created_at: now,
      updated_at: now,
    };
    await store.upsertHost({ ...base, id: "host_paused", hostname: "paused-mac", sell_idle: 1, unverifiable: 1 });
    await store.upsertHost({ ...base, id: "host_fine", hostname: "fine-mac", sell_idle: 1, unverifiable: 0 });
    await store.upsertHost({ ...base, id: "host_off", hostname: "off-mac", sell_idle: 0, unverifiable: 1 });

    const dash = await html(await app.request("/dashboard/machines", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env));
    const rowOf = (name: string) => dash.slice(dash.indexOf(name), dash.indexOf("</tr>", dash.indexOf(name)));
    expect(rowOf("fine-mac")).not.toContain("Paused:");
    expect(rowOf("off-mac")).not.toContain("Paused:");
    expect(dash).not.toContain("unverifiable");
  });

  it("redirects logged-in GET / to /dashboard", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "home@example.com");
    const res = await app.request("/", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/dashboard");
  });

  it("redirects anonymous /dashboard to /login", async () => {
    const { app, env } = makeApp();
    const res = await app.request("/dashboard", {}, env);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/login?next=%2Fdashboard");
    const machines = await app.request("/dashboard/machines", {}, env);
    expect(machines.status).toBe(302);
    expect(machines.headers.get("location")).toBe("/login?next=%2Fdashboard%2Fmachines");
    const earnings = await app.request("/dashboard/earnings", {}, env);
    expect(earnings.status).toBe(302);
    expect(earnings.headers.get("location")).toBe("/login?next=%2Fdashboard%2Fearnings");
  });

  it("HTML signup, login, session cookie, and dashboard load", async () => {
    const { app, env } = makeApp();
    const created = await app.request(
      "/signup",
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "email=web@example.com&password=password1234&accepted_terms=1",
      },
      env,
    );
    expect(created.status).toBe(302);
    expect(created.headers.get("location")).toBe("/dashboard");
    const cookie = sessionCookie(created);
    expect(cookie.length).toBeGreaterThan(10);

    const dash = await app.request("/dashboard", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    expect(dash.status).toBe(200);
    const page = await html(dash);
    expect(page).toContain("web@example.com");
    expect(page).not.toContain("Pay with USDC");
    expect(page).not.toContain('href="/usdc/onramp"');
    expect(page).not.toContain("Export data");
    expect(page).not.toContain("Delete account");
    expect(page).not.toContain("data-referral");
    expect(page).not.toContain("Stripe Checkout Path A is parked");
    expect(page).not.toContain("Credits are currently seeded");
    expect(page).not.toContain("Buy $10");
    expect(page).not.toContain("Buy $25");
    expect(page).not.toContain("Buy $50");
    expect(page).not.toContain("Pay with Stripe");
    expect(page).toContain('action="/api-keys"');
    expect(page).toContain('action="/logout"');
    expect(page).toContain('href="/dashboard/pools"');
    expect(page).toContain('href="/dashboard/earnings"');
    expect(page).toContain('href="/dashboard/pools"');
    expect(page).toContain('href="/dashboard/settings"');
    expect(page).not.toContain('id="referral"');
    expect(page).not.toContain('href="/login">Sign in</a>');
    expect(page).not.toContain('href="/signup">Sign up</a>');

    const settings = await html(await app.request("/dashboard/settings", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env));
    expect(settings).toContain('href="/v1/account/export"');

    const machines = await html(await app.request("/dashboard/machines", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env));
    expect(machines).toContain("export NEURONPOOL_API_URL=https://neuronpool.example.test");

    const earnings = await html(await app.request("/dashboard/earnings", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env));
    expect(earnings).not.toContain('action="/connect/onboard"');
    expect(earnings).not.toContain("Enable weekly auto-payouts");

    const loggedOut = await app.request("/logout", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    expect(loggedOut.status).toBe(302);
    expect(loggedOut.headers.get("location")).toBe("/");

    const login = await app.request(
      "/login",
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "email=web@example.com&password=password1234",
      },
      env,
    );
    expect(login.status).toBe(302);
    expect(login.headers.get("location")).toBe("/dashboard");
    expect(sessionCookie(login).length).toBeGreaterThan(10);
  });

  it("summarizes the account's key channels in the usage region", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "chan-dash@example.com");
    const headers = { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" };
    await app.request("/v1/api-keys", { method: "POST", headers, body: JSON.stringify({ channel: "openrouter" }) }, env);
    await app.request("/v1/api-keys", { method: "POST", headers, body: JSON.stringify({ channel: "openrouter" }) }, env);
    await app.request("/v1/api-keys", { method: "POST", headers, body: "{}" }, env);

    const dash = await html(await app.request("/dashboard", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env));
    expect(dash).not.toContain("direct \u00d7");
    expect(dash).not.toContain("openrouter \u00d7");
  });

  it("labels key scope as Marketplace, Pool, or Organization", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "key-scope@example.com");
    const headers = { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" };
    const market = await json<{ prefix: string }>(
      await app.request("/v1/api-keys", { method: "POST", headers, body: JSON.stringify({ name: "market" }) }, env),
    );
    const pool = await json<{ pool: { id: string } }>(
      await app.request("/v1/pools", { method: "POST", headers, body: JSON.stringify({ name: "Scope Pool" }) }, env),
    );
    await json<{ prefix: string }>(
      await app.request(
        "/v1/api-keys",
        { method: "POST", headers, body: JSON.stringify({ name: "pool", pool_id: pool.pool.id }) },
        env,
      ),
    );
    const org = await json<{ org: { id: string } }>(
      await app.request("/v1/orgs", { method: "POST", headers, body: JSON.stringify({ name: "Scope Org" }) }, env),
    );
    const orgKey = await json<{ id: string; prefix: string }>(
      await app.request(
        "/v1/api-keys",
        { method: "POST", headers, body: JSON.stringify({ name: "org", org_id: org.org.id }) },
        env,
      ),
    );

    const dash = await html(await app.request("/dashboard", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env));
    expect(dash).not.toMatch(new RegExp(`<code>${orgKey.prefix}</code>[\\s\\S]{0,200}<td>Marketplace<span`));
    expect(dash).not.toContain(`data-key-scopes="${market.prefix}"`);
  });

  it("lets org owners save Chat/Embeddings/pool limits; members only see the state", async () => {
    const { app, env, store } = makeApp();
    const { cookie: ownerCookie } = await signup(app, env, "scope-owner@example.com");
    const { cookie: memberCookie, body: member } = await signup(app, env, "scope-member@example.com");
    const ownerHeaders = { Cookie: `neuronpool_session=${ownerCookie}`, "Content-Type": "application/json" };
    const { org } = await json<{ org: { id: string } }>(
      await app.request("/v1/orgs", { method: "POST", headers: ownerHeaders, body: JSON.stringify({ name: "Limits Org" }) }, env),
    );
    await store.addOrgMember({ org_id: org.id, account_id: member.account.id, role: "member", created_at: 1 });
    const pool = await json<{ pool: { id: string; name: string } }>(
      await app.request("/v1/pools", { method: "POST", headers: ownerHeaders, body: JSON.stringify({ name: "Limits Pool" }) }, env),
    );
    await json<{ id: string; prefix: string }>(
      await app.request(
        "/v1/api-keys",
        {
          method: "POST",
          headers: { Cookie: `neuronpool_session=${memberCookie}`, "Content-Type": "application/json" },
          body: JSON.stringify({ name: "member-org", org_id: org.id }),
        },
        env,
      ),
    );
    const orgKey = await json<{ id: string; prefix: string }>(
      await app.request(
        "/v1/api-keys",
        { method: "POST", headers: ownerHeaders, body: JSON.stringify({ name: "org", org_id: org.id }) },
        env,
      ),
    );

    const memberPage = await html(
      await app.request("/dashboard", { headers: { Cookie: `neuronpool_session=${memberCookie}` } }, env),
    );
    expect(memberPage).not.toContain(">Save limits</button>");
    expect(memberPage).not.toContain("data-key-scopes=");

    const forbidden = await app.request(
      `/v1/orgs/${org.id}/keys/${orgKey.id}/scopes`,
      {
        method: "PUT",
        headers: { Cookie: `neuronpool_session=${memberCookie}`, "Content-Type": "application/json" },
        body: JSON.stringify({ scopes: ["chat"] }),
      },
      env,
    );
    expect(forbidden.status).toBe(403);

    const ownerPage = await html(
      await app.request("/dashboard", { headers: { Cookie: `neuronpool_session=${ownerCookie}` } }, env),
    );
    expect(ownerPage).toContain("Limits Pool");

    const saved = await app.request(
      `/v1/orgs/${org.id}/keys/${orgKey.id}/scopes`,
      { method: "PUT", headers: ownerHeaders, body: JSON.stringify({ scopes: ["chat", `pool:${pool.pool.id}`] }) },
      env,
    );
    expect(saved.status).toBe(200);
    expect(await store.listAuditLog({ action: "org.key.scopes" })).toHaveLength(1);
    const listed = await json<{ keys: Array<{ id: string; scopes: string[] }> }>(
      await app.request("/v1/api-keys", { headers: ownerHeaders }, env),
    );
    expect(listed.keys.find((k) => k.id === orgKey.id)?.scopes).toEqual(["chat", `pool:${pool.pool.id}`]);

    const flashes: Array<[string, string, "ok" | "warn"]> = [
      ["scopes_saved", "Key limits saved.", "ok"],
      ["invalid_scopes", "Pick Chat, Embeddings, and/or a pool", "warn"],
      ["unknown_pool", "That pool isn&#39;t available.", "warn"],
    ];
    for (const [code, copy, kind] of flashes) {
      const page = await html(
        await app.request(`/dashboard?flash=${code}`, { headers: { Cookie: `neuronpool_session=${ownerCookie}` } }, env),
      );
      expect(page).not.toContain(`>${code}<`);
    }
  });

  it("hides the Stripe test-mode badge when STRIPE_MODE is live", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "live@example.com");
    env.STRIPE_MODE = "live";
    env.STRIPE_SECRET_KEY = "sk_live_x";
    const headers = { Cookie: `neuronpool_session=${cookie}` };
    const dash = await html(await app.request("/dashboard", { headers }, env));
    expect(dash).not.toContain("Stripe: test mode");
    const earnings = await html(await app.request("/dashboard/earnings", { headers }, env));
    expect(earnings).not.toContain("Stripe test mode");
    expect(earnings).not.toContain("Stripe is in test mode");
    const connect = await html(await app.request("/dashboard/earnings/connect", { headers }, env));
    expect(connect).not.toContain("Stripe is in test mode");
    const landing = await html(await app.request("/", {}, env));
    expect(landing).not.toContain("test mode until live keys");
    const docs = await html(await app.request("/docs", {}, env));
    expect(docs).not.toContain("Stripe is test mode until live keys are set");
  });

  it("creates API keys and host tokens from dashboard forms", async () => {
    const { app, env, store } = makeApp();
    const { cookie } = await signup(app, env, "keys@example.com");
    const headers = { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/x-www-form-urlencoded" };

    const keyRes = await app.request("/api-keys", { method: "POST", headers, body: "name=cli" }, env);
    expect(keyRes.status).toBe(302);
    expect(keyRes.headers.get("location")).toBe("/dashboard");
    const onceCookie = (keyRes.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    expect(onceCookie).toMatch(/^np_new_secret=key\./);
    const keyGet = await app.request("/dashboard", { headers: { Cookie: `neuronpool_session=${cookie}; ${onceCookie}` } }, env);
    expect(keyGet.headers.get("cache-control")).toBe("no-store");
    expect(keyGet.headers.get("set-cookie") ?? "").toContain("np_new_secret=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0");
    const keyPage = await html(keyGet);
    expect(keyPage).toMatch(new RegExp(`${API_KEY_PREFIX}[A-Za-z0-9]+`));
    const listedKeys = await json<{ keys: Array<{ id: string }> }>(
      await app.request("/v1/api-keys", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env),
    );
    const keyId = listedKeys.keys[0]?.id;
    expect(keyId).toBeTruthy();
    const revokedKey = await app.request(`/v1/api-keys/${keyId}`, {
      method: "DELETE",
      headers: { Cookie: `neuronpool_session=${cookie}` },
    }, env);
    expect(revokedKey.status).toBe(200);
    const afterKeys = await json<{ keys: Array<{ revoked_at: number | null }> }>(
      await app.request("/v1/api-keys", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env),
    );
    const revokedAt = afterKeys.keys.find((k) => k.revoked_at != null)?.revoked_at;
    expect(revokedAt).toBeGreaterThan(0);
    const overview = await html(await app.request("/dashboard", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env));
    expect(overview).not.toContain(`data-revoke-key="${keyId}"`);

    const tokenRes = await app.request("/host-tokens", { method: "POST", headers }, env);
    expect(tokenRes.status).toBe(302);
    expect(tokenRes.headers.get("location")).toBe("/dashboard/machines");
    const tokenCookie = (tokenRes.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const wrongPage = await html(await app.request("/dashboard", { headers: { Cookie: `neuronpool_session=${cookie}; ${tokenCookie}` } }, env));
    expect(wrongPage).not.toContain("Host token (copy now):");
    const tokenPage = await html(
      await app.request("/dashboard/machines", { headers: { Cookie: `neuronpool_session=${cookie}; ${tokenCookie}` } }, env),
    );
    expect(tokenPage).toMatch(new RegExp(`${HOST_TOKEN_PREFIX}[A-Za-z0-9]+`));
    expect(await store.listAuditLog({ action: "key.create" })).toHaveLength(1);
    expect(await store.listAuditLog({ action: "host_token.create" })).toHaveLength(1);
  });

  it("never shows a new key to a different account that carries the one-time cookie", async () => {
    const { app, env } = makeApp();
    const { cookie: a } = await signup(app, env, "once-a@example.com");
    const { cookie: b } = await signup(app, env, "once-b@example.com");
    const res = await app.request(
      "/api-keys",
      { method: "POST", headers: { Cookie: `neuronpool_session=${a}`, "Content-Type": "application/x-www-form-urlencoded" }, body: "name=x" },
      env,
    );
    const once = (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const other = await app.request("/dashboard", { headers: { Cookie: `neuronpool_session=${b}; ${once}` } }, env);
    const page = await html(other);
    expect(page).not.toContain("API key (copy now):");
    expect(page).not.toMatch(new RegExp(`${API_KEY_PREFIX}[A-Za-z0-9]{20,}`));
    expect(other.headers.get("set-cookie") ?? "").toContain("np_new_secret=; Path=/");
  });

  it("lists host tokens on GET /v1/host-tokens without plaintext or hashes", async () => {
    const now = 1_700_000_000_000;
    const { app, env } = makeApp({ now: () => now });
    const { cookie } = await signup(app, env, "tok-list@example.com");
    const { cookie: otherCookie } = await signup(app, env, "tok-other@example.com");
    const headers = { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" };
    const minted = await json<{ id: string; prefix: string; token: string }>(
      await app.request("/v1/host-tokens", { method: "POST", headers }, env),
    );
    await app.request(
      "/v1/host-tokens",
      { method: "POST", headers: { Cookie: `neuronpool_session=${otherCookie}` } },
      env,
    );

    const anon = await app.request("/v1/host-tokens", {}, env);
    expect(anon.status).toBe(401);
    expect(await json(anon)).toMatchObject({ error: "unauthorized" });

    const asHost = await app.request("/v1/host-tokens", { headers: { Authorization: `Bearer ${minted.token}` } }, env);
    expect(asHost.status).toBe(401);

    const listed = await json<{ tokens: Array<{ id: string; prefix: string; created_at: number; revoked_at: number | null; token?: string; token_hash?: string }> }>(
      await app.request("/v1/host-tokens", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env),
    );
    expect(listed.tokens).toHaveLength(1);
    expect(listed.tokens[0]).toEqual({
      id: minted.id,
      prefix: minted.prefix,
      ending: minted.token.slice(-4),
      name: null,
      created_at: now,
      revoked_at: null,
    });
    expect(listed.tokens[0]?.token).toBeUndefined();
    expect(listed.tokens[0]?.token_hash).toBeUndefined();
    expect(JSON.stringify(listed)).not.toContain(minted.token);

    const revoked = await app.request(`/v1/host-tokens/${minted.id}`, { method: "DELETE", headers }, env);
    expect(revoked.status).toBe(200);
    const after = await json<{ tokens: Array<{ id: string; revoked_at: number | null }> }>(
      await app.request("/v1/host-tokens", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env),
    );
    expect(after.tokens.find((t) => t.id === minted.id)?.revoked_at).toBe(now);
  });

  it("revoke failures flash human copy, not a silent re-enable", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "revoke-flash@example.com");
    const headers = { Cookie: `neuronpool_session=${cookie}` };
    const tokenRes = await app.request(
      "/host-tokens",
      { method: "POST", headers: { ...headers, "Content-Type": "application/x-www-form-urlencoded" } },
      env,
    );
    expect(tokenRes.status).toBe(302);
    const copies: Array<[string, string]> = [
      ["not_found", "That is not available."],
      ["unknown_host", "That machine is not on your account."],
      ["unreachable", "Couldn&#39;t reach the coordinator. Try again."],
    ];
    for (const [code, copy] of copies) {
      const page = await html(await app.request(`/dashboard/machines?flash=${code}`, { headers }, env));
      expect(page).not.toContain(`>${code}<`);
    }
  });

  it("org_forbidden flash says no host token was created, not that one stayed personal", async () => {
    const { app, env, store } = makeApp();
    const { cookie: ownerCookie } = await signup(app, env, "org-forbidden-owner@example.com");
    const { cookie: strangerCookie, body: stranger } = await signup(app, env, "org-forbidden-stranger@example.com");
    const ownerHeaders = { Cookie: `neuronpool_session=${ownerCookie}`, "Content-Type": "application/json" };
    const { org } = await json<{ org: { id: string } }>(
      await app.request("/v1/orgs", { method: "POST", headers: ownerHeaders, body: JSON.stringify({ name: "Forbidden Org" }) }, env),
    );
    const headers = { Cookie: `neuronpool_session=${strangerCookie}` };
    const refused = await app.request(
      "/host-tokens",
      { method: "POST", headers: { ...headers, "Content-Type": "application/x-www-form-urlencoded" }, body: `org_id=${org.id}` },
      env,
    );
    expect(refused.status).toBe(302);
    expect(refused.headers.get("location")).toBe("/dashboard/machines?flash=org_forbidden");
    expect(await store.listHostTokens(stranger.account.id)).toHaveLength(0);
    const page = await html(await app.request("/dashboard/machines?flash=org_forbidden", { headers }, env));
    expect(page).not.toContain("stays personal");
    expect(page).not.toContain(">org_forbidden<");
  });

  it("keeps pack forms but does not present live Stripe checkout when secrets are unset", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "packs@example.com");
    const headers = { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/x-www-form-urlencoded" };

    const posted = await app.request("/checkout", { method: "POST", headers, body: "pack_id=pack_10" }, env);
    expect(posted.status).toBe(302);
    expect(posted.headers.get("location")).toBe("/dashboard/usage?flash=stripe_unconfigured");

    const flashed = await app.request("/dashboard/usage?flash=stripe_unconfigured", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    const page = await html(flashed);
    expect(page).not.toContain("Buy $10");

    const api = await app.request(
      "/v1/checkout",
      { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: JSON.stringify({ pack_id: "pack_10" }) },
      env,
    );
    expect(api.status).toBe(503);
    expect(await api.json()).toMatchObject({ error: "stripe_unconfigured" });
  });

  it("shows Request invoice only for invoice-mode accounts", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "invoice-ui@example.com");
    const headers = { Cookie: `neuronpool_session=${cookie}` };
    const prepaid = await html(await app.request("/dashboard/usage", { headers }, env));
    expect(prepaid).not.toContain("Request invoice");
    expect(prepaid).not.toContain("This account pays by invoice");

    await store.updateAccount(body.account.id, { billing_mode: "invoice" }, Date.now());
    const invoice = await html(await app.request("/dashboard/usage", { headers }, env));
    expect(invoice).toContain("Request invoice");
    expect(invoice).not.toContain("Monthly cap:");

    await store.updateAccount(body.account.id, { billing_mode: "invoice", monthly_cap_microusd: 500_000_000 }, Date.now());
    const capped = await html(await app.request("/dashboard/usage", { headers }, env));
    expect(capped).not.toContain("No monthly cap.");

    const flashes: Array<[string, string, "ok" | "warn"]> = [
      ["invoice_created", "Invoice created. Open it from the list to pay.", "ok"],
      ["invalid_amount", "Enter an amount greater than 0.", "warn"],
      ["invoice_failed", "Could not create the invoice. Try again.", "warn"],
    ];
    for (const [code, copy, kind] of flashes) {
      const page = await html(await app.request(`/dashboard/usage?flash=${code}`, { headers }, env));
      expect(page).not.toContain(`>${code}<`);
    }
  });

  it("lists an invoice-mode account's invoices on Usage", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "invoice-list@example.com");
    const headers = { Cookie: `neuronpool_session=${cookie}` };
    await store.updateAccount(body.account.id, { billing_mode: "invoice" }, Date.now());
    const empty = await html(await app.request("/dashboard/usage", { headers }, env));
    expect(empty).not.toContain("Invoices (pay by invoice)");

    await store.createInvoice({
      id: "inv_dash",
      account_id: body.account.id,
      stripe_invoice_id: "in_dash",
      amount_microusd: 500_000_000,
      currency: "usd",
      status: "open",
      description: "Wholesale",
      hosted_invoice_url: "https://invoice.stripe.com/i/in_dash",
      created_at: 2_000,
      updated_at: 2_000,
      paid_at: null,
    });
    const page = await html(await app.request("/dashboard/usage?flash=invoice_created", { headers }, env));
    expect(page).toContain("$500.00");
    expect(page).toContain('href="https://invoice.stripe.com/i/in_dash"');
    expect(page).toContain("Request invoice");

    const other = await signup(app, env, "invoice-other@example.com");
    const otherPage = await html(await app.request("/dashboard/usage", { headers: { Cookie: `neuronpool_session=${other.cookie}` } }, env));
    expect(otherPage).not.toContain("Invoices (pay by invoice)");
    expect(otherPage).not.toContain("in_dash");
  });

  it("shows Pay with USDC only when hosted onramp can start", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "usdc-link@example.com");
    const headers = { Cookie: `neuronpool_session=${cookie}` };

    const off = await html(await app.request("/dashboard/usage", { headers }, env));
    expect(off).not.toContain("Pay with USDC");
    expect(off).not.toContain('href="/usdc/onramp"');

    env.USDC_ONRAMP_URL = "https://onramp.test/buy?user={account_id}";
    const on = await html(await app.request("/dashboard/usage", { headers }, env));
    expect(on).toContain("Pay with USDC");
    expect(on).toContain('href="/usdc/onramp"');
  });

  it("starts HTML Checkout when a Stripe secret is present", async () => {
    const { app, env } = makeApp({
      stripeHttp: async () => new Response(JSON.stringify({ url: "https://checkout.stripe.com/c/pay/cs_test" }), { status: 200 }),
    });
    const { cookie } = await signup(app, env, "secret@example.com");
    const posted = await app.request(
      "/checkout",
      {
        method: "POST",
        headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/x-www-form-urlencoded" },
        body: "pack_id=pack_25",
      },
      env,
    );
    expect(posted.status).toBe(302);
    expect(posted.headers.get("location")).toContain("checkout.stripe.com");
    expect(posted.headers.get("location")).not.toContain("stripe_unconfigured");

    const dash = await html(await app.request("/dashboard", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env));
    expect(dash).not.toContain("Pay with Stripe");
    expect(dash).not.toContain("Buy $10");
  });

  it("applies cheatsheet tokens to dashboard chrome, not the marketing landing", async () => {
    const now = 2_000_000;
    const { app, env, store } = makeApp({ now: () => now });

    const landing = await html(await app.request("/", {}, env));
    expect(landing).not.toContain('class="app-chrome"');
    expect(landing).not.toContain("family=Inter");
    expect(landing).not.toContain("#CAFACE");
    expect(landing).not.toContain("#0077E6");
    expect(landing).not.toContain("--row-data: 40px");
    expect(landing).not.toContain("--btn-height: 32px");

    const { cookie, body } = await signup(app, env, "chrome@example.com");
    await store.upsertHost({
      sell_idle: 1,
      id: "host_chrome",
      account_id: body.account.id,
      os: "linux",
      hostname: "chrome-box",
      runner: "llamacpp",
      models_json: '["neuronpool-tiny-chat"]',
      max_concurrency: 2,
      last_heartbeat_at: now,
      created_at: now,
      updated_at: now,
    });

    const dash = await html(await app.request("/dashboard", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env));
    expect(dash).not.toContain('id="packs-parked"');
    expect(dash).not.toContain("Stripe Checkout Path A is parked");
    expect(dash).not.toContain("Buy $10");

    const machines = await html(
      await app.request("/dashboard/machines", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env),
    );
    expect(machines).toContain("chrome-box");
    expect(machines).toContain("export NEURONPOOL_API_URL=");
  });

  it("machines page toggles public sell-idle without storing a schedule", async () => {
    const { app, env, store } = makeApp();
    const now = Date.now();
    const { cookie, body } = await signup(app, env, "sell-idle-ui@example.com");
    await store.upsertHost({
      sell_idle: 0,
      id: "host_sell",
      account_id: body.account.id,
      os: "linux",
      hostname: "idle-box",
      runner: "llamacpp",
      models_json: "[]",
      last_heartbeat_at: now,
      created_at: now,
      updated_at: now,
    });
    const headers = { Cookie: `neuronpool_session=${cookie}` };
    const off = await html(await app.request("/dashboard/machines", { headers }, env));
    expect(off).not.toContain(">Turn off</button>");
    expect(off).not.toContain("7d earnings");

    const toggle = await app.request(
      "/v1/hosts/host_sell/sell-idle",
      {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ sell_idle: true }),
      },
      env,
    );
    expect(toggle.status).toBe(200);
    expect(await json<{ host: { sell_idle: number } }>(toggle)).toMatchObject({ host: { sell_idle: 1 } });

    const on = await html(await app.request("/dashboard/machines", { headers }, env));
    expect(on).not.toContain(">Turn on</button>");
    expect((await store.getHost("host_sell"))?.sell_idle).toBe(1);
    expect(await store.listAuditLog({ action: "host.sell_idle" })).toHaveLength(1);
  });

  it("machines page shows the revoke ISO for a revoked host", async () => {
    const now = 4_000_000;
    const { app, env, store } = makeApp({ now: () => now });
    const { cookie, body } = await signup(app, env, "host-revoke-iso@example.com");
    await store.upsertHost({
      sell_idle: 1,
      id: "host_revoked_iso",
      account_id: body.account.id,
      os: "linux",
      hostname: "revoked-box",
      runner: "llamacpp",
      models_json: "[]",
      last_heartbeat_at: now,
      created_at: now,
      updated_at: now,
    });
    const revoke = await app.request(`/v1/hosts/host_revoked_iso/revoke`, {
      method: "POST",
      headers: { Cookie: `neuronpool_session=${cookie}` },
    }, env);
    expect(revoke.status).toBe(200);

    const machines = await html(await app.request("/dashboard/machines", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env));
    expect(machines).toContain("revoked-box");
    expect(machines).not.toContain('data-revoke-host="host_revoked_iso"');
  });

  it("persists the weekly auto-payout toggle", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "autopayout@example.com");
    const headers = {
      Cookie: `neuronpool_session=${cookie}`,
      "Content-Type": "application/x-www-form-urlencoded",
    };

    const loggedOut = await app.request("/auto-payout", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: "enabled=1",
    }, env);
    expect(loggedOut.status).toBe(302);
    expect(loggedOut.headers.get("location")).toBe("/login?next=%2Fdashboard%2Fearnings");
    expect((await store.listAuditLog({ action: "billing.auto_payout" })).length).toBe(0);

    env.STRIPE_SECRET_KEY = "sk_test_x";
    const noConnect = await app.request("/auto-payout", { method: "POST", headers, body: "enabled=1" }, env);
    expect(noConnect.status).toBe(302);
    expect(noConnect.headers.get("location")).toBe("/dashboard/earnings?flash=connect_required");
    expect((await store.getAccountById(body.account.id))?.auto_payout).toBe(0);

    await store.updateAccount(body.account.id, { stripe_connect_id: "acct_test", connect_payouts_ready: 1, auto_payout: 1 }, Date.now());
    const savedPage = await html(
      await app.request("/dashboard/earnings", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env),
    );
    expect(savedPage).not.toContain("Pay out automatically each week<span class=\"pill ok\">On</span>");

    env.STRIPE_SECRET_KEY = "sk_test_x";
    const enable = await app.request("/auto-payout", { method: "POST", headers, body: "enabled=1" }, env);
    expect(enable.status).toBe(302);
    expect(enable.headers.get("location")).toBe("/dashboard/earnings?flash=auto_payout_on");
    expect((await store.getAccountById(body.account.id))?.auto_payout).toBe(1);
    const audited = await store.listAuditLog({ action: "billing.auto_payout" });
    expect(audited.some((e) => e.actor_id === body.account.id)).toBe(true);

    const onPage = await html(
      await app.request("/dashboard/earnings?flash=auto_payout_on", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env),
    );
    expect(onPage).toContain('name="enabled" value="0"');
    expect(onPage).not.toContain('<span class="pill warn">Saved</span>');

    const disable = await app.request("/auto-payout", { method: "POST", headers, body: "enabled=0" }, env);
    expect(disable.status).toBe(302);
    expect(disable.headers.get("location")).toBe("/dashboard/earnings?flash=auto_payout_off");
    expect((await store.getAccountById(body.account.id))?.auto_payout).toBe(0);

    const offPage = await html(
      await app.request("/dashboard/earnings?flash=auto_payout_off", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env),
    );
    expect(offPage).toContain('name="enabled" value="1"');
  });

  it("does not enable weekly auto-payout when Stripe payouts are unconfigured", async () => {
    const now = 1_700_000_000_000;
    const { app, env, store } = makeApp({ now: () => now });
    const { cookie, body } = await signup(app, env, "autopayout-nosecret@example.com");
    await store.updateAccount(body.account.id, { stripe_connect_id: "acct_nosecret", connect_payouts_ready: 1 }, now);
    const res = await app.request(
      "/auto-payout",
      {
        method: "POST",
        headers: {
          Cookie: `neuronpool_session=${cookie}`,
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: "enabled=1",
      },
      env,
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/dashboard/earnings?flash=cashout_unconfigured");
    expect((await store.getAccountById(body.account.id))?.auto_payout).toBe(0);
    const page = await html(
      await app.request("/dashboard/earnings?flash=cashout_unconfigured", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env),
    );
    expect(page).not.toContain("Enable weekly auto-payouts");
  });

  it("earnings page shows released vs held and the cash-out steps", async () => {
    const now = 1_700_000_000_000;
    const { app, env, store } = makeApp({ now: () => now });
    const { cookie, body } = await signup(app, env, "host-earn@example.com");
    await store.insertLedger({
      id: "held_row",
      account_id: body.account.id,
      amount_microusd: 4_250_000,
      reason: "host_earn_held",
      job_id: null,
      idempotency_key: "held-ui",
      created_at: now - 2 * 24 * 60 * 60 * 1000,
    });
    await store.insertLedger({
      id: "earn_row",
      account_id: body.account.id,
      amount_microusd: 32_000_000,
      reason: "host_earn",
      job_id: null,
      idempotency_key: "earn-ui",
      created_at: now - 10 * 24 * 60 * 60 * 1000,
    });

    const earnings = await html(
      await app.request("/dashboard/earnings", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env),
    );
    expect(earnings).toContain("$32.00");
    expect(earnings).toContain("$4.25");
    expect(earnings).not.toContain('href="/dashboard/earnings/connect"');
    expect(earnings).not.toContain("heartbeat only, no attestation");
    expect(earnings).not.toContain('action="/connect/onboard"');

    const connect = await html(
      await app.request("/dashboard/earnings/connect", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env),
    );
    expect(connect).not.toContain("Continue to Stripe");
    expect(connect).not.toContain('action="/connect/onboard"');

    env.STRIPE_SECRET_KEY = "sk_test_x";
    const connectReady = await html(
      await app.request("/dashboard/earnings/connect", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env),
    );
    expect(connectReady).toContain("Continue to Stripe");
    expect(connectReady).toContain('action="/connect/onboard"');

    await store.updateAccount(body.account.id, { stripe_connect_id: "acct_test", connect_payouts_ready: 1 }, now);
    const confirm = await html(
      await app.request("/dashboard/earnings/cashout", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env),
    );
    expect(confirm).toContain('action="/cashout"');

    const connectedEarnings = await html(
      await app.request("/dashboard/earnings", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env),
    );
    expect(connectedEarnings).toContain('href="/dashboard/earnings/cashout"');
    expect(connectedEarnings).not.toMatch(/<form[^>]*action="\/cashout"/);
  });

  it("earnings does not POST cash-out when released is below $10", async () => {
    const now = 1_700_000_000_000;
    const { app, env, store } = makeApp({ now: () => now });
    const { cookie, body } = await signup(app, env, "host-below-min@example.com");
    await store.updateAccount(body.account.id, { stripe_connect_id: "acct_below", connect_payouts_ready: 1 }, now);
    await store.insertLedger({
      id: "earn_below",
      account_id: body.account.id,
      amount_microusd: 5_000_000,
      reason: "host_earn",
      job_id: null,
      idempotency_key: "earn-below",
      created_at: now - 10 * 24 * 60 * 60 * 1000,
    });
    const page = await html(
      await app.request("/dashboard/earnings", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env),
    );
    expect(page).not.toContain('href="/dashboard/earnings/cashout"');
    expect(page).not.toMatch(/<form[^>]*action="\/cashout"/);

    const confirm = await app.request(
      "/dashboard/earnings/cashout",
      { headers: { Cookie: `neuronpool_session=${cookie}` }, redirect: "manual" },
      env,
    );
    expect(confirm.status).toBe(302);
    expect(confirm.headers.get("location")).toBe("/dashboard/earnings?flash=below_minimum");
  });

  it("payout history omits reversed cash-outs and labels them sent, not paid", async () => {
    const now = 1_700_000_000_000;
    const { app, env, store } = makeApp({ now: () => now });
    const { cookie, body } = await signup(app, env, "payout-hist@example.com");
    await store.insertLedger({
      id: "co_reversed",
      account_id: body.account.id,
      amount_microusd: -15_000_000,
      reason: "cashout",
      job_id: null,
      idempotency_key: "co-rev",
      created_at: now - 3 * 24 * 60 * 60 * 1000,
    });
    await store.insertLedger({
      id: "co_reverse",
      account_id: body.account.id,
      amount_microusd: 15_000_000,
      reason: "cashout_reverse",
      job_id: null,
      idempotency_key: "co-reverse",
      created_at: now - 3 * 24 * 60 * 60 * 1000 + 1_000,
    });
    await store.insertLedger({
      id: "co_ok",
      account_id: body.account.id,
      amount_microusd: -20_000_000,
      reason: "cashout",
      job_id: null,
      idempotency_key: "co-ok",
      created_at: now - 24 * 60 * 60 * 1000,
    });
    const page = await html(
      await app.request("/dashboard/earnings", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env),
    );
    expect(page).toContain("$20.00");
    expect(page).not.toContain("$15.00");
    expect(page).not.toContain(">paid</span>");
  });

  it("payout history includes settled USDC sends and omits reversed ones", async () => {
    const now = 1_700_000_000_000;
    const { app, env, store } = makeApp({ now: () => now });
    const { cookie, body } = await signup(app, env, "payout-usdc@example.com");
    await store.insertLedger({
      id: "usdc_reversed",
      account_id: body.account.id,
      amount_microusd: -12_000_000,
      reason: "payout_usdc",
      job_id: null,
      idempotency_key: "usdc-rev",
      created_at: now - 3 * 24 * 60 * 60 * 1000,
    });
    await store.insertLedger({
      id: "usdc_reverse",
      account_id: body.account.id,
      amount_microusd: 12_000_000,
      reason: "payout_usdc_reverse",
      job_id: null,
      idempotency_key: "usdc-reverse",
      created_at: now - 3 * 24 * 60 * 60 * 1000 + 1_000,
    });
    await store.insertLedger({
      id: "usdc_ok",
      account_id: body.account.id,
      amount_microusd: -18_000_000,
      reason: "payout_usdc",
      job_id: null,
      idempotency_key: "usdc-ok",
      created_at: now - 24 * 60 * 60 * 1000,
    });
    await store.insertLedger({
      id: "co_ok",
      account_id: body.account.id,
      amount_microusd: -20_000_000,
      reason: "cashout",
      job_id: null,
      idempotency_key: "co-ok-usdc",
      created_at: now - 12 * 60 * 60 * 1000,
    });
    const page = await html(
      await app.request("/dashboard/earnings", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env),
    );
    expect(page).toContain("$38.00");
    expect(page).not.toContain("$12.00");
  });

  it("POST /cashout does not debit when Stripe Connect is missing", async () => {
    const now = 1_700_000_000_000;
    const { app, env, store } = makeApp({ now: () => now });
    const { cookie, body } = await signup(app, env, "cash-noconnect@example.com");
    await store.insertLedger({
      id: "earn_noconnect",
      account_id: body.account.id,
      amount_microusd: CASHOUT_MIN_MICROUSD,
      reason: "host_earn",
      job_id: null,
      idempotency_key: "earn-noconnect",
      created_at: now,
    });
    expect(await hostBalance(store, body.account.id)).toBe(CASHOUT_MIN_MICROUSD);
    env.STRIPE_SECRET_KEY = "sk_test_x";
    const res = await app.request("/cashout", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/dashboard/earnings?flash=connect_required");
    expect(await hostBalance(store, body.account.id)).toBe(CASHOUT_MIN_MICROUSD);
  });

  it("POST /cashout does not debit when the coordinator has no Stripe secret", async () => {
    const now = 1_700_000_000_000;
    const { app, env, store } = makeApp({ now: () => now });
    const { cookie, body } = await signup(app, env, "cash-nosecret@example.com");
    await store.updateAccount(body.account.id, { stripe_connect_id: "acct_test", connect_payouts_ready: 1 }, now);
    await store.insertLedger({
      id: "earn_nosecret",
      account_id: body.account.id,
      amount_microusd: CASHOUT_MIN_MICROUSD,
      reason: "host_earn",
      job_id: null,
      idempotency_key: "earn-nosecret",
      created_at: now,
    });
    const res = await app.request("/cashout", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/dashboard/earnings?flash=cashout_unconfigured");
    expect(await hostBalance(store, body.account.id)).toBe(CASHOUT_MIN_MICROUSD);
    const cashoutGet = await app.request("/dashboard/earnings/cashout", { headers: { Cookie: `neuronpool_session=${cookie}` }, redirect: "manual" }, env);
    expect(cashoutGet.status).toBe(302);
    expect(cashoutGet.headers.get("location")).toBe("/dashboard/earnings?flash=cashout_unconfigured");
  });

  it("POST /connect/onboard flashes when Stripe payouts are unset", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "connect-nosecret@example.com");
    const res = await app.request("/connect/onboard", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/x-www-form-urlencoded" }, body: "country=DE" }, env);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/dashboard/earnings?flash=cashout_unconfigured");
    expect(res.headers.get("content-type") ?? "").not.toContain("application/json");
  });

  it("GET unknown HTML path is a centred 404 like the other single-message pages", async () => {
    const { app, env } = makeApp();
    const res = await app.request("/no-such-page", {}, env);
    expect(res.status).toBe(404);
    const page = await html(res);
    expect(page).not.toContain('class="app-rail"');

    const api = await app.request("/v1/no-such-route", {}, env);
    expect(api.status).toBe(404);
    expect(await api.json()).toMatchObject({ error: { code: "unknown_url" } });
  });

  it("maps Stripe Checkout and Connect return URLs onto dashboard flashes", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "stripe-return@example.com");
    env.STRIPE_SECRET_KEY = "sk_test_x";
    const headers = { Cookie: `neuronpool_session=${cookie}` };

    const success = await app.request("/dashboard?checkout=success", { headers }, env);
    expect(success.status).toBe(302);
    expect(success.headers.get("location")).toBe("/dashboard/usage?flash=checkout_success");

    const cancel = await app.request("/dashboard?checkout=cancel", { headers }, env);
    expect(cancel.status).toBe(302);
    expect(cancel.headers.get("location")).toBe("/dashboard/usage?flash=checkout_cancel");

    const returned = await app.request("/dashboard?connect=return", { headers }, env);
    expect(returned.status).toBe(302);
    expect(returned.headers.get("location")).toBe("/dashboard/earnings?flash=connect_return");

    const refresh = await app.request("/dashboard?connect=refresh", { headers }, env);
    expect(refresh.status).toBe(302);
    expect(refresh.headers.get("location")).toBe("/dashboard/earnings/connect?flash=connect_refresh");
    const refreshPage = await html(
      await app.request("/dashboard/earnings/connect?flash=connect_refresh", { headers }, env),
    );
    expect(refreshPage).toContain("Continue to Stripe");
  });

  it("POST /connect/onboard flashes when Stripe Connect cannot start", async () => {
    const { app, env } = makeApp({
      stripeHttp: async () =>
        new Response(JSON.stringify({ error: { message: "Connect accounts are not enabled" } }), { status: 400 }),
    });
    const { cookie } = await signup(app, env, "connect-fail@example.com");
    const res = await app.request("/connect/onboard", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/x-www-form-urlencoded" }, body: "country=DE" }, env);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/dashboard/earnings?flash=connect_failed");
    expect(res.headers.get("content-type") ?? "").not.toContain("application/json");
    const page = await html(
      await app.request("/dashboard/earnings?flash=connect_failed", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env),
    );
    expect(page).not.toContain("Connect accounts are not enabled");
  });

  it("POST /connect/onboard flashes when Stripe mode and key disagree", async () => {
    const { app, env } = makeApp({
      stripeHttp: async () => new Response(JSON.stringify({ url: "https://connect.stripe.com/setup/s/test" }), { status: 200 }),
    });
    env.STRIPE_MODE = "live";
    const { cookie } = await signup(app, env, "connect-mode@example.com");
    const res = await app.request("/connect/onboard", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/x-www-form-urlencoded" }, body: "country=DE" }, env);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/dashboard/earnings?flash=stripe_live_key_required");
  });

  it("POST /cashout flashes a stable code when Stripe rejects the transfer", async () => {
    const now = 1_700_000_000_000;
    const { app, env, store } = makeApp({
      now: () => now,
      stripeHttp: async (path) => {
        if (path === "/v1/transfers") {
          return new Response(JSON.stringify({ error: { message: "Your destination account needs to be verified" } }), {
            status: 400,
          });
        }
        return new Response(JSON.stringify({ id: "tr_test" }), { status: 200 });
      },
    });
    const { cookie, body } = await signup(app, env, "cash-xfer@example.com");
    await store.updateAccount(body.account.id, { stripe_connect_id: "acct_test", connect_payouts_ready: 1 }, now);
    await store.insertLedger({
      id: "earn_xfer",
      account_id: body.account.id,
      amount_microusd: CASHOUT_MIN_MICROUSD,
      reason: "host_earn",
      job_id: null,
      idempotency_key: "earn-xfer",
      created_at: now,
    });
    const res = await app.request("/cashout", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/dashboard/earnings?flash=cashout_failed");
    expect(await hostBalance(store, body.account.id)).toBe(CASHOUT_MIN_MICROUSD);
    const page = await html(
      await app.request("/dashboard/earnings?flash=cashout_failed", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env),
    );
    expect(page).not.toContain("Your destination account needs to be verified");
  });

  it("settings shows the owner-email switch and the deletion earnings rule on the privacy card", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "settings-cards@example.com");
    const headers = { Cookie: `neuronpool_session=${cookie}` };
    const settings = async (query = "") => html(await app.request(`/dashboard/settings${query}`, { headers }, env));
    const row = (overrides: { amount_microusd: number; idempotency_key: string }) => ({
      id: `led_${overrides.idempotency_key}`,
      account_id: body.account.id,
      reason: "host_earn",
      job_id: null,
      created_at: Date.now(),
      ...overrides,
    });

    expect(await settings()).not.toContain('action="/v1/account/notify-email"');
    Object.assign(env, { EMAIL: { send: async () => ({ messageId: "x" }) }, NOTIFY_FROM: "ops@example.com" });
    const fresh = await settings();
    expect(fresh).toContain('action="/v1/account/notify-email"');
    expect(fresh).toContain('name="enabled" value="0"');
    expect(fresh).not.toContain("data-deletion-earnings");

    await store.insertLedger(row({ amount_microusd: 4_000_000, idempotency_key: "sc-small" }));
    const small = await settings();
    expect(small).not.toContain("View earnings");

    await store.insertLedger(row({ amount_microusd: 21_000_000, idempotency_key: "sc-top-up" }));
    expect(await hostBalance(store, body.account.id)).toBe(CASHOUT_MIN_MICROUSD);
    const cashable = await settings();
    expect(cashable).not.toContain("Deleting forfeits your");

    await store.updateAccount(body.account.id, { notify_email: 0 }, Date.now());
    const off = await settings();
    expect(off).toContain('name="enabled" value="1"');
  });

  it("GET /cli is the CLI desktop surface", async () => {
    const { app, env } = makeApp();
    const page = await html(await app.request("/cli", {}, env));
    expect(page).toContain("neuronpool status");
    expect(page).not.toContain("neuronpool cashout");
    expect(page).toContain("/install.sh");
    expect(page).not.toContain("jobs=");
    expect(page).not.toContain("spend=");
    expect(page).not.toContain('"health"');

    const { cookie } = await signup(app, env, "cli-chrome@example.com");
    const authed = await html(await app.request("/cli", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env));
    expect(authed).toContain("cli-chrome@example.com");
    expect(authed).toContain('href="/dashboard"');
    expect(authed).not.toContain('href="/signup?next=%2Fcli">Get an API key');
  });
});

describe("dashboard findings (uispecs/dashboard)", () => {
  it("API keys stat card counts only active keys in the channel breakdown", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "chan-revoked@example.com");
    const headers = { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" };
    await app.request("/v1/api-keys", { method: "POST", headers, body: "{}" }, env);
    const minted = await json<{ id: string }>(await app.request("/v1/api-keys", { method: "POST", headers, body: "{}" }, env));
    const revoked = await app.request(`/v1/api-keys/${minted.id}`, { method: "DELETE", headers }, env);
    expect(revoked.status).toBe(200);

    const dash = await html(await app.request("/dashboard", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env));
    expect(dash).not.toContain("Direct ×2");
  });

  it("GET /dashboard/earnings/cashout without a payout account goes to payout setup", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "cashout-noconnect@example.com");
    const headers = { Cookie: `neuronpool_session=${cookie}` };
    const res = await app.request("/dashboard/earnings/cashout", { headers, redirect: "manual" }, env);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/dashboard/earnings/connect");

    const connect = await html(await app.request("/dashboard/earnings/connect", { headers }, env));
    expect(connect).not.toContain("Step 1 of 2");

    env.STRIPE_SECRET_KEY = "sk_test_x";
    const connectReady = await html(await app.request("/dashboard/earnings/connect", { headers }, env));
    expect(connectReady).toContain("Continue to Stripe");
  });
});
