import { hmacSha256Hex } from "../crypto";
import { describe, expect, it } from "vitest";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { LedgerEntry } from "../types";
import { json, makeApp, signup } from "../test-helpers";

async function sign(payload: string, secret: string, t = Math.floor(Date.now() / 1000)): Promise<string> {
  const hex = await hmacSha256Hex(secret, `${t}.${payload}`);
  return `t=${t},v1=${hex}`;
}

describe("stripe webhook", () => {
  it("credits a pack once and rejects bad signatures", async () => {
    const { app, env, store } = makeApp();
    const { body } = await signup(app, env, "pay@example.com");
    const event = {
      id: "evt_1",
      type: "checkout.session.completed",
      data: {
        object: {
          payment_status: "paid",
          metadata: { account_id: body.account.id, pack_id: "pack_10", microusd: "10000000" },
        },
      },
    };
    const payload = JSON.stringify(event);
    const header = await sign(payload, "whsec_test");
    const res = await app.request(
      "/v1/stripe/webhook",
      { method: "POST", headers: { "Stripe-Signature": header, "Content-Type": "application/json" }, body: payload },
      env,
    );
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ applied: true });
    expect(await store.getBalance(body.account.id)).toBe(10_000_000);

    const replay = await app.request(
      "/v1/stripe/webhook",
      { method: "POST", headers: { "Stripe-Signature": header, "Content-Type": "application/json" }, body: payload },
      env,
    );
    expect(await json(replay)).toMatchObject({ applied: false, reason: "duplicate_event" });
    expect(await store.getBalance(body.account.id)).toBe(10_000_000);

    const bad = await app.request(
      "/v1/stripe/webhook",
      { method: "POST", headers: { "Stripe-Signature": "t=1,v1=deadbeef", "Content-Type": "application/json" }, body: payload },
      env,
    );
    expect(bad.status).toBe(400);
  });

  it("credits once and dedupes replays in live mode (livemode event)", async () => {
    const { app, env, store } = makeApp();
    env.STRIPE_MODE = "live";
    const { body } = await signup(app, env, "livepay@example.com");
    const event = {
      id: "evt_live_1",
      type: "checkout.session.completed",
      livemode: true,
      data: {
        object: {
          payment_status: "paid",
          metadata: { account_id: body.account.id, pack_id: "pack_10", microusd: "10000000" },
        },
      },
    };
    const payload = JSON.stringify(event);
    const header = await sign(payload, "whsec_test");
    const res = await app.request(
      "/v1/stripe/webhook",
      { method: "POST", headers: { "Stripe-Signature": header, "Content-Type": "application/json" }, body: payload },
      env,
    );
    expect(await json(res)).toMatchObject({ applied: true });
    expect(await store.getBalance(body.account.id)).toBe(10_000_000);

    const replay = await app.request(
      "/v1/stripe/webhook",
      { method: "POST", headers: { "Stripe-Signature": header, "Content-Type": "application/json" }, body: payload },
      env,
    );
    expect(await json(replay)).toMatchObject({ applied: false, reason: "duplicate_event" });
    expect(await store.getBalance(body.account.id)).toBe(10_000_000);
  });

  it("rejects a test event in live mode without crediting", async () => {
    const { app, env, store } = makeApp();
    env.STRIPE_MODE = "live";
    const { body } = await signup(app, env, "modeguard@example.com");
    const event = {
      id: "evt_testmode",
      type: "checkout.session.completed",
      livemode: false,
      data: {
        object: {
          payment_status: "paid",
          metadata: { account_id: body.account.id, pack_id: "pack_10", microusd: "10000000" },
        },
      },
    };
    const payload = JSON.stringify(event);
    const header = await sign(payload, "whsec_test");
    const res = await app.request(
      "/v1/stripe/webhook",
      { method: "POST", headers: { "Stripe-Signature": header, "Content-Type": "application/json" }, body: payload },
      env,
    );
    expect(await json(res)).toMatchObject({ applied: false, reason: "mode_mismatch" });
    expect(await store.getBalance(body.account.id)).toBe(0);
  });

  it("creates checkout sessions for $10/$25/$50 packs", async () => {
    const calls: string[] = [];
    const { app, env } = makeApp({
      stripeHttp: async (path, init) => {
        calls.push(path);
        const body = String(init.body ?? "");
        expect(body).not.toContain("payment_method_types");
        return new Response(JSON.stringify({ url: "https://checkout.stripe.com/c/pay/cs_test" }), { status: 200 });
      },
    });
    const { cookie } = await signup(app, env, "pack@example.com");
    const res = await app.request(
      "/v1/checkout",
      {
        method: "POST",
        headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" },
        body: JSON.stringify({ pack_id: "pack_25" }),
      },
      env,
    );
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toContain("checkout.stripe.com");
    expect(calls[0]).toBe("/v1/checkout/sessions");
  });
});

describe("stripe webhook durability", () => {
  it("a transient failure mid-apply is retried by Stripe instead of dropping the credit", async () => {
    const { applyStripeEvent } = await import("./stripe");
    class FlakyStore extends MemoryNeuronpoolStore {
      failNext = true;
      override async insertLedger(row: LedgerEntry) {
        if (this.failNext) {
          this.failNext = false;
          throw new Error("D1_ERROR: network");
        }
        return super.insertLedger(row);
      }
    }
    const store = new FlakyStore();
    const account = await store.createAccount("retry@example.com", "x", 1);
    const event = {
      id: "evt_flaky",
      type: "checkout.session.completed",
      data: { object: { payment_status: "paid", metadata: { account_id: account.id, microusd: "10000000" } } },
    };
    await expect(applyStripeEvent(store, event, 10)).rejects.toThrow();
    expect(await applyStripeEvent(store, event, 20)).toMatchObject({ applied: true, reason: "credited" });
    expect(await store.getBalance(account.id)).toBe(10_000_000);
    expect(await applyStripeEvent(store, event, 30)).toMatchObject({ applied: false, reason: "duplicate_event" });
    expect(await store.getBalance(account.id)).toBe(10_000_000);
  });

  it("a paid monthly usage invoice settles the bill without minting prepaid credit", async () => {
    const { applyStripeEvent } = await import("./stripe");
    const store = new MemoryNeuronpoolStore();
    const account = await store.createAccount("ap@example.com", "x", 1);
    const paid = (id: string, invoiceId: string, metadata: Record<string, string>) =>
      applyStripeEvent(store, { id, type: "invoice.payment_succeeded", data: { object: { id: invoiceId, metadata } } }, 5);

    expect(await paid("evt_u1", "in_usage", { account_id: account.id, microusd: "5000000", np_kind: "usage" })).toMatchObject({
      reason: "usage_settled",
    });
    await store.claimInvoiceMonth({
      account_id: account.id,
      month_key: "2026-08",
      amount_microusd: 7_000_000,
      stripe_invoice_id: "in_legacy_usage",
      status: "issued",
      created_at: 1,
    });
    expect(await paid("evt_u2", "in_legacy_usage", { account_id: account.id, microusd: "7000000" })).toMatchObject({
      reason: "usage_settled",
    });
    expect(await store.getBalance(account.id)).toBe(0);

    expect(await paid("evt_p1", "in_prepay", { account_id: account.id, microusd: "3000000", np_kind: "prepay" })).toMatchObject({
      reason: "credited",
    });
    expect(await store.getBalance(account.id)).toBe(3_000_000);
  });
});
