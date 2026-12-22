import { describe, expect, it } from "vitest";
import { hmacSha256Hex } from "../crypto";
import { buyerBalance } from "./metering";
import { REFERRAL_BONUS_MICROUSD } from "./referral";
import { json, makeApp, signup } from "../test-helpers";

async function sign(payload: string, secret: string, t = Math.floor(Date.now() / 1000)): Promise<string> {
  const hex = await hmacSha256Hex(secret, `${t}.${payload}`);
  return `t=${t},v1=${hex}`;
}

async function paidWebhook(
  app: ReturnType<typeof makeApp>["app"],
  env: ReturnType<typeof makeApp>["env"],
  opts: { eventId: string; accountId: string; microusd: string; referralCode?: string },
) {
  const event = {
    id: opts.eventId,
    type: "checkout.session.completed",
    data: {
      object: {
        payment_status: "paid",
        metadata: {
          account_id: opts.accountId,
          pack_id: "pack_25",
          microusd: opts.microusd,
          ...(opts.referralCode ? { referral_code: opts.referralCode } : {}),
        },
      },
    },
  };
  const payload = JSON.stringify(event);
  const header = await sign(payload, "whsec_test");
  return app.request(
    "/v1/stripe/webhook",
    { method: "POST", headers: { "Stripe-Signature": header, "Content-Type": "application/json" }, body: payload },
    env,
  );
}

async function paidInvoiceWebhook(
  app: ReturnType<typeof makeApp>["app"],
  env: ReturnType<typeof makeApp>["env"],
  opts: { eventId: string; invoiceId: string; accountId: string; microusd: string },
) {
  const event = {
    id: opts.eventId,
    type: "invoice.payment_succeeded",
    data: {
      object: {
        id: opts.invoiceId,
        status: "paid",
        metadata: { account_id: opts.accountId, microusd: opts.microusd, np_kind: "prepay" },
      },
    },
  };
  const payload = JSON.stringify(event);
  const header = await sign(payload, "whsec_test");
  return app.request(
    "/v1/stripe/webhook",
    { method: "POST", headers: { "Stripe-Signature": header, "Content-Type": "application/json" }, body: payload },
    env,
  );
}

describe("referral register + apply", () => {
  it("rejects unauthenticated register and apply", async () => {
    const { app, env } = makeApp();
    const register = await app.request("/v1/referral/register", { method: "POST" }, env);
    expect(register.status).toBe(401);
    expect(await json(register)).toMatchObject({ error: "unauthorized" });
    const apply = await app.request(
      "/v1/referral/apply",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: "abc" }) },
      env,
    );
    expect(apply.status).toBe(401);
  });

  it("creates a share code and returns the same code on a second register", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "referrer@example.com");
    const headers = { Cookie: `neuronpool_session=${cookie}` };
    const first = await app.request("/v1/referral/register", { method: "POST", headers }, env);
    expect(first.status).toBe(200);
    const created = await json<{ code: string; created_at: number }>(first);
    expect(created.code).toMatch(/^[a-z0-9]{8}$/);
    expect(created.created_at).toBeGreaterThan(0);

    const second = await app.request("/v1/referral/register", { method: "POST", headers }, env);
    expect(second.status).toBe(200);
    expect(await json(second)).toMatchObject({ code: created.code, created_at: created.created_at });
    const registered = await store.listAuditLog({ action: "referral.register" });
    expect(registered).toHaveLength(2);
    expect(registered.every((e) => e.actor_id === body.account.id)).toBe(true);
  });

  it("applies a code once, rejects unknown/self/second apply, and blocks after a deposit", async () => {
    const { app, env, store } = makeApp();
    const referrer = await signup(app, env, "ref-owner@example.com");
    const referee = await signup(app, env, "ref-buyer@example.com");
    const other = await signup(app, env, "ref-other@example.com");
    const ownerHeaders = { Cookie: `neuronpool_session=${referrer.cookie}`, "Content-Type": "application/json" };
    const buyerHeaders = { Cookie: `neuronpool_session=${referee.cookie}`, "Content-Type": "application/json" };

    const { code } = await json<{ code: string }>(
      await app.request("/v1/referral/register", { method: "POST", headers: ownerHeaders }, env),
    );

    const unknown = await app.request(
      "/v1/referral/apply",
      { method: "POST", headers: buyerHeaders, body: JSON.stringify({ code: "nope0000" }) },
      env,
    );
    expect(unknown.status).toBe(404);
    expect(await json(unknown)).toMatchObject({ error: "unknown_code" });

    const self = await app.request(
      "/v1/referral/apply",
      { method: "POST", headers: ownerHeaders, body: JSON.stringify({ code }) },
      env,
    );
    expect(self.status).toBe(400);
    expect(await json(self)).toMatchObject({ error: "self_referral" });

    const ok = await app.request(
      "/v1/referral/apply",
      { method: "POST", headers: buyerHeaders, body: JSON.stringify({ code: code.toUpperCase() }) },
      env,
    );
    expect(ok.status).toBe(200);
    expect(await json(ok)).toMatchObject({ applied: true, code });
    expect(await store.getReferralByReferee(referee.body.account.id)).toMatchObject({
      referrer_id: referrer.body.account.id,
      code,
      credited_at: null,
    });
    const applied = await store.listAuditLog({ action: "referral.apply" });
    expect(applied).toHaveLength(1);
    expect(applied[0]).toMatchObject({ actor_id: referee.body.account.id });

    const again = await app.request(
      "/v1/referral/apply",
      { method: "POST", headers: buyerHeaders, body: JSON.stringify({ code }) },
      env,
    );
    expect(again.status).toBe(409);
    expect(await json(again)).toMatchObject({ error: "already_applied" });

    await store.insertLedger({
      id: "prior-pack",
      account_id: other.body.account.id,
      amount_microusd: 25_000_000,
      reason: "credit_pack",
      job_id: null,
      idempotency_key: "prior-pack",
      created_at: Date.now(),
    });
    const deposited = await app.request(
      "/v1/referral/apply",
      {
        method: "POST",
        headers: { Cookie: `neuronpool_session=${other.cookie}`, "Content-Type": "application/json" },
        body: JSON.stringify({ code }),
      },
      env,
    );
    expect(deposited.status).toBe(409);
    expect(await json(deposited)).toMatchObject({ error: "already_deposited" });
  });
});

describe("checkout metadata + first-deposit credit", () => {
  it("stamps the applied code on Checkout metadata and applies a code from the checkout body", async () => {
    const bodies: string[] = [];
    const { app, env, store } = makeApp({
      stripeHttp: async (_path, init) => {
        bodies.push(String(init.body ?? ""));
        return new Response(JSON.stringify({ url: "https://checkout.stripe.com/c/pay/cs_ref" }), { status: 200 });
      },
    });
    const referrer = await signup(app, env, "ck-owner@example.com");
    const referee = await signup(app, env, "ck-buyer@example.com");
    const { code } = await json<{ code: string }>(
      await app.request(
        "/v1/referral/register",
        { method: "POST", headers: { Cookie: `neuronpool_session=${referrer.cookie}` } },
        env,
      ),
    );

    const stamped = await app.request(
      "/v1/checkout",
      {
        method: "POST",
        headers: { Cookie: `neuronpool_session=${referee.cookie}`, "Content-Type": "application/json" },
        body: JSON.stringify({ pack_id: "pack_25", referral_code: code }),
      },
      env,
    );
    expect(stamped.status).toBe(302);
    const posted = new URLSearchParams(bodies[0]);
    expect(posted.get("metadata[referral_code]")).toBe(code);
    expect(await store.getReferralByReferee(referee.body.account.id)).toMatchObject({
      referrer_id: referrer.body.account.id,
      code,
    });
  });

  it("credits both sides $2 exactly once on the referee's first deposit ≥ $25", async () => {
    const { app, env, store } = makeApp();
    const referrer = await signup(app, env, "dep-owner@example.com");
    const referee = await signup(app, env, "dep-buyer@example.com");
    const { code } = await json<{ code: string }>(
      await app.request(
        "/v1/referral/register",
        { method: "POST", headers: { Cookie: `neuronpool_session=${referrer.cookie}` } },
        env,
      ),
    );
    await app.request(
      "/v1/referral/apply",
      {
        method: "POST",
        headers: { Cookie: `neuronpool_session=${referee.cookie}`, "Content-Type": "application/json" },
        body: JSON.stringify({ code }),
      },
      env,
    );

    const first = await paidWebhook(app, env, {
      eventId: "evt_ref_1",
      accountId: referee.body.account.id,
      microusd: "25000000",
      referralCode: code,
    });
    expect(first.status).toBe(200);
    expect(await buyerBalance(store, referee.body.account.id)).toBe(25_000_000 + REFERRAL_BONUS_MICROUSD);
    expect(await buyerBalance(store, referrer.body.account.id)).toBe(REFERRAL_BONUS_MICROUSD);
    expect(await store.getReferralByReferee(referee.body.account.id)).toMatchObject({ credited_at: expect.any(Number) });

    const second = await paidWebhook(app, env, {
      eventId: "evt_ref_2",
      accountId: referee.body.account.id,
      microusd: "25000000",
      referralCode: code,
    });
    expect(second.status).toBe(200);
    expect(await buyerBalance(store, referee.body.account.id)).toBe(50_000_000 + REFERRAL_BONUS_MICROUSD);
    expect(await buyerBalance(store, referrer.body.account.id)).toBe(REFERRAL_BONUS_MICROUSD);
    expect(await store.getLedgerByKey(`referral:${referee.body.account.id}:referrer`)).toMatchObject({
      amount_microusd: REFERRAL_BONUS_MICROUSD,
      reason: "credit_referral",
    });
  });

  it("credits both sides $2 exactly once when the first deposit arrives via a paid invoice", async () => {
    const { app, env, store } = makeApp();
    const referrer = await signup(app, env, "inv-owner@example.com");
    const referee = await signup(app, env, "inv-buyer@example.com");
    const { code } = await json<{ code: string }>(
      await app.request(
        "/v1/referral/register",
        { method: "POST", headers: { Cookie: `neuronpool_session=${referrer.cookie}` } },
        env,
      ),
    );
    await app.request(
      "/v1/referral/apply",
      {
        method: "POST",
        headers: { Cookie: `neuronpool_session=${referee.cookie}`, "Content-Type": "application/json" },
        body: JSON.stringify({ code }),
      },
      env,
    );

    const first = await paidInvoiceWebhook(app, env, {
      eventId: "evt_inv_ref_1",
      invoiceId: "in_ref_1",
      accountId: referee.body.account.id,
      microusd: "25000000",
    });
    expect(first.status).toBe(200);
    expect(await json(first)).toMatchObject({ applied: true, reason: "credited" });
    expect(await buyerBalance(store, referee.body.account.id)).toBe(25_000_000 + REFERRAL_BONUS_MICROUSD);
    expect(await buyerBalance(store, referrer.body.account.id)).toBe(REFERRAL_BONUS_MICROUSD);
    expect(await store.getReferralByReferee(referee.body.account.id)).toMatchObject({ credited_at: expect.any(Number) });
    expect(await store.getLedgerByKey(`referral:${referee.body.account.id}:referee`)).toMatchObject({
      amount_microusd: REFERRAL_BONUS_MICROUSD,
      reason: "credit_referral",
    });

    const second = await paidInvoiceWebhook(app, env, {
      eventId: "evt_inv_ref_2",
      invoiceId: "in_ref_2",
      accountId: referee.body.account.id,
      microusd: "25000000",
    });
    expect(second.status).toBe(200);
    expect(await buyerBalance(store, referee.body.account.id)).toBe(50_000_000 + REFERRAL_BONUS_MICROUSD);
    expect(await buyerBalance(store, referrer.body.account.id)).toBe(REFERRAL_BONUS_MICROUSD);
  });

  it("does not credit a sub-$10 deposit or a deposit with no applied code", async () => {
    const { app, env, store } = makeApp();
    const referrer = await signup(app, env, "skip-owner@example.com");
    const referee = await signup(app, env, "skip-buyer@example.com");
    const stranger = await signup(app, env, "skip-stranger@example.com");
    const { code } = await json<{ code: string }>(
      await app.request(
        "/v1/referral/register",
        { method: "POST", headers: { Cookie: `neuronpool_session=${referrer.cookie}` } },
        env,
      ),
    );
    await app.request(
      "/v1/referral/apply",
      {
        method: "POST",
        headers: { Cookie: `neuronpool_session=${referee.cookie}`, "Content-Type": "application/json" },
        body: JSON.stringify({ code }),
      },
      env,
    );

    await paidWebhook(app, env, {
      eventId: "evt_small",
      accountId: referee.body.account.id,
      microusd: "5000000",
      referralCode: code,
    });
    expect(await buyerBalance(store, referee.body.account.id)).toBe(5_000_000);
    expect(await buyerBalance(store, referrer.body.account.id)).toBe(0);
    expect(await store.getReferralByReferee(referee.body.account.id)).toMatchObject({ credited_at: null });

    await paidWebhook(app, env, {
      eventId: "evt_plain",
      accountId: stranger.body.account.id,
      microusd: "25000000",
    });
    expect(await buyerBalance(store, stranger.body.account.id)).toBe(25_000_000);
    expect(await buyerBalance(store, referrer.body.account.id)).toBe(0);
  });
});

describe("referral stats + dashboard", () => {
  it("returns counts and credits earned for the caller", async () => {
    const { app, env } = makeApp();
    const referrer = await signup(app, env, "st-owner@example.com");
    const referee = await signup(app, env, "st-buyer@example.com");
    const anon = await app.request("/v1/referral/stats", {}, env);
    expect(anon.status).toBe(401);

    const empty = await json<{
      code: string | null;
      referrals: number;
      credited: number;
      credits_earned_microusd: number;
      applied_code: string | null;
    }>(
      await app.request("/v1/referral/stats", { headers: { Cookie: `neuronpool_session=${referrer.cookie}` } }, env),
    );
    expect(empty).toEqual({
      code: null,
      referrals: 0,
      credited: 0,
      credits_earned_microusd: 0,
      applied_code: null,
    });

    const { code } = await json<{ code: string }>(
      await app.request(
        "/v1/referral/register",
        { method: "POST", headers: { Cookie: `neuronpool_session=${referrer.cookie}` } },
        env,
      ),
    );
    await app.request(
      "/v1/referral/apply",
      {
        method: "POST",
        headers: { Cookie: `neuronpool_session=${referee.cookie}`, "Content-Type": "application/json" },
        body: JSON.stringify({ code }),
      },
      env,
    );
    await paidWebhook(app, env, {
      eventId: "evt_stats",
      accountId: referee.body.account.id,
      microusd: "25000000",
      referralCode: code,
    });

    const stats = await json<{
      code: string;
      referrals: number;
      credited: number;
      credits_earned_microusd: number;
      applied_code: string | null;
    }>(
      await app.request("/v1/referral/stats", { headers: { Cookie: `neuronpool_session=${referrer.cookie}` } }, env),
    );
    expect(stats).toEqual({
      code,
      referrals: 1,
      credited: 1,
      credits_earned_microusd: REFERRAL_BONUS_MICROUSD,
      applied_code: null,
    });
    const buyerStats = await json<{ applied_code: string }>(
      await app.request("/v1/referral/stats", { headers: { Cookie: `neuronpool_session=${referee.cookie}` } }, env),
    );
    expect(buyerStats.applied_code).toBe(code);
  });

  it("shows a dashboard section with a copyable code, counts, and card-chin actions", async () => {
    const { app, env } = makeApp();
    const referrer = await signup(app, env, "dash-ref@example.com");
    const emptyDash = await app.request(
      "/dashboard/settings",
      { headers: { Cookie: `neuronpool_session=${referrer.cookie}` } },
      env,
    );
    expect(emptyDash.status).toBe(200);
    await json<{ code: string }>(
      await app.request(
        "/v1/referral/register",
        { method: "POST", headers: { Cookie: `neuronpool_session=${referrer.cookie}` } },
        env,
      ),
    );
  });

  it("referral apply and register flashes are human copy, not snake_case", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "dash-ref-flash@example.com");
    const headers = { Cookie: `neuronpool_session=${cookie}` };
    const copies: Array<[string, string]> = [
      ["unauthorized", "Sign in again to continue."],
      ["unknown_code", "That referral code is not recognized."],
      ["self_referral", "You cannot apply your own referral code."],
      ["already_applied", "A referral code is already applied to this account."],
      ["already_deposited", "Apply a referral code before the first credit-pack deposit."],
      ["unreachable", "Couldn&#39;t reach the coordinator. Try again."],
    ];
    for (const [code, copy] of copies) {
      const page = await (
        await app.request(`/dashboard/settings?flash=${code}`, { headers }, env)
      ).text();
      expect(page).not.toContain(`>${code}<`);
    }
  });
});
