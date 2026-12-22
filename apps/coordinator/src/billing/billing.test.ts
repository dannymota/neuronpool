import { describe, expect, it } from "vitest";
import { json, makeApp, signup, testEnv } from "../test-helpers";

function recordingStripe(calls: string[]) {
  return async (path: string, _init: RequestInit) => {
    calls.push(path);
    return new Response(JSON.stringify({ id: "obj_test", url: "https://checkout.stripe.com/c/pay/cs_test" }), {
      status: 200,
    });
  };
}

function airGappedApp() {
  const calls: string[] = [];
  const { app, store } = makeApp({ stripeHttp: recordingStripe(calls) });
  const env = testEnv({ STRIPE_SECRET_KEY: "sk_test_x", STRIPE_WEBHOOK_SECRET: "whsec_test", AIR_GAPPED: "1" });
  return { app, store, env, calls };
}

const FORM = "application/x-www-form-urlencoded";

describe("air-gapped Stripe routes", () => {
  it("refuses HTML and JSON checkout with stripe_unconfigured and never calls Stripe", async () => {
    const { app, env, calls } = airGappedApp();
    const { cookie } = await signup(app, env, "gapped@example.com");

    const htmlRes = await app.request(
      "/checkout",
      { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": FORM }, body: "pack_id=pack_10" },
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
    expect(calls).toEqual([]);

    const connected = await app.request(
      "/v1/checkout",
      {
        method: "POST",
        headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" },
        body: JSON.stringify({ pack_id: "pack_10" }),
      },
      { ...env, AIR_GAPPED: "0" },
    );
    expect(connected.status).toBe(302);
    expect(calls).toEqual(["/v1/checkout/sessions"]);
  });

  it("refuses Connect onboarding with cashout_unconfigured and creates no Connect account", async () => {
    const { app, store, env, calls } = airGappedApp();
    const { cookie, body } = await signup(app, env, "connect@example.com");
    const res = await app.request(
      "/connect/onboard",
      { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": FORM }, body: "" },
      env,
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/dashboard/earnings?flash=cashout_unconfigured");
    expect(calls).toEqual([]);
    expect((await store.getAccountById(body.account.id))?.stripe_connect_id).toBeNull();
  });

  it("refuses cash-out with cashout_unconfigured before touching the balance", async () => {
    const { app, store, env, calls } = airGappedApp();
    const { cookie, body } = await signup(app, env, "cashout@example.com");
    await store.updateAccount(body.account.id, { stripe_connect_id: "acct_test", connect_payouts_ready: 1 }, 1);
    const res = await app.request(
      "/cashout",
      { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": FORM }, body: "" },
      env,
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/dashboard/earnings?flash=cashout_unconfigured");
    expect(calls).toEqual([]);
  });

  it("refuses invoice issuance with 503 stripe_unconfigured and persists nothing", async () => {
    const { app, store, env, calls } = airGappedApp();
    const { cookie, body } = await signup(app, env, "invoice@example.com");
    const res = await app.request(
      "/v1/billing/invoice",
      {
        method: "POST",
        headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" },
        body: JSON.stringify({ amount_usd: 500 }),
      },
      env,
    );
    expect(res.status).toBe(503);
    expect(await json(res)).toMatchObject({ error: "stripe_unconfigured" });
    expect(calls).toEqual([]);
    expect(await store.listInvoices(body.account.id)).toEqual([]);
    expect((await store.getAccountById(body.account.id))?.stripe_customer_id).toBeNull();
  });

  it("refuses enabling auto-payout with cashout_unconfigured and leaves it off", async () => {
    const { app, store, env } = airGappedApp();
    const { cookie, body } = await signup(app, env, "autopay@example.com");
    await store.updateAccount(body.account.id, { stripe_connect_id: "acct_test", connect_payouts_ready: 1 }, 1);
    const res = await app.request(
      "/auto-payout",
      { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": FORM }, body: "enabled=1" },
      env,
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/dashboard/earnings?flash=cashout_unconfigured");
    expect((await store.getAccountById(body.account.id))?.auto_payout).toBe(0);
  });
});
