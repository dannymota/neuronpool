import { describe, expect, it, vi } from "vitest";
import { hmacSha256Hex } from "../crypto";
import {
  billableMicrousd,
  invoiceRunIdempotencyKey,
  previousUtcMonth,
  runMonthlyInvoices,
} from "./invoicing";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import { dashboardHtml } from "../pages/dashboard";
import type { StripeHttp } from "./stripe";
import type { Bindings, Invoice } from "../types";
import { json, makeApp, signup, testEnv } from "../test-helpers";

vi.mock("../accounts/account-lock", () => ({ AccountLock: class {} }));
vi.mock("../jobs/job-bridge", () => ({ JobBridge: class {} }));
vi.mock("../training/training-room", () => ({ TrainingRoom: class {} }));
vi.mock("../jobs/computer-link", () => ({ ComputerLink: class {} }));
vi.mock("../storage/d1-store", () => ({
  D1Store: class {
    constructor(db: unknown) {
      return db as object;
    }
  },
}));

async function runCronTick(store: MemoryNeuronpoolStore, stripe: StripeHttp, env: Partial<Bindings>): Promise<string[]> {
  const { default: worker } = await import("../index");
  const { CRON_GATES } = await import("../cron");
  const paths: string[] = [];
  vi.spyOn(store, "claimUpkeep").mockImplementationOnce(async (due) => new Set(due.map((run) => run.name)));
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.hostname !== "api.stripe.com") throw new Error(`unexpected egress: ${url.hostname}`);
    paths.push(url.pathname);
    return stripe(url.pathname, init ?? {});
  };
  vi.stubGlobal("fetch", fetch);
  const pinned = new Date();
  pinned.setUTCMinutes(CRON_GATES.invoices.at, 0, 0);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(pinned);
  try {
    await worker.scheduled(
      {} as ScheduledController,
      testEnv({ ...env, DB: store as unknown as D1Database }),
      {} as ExecutionContext,
    );
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
  return paths;
}

function fakeInvoiceStripe(calls: string[] = [], stripeInvoiceId = "in_test_123") {
  return async (path: string, _init: RequestInit) => {
    calls.push(path);
    if (path === "/v1/customers") {
      return new Response(JSON.stringify({ id: "cus_test_1" }), { status: 200 });
    }
    if (path === "/v1/invoiceitems") {
      return new Response(JSON.stringify({ id: "ii_test_1" }), { status: 200 });
    }
    if (path === "/v1/invoices") {
      return new Response(
        JSON.stringify({ id: stripeInvoiceId, status: "draft", hosted_invoice_url: null }),
        { status: 200 },
      );
    }
    if (path.endsWith("/finalize")) {
      return new Response(
        JSON.stringify({
          id: stripeInvoiceId,
          status: "open",
          hosted_invoice_url: `https://invoice.stripe.com/i/${stripeInvoiceId}`,
        }),
        { status: 200 },
      );
    }
    if (path.endsWith("/send")) {
      return new Response(
        JSON.stringify({
          id: stripeInvoiceId,
          status: "open",
          hosted_invoice_url: `https://invoice.stripe.com/i/${stripeInvoiceId}`,
        }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify({ error: { message: "unexpected_path" } }), { status: 500 });
  };
}

async function signWebhook(payload: string, secret = "whsec_test", t = Math.floor(Date.now() / 1000)): Promise<string> {
  const hex = await hmacSha256Hex(secret, `${t}.${payload}`);
  return `t=${t},v1=${hex}`;
}

const SETTLED_IN_MS = 8 * 24 * 60 * 60 * 1000;

describe("stripe invoicing", () => {
  it("issues + sends an invoice, persists the record, and lists it", async () => {
    const calls: string[] = [];
    const clock = { at: Date.now() };
    const { app, env, store } = makeApp({ stripeHttp: fakeInvoiceStripe(calls), now: () => clock.at });
    const { cookie, body } = await signup(app, env, "aggregator@example.com");
    clock.at += SETTLED_IN_MS;

    const res = await app.request(
      "/v1/billing/invoice",
      {
        method: "POST",
        headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" },
        body: JSON.stringify({ amount_usd: 500, description: "Wholesale usage" }),
      },
      env,
    );
    expect(res.status).toBe(200);
    const payload = await json<{ invoice: { stripe_invoice_id: string; amount_microusd: number; status: string } }>(res);
    expect(payload.invoice).toMatchObject({
      stripe_invoice_id: "in_test_123",
      amount_microusd: 500_000_000,
      status: "open",
    });

    expect(calls).toEqual([
      "/v1/customers",
      "/v1/invoices",
      "/v1/invoiceitems",
      "/v1/invoices/in_test_123/finalize",
      "/v1/invoices/in_test_123/send",
    ]);

    const invoices = await store.listInvoices(body.account.id);
    expect(invoices).toHaveLength(1);
    expect(invoices[0]).toMatchObject({ stripe_invoice_id: "in_test_123", status: "open", paid_at: null });
    expect((await store.getAccountById(body.account.id))?.stripe_customer_id).toBe("cus_test_1");

    expect(await store.getBalance(body.account.id)).toBe(0);
  });

  it("credits the account when invoice.payment_succeeded fires, idempotently", async () => {
    const clock = { at: Date.now() };
    const { app, env, store } = makeApp({ stripeHttp: fakeInvoiceStripe(), now: () => clock.at });
    const { cookie, body } = await signup(app, env, "paid@example.com");
    clock.at += SETTLED_IN_MS;

    await app.request(
      "/v1/billing/invoice",
      {
        method: "POST",
        headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" },
        body: JSON.stringify({ amount_usd: 500 }),
      },
      env,
    );

    const event = {
      id: "evt_inv_1",
      type: "invoice.payment_succeeded",
      data: {
        object: {
          id: "in_test_123",
          status: "paid",
          amount_paid: 50_000,
          hosted_invoice_url: "https://invoice.stripe.com/i/in_test_123",
          metadata: { account_id: body.account.id, microusd: "500000000" },
        },
      },
    };
    const raw = JSON.stringify(event);
    const header = await signWebhook(raw, "whsec_test", Math.floor(clock.at / 1000));
    const res = await app.request(
      "/v1/stripe/webhook",
      { method: "POST", headers: { "Stripe-Signature": header, "Content-Type": "application/json" }, body: raw },
      env,
    );
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ applied: true, reason: "credited" });
    expect(await store.getBalance(body.account.id)).toBe(500_000_000);

    const paid = (await store.listInvoices(body.account.id))[0];
    expect(paid).toMatchObject({ status: "paid" });
    expect(paid?.paid_at).not.toBeNull();

    const replay = await app.request(
      "/v1/stripe/webhook",
      { method: "POST", headers: { "Stripe-Signature": header, "Content-Type": "application/json" }, body: raw },
      env,
    );
    expect(await json(replay)).toMatchObject({ applied: false, reason: "duplicate_event" });
    expect(await store.getBalance(body.account.id)).toBe(500_000_000);
  });

  it("credits from amount_paid when microusd metadata is absent", async () => {
    const { app, env, store } = makeApp({ stripeHttp: fakeInvoiceStripe() });
    const { body } = await signup(app, env, "amt@example.com");
    const event = {
      id: "evt_inv_amt",
      type: "invoice.payment_succeeded",
      data: {
        object: { id: "in_amt", status: "paid", amount_paid: 12_300, metadata: { account_id: body.account.id } },
      },
    };
    const raw = JSON.stringify(event);
    const header = await signWebhook(raw);
    const res = await app.request(
      "/v1/stripe/webhook",
      { method: "POST", headers: { "Stripe-Signature": header, "Content-Type": "application/json" }, body: raw },
      env,
    );
    expect(await json(res)).toMatchObject({ applied: true, reason: "credited" });
    expect(await store.getBalance(body.account.id)).toBe(123_000_000);
  });

  it("rejects invalid amounts and unauthenticated callers", async () => {
    const { app, env } = makeApp({ stripeHttp: fakeInvoiceStripe() });
    const { cookie } = await signup(app, env, "bad@example.com");

    const zero = await app.request(
      "/v1/billing/invoice",
      {
        method: "POST",
        headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" },
        body: JSON.stringify({ amount_usd: 0 }),
      },
      env,
    );
    expect(zero.status).toBe(400);
    expect(await json(zero)).toMatchObject({ error: "invalid_amount" });

    const anon = await app.request(
      "/v1/billing/invoice",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ amount_usd: 100 }) },
      env,
    );
    expect(anon.status).toBe(401);
  });

  it("503s when Stripe is unconfigured", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "nosecret-inv@example.com");
    const res = await app.request(
      "/v1/billing/invoice",
      {
        method: "POST",
        headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" },
        body: JSON.stringify({ amount_usd: 100 }),
      },
      env,
    );
    expect(res.status).toBe(503);
    expect(await json(res)).toMatchObject({ error: "stripe_unconfigured" });
  });

  it("GET /v1/billing/invoices lists the account's invoices", async () => {
    const clock = { at: Date.now() };
    const { app, env } = makeApp({ stripeHttp: fakeInvoiceStripe(), now: () => clock.at });
    const { cookie } = await signup(app, env, "list@example.com");
    clock.at += SETTLED_IN_MS;
    await app.request(
      "/v1/billing/invoice",
      {
        method: "POST",
        headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" },
        body: JSON.stringify({ amount_usd: 250 }),
      },
      env,
    );
    const res = await app.request(
      "/v1/billing/invoices",
      { headers: { Cookie: `neuronpool_session=${cookie}` } },
      env,
    );
    expect(res.status).toBe(200);
    const payload = await json<{ invoices: Array<{ amount_microusd: number; status: string }> }>(res);
    expect(payload.invoices).toHaveLength(1);
    expect(payload.invoices[0]).toMatchObject({ amount_microusd: 250_000_000, status: "open" });
  });

  it("renders invoice state in the dashboard billing card", () => {
    const account = {
      id: "acct_x",
      email: "buyer@example.com",
      password_hash: "hash",
      stripe_customer_id: "cus_1",
      stripe_connect_id: null,
      connect_payouts_ready: 0,
      auto_payout: 0,
      usdc_payout: 0,
      usdc_wallet: null,
      notify_email: 1,
      billing_mode: "prepaid" as const,
      monthly_cap_microusd: 0,
      created_at: 1_000,
      updated_at: 1_000,
    };
    const invoices: Invoice[] = [
      {
        id: "inv_open",
        account_id: account.id,
        stripe_invoice_id: "in_open",
        amount_microusd: 500_000_000,
        currency: "usd",
        status: "open",
        description: "Wholesale",
        hosted_invoice_url: "https://invoice.stripe.com/i/in_open",
        created_at: 2_000,
        updated_at: 2_000,
        paid_at: null,
      },
      {
        id: "inv_paid",
        account_id: account.id,
        stripe_invoice_id: "in_paid",
        amount_microusd: 250_000_000,
        currency: "usd",
        status: "paid",
        description: null,
        hosted_invoice_url: null,
        created_at: 1_500,
        updated_at: 3_000,
        paid_at: 3_000,
      },
    ];
    const withInvoices = dashboardHtml({
      page: "usage",
      account,
      balance: 0,
      hostBalance: 0,
      keys: [],
      tokens: [],
      hosts: [],
      now: 5_000,
      appUrl: "https://neuronpool.example.test",
      invoices,
    });
    expect(withInvoices).toContain("in_open");
    expect(withInvoices).toContain("Invoice, paid.");
    expect(withInvoices).not.toMatch(/>open</);
    expect(withInvoices).not.toMatch(/>paid</);

    const noInvoices = dashboardHtml({
      page: "usage",
      account,
      balance: 0,
      hostBalance: 0,
      keys: [],
      tokens: [],
      hosts: [],
      now: 5_000,
      appUrl: "https://neuronpool.example.test",
    });
    expect(noInvoices).not.toContain("Invoices (pay by invoice)");
  });
});

const NOW = Date.UTC(2026, 8, 3, 12, 0, 0);
const AUG = Date.UTC(2026, 7, 15, 12, 0, 0);
const JUL = Date.UTC(2026, 6, 15, 12, 0, 0);

function recordingInvoiceStripe(opts: { failOnce?: boolean } = {}) {
  const calls: string[] = [];
  let n = 0;
  let failed = false;
  const http = async (path: string, _init: RequestInit) => {
    calls.push(path);
    if (opts.failOnce && !failed && path === "/v1/invoiceitems") {
      failed = true;
      return new Response(JSON.stringify({ error: { message: "stripe_down" } }), { status: 500 });
    }
    if (path === "/v1/customers") {
      return new Response(JSON.stringify({ id: `cus_cron_${++n}` }), { status: 200 });
    }
    if (path === "/v1/invoiceitems") {
      return new Response(JSON.stringify({ id: `ii_cron_${n}` }), { status: 200 });
    }
    if (path === "/v1/invoices") {
      return new Response(
        JSON.stringify({ id: `in_cron_${n}`, status: "draft", hosted_invoice_url: null }),
        { status: 200 },
      );
    }
    if (path.endsWith("/finalize") || path.endsWith("/send")) {
      const id = path.split("/")[3] ?? `in_cron_${n}`;
      return new Response(
        JSON.stringify({
          id,
          status: "open",
          hosted_invoice_url: `https://invoice.stripe.com/i/${id}`,
        }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify({ error: { message: "unexpected_path" } }), { status: 500 });
  };
  return { http, calls };
}

async function seedInvoiceAccount(
  store: MemoryNeuronpoolStore,
  email: string,
  usageMicrousd: number,
  createdAt = AUG,
) {
  const account = await store.createAccount(email, "pw", NOW);
  await store.updateAccount(account.id, { billing_mode: "invoice", monthly_cap_microusd: 0 }, NOW);
  if (usageMicrousd > 0) {
    await store.insertLedger({
      id: `inf-${email}`,
      account_id: account.id,
      amount_microusd: -usageMicrousd,
      reason: "inference",
      job_id: null,
      idempotency_key: `inf-${email}`,
      created_at: createdAt,
    });
  }
  return (await store.getAccountById(account.id))!;
}

describe("previousUtcMonth", () => {
  it("returns the completed UTC calendar month", () => {
    expect(previousUtcMonth(NOW)).toEqual({
      start: Date.UTC(2026, 7, 1),
      end: Date.UTC(2026, 8, 1),
      key: "2026-08",
    });
    expect(previousUtcMonth(Date.UTC(2026, 0, 1))).toEqual({
      start: Date.UTC(2025, 11, 1),
      end: Date.UTC(2026, 0, 1),
      key: "2025-12",
    });
    expect(invoiceRunIdempotencyKey("acct_1", "2026-08", "/v1/invoices")).toBe(
      "invoice:acct_1:2026-08:/v1/invoices",
    );
    expect(billableMicrousd(5_000_000)).toBe(5_000_000);
    expect(billableMicrousd(4_999)).toBe(0);
    expect(billableMicrousd(0)).toBe(0);
  });
});

describe("runMonthlyInvoices", () => {
  it("finalizes each invoice-mode account once and no-ops on a second run", async () => {
    const store = new MemoryNeuronpoolStore();
    const a = await seedInvoiceAccount(store, "inv-a@example.com", 5_000_000);
    const b = await seedInvoiceAccount(store, "inv-b@example.com", 12_500_000);
    const { http, calls } = recordingInvoiceStripe();

    const first = await runMonthlyInvoices({ store, now: NOW, stripeHttp: http });
    expect(first).toMatchObject({ considered: 2, issued: 2, skipped: 0, failed: 0 });
    expect(await store.listInvoices(a.id)).toHaveLength(1);
    expect(await store.listInvoices(b.id)).toHaveLength(1);
    expect((await store.listInvoices(a.id))[0]).toMatchObject({
      amount_microusd: 5_000_000,
      status: "open",
      description: "NeuronPool usage 2026-08",
    });
    expect(await store.getInvoiceRun(a.id, "2026-08")).toMatchObject({
      status: "issued",
      amount_microusd: 5_000_000,
    });
    expect(await store.getInvoiceRun(b.id, "2026-08")).toMatchObject({
      status: "issued",
      amount_microusd: 12_500_000,
    });
    const stripeInvoiceCalls = calls.filter((p) => p === "/v1/invoices").length;
    expect(stripeInvoiceCalls).toBe(2);

    const second = await runMonthlyInvoices({ store, now: NOW + 60_000, stripeHttp: http });
    expect(second).toMatchObject({ considered: 0, issued: 0, skipped: 0, failed: 0 });
    expect(await store.listInvoices(a.id)).toHaveLength(1);
    expect(await store.listInvoices(b.id)).toHaveLength(1);
    expect(calls.filter((p) => p === "/v1/invoices")).toHaveLength(stripeInvoiceCalls);
  });

  it("skips prepaid accounts even when they have inference debit", async () => {
    const store = new MemoryNeuronpoolStore();
    const prepaid = await store.createAccount("prepaid@example.com", "pw", NOW);
    await store.insertLedger({
      id: "inf-prepaid",
      account_id: prepaid.id,
      amount_microusd: -9_000_000,
      reason: "inference",
      job_id: null,
      idempotency_key: "inf-prepaid",
      created_at: AUG,
    });
    const invoiced = await seedInvoiceAccount(store, "inv-only@example.com", 1_000_000);
    const { http, calls } = recordingInvoiceStripe();

    const result = await runMonthlyInvoices({ store, now: NOW, stripeHttp: http });
    expect(result).toMatchObject({ considered: 1, issued: 1, skipped: 0, failed: 0 });
    expect(await store.listInvoices(prepaid.id)).toHaveLength(0);
    expect(await store.getInvoiceRun(prepaid.id, "2026-08")).toBeNull();
    expect(await store.listInvoices(invoiced.id)).toHaveLength(1);
    expect(calls.filter((p) => p === "/v1/invoices")).toHaveLength(1);
  });

  it("skips zero / sub-cent prior-month usage without calling Stripe, and ignores other months and reserves", async () => {
    const store = new MemoryNeuronpoolStore();
    const zero = await seedInvoiceAccount(store, "zero@example.com", 0);
    const tiny = await seedInvoiceAccount(store, "tiny@example.com", 4_999);
    const reserved = await seedInvoiceAccount(store, "reserve@example.com", 0);
    await store.insertLedger({
      id: "res-only",
      account_id: reserved.id,
      amount_microusd: -5_000_000,
      reason: "reserve",
      job_id: null,
      idempotency_key: "res-only",
      created_at: AUG,
    });
    const july = await seedInvoiceAccount(store, "july@example.com", 8_000_000, JUL);
    const { http, calls } = recordingInvoiceStripe();

    const result = await runMonthlyInvoices({ store, now: NOW, stripeHttp: http });
    expect(result).toMatchObject({ considered: 4, issued: 0, skipped: 4, failed: 0 });
    expect(calls.filter((p) => p === "/v1/invoices")).toHaveLength(0);
    expect(await store.getInvoiceRun(zero.id, "2026-08")).toMatchObject({ status: "skipped_zero" });
    expect(await store.getInvoiceRun(tiny.id, "2026-08")).toMatchObject({ status: "skipped_zero" });
    expect(await store.getInvoiceRun(reserved.id, "2026-08")).toMatchObject({ status: "skipped_zero" });
    expect(await store.getInvoiceRun(july.id, "2026-08")).toMatchObject({ status: "skipped_zero" });

    const again = await runMonthlyInvoices({ store, now: NOW + 1, stripeHttp: http });
    expect(again).toMatchObject({ considered: 0, issued: 0 });
    expect(calls.filter((p) => p === "/v1/invoices")).toHaveLength(0);
  });

  it("does not claim on Stripe failure so the next tick retries", async () => {
    const store = new MemoryNeuronpoolStore();
    const account = await seedInvoiceAccount(store, "retry@example.com", 2_000_000);
    const { http, calls } = recordingInvoiceStripe({ failOnce: true });

    const first = await runMonthlyInvoices({ store, now: NOW, stripeHttp: http });
    expect(first).toMatchObject({ considered: 1, issued: 0, failed: 1 });
    expect(await store.getInvoiceRun(account.id, "2026-08")).toBeNull();
    expect(await store.listInvoices(account.id)).toHaveLength(0);

    const second = await runMonthlyInvoices({ store, now: NOW + 1, stripeHttp: http });
    expect(second).toMatchObject({ considered: 1, issued: 1, failed: 0 });
    expect(await store.listInvoices(account.id)).toHaveLength(1);
    expect(await store.getInvoiceRun(account.id, "2026-08")).toMatchObject({ status: "issued" });
    expect(calls.filter((p) => p === "/v1/invoiceitems").length).toBeGreaterThanOrEqual(2);
  });

  it("skips all accounts without claiming when Stripe is unconfigured", async () => {
    const store = new MemoryNeuronpoolStore();
    const account = await seedInvoiceAccount(store, "nostripe@example.com", 3_000_000);
    const result = await runMonthlyInvoices({ store, now: NOW });
    expect(result).toMatchObject({ considered: 1, issued: 0, skipped: 1, failed: 0 });
    expect(await store.getInvoiceRun(account.id, "2026-08")).toBeNull();
    expect(await store.listInvoices(account.id)).toHaveLength(0);
  });
});

describe("monthly invoicing under AIR_GAPPED", () => {
  const env = { STRIPE_SECRET_KEY: "sk_test_x", AIR_GAPPED: "1" };
  const DAY_MS = 24 * 60 * 60 * 1000;

  it("the cron tick never reaches Stripe and claims nothing", async () => {
    const store = new MemoryNeuronpoolStore();
    const month = previousUtcMonth(Date.now());
    const account = await seedInvoiceAccount(store, "gapped-inv@example.com", 5_000_000, month.start + DAY_MS);
    const { http, calls } = recordingInvoiceStripe();

    expect(await runCronTick(store, http, env)).toEqual([]);
    expect(calls).toEqual([]);
    expect(await store.getInvoiceRun(account.id, month.key)).toBeNull();
    expect(await store.listInvoices(account.id)).toHaveLength(0);

    const paths = await runCronTick(store, http, { ...env, AIR_GAPPED: "0" });
    expect(paths[0]).toBe("/v1/customers");
    expect(calls.filter((p) => p === "/v1/invoices")).toHaveLength(1);
    expect(await store.getInvoiceRun(account.id, month.key)).toMatchObject({
      status: "issued",
      amount_microusd: 5_000_000,
    });
    expect(await store.listInvoices(account.id)).toHaveLength(1);
  });
});
