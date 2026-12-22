import { describe, expect, it } from "vitest";
import { startCheckout } from "../http";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { NeuronpoolStore } from "../storage/store";
import { json, makeApp, signup, testEnv } from "../test-helpers";
import type { Bindings } from "../types";

const DAY_MS = 24 * 60 * 60 * 1000;

function fakeStripe(calls: string[] = []) {
  return async (path: string, _init: RequestInit) => {
    calls.push(path);
    return new Response(JSON.stringify({ url: "https://checkout.stripe.com/c/pay/cs_test_123" }), { status: 200 });
  };
}

describe("un-parked Stripe Checkout", () => {
  it("HTML POST /checkout starts a real Checkout session (302 to Stripe, not parked)", async () => {
    const calls: string[] = [];
    const { app, env } = makeApp({ stripeHttp: fakeStripe(calls) });
    const { cookie } = await signup(app, env, "html@example.com");
    const res = await app.request(
      "/checkout",
      {
        method: "POST",
        headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/x-www-form-urlencoded" },
        body: "pack_id=pack_10",
      },
      env,
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("checkout.stripe.com");
    expect(res.headers.get("location")).not.toContain("stripe_unconfigured");
    expect(calls[0]).toBe("/v1/checkout/sessions");
  });

  it("JSON POST /v1/checkout starts a real Checkout session (302 to Stripe)", async () => {
    const { app, env } = makeApp({ stripeHttp: fakeStripe() });
    const { cookie } = await signup(app, env, "jsonck@example.com");
    const res = await app.request(
      "/v1/checkout",
      {
        method: "POST",
        headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" },
        body: JSON.stringify({ pack_id: "pack_10" }),
      },
      env,
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("checkout.stripe.com");
  });

  it("503 (JSON) / flash redirect (HTML) when STRIPE_SECRET_KEY is unset", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "nosecret@example.com");

    const htmlRes = await app.request(
      "/checkout",
      {
        method: "POST",
        headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/x-www-form-urlencoded" },
        body: "pack_id=pack_10",
      },
      env,
    );
    expect(htmlRes.status).toBe(302);
    expect(htmlRes.headers.get("location")).toBe("/dashboard/usage?flash=stripe_unconfigured");

    const jsonRes = await app.request(
      "/v1/checkout",
      {
        method: "POST",
        headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" },
        body: JSON.stringify({ pack_id: "pack_10" }),
      },
      env,
    );
    expect(jsonRes.status).toBe(503);
    expect(await json(jsonRes)).toMatchObject({ error: "stripe_unconfigured" });
  });

  it("a new account (<7 days) buying pack_50 is blocked with 403 new_account_cap", async () => {
    const { app, env } = makeApp({ stripeHttp: fakeStripe() });
    const { cookie } = await signup(app, env, "newcap@example.com");
    const res = await app.request(
      "/v1/checkout",
      {
        method: "POST",
        headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" },
        body: JSON.stringify({ pack_id: "pack_50" }),
      },
      env,
    );
    expect(res.status).toBe(403);
    expect(await json(res)).toMatchObject({ error: "new_account_cap" });
  });

  it("HTML checkout over the cap redirects with a new_account_cap flash", async () => {
    const { app, env } = makeApp({ stripeHttp: fakeStripe() });
    const { cookie } = await signup(app, env, "newcaphtml@example.com");
    const res = await app.request(
      "/checkout",
      {
        method: "POST",
        headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/x-www-form-urlencoded" },
        body: "pack_id=pack_50",
      },
      env,
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/dashboard/usage?flash=new_account_cap");
  });

  it("a new account may buy exactly $25 but not stack past $25 total", async () => {
    const { app, env, store } = makeApp({ stripeHttp: fakeStripe() });
    const { cookie, body } = await signup(app, env, "cap25@example.com");

    const ok = await app.request(
      "/v1/checkout",
      {
        method: "POST",
        headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" },
        body: JSON.stringify({ pack_id: "pack_25" }),
      },
      env,
    );
    expect(ok.status).toBe(302);

    await store.insertLedger({
      id: "seed_pack",
      account_id: body.account.id,
      amount_microusd: 10_000_000,
      reason: "credit_pack",
      job_id: null,
      idempotency_key: "seed:pack10",
      created_at: Date.now(),
    });

    const blocked = await app.request(
      "/v1/checkout",
      {
        method: "POST",
        headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" },
        body: JSON.stringify({ pack_id: "pack_25" }),
      },
      env,
    );
    expect(blocked.status).toBe(403);
    expect(await json(blocked)).toMatchObject({ error: "new_account_cap" });
  });

  it("refuses checkout when STRIPE_MODE=live but the key is a test key", async () => {
    const { app, env } = makeApp({ stripeHttp: fakeStripe() });
    env.STRIPE_MODE = "live";
    const { cookie } = await signup(app, env, "livemismatch@example.com");

    const jsonRes = await app.request(
      "/v1/checkout",
      {
        method: "POST",
        headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" },
        body: JSON.stringify({ pack_id: "pack_10" }),
      },
      env,
    );
    expect(jsonRes.status).toBe(503);
    expect(await json(jsonRes)).toMatchObject({ error: "stripe_live_key_required" });

    const htmlRes = await app.request(
      "/checkout",
      {
        method: "POST",
        headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/x-www-form-urlencoded" },
        body: "pack_id=pack_10",
      },
      env,
    );
    expect(htmlRes.status).toBe(302);
    expect(htmlRes.headers.get("location")).toBe("/dashboard/usage?flash=stripe_live_key_required");
    const flashed = await (
      await app.request("/dashboard/usage?flash=stripe_live_key_required", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env)
    ).text();
    expect(flashed).not.toContain(">stripe_live_key_required<");
  });

  it("HTML POST /checkout with an unknown pack flashes instead of JSON", async () => {
    const { app, env } = makeApp({ stripeHttp: fakeStripe() });
    const { cookie } = await signup(app, env, "badpack@example.com");
    const htmlRes = await app.request(
      "/checkout",
      {
        method: "POST",
        headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/x-www-form-urlencoded" },
        body: "pack_id=pack_nope",
      },
      env,
    );
    expect(htmlRes.status).toBe(302);
    expect(htmlRes.headers.get("location")).toBe("/dashboard/usage?flash=unknown_pack");
    expect(htmlRes.headers.get("content-type") ?? "").not.toContain("application/json");

    const jsonRes = await app.request(
      "/v1/checkout",
      {
        method: "POST",
        headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" },
        body: JSON.stringify({ pack_id: "pack_nope" }),
      },
      env,
    );
    expect(jsonRes.status).toBe(400);
    expect(await json(jsonRes)).toMatchObject({ error: "unknown_pack" });
  });

  it("starts checkout in live mode when a live key is configured", async () => {
    const calls: string[] = [];
    const { app, env } = makeApp({ stripeHttp: fakeStripe(calls) });
    env.STRIPE_MODE = "live";
    env.STRIPE_SECRET_KEY = "sk_live_example";
    const { cookie } = await signup(app, env, "livekey@example.com");
    const res = await app.request(
      "/v1/checkout",
      {
        method: "POST",
        headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" },
        body: JSON.stringify({ pack_id: "pack_10" }),
      },
      env,
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("checkout.stripe.com");
    expect(calls[0]).toBe("/v1/checkout/sessions");
  });

  it("an account older than 7 days can buy pack_50", async () => {
    let now = 1_000_000_000_000;
    const { app, env } = makeApp({ stripeHttp: fakeStripe(), now: () => now });
    const { cookie } = await signup(app, env, "aged@example.com");
    now += 8 * DAY_MS;
    const res = await app.request(
      "/v1/checkout",
      {
        method: "POST",
        headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" },
        body: JSON.stringify({ pack_id: "pack_50" }),
      },
      env,
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("checkout.stripe.com");
  });
});

function directContext(env: Bindings, store: NeuronpoolStore) {
  return {
    env,
    json: (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }),
    redirect: (location: string) => new Response(null, { status: 302, headers: { Location: location } }),
    get: (_key: "store") => store,
  };
}

describe("startCheckout under AIR_GAPPED", () => {
  it("refuses HTML and JSON callers with stripe_unconfigured and never calls Stripe", async () => {
    const calls: string[] = [];
    const store = new MemoryNeuronpoolStore();
    const now = 1_000_000_000_000;
    const account = await store.createAccount("direct@example.com", "pw", now);
    const env = testEnv({ STRIPE_SECRET_KEY: "sk_test_x", STRIPE_WEBHOOK_SECRET: "whsec_test", AIR_GAPPED: "1" });
    const gapped = directContext(env, store);

    const htmlRes = await startCheckout(gapped, account, "pack_10", "html", now, fakeStripe(calls));
    expect(htmlRes.status).toBe(302);
    expect(htmlRes.headers.get("location")).toBe("/dashboard/usage?flash=stripe_unconfigured");

    const jsonRes = await startCheckout(gapped, account, "pack_10", "json", now, fakeStripe(calls));
    expect(jsonRes.status).toBe(503);
    expect(await json(jsonRes)).toMatchObject({ error: "stripe_unconfigured" });
    expect(calls).toEqual([]);

    const connected = directContext({ ...env, AIR_GAPPED: "0" }, store);
    const res = await startCheckout(connected, account, "pack_10", "json", now, fakeStripe(calls));
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("checkout.stripe.com");
    expect(calls).toEqual(["/v1/checkout/sessions"]);
  });
});
