import { CASHOUT_MIN_MICROUSD, PLATFORM_ACCOUNT_ID } from "@neuronpool/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../app";
import { hmacSha256Hex, randomId } from "../crypto";
import { MemoryJobHub } from "../jobs/job-hub";
import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { NeuronpoolStore } from "../storage/store";
import { startSqlite } from "../test-d1";
import { seeded, signup, testEnv } from "../test-helpers";
import type { Bindings } from "../types";
import { applyReferralCode, getOrCreateReferralCode, REFERRAL_BONUS_MICROUSD } from "./referral";
import { AUTO_PAYOUT_LIMIT, runWeeklyAutoPayouts } from "./auto-payout";
import { finishUsdcPayouts, runWeeklyUsdcPayouts, USDC_LOOK_AFTER_MS, USDC_LOST_AFTER_MS, USDC_PAYOUT_LIMIT, USDC_SETTLE_AFTER_MS } from "./chain/payouts";
import { RpcRefused, type TransferOutcome, type UsdcRpc } from "./chain/rpc";
import { previousUtcMonth, runMonthlyInvoices } from "./invoicing";
import { buyerBalance, creditAccount, hostBalance } from "./metering";
import { applyPricingGuards, electricityFloor, PRICING_INTERVAL_MS, runPricingPolicyTick } from "./pricing-policy";
import { finishPayouts, PAYOUT_FEE_REASON, PAYOUT_FEE_REVERSE_REASON, PAYOUT_RETRY_UNTIL_MS } from "./payouts";
import type { StripeHttp } from "./stripe";

const STARTS_AT = Date.UTC(2026, 11, 21, 9);
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const PACK = 10_000_000;
const EARNED = 30_000_000;
const SEEDS = Array.from({ length: Number(process.env.SIM_SEEDS ?? 3) }, (_, index) => 9_101 + index);
const SLOW_MS = 30_000;

type Draft = { id: string; customer: string; status: string; items: number[]; due: string; pending: string };

class FakeStripe {
  accounts = new Map<string, { id: string; active: boolean }>();
  transfers = new Map<string, { cents: number; destination: string; group: string }>();
  invoices = new Map<string, Draft>();
  pendingItems: number[] = [];
  bank: "works" | "loses replies" | "down" | "refuses" = "works";
  lookups: "work" | "down" = "work";
  checkout: "works" | "garbled" = "works";
  sessions: Array<{ id: string; account: string; microusd: string; hold: string | null; expires: number }> = [];
  failing: "" | "invoiceitems" | "finalize" = "";
  private count = 0;

  http: StripeHttp = async (path, init) => {
    const headers = new Headers(init.headers);
    const form = new URLSearchParams(init.body instanceof URLSearchParams ? init.body : undefined);
    const reply = (value: unknown, status = 200) => Response.json(value, { status });
    const [route, query] = path.split("?") as [string, string | undefined];

    if (route === "/v2/core/accounts") {
      const key = headers.get("Idempotency-Key") ?? this.id("key");
      const account = this.accounts.get(key) ?? { id: this.id("acct"), active: false };
      this.accounts.set(key, account);
      return reply({ id: account.id });
    }
    if (route.startsWith("/v2/core/accounts/")) {
      if (this.lookups === "down") return new Response("upstream timed out", { status: 504 });
      const account = [...this.accounts.values()].find((one) => one.id === route.slice("/v2/core/accounts/".length));
      if (!account) return reply({ error: { message: "missing" } }, 404);
      return reply({ id: account.id, configuration: { recipient: { capabilities: { stripe_balance: { stripe_transfers: { status: account.active ? "active" : "restricted" } } } } } });
    }
    if (route === "/v1/account_links") return reply({ url: `https://connect.stripe.test/setup/${form.get("account")}` });
    if (route === "/v1/transfers" && init.method === "GET") {
      if (this.lookups === "down") throw new Error("connection reset");
      const asked = new URLSearchParams(query);
      const found = [...this.transfers.values()].filter((one) => one.group === asked.get("transfer_group") && one.destination === asked.get("destination"));
      return reply({ data: found.map((one) => ({ amount: one.cents })) });
    }
    if (route === "/v1/transfers") {
      if (this.bank === "down") throw new Error("connection reset");
      const key = headers.get("Idempotency-Key")!;
      const destination = form.get("destination")!;
      const ready = [...this.accounts.values()].some((one) => one.id === destination && one.active);
      if ((this.bank === "refuses" || !ready) && !this.transfers.has(key)) return reply({ error: { type: "invalid_request_error", message: "transfers capability missing" } }, 400);
      this.transfers.set(key, { cents: Number(form.get("amount")), destination, group: form.get("transfer_group") ?? "" });
      if (this.bank === "loses replies") throw new Error("connection reset");
      return reply({ id: `tr_${key}` });
    }
    if (route === "/v1/checkout/sessions") {
      if (this.checkout === "garbled") return new Response("<html><body>502 Bad Gateway</body></html>", { status: 502, headers: { "Content-Type": "text/html" } });
      const session = { id: this.id("cs"), account: form.get("metadata[account_id]")!, microusd: form.get("metadata[microusd]")!, hold: form.get("metadata[hold_id]"), expires: Number(form.get("expires_at")) };
      this.sessions.push(session);
      return reply({ id: session.id, url: `https://checkout.stripe.test/${session.id}` });
    }
    if (route === "/v1/customers") return reply({ id: this.id("cus") });
    if (route === "/v1/invoices") {
      const draft: Draft = { id: this.id("in"), customer: form.get("customer")!, status: "draft", items: [], due: form.get("days_until_due")!, pending: form.get("pending_invoice_items_behavior")! };
      if (draft.pending === "include") draft.items.push(...this.pendingItems.splice(0));
      this.invoices.set(draft.id, draft);
      return reply({ id: draft.id, status: draft.status });
    }
    if (route === "/v1/invoiceitems") {
      if (this.failing === "invoiceitems") return reply({ error: { message: "try again" } }, 500);
      const invoice = this.invoices.get(form.get("invoice") ?? "");
      (invoice ? invoice.items : this.pendingItems).push(Number(form.get("amount")));
      return reply({ id: this.id("ii") });
    }
    const invoice = this.invoices.get(route.split("/")[3] ?? "");
    if (route.startsWith("/v1/invoices/") && invoice) {
      if (init.method === "DELETE") {
        this.invoices.delete(invoice.id);
        return reply({ id: invoice.id, deleted: true });
      }
      if (route.endsWith("/finalize")) {
        if (this.failing === "finalize") return reply({ error: { message: "try again" } }, 500);
        invoice.status = "open";
      }
      return reply({ id: invoice.id, status: invoice.status, hosted_invoice_url: `https://invoice.stripe.test/${invoice.id}` });
    }
    return reply({ error: { message: `no route ${route}` } }, 404);
  };

  finishSetup(accountId: string): void {
    for (const account of this.accounts.values()) if (account.id === accountId) account.active = true;
  }

  private id(prefix: string): string {
    this.count += 1;
    return `${prefix}_${this.count}`;
  }
}

type Notice = { url: string; body: string };

type Sent = { hash: string; to: string; amount: number; block: number };

class FakeChain implements UsdcRpc {
  sent: Sent[] = [];
  block = 100;
  sending: "works" | "loses the reply" | "is down" | "refuses" = "works";
  mining: "works" | "reverts" | "never" = "works";
  reading: "works" | "is down" = "works";

  async blockNumber(): Promise<number> {
    if (this.reading === "is down") throw new Error("timeout");
    return this.block;
  }

  async transfer(to: string, amount: number): Promise<{ txHash: string }> {
    if (this.sending === "refuses") throw new RpcRefused("insufficient funds");
    if (this.sending === "is down") throw new Error("timeout");
    this.block += 1;
    const tx = { hash: `0x${(this.sent.length + 1).toString(16).padStart(64, "0")}`, to, amount, block: this.block };
    this.sent.push(tx);
    if (this.sending === "loses the reply") throw new Error("timeout");
    return { txHash: tx.hash };
  }

  async outcome(hash: string): Promise<TransferOutcome> {
    if (this.reading === "is down") throw new Error("timeout");
    if (!this.sent.some((tx) => tx.hash === hash) || this.mining === "never") return "pending";
    return this.mining === "reverts" ? "failed" : "paid";
  }

  async findTransfer(fromBlock: number, to: string, amount: number): Promise<string | null> {
    if (this.reading === "is down") throw new Error("timeout");
    if (this.mining !== "works") return null;
    return this.sent.find((tx) => tx.block >= fromBlock && tx.to === to && tx.amount === amount)?.hash ?? null;
  }
}

class World {
  now = STARTS_AT;
  stripe = new FakeStripe();
  notices: Notice[] = [];
  env: Bindings = testEnv({
    STRIPE_SECRET_KEY: "sk_test_x",
    STRIPE_WEBHOOK_SECRET: "whsec_test",
    PAYOUT_FEE_BPS: "1500",
    ALERT_WEBHOOK_URL: "https://alerts.test/hook",
    NOTIFY_FROM: "NeuronPool <hello@pool.test>",
    RESEND_API_KEY: "re_test",
  });
  app: ReturnType<typeof createApp>;
  private events = 0;

  constructor(
    readonly store: NeuronpoolStore,
    readonly random: () => number,
    readonly name: string,
  ) {
    this.app = createApp({
      store,
      jobs: new MemoryJobHub(),
      stripeHttp: this.stripe.http,
      now: () => this.now,
      noticeFetch: (async (input: RequestInfo | URL, init?: RequestInit) => {
        this.notices.push({ url: String(input), body: String(init?.body ?? "") });
        return Response.json({ id: "sent" });
      }) as typeof fetch,
    });
  }

  async person(name: string) {
    const email = `${name}-${this.name}@example.com`;
    const { cookie, body } = await signup(this.app, this.env, email);
    return { id: body.account.id, cookie, email };
  }

  async payee(name: string, earned = EARNED) {
    const person = await this.person(name);
    const opened = await this.post("/connect/onboard", person.cookie, { country: "US" });
    expect(opened.headers.get("location")).toContain("https://connect.stripe.test/setup/");
    const connect = (await this.store.getAccountById(person.id))!.stripe_connect_id!;
    if (earned > 0) await creditAccount(this.store, person.id, earned, "host_earn", `earned-${person.id}`, this.now);
    return { ...person, connect };
  }

  post(path: string, cookie: string, form: Record<string, string> = {}, env = this.env) {
    return this.app.request(
      path,
      { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form).toString() },
      env,
    );
  }

  async page(path: string, cookie: string, env = this.env): Promise<string> {
    const res = await this.app.request(path, { headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    expect(res.status).toBe(200);
    return res.text();
  }

  async stripeEvent(type: string, object: Record<string, unknown>, id?: string): Promise<{ applied: boolean; reason: string }> {
    this.events += 1;
    const payload = JSON.stringify({ id: id ?? `evt_${this.name}_${this.events}`, type, livemode: false, data: { object } });
    const at = Math.floor(this.now / 1000);
    const signature = `t=${at},v1=${await hmacSha256Hex("whsec_test", `${at}.${payload}`)}`;
    const res = await this.app.request("/v1/stripe/webhook", { method: "POST", headers: { "Stripe-Signature": signature }, body: payload }, this.env);
    expect(res.status).toBe(200);
    return res.json();
  }

  async invoice(cookie: string, body: Record<string, unknown>) {
    const res = await this.app.request(
      "/v1/billing/invoice",
      { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: JSON.stringify(body) },
      this.env,
    );
    return { status: res.status, body: (await res.json()) as { invoice?: { stripe_invoice_id: string }; error?: string } };
  }

  async spend(accountId: string, microusd: number, at: number): Promise<void> {
    await this.store.insertLedger({ id: randomId(), account_id: accountId, amount_microusd: -microusd, reason: "inference", job_id: null, idempotency_key: `use-${randomId()}`, created_at: at });
  }

  payouts() {
    return finishPayouts({ store: this.store, now: this.now, feeBps: 1500, stripeHttp: this.stripe.http });
  }

  chain = new FakeChain();
  mail: Notice[] = [];

  private usdc() {
    const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      this.mail.push({ url: String(input), body: String(init?.body ?? "") });
      return Response.json({ id: "sent" });
    }) as typeof globalThis.fetch;
    return { store: this.store, now: this.now, rpc: this.chain, feeBps: 1500, notices: { env: this.env, fetch } };
  }

  usdcWeekly() {
    return runWeeklyUsdcPayouts(this.usdc());
  }

  usdcFinish() {
    return finishUsdcPayouts(this.usdc());
  }

  async wallet(name: string, earned = EARNED) {
    const person = await this.person(name);
    const wallet = `0x${Math.floor(this.random() * 1e12).toString(16).padStart(40, "0")}`;
    await this.store.updateAccount(person.id, { usdc_payout: 1, usdc_wallet: wallet }, this.now);
    await creditAccount(this.store, person.id, earned, "host_earn", `earned-${person.id}`, this.now);
    return { ...person, wallet };
  }

  subjects(): string[] {
    return this.mail.map((one) => (JSON.parse(one.body) as { subject: string }).subject);
  }

  shuffled<T>(items: T[]): T[] {
    const list = [...items];
    for (let index = list.length - 1; index > 0; index--) {
      const pick = Math.floor(this.random() * (index + 1));
      [list[index], list[pick]] = [list[pick]!, list[index]!];
    }
    return list;
  }
}

function sentFigure(page: string): string | undefined {
  return /"sent":"([^"]+)"/.exec(page.replaceAll("&quot;", '"'))?.[1];
}

const stores: Array<[string, () => Promise<{ store: NeuronpoolStore; close(): void }>]> = [
  ["memory", async () => ({ store: new MemoryNeuronpoolStore(), close() {} })],
  [
    "d1",
    async () => {
      const db = await startSqlite();
      return { store: new D1Store(db.d1), close: () => db.close() };
    },
  ],
];

describe.each(stores)("payments and payouts through Stripe on %s", (storeName, open) => {
  const scenario = (title: string, run: (world: World) => Promise<void>, seeds = SEEDS) =>
    it.each(seeds)(`${title} (seed %i)`, { timeout: SLOW_MS }, async (seed) => {
      const { store, close } = await open();
      try {
        await run(new World(store, seeded(seed), `${storeName}-${seed}`));
      } finally {
        close();
      }
    });

  scenario("credits a checkout once however many events report it", async (world) => {
    const buyer = await world.person("buyer");
    const session = { id: "cs_one", payment_status: "paid", metadata: { account_id: buyer.id, microusd: String(PACK) } };
    const reports = world.shuffled(["checkout.session.completed", "checkout.session.async_payment_succeeded", "checkout.session.completed", "checkout.session.async_payment_succeeded"]);
    const results = [];
    for (const type of reports) results.push((await world.stripeEvent(type, session)).reason);
    expect(results.filter((reason) => reason === "credited")).toHaveLength(1);
    expect(results.filter((reason) => reason === "already_credited")).toHaveLength(3);
    expect(await buyerBalance(world.store, buyer.id)).toBe(PACK);
  });

  scenario("does not credit a payment for an account that is gone, and tells the operator once", async (world) => {
    const session = { id: "cs_gone", payment_status: "paid", metadata: { account_id: "acct_that_left", microusd: String(PACK) } };
    expect(await world.stripeEvent("checkout.session.completed", session, "evt_gone")).toEqual({ applied: false, reason: "unknown_account" });
    expect(await world.stripeEvent("checkout.session.completed", session, "evt_gone")).toEqual({ applied: false, reason: "duplicate_event" });
    expect(await world.stripeEvent("invoice.paid", { id: "in_gone", amount_paid: 2_000, metadata: { account_id: "acct_that_left" } })).toEqual({ applied: false, reason: "unknown_account" });
    expect(await world.store.getBalance("acct_that_left")).toBe(0);
    const alerts = world.notices.filter((notice) => notice.url === "https://alerts.test/hook");
    expect(alerts).toHaveLength(2);
    expect(alerts[0]!.body).toContain("evt_gone");
    expect(alerts[0]!.body).toContain("$10.00");
  });

  scenario("emails the buyer once when a bank payment fails", async (world) => {
    const buyer = await world.person("buyer");
    const session = { id: "cs_bank", payment_status: "unpaid", metadata: { account_id: buyer.id, microusd: String(PACK) } };
    expect(await world.stripeEvent("checkout.session.completed", session)).toEqual({ applied: false, reason: "not_paid" });
    expect(await world.stripeEvent("checkout.session.async_payment_failed", session, "evt_failed")).toEqual({ applied: false, reason: "payment_failed" });
    expect(await world.stripeEvent("checkout.session.async_payment_failed", session, "evt_failed")).toEqual({ applied: false, reason: "duplicate_event" });
    const emails = world.notices.filter((notice) => notice.url.includes("resend"));
    expect(emails).toHaveLength(1);
    expect(emails[0]!.body).toContain(buyer.email);
    expect(emails[0]!.body).toContain("$10.00");
    expect(await buyerBalance(world.store, buyer.id)).toBe(0);
  });

  scenario("follows an invoice that is paid, voided or written off", async (world) => {
    const buyer = await world.person("company");
    world.now += WEEK_MS + HOUR_MS;
    const ask = async () => (await world.invoice(buyer.cookie, { amount_usd: 20 })).body.invoice!.stripe_invoice_id;
    const [paid, voided, lost] = [await ask(), await ask(), await ask()];
    const settled = { id: paid, amount_paid: 2_000, metadata: { account_id: buyer.id, microusd: "20000000", np_kind: "prepay" } };
    const reports = world.shuffled(["invoice.paid", "invoice.payment_succeeded", "invoice.paid"]);
    const results = [];
    for (const type of reports) results.push((await world.stripeEvent(type, settled)).reason);
    expect(results.filter((reason) => reason === "credited")).toHaveLength(1);
    expect(await buyerBalance(world.store, buyer.id)).toBe(20_000_000);
    expect(await world.stripeEvent("invoice.voided", { id: voided })).toEqual({ applied: true, reason: "invoice_closed" });
    expect(await world.stripeEvent("invoice.marked_uncollectible", { id: lost })).toEqual({ applied: true, reason: "invoice_closed" });
    expect(await world.stripeEvent("invoice.voided", { id: paid })).toEqual({ applied: false, reason: "no_open_invoice" });
    expect((await world.store.getInvoiceByStripeId(paid))!.status).toBe("paid");
    expect((await world.store.getInvoiceByStripeId(voided))!.status).toBe("void");
    expect((await world.store.getInvoiceByStripeId(lost))!.status).toBe("uncollectible");
    const home = await world.page("/dashboard/usage", buyer.cookie);
    expect(home).toContain("Canceled");
    expect(home).toContain("Unpaid");
  });

  scenario("a failed invoice request leaves nothing behind at Stripe", async (world) => {
    const buyer = await world.person("company");
    world.now += WEEK_MS + HOUR_MS;
    world.stripe.failing = world.random() < 0.5 ? "invoiceitems" : "finalize";
    expect((await world.invoice(buyer.cookie, { amount_usd: 400, days_until_due: 1e300 })).status).toBe(502);
    expect(world.stripe.invoices.size).toBe(0);
    expect(world.stripe.pendingItems).toEqual([]);
    world.stripe.failing = "";
    const both = await Promise.all([world.invoice(buyer.cookie, { amount_usd: 10, days_until_due: 1e300 }), world.invoice(buyer.cookie, { amount_usd: 10 })]);
    for (const one of both) expect(one.body.invoice).toBeTruthy();
    const drafts = [...world.stripe.invoices.values()];
    expect(drafts.map((draft) => draft.items)).toEqual([[1_000], [1_000]]);
    expect(drafts.map((draft) => draft.pending)).toEqual(["exclude", "exclude"]);
    expect(drafts.map((draft) => draft.due).sort()).toEqual(["30", "365"]);
    expect(world.stripe.pendingItems).toEqual([]);
  });

  scenario("bills an invoice account only for what its credits did not cover", async (world) => {
    const month = previousUtcMonth(world.now);
    const inMonth = month.start + 5 * 24 * 60 * 60 * 1000;
    const company = async (name: string, credits: number, used: number) => {
      const one = await world.person(name);
      await world.store.updateAccount(one.id, { billing_mode: "invoice", monthly_cap_microusd: 500_000_000 }, world.now);
      if (credits > 0) await creditAccount(world.store, one.id, credits, "credit_pack", `pack-${one.id}`, month.start);
      if (used > 0) await world.spend(one.id, used, inMonth);
      return one;
    };
    const prepaid = await company("prepaid", 50_000_000, 2_500_000);
    const plain = await company("plain", 0, 2_500_000);
    const partly = await company("partly", 1_000_000, 2_500_000);
    const small = await company("small", 0, 300_000);
    const first = await runMonthlyInvoices({ store: world.store, now: world.now, stripeHttp: world.stripe.http });
    expect(first).toMatchObject({ considered: 4, issued: 2, failed: 0 });
    expect((await world.store.getInvoiceRun(prepaid.id, month.key))!.amount_microusd).toBe(0);
    expect((await world.store.getInvoiceRun(plain.id, month.key))!.amount_microusd).toBe(2_500_000);
    expect((await world.store.getInvoiceRun(partly.id, month.key))!.amount_microusd).toBe(1_500_000);
    expect((await world.store.getInvoiceRun(small.id, month.key))!.status).toBe("skipped_zero");
    expect([...world.stripe.invoices.values()].map((draft) => draft.items).sort()).toEqual([[150], [250]]);
    expect(await buyerBalance(world.store, prepaid.id)).toBe(47_500_000);

    const next = Date.UTC(2027, 0, 2, 9);
    await world.spend(plain.id, 1_000_000, Date.UTC(2026, 11, 28));
    await world.spend(plain.id, 700_000, next - 1_000);
    await world.spend(prepaid.id, 60_000_000, Date.UTC(2026, 11, 28));
    await world.spend(small.id, 250_000, Date.UTC(2026, 11, 28));
    world.now = next;
    await runMonthlyInvoices({ store: world.store, now: world.now, stripeHttp: world.stripe.http });
    const later = previousUtcMonth(world.now);
    expect((await world.store.getInvoiceRun(plain.id, later.key))!.amount_microusd).toBe(1_000_000);
    expect((await world.store.getInvoiceRun(small.id, later.key))!.amount_microusd).toBe(550_000);
    expect((await world.store.getInvoiceRun(prepaid.id, later.key))!.amount_microusd).toBe(12_500_000);
    expect((await world.store.getInvoiceRun(partly.id, later.key))!.amount_microusd).toBe(0);
  });

  scenario("carries small months until they are worth an invoice, and bills them once", async (world) => {
    const one = await world.person("small");
    await world.store.updateAccount(one.id, { billing_mode: "invoice", monthly_cap_microusd: 500_000_000 }, world.now);
    let used = 0;
    for (let month = 0; month < 10; month++) {
      const spent = Math.floor(world.random() * 30) * 10_000;
      if (spent > 0) await world.spend(one.id, spent, Date.UTC(2026, month, 1 + Math.floor(world.random() * 28), 5));
      used += spent;
      world.now = Date.UTC(2026, month + 1, 1, 9);
      await runMonthlyInvoices({ store: world.store, now: world.now, stripeHttp: world.stripe.http });
      const billed = [...world.stripe.invoices.values()].flatMap((draft) => draft.items);
      for (const cents of billed) expect(cents).toBeGreaterThanOrEqual(50);
      const total = billed.reduce((sum, cents) => sum + cents * 10_000, 0);
      expect(used - total, `month ${month}`).toBeGreaterThanOrEqual(0);
      expect(used - total, `month ${month}`).toBeLessThan(500_000);
    }
  });

  scenario("takes credits back with the money, and returns them when the money comes back", async (world) => {
    const [friend, buyer] = [await world.person("friend"), await world.person("buyer")];
    const { code } = await getOrCreateReferralCode(world.store, friend.id, world.now);
    expect((await applyReferralCode(world.store, buyer.id, code, world.now)).ok).toBe(true);
    const DEPOSIT = 30_000_000;
    const bought = { id: `cs_${world.name}`, payment_status: "paid", payment_intent: "pi_card", metadata: { account_id: buyer.id, microusd: String(DEPOSIT) } };
    expect((await world.stripeEvent("checkout.session.completed", bought)).reason).toBe("credited");
    expect(await buyerBalance(world.store, friend.id)).toBe(REFERRAL_BONUS_MICROUSD);
    expect(await buyerBalance(world.store, buyer.id)).toBe(DEPOSIT + REFERRAL_BONUS_MICROUSD);

    type Back = { id: string; kind: "refund" | "dispute"; cents: number; taken: boolean; over: boolean };
    const backs: Back[] = [1, 2, 3].map((number) => ({ id: `${world.random() < 0.5 ? "re" : "dp"}_${number}_${world.name}`, kind: "refund", cents: 200 + Math.floor(world.random() * 700), taken: false, over: false }));
    for (const back of backs) back.kind = back.id.startsWith("re") ? "refund" : "dispute";
    const tell = (back: Back, step: "take" | "return") => {
      const object = { id: back.id, amount: back.cents, currency: "usd", payment_intent: world.random() < 0.5 ? "pi_card" : { id: "pi_card" } };
      if (back.kind === "dispute") return world.stripeEvent(step === "take" ? "charge.dispute.funds_withdrawn" : "charge.dispute.funds_reinstated", object);
      const [type, status] = step === "take" ? [["refund.created", "refund.updated"], ["pending", "succeeded"]] : [["refund.failed", "refund.updated"], ["failed", "canceled"]];
      return world.stripeEvent(world.shuffled(type)[0]!, { ...object, status: world.shuffled(status)[0]! });
    };
    for (let step = 0; step < 24; step++) {
      const back = world.shuffled(backs)[0]!;
      const giving = world.random() < 0.35;
      await tell(back, giving ? "return" : "take");
      if (giving) back.over = true;
      back.taken = !back.over;
      const gone = backs.filter((one) => one.taken).reduce((sum, one) => sum + one.cents * 10_000, 0);
      const bonus = DEPOSIT - gone >= 25_000_000 ? REFERRAL_BONUS_MICROUSD : 0;
      const balance = await buyerBalance(world.store, buyer.id);
      expect(balance, `step ${step}`).toBe(DEPOSIT - gone + bonus);
      expect(await buyerBalance(world.store, friend.id), `step ${step}`).toBe(bonus);
    }
    for (const status of world.shuffled(["failed", "canceled"])) {
      const refund = { id: `re_${status}`, amount: 100, currency: "usd", payment_intent: "pi_card" };
      const before = await buyerBalance(world.store, buyer.id);
      expect((await world.stripeEvent("refund.created", { ...refund, status: "pending" })).reason).toBe("taken");
      expect((await world.stripeEvent("refund.updated", { ...refund, status })).reason).toBe("returned");
      expect(await buyerBalance(world.store, buyer.id)).toBe(before);
    }
    const home = await world.page("/dashboard/usage", buyer.cookie);
    expect(home).toContain("$30.00");
    for (const back of backs.filter((one) => one.taken)) expect(home).toContain(`-$${(back.cents / 100).toFixed(2)}`);

    await world.spend(buyer.id, await buyerBalance(world.store, buyer.id), world.now);
    await world.stripeEvent("charge.dispute.funds_withdrawn", { id: "dp_all", amount: 1_000, currency: "usd", payment_intent: "pi_card" });
    expect(await buyerBalance(world.store, buyer.id)).toBeLessThan(0);
    expect(await world.page("/dashboard/usage", buyer.cookie)).toContain("-$");

    const alerts = () => world.notices.filter((notice) => notice.url === "https://alerts.test/hook").length;
    const had = [await buyerBalance(world.store, buyer.id), alerts()] as const;
    expect((await world.stripeEvent("refund.created", { id: "re_euro", amount: 900, currency: "eur", status: "succeeded", payment_intent: "pi_card" })).reason).toBe("other_currency");
    expect((await world.stripeEvent("refund.created", { id: "re_stranger", amount: 900, currency: "usd", status: "succeeded", payment_intent: "pi_other" })).reason).toBe("unknown_payment");
    expect([await buyerBalance(world.store, buyer.id), alerts()]).toEqual([had[0], had[1] + 1]);
  });

  scenario("takes back the credits of a refunded invoice, whichever event names its payment", async (world) => {
    const buyer = await world.person("company");
    world.now += WEEK_MS + HOUR_MS;
    const id = (await world.invoice(buyer.cookie, { amount_usd: 20 })).body.invoice!.stripe_invoice_id;
    const reports = world.shuffled([
      ["invoice.paid", { id, amount_paid: 2_000, metadata: { account_id: buyer.id, microusd: "20000000", np_kind: "prepay" } }],
      ["invoice_payment.paid", { id: "inpay_1", invoice: id, payment: { type: "payment_intent", payment_intent: "pi_invoice" } }],
    ] as const);
    for (const [type, object] of reports) expect((await world.stripeEvent(type, { ...object })).applied).toBe(true);
    expect((await world.stripeEvent("refund.created", { id: "re_1", amount: 500, currency: "usd", status: "succeeded", payment_intent: "pi_invoice" })).reason).toBe("taken");
    expect(await buyerBalance(world.store, buyer.id)).toBe(15_000_000);
  });

  scenario("pays weekly on Mondays only, by one method at a time", async (world) => {
    world.env = { ...world.env, CHAIN_RPC_URL: "https://rpc.test", USDC_CONTRACT_ADDRESS: `0x${"cd".repeat(20)}` };
    const owner = await world.payee("owner");
    world.stripe.finishSetup(owner.connect);
    await world.page("/dashboard/earnings", owner.cookie);
    const wallet = `0x${"ab".repeat(20)}`;
    const where = async (path: string, form: Record<string, string>, env = world.env) => (await world.post(path, owner.cookie, form, env)).headers.get("location");
    const unset = { ...world.env, CHAIN_RPC_URL: undefined } as Bindings;
    expect(await where("/usdc-payout", { enabled: "1", wallet }, unset)).toBe("/dashboard/earnings?flash=usdc_payout_unconfigured");
    let bank = false;
    let usdc = false;
    for (let press = 0; press < 8; press++) {
      const on = world.random() < 0.7;
      if (world.random() < 0.5) {
        expect(await where("/auto-payout", { enabled: on ? "1" : "0" })).toBe(`/dashboard/earnings?flash=${!on ? "auto_payout_off" : usdc ? "auto_payout_instead" : "auto_payout_on"}`);
        [bank, usdc] = [on, on ? false : usdc];
      } else {
        expect(await where("/usdc-payout", { enabled: on ? "1" : "0", wallet })).toBe(`/dashboard/earnings?flash=${!on ? "usdc_payout_off" : bank ? "usdc_payout_instead" : "usdc_payout_on"}`);
        [bank, usdc] = [on ? false : bank, on];
      }
      const saved = (await world.store.getAccountById(owner.id))!;
      expect([saved.auto_payout === 1, saved.usdc_payout === 1]).toEqual([bank, usdc]);
    }
    const byBank = world.random() < 0.5;
    await where(byBank ? "/auto-payout" : "/usdc-payout", { enabled: "1", wallet });
    const day = 24 * HOUR_MS;
    world.now += (1 + Math.floor(world.random() * 6)) * day;
    for (let days = 0; days < 7; days++, world.now += day) {
      await runWeeklyAutoPayouts({ store: world.store, now: world.now, stripeHttp: world.stripe.http, feeBps: 1500 });
      await world.usdcWeekly();
      if ((await hostBalance(world.store, owner.id)) === 0) break;
      expect(new Date(world.now).getUTCDay()).not.toBe(1);
    }
    expect(new Date(world.now).getUTCDay()).toBe(1);
    expect([world.stripe.transfers.size, world.chain.sent.length]).toEqual(byBank ? [1, 0] : [0, 1]);
  });

  scenario("shows an invoice account what it used this month, not negative credits", async (world) => {
    const company = await world.person("company");
    await world.store.updateAccount(company.id, { billing_mode: "invoice", monthly_cap_microusd: 500_000_000 }, world.now);
    const used = 1_000_000 + Math.floor(world.random() * 5_000) * 10_000;
    await world.spend(company.id, 7_000_000, previousUtcMonth(world.now).start + HOUR_MS);
    await world.spend(company.id, used, world.now);
    const home = await world.page("/dashboard/usage", company.cookie);
    expect(home).toContain(`$${(used / 1_000_000).toFixed(2)}`);
    expect(home).toContain("$500.00");
    expect(home).not.toContain("-$");
    const told = await world.app.request("/v1/balance", { headers: { Cookie: `neuronpool_session=${company.cookie}` } }, world.env);
    expect(await told.json()).toMatchObject({ credits_microusd: 0, month_usage_microusd: used, month_limit_microusd: 500_000_000 });
  });

  scenario("holds a new account to its first-week limit however the checkouts are opened", async (world) => {
    const buyer = await world.person("buyer");
    const home = await world.page("/dashboard/usage", buyer.cookie);
    expect(home).toContain('value="pack_10"');
    expect(home).toContain('value="pack_25"');
    expect(home).not.toContain('value="pack_50"');

    const asked = world.shuffled(["pack_25", "pack_25", "pack_10", "pack_10", "pack_10", "pack_50"]);
    const opened = await Promise.all(asked.map((pack) => world.post("/checkout", buyer.cookie, { pack_id: pack })));
    const through = opened.filter((res) => res.headers.get("location")!.startsWith("https://checkout.stripe.test/"));
    expect(opened.length - through.length).toBe(opened.filter((res) => res.headers.get("location") === "/dashboard/usage?flash=new_account_cap").length);
    const open = world.stripe.sessions.reduce((sum, session) => sum + Number(session.microusd), 0);
    expect(open).toBeGreaterThan(0);
    expect(open).toBeLessThanOrEqual(25_000_000);
    for (const session of world.stripe.sessions) expect(session.expires).toBeLessThanOrEqual(Math.ceil(world.now / 1000) + 31 * 60);

    const paid = world.stripe.sessions[0]!;
    const report = (type: string, session: typeof paid, status: string) => world.stripeEvent(type, { id: session.id, payment_status: status, metadata: { account_id: buyer.id, microusd: session.microusd, hold_id: session.hold } });
    expect((await report("checkout.session.completed", paid, "paid")).reason).toBe("credited");
    const bought = Number(paid.microusd);
    world.now += HOUR_MS;
    const room = 25_000_000 - bought;
    const again = await world.post("/checkout", buyer.cookie, { pack_id: "pack_25" });
    expect(again.headers.get("location")).toBe(room >= 25_000_000 ? null : "/dashboard/usage?flash=new_account_cap");
    const after = await world.page("/dashboard/usage", buyer.cookie);
    expect(after.includes('value="pack_10"')).toBe(room >= 10_000_000);
    expect(after).not.toContain('value="pack_25"');

    if (room >= 10_000_000) {
      const before = world.stripe.sessions.length;
      expect((await world.post("/checkout", buyer.cookie, { pack_id: "pack_10" })).headers.get("location")).toContain("https://checkout.stripe.test/");
      const bank = world.stripe.sessions[before]!;
      expect((await report("checkout.session.completed", bank, "unpaid")).reason).toBe("not_paid");
      world.now += 3 * 24 * HOUR_MS;
      if (room < 20_000_000) expect((await world.post("/checkout", buyer.cookie, { pack_id: "pack_10" })).headers.get("location")).toBe("/dashboard/usage?flash=new_account_cap");
      expect((await report("checkout.session.async_payment_failed", bank, "unpaid")).reason).toBe("payment_failed");
      expect((await world.post("/checkout", buyer.cookie, { pack_id: "pack_10" })).headers.get("location")).toContain("https://checkout.stripe.test/");
    }
    world.now += WEEK_MS;
    expect((await world.post("/checkout", buyer.cookie, { pack_id: "pack_50" })).headers.get("location")).toContain("https://checkout.stripe.test/");
    expect(await world.page("/dashboard/usage", buyer.cookie)).toContain('value="pack_50"');
    expect(await buyerBalance(world.store, buyer.id)).toBe(bought);
  });

  scenario("holds invoice requests to the same limit and credits only what was paid", async (world) => {
    const fresh = await world.person("fresh");
    expect((await world.invoice(fresh.cookie, { amount_usd: 500 })).body.error).toBe("new_account_cap");
    expect((await world.invoice(fresh.cookie, { amount_usd: 0.004 })).body.error).toBe("invalid_amount");
    expect((await world.invoice(fresh.cookie, { amount_usd: 4.99 })).body.error).toBe("invalid_amount");
    const both = await Promise.all([world.invoice(fresh.cookie, { amount_usd: 20 }), world.invoice(fresh.cookie, { amount_usd: 20 })]);
    expect(both.filter((one) => one.status === 200)).toHaveLength(1);
    expect(both.filter((one) => one.body.error === "new_account_cap")).toHaveLength(1);
    expect((await world.post("/checkout", fresh.cookie, { pack_id: "pack_10" })).headers.get("location")).toBe("/dashboard/usage?flash=new_account_cap");
    const open = both.find((one) => one.status === 200)!.body.invoice!.stripe_invoice_id;
    expect(world.stripe.invoices.size).toBe(1);

    expect(await world.stripeEvent("invoice.paid", { id: open, amount_paid: 0, amount_due: 0, metadata: { account_id: fresh.id, microusd: "20000000" } })).toEqual({ applied: false, reason: "missing_metadata" });
    expect(await buyerBalance(world.store, fresh.id)).toBe(0);
    const part = world.random() < 0.5;
    const settled = part ? { amount_paid: 1_990, amount_due: 2_000 } : { amount_paid: 0, amount_due: 2_000 };
    expect((await world.stripeEvent("invoice.paid", { id: open, ...settled, metadata: { account_id: fresh.id, microusd: "20000000" } })).reason).toBe("credited");
    expect(await buyerBalance(world.store, fresh.id)).toBe(part ? 19_900_000 : 20_000_000);

    const company = await world.person("company");
    await world.store.updateAccount(company.id, { billing_mode: "invoice", monthly_cap_microusd: 500_000_000 }, world.now);
    expect((await world.invoice(company.cookie, { amount_usd: 500 })).status).toBe(200);
    world.now += WEEK_MS + HOUR_MS;
    expect((await world.invoice(fresh.cookie, { amount_usd: 500.005 })).status).toBe(200);
    expect([...world.stripe.invoices.values()].map((draft) => draft.items[0])).toEqual([2_000, 50_000, 50_001]);
  });

  scenario("makes one Stripe account however many times Set Up Payouts is pressed", async (world) => {
    const owner = await world.person("owner");
    const presses = await Promise.all(Array.from({ length: 2 + Math.floor(world.random() * 4) }, () => world.post("/connect/onboard", owner.cookie, { country: "US" })));
    const made = new Set([...world.stripe.accounts.values()].map((account) => account.id));
    expect(made.size).toBe(1);
    for (const press of presses) expect(press.headers.get("location")).toBe(`https://connect.stripe.test/setup/${[...made][0]}`);
    expect((await world.store.getAccountById(owner.id))!.stripe_connect_id).toBe([...made][0]);
  });

  scenario("an unfinished Stripe setup is not shown as connected and cannot cash out", async (world) => {
    const owner = await world.payee("owner");
    await world.store.updateAccount(owner.id, { auto_payout: 1 }, world.now);
    const before = await world.page("/dashboard/earnings?flash=connect_return", owner.cookie);
    expect(before).toContain("Setup not finished");
    expect(before).toContain("Finish setup");
    expect(before).not.toContain("Connected");
    expect(before).not.toContain("/dashboard/earnings/cashout");
    expect((await world.post("/cashout", owner.cookie)).headers.get("location")).toBe("/dashboard/earnings?flash=connect_unfinished");
    expect((await world.app.request("/dashboard/earnings/cashout", { headers: { Cookie: `neuronpool_session=${owner.cookie}` } }, world.env)).headers.get("location")).toBe(
      "/dashboard/earnings?flash=connect_unfinished",
    );
    expect(await runWeeklyAutoPayouts({ store: world.store, now: world.now, stripeHttp: world.stripe.http, feeBps: 1500 })).toMatchObject({ considered: 0, paid: 0 });
    expect(await hostBalance(world.store, owner.id)).toBe(EARNED);
    expect(world.stripe.transfers.size).toBe(0);

    world.stripe.lookups = "down";
    expect(await world.page("/dashboard/earnings", owner.cookie)).toContain("Setup not finished");
    world.stripe.lookups = "work";
    world.stripe.finishSetup(owner.connect);
    const after = await world.page("/dashboard/earnings", owner.cookie);
    expect(after).toContain("Connected");
    expect(after).toContain("/dashboard/earnings/cashout");
    expect(after).not.toContain("Setup not finished");
    expect((await world.post("/cashout", owner.cookie)).headers.get("location")).toBe("/dashboard/earnings?flash=cashout_submitted");
    expect([...world.stripe.transfers.values()].map((transfer) => transfer.cents)).toEqual([2_550]);
    expect(await hostBalance(world.store, owner.id)).toBe(0);
    expect(await world.page("/dashboard/earnings", owner.cookie)).toContain("$25.50");
  });

  scenario("stops calling an account connected once Stripe refuses to pay it", async (world) => {
    const owner = await world.payee("owner");
    world.stripe.finishSetup(owner.connect);
    expect(await world.page("/dashboard/earnings", owner.cookie)).toContain("Connected");
    for (const account of world.stripe.accounts.values()) account.active = false;
    expect((await world.post("/cashout", owner.cookie)).headers.get("location")).toBe("/dashboard/earnings?flash=cashout_failed");
    expect(await hostBalance(world.store, owner.id)).toBe(EARNED);
    expect(await world.store.getBalance(PLATFORM_ACCOUNT_ID, [PAYOUT_FEE_REASON, PAYOUT_FEE_REVERSE_REASON])).toBe(0);
    expect(await world.page("/dashboard/earnings", owner.cookie)).toContain("Setup not finished");
  });

  const endings = ["no transfer was made", "the transfer was made", "Stripe cannot be asked"] as const;
  it.each(endings)("settles a cash-out Stripe never confirmed when %s", { timeout: SLOW_MS }, async (ending) => {
    const { store, close } = await open();
    try {
      const world = new World(store, seeded(9_301), `${storeName}-${endings.indexOf(ending)}`);
      const owner = await world.payee("owner");
      world.stripe.finishSetup(owner.connect);
      await world.page("/dashboard/earnings", owner.cookie);
      world.stripe.bank = ending === "the transfer was made" ? "loses replies" : "down";
      expect((await world.post("/cashout", owner.cookie)).headers.get("location")).toBe("/dashboard/earnings?flash=cashout_submitted");
      const waiting = await world.page("/dashboard/earnings", owner.cookie);
      expect(waiting).toContain("Being confirmed");
      expect(sentFigure(waiting)).toBe("$0.00");
      expect(await hostBalance(world.store, owner.id)).toBe(0);

      world.now += PAYOUT_RETRY_UNTIL_MS + 60 * 60 * 1000;
      world.stripe.bank = "down";
      if (ending === "Stripe cannot be asked") {
        world.stripe.lookups = "down";
        await expect(world.payouts()).rejects.toThrow("Payouts need a look in Stripe");
        expect(await hostBalance(world.store, owner.id)).toBe(0);
        expect(await world.page("/dashboard/earnings", owner.cookie)).toContain("Being confirmed");
        world.stripe.lookups = "work";
      }
      const made = ending === "the transfer was made";
      expect(await world.payouts()).toEqual({ sent: made ? 1 : 0, returned: made ? 0 : 1, unsure: 0 });
      expect(await world.payouts()).toEqual({ sent: 0, returned: 0, unsure: 0 });
      expect(await hostBalance(world.store, owner.id)).toBe(made ? 0 : EARNED);
      expect(await world.store.getBalance(PLATFORM_ACCOUNT_ID, [PAYOUT_FEE_REASON, PAYOUT_FEE_REVERSE_REASON])).toBe(made ? 4_500_000 : 0);
      const settled = await world.page("/dashboard/earnings", owner.cookie);
      expect(settled).not.toContain("Being confirmed");
      expect(sentFigure(settled)).toBe(made ? "$25.50" : "$0.00");
      expect(settled.includes("$25.50")).toBe(made);
    } finally {
      close();
    }
  });

  scenario(
    "weekly payouts reach every account that is due, past the first batch",
    async (world) => {
      const due: string[] = [];
      const small: string[] = [];
      const unfinished: string[] = [];
      const total = AUTO_PAYOUT_LIMIT + 10 + Math.floor(world.random() * 15);
      for (let index = 0; index < total + 40; index++) {
        const account = await world.store.createAccount(`weekly-${index}-${world.name}@example.com`, "pw-hash", world.now);
        const kind = index < total ? "due" : index % 2 === 0 ? "small" : "unfinished";
        await world.store.updateAccount(account.id, { auto_payout: 1, stripe_connect_id: `acct_w${index}`, connect_payouts_ready: kind === "unfinished" ? 0 : 1 }, world.now);
        world.stripe.accounts.set(`seed-${index}`, { id: `acct_w${index}`, active: kind !== "unfinished" });
        await creditAccount(world.store, account.id, kind === "small" ? CASHOUT_MIN_MICROUSD - 10_000 : CASHOUT_MIN_MICROUSD + 1_000_000, "host_earn", `earned-${account.id}`, world.now);
        (kind === "due" ? due : kind === "small" ? small : unfinished).push(account.id);
      }
      const run = () => runWeeklyAutoPayouts({ store: world.store, now: world.now, stripeHttp: world.stripe.http, feeBps: 1500 });
      expect(await run()).toMatchObject({ considered: AUTO_PAYOUT_LIMIT, paid: AUTO_PAYOUT_LIMIT });
      expect(await run()).toMatchObject({ considered: total - AUTO_PAYOUT_LIMIT, paid: total - AUTO_PAYOUT_LIMIT });
      expect(await run()).toMatchObject({ considered: 0 });
      expect(world.stripe.transfers.size).toBe(total);
      for (const id of due) expect(await hostBalance(world.store, id)).toBe(0);
      for (const id of [...small, ...unfinished]) expect(await hostBalance(world.store, id)).toBeGreaterThan(0);

      world.now += WEEK_MS;
      const late = world.shuffled(due).slice(0, 3);
      for (const id of late) await creditAccount(world.store, id, CASHOUT_MIN_MICROUSD, "host_earn", `more-${id}`, world.now);
      await creditAccount(world.store, small[0]!, 10_000, "host_earn", `more-${small[0]}`, world.now);
      expect(await run()).toMatchObject({ considered: 4, paid: 4 });
      expect(world.stripe.transfers.size).toBe(total + 4);
    },
    SEEDS.slice(0, 2),
  );

  scenario(
    "weekly USDC payouts reach every wallet that is due, past the first batch",
    async (world) => {
      const rpc = new FakeChain();
      const sent = rpc.sent;
      const total = USDC_PAYOUT_LIMIT + 5 + Math.floor(world.random() * 10);
      const ids: string[] = [];
      for (let index = 0; index < total + 20; index++) {
        const account = await world.store.createAccount(`usdc-${index}-${world.name}@example.com`, "pw-hash", world.now);
        await world.store.updateAccount(account.id, { usdc_payout: 1, usdc_wallet: `0x${index.toString(16).padStart(40, "0")}` }, world.now);
        const isDue = index < total;
        await creditAccount(world.store, account.id, isDue ? CASHOUT_MIN_MICROUSD : CASHOUT_MIN_MICROUSD - 1, "host_earn", `earned-${account.id}`, world.now);
        if (isDue) ids.push(account.id);
      }
      const run = () => runWeeklyUsdcPayouts({ store: world.store, now: world.now, rpc, feeBps: 1500 });
      for (let week = 0; week < 3; week++) {
        await run();
        await run();
        world.now += WEEK_MS;
      }
      expect(sent).toHaveLength(total);
      expect(new Set(sent.map((one) => one.to)).size).toBe(total);
      for (const id of ids) expect(await hostBalance(world.store, id)).toBe(0);
    },
    SEEDS.slice(0, 2),
  );

  scenario("calls a USDC payout sent only once the chain confirms it, and gives back one that fails there", async (world) => {
    const owner = await world.wallet("owner");
    const fee = EARNED * 0.15;
    world.chain.mining = world.random() < 0.5 ? "works" : "reverts";
    expect(await world.usdcWeekly()).toMatchObject({ paid: 1, failed: 0, unsure: 0 });
    expect(world.chain.sent).toEqual([expect.objectContaining({ to: owner.wallet, amount: EARNED - fee })]);
    expect(await hostBalance(world.store, owner.id)).toBe(0);
    expect(sentFigure(await world.page("/dashboard/earnings", owner.cookie))).toBe("$0.00");
    expect(await world.usdcFinish()).toEqual({ sent: 0, returned: 0, unsure: 0 });
    expect(world.subjects()).toEqual([]);

    world.now += USDC_SETTLE_AFTER_MS + 1_000;
    world.chain.reading = "is down";
    expect(await world.usdcFinish()).toEqual({ sent: 0, returned: 0, unsure: 1 });
    world.chain.reading = "works";
    const paid = world.chain.mining === "works";
    expect(await world.usdcFinish()).toEqual({ sent: paid ? 1 : 0, returned: paid ? 0 : 1, unsure: 0 });
    expect(await world.usdcFinish()).toEqual({ sent: 0, returned: 0, unsure: 0 });
    expect(await hostBalance(world.store, owner.id)).toBe(paid ? 0 : EARNED);
    expect(await world.store.getBalance(PLATFORM_ACCOUNT_ID, [PAYOUT_FEE_REASON, PAYOUT_FEE_REVERSE_REASON])).toBe(paid ? fee : 0);
    expect(world.subjects()).toEqual([paid ? "NeuronPool: Payout Sent" : "NeuronPool: Payout Returned"]);
    expect(sentFigure(await world.page("/dashboard/earnings", owner.cookie))).toBe(paid ? "$25.50" : "$0.00");
    expect(await world.usdcWeekly()).toMatchObject({ considered: 0, paid: 0 });
    expect(world.chain.sent).toHaveLength(1);
  });

  scenario("settles a USDC payout that was cut off while sending, without paying twice or keeping the money", async (world) => {
    const owner = await world.wallet("owner");
    const net = EARNED - EARNED * 0.15;
    const cut = world.shuffled(["before sending", "loses the reply", "is down", "refuses"] as const)[0]!;
    if (cut === "before sending") world.chain.reading = "is down";
    else world.chain.sending = cut;
    const first = await world.usdcWeekly();
    expect(first).toMatchObject(cut === "refuses" ? { failed: 1, unsure: 0 } : { failed: 0, unsure: 1 });
    expect(await hostBalance(world.store, owner.id)).toBe(cut === "refuses" ? EARNED : 0);
    world.chain.reading = "works";
    world.chain.sending = "works";
    expect(await world.usdcWeekly()).toMatchObject({ paid: 0 });

    world.now += USDC_SETTLE_AFTER_MS + 1_000;
    const soon = await world.usdcFinish();
    if (cut === "before sending") {
      expect(soon).toEqual({ sent: 0, returned: 0, unsure: 1 });
      world.now += USDC_SETTLE_AFTER_MS;
      expect(await world.usdcFinish()).toEqual({ sent: 1, returned: 0, unsure: 0 });
    }
    if (cut === "loses the reply") expect(soon).toEqual({ sent: 1, returned: 0, unsure: 0 });
    if (cut === "is down") {
      expect(soon).toEqual({ sent: 0, returned: 0, unsure: 1 });
      world.now += USDC_LOST_AFTER_MS;
      expect(await world.usdcFinish()).toEqual({ sent: 0, returned: 1, unsure: 0 });
    }
    if (cut === "refuses") expect(soon).toEqual({ sent: 0, returned: 0, unsure: 0 });

    const onChain = world.chain.sent.filter((tx) => tx.to === owner.wallet).reduce((sum, tx) => sum + tx.amount, 0);
    const kept = await hostBalance(world.store, owner.id);
    expect([onChain, kept]).toEqual(cut === "before sending" || cut === "loses the reply" ? [net, 0] : [0, EARNED]);
    expect(world.subjects()).toEqual([onChain > 0 ? "NeuronPool: Payout Sent" : "NeuronPool: Payout Returned"]);
    world.now += 2 * HOUR_MS;
    expect(await world.usdcFinish()).toEqual({ sent: 0, returned: 0, unsure: 0 });
    expect(world.chain.sent.filter((tx) => tx.to === owner.wallet).reduce((sum, tx) => sum + tx.amount, 0)).toBe(onChain);
  });

  scenario("asks for a look when a USDC payout is still unconfirmed a day later, and never mails a deleted account", async (world) => {
    const stuck = await world.wallet("stuck");
    const leaving = await world.wallet("leaving");
    expect((await world.post("/v1/account/delete", leaving.cookie, { forfeit: "1" })).status).toBeLessThan(400);
    world.chain.mining = "never";
    expect(await world.usdcWeekly()).toMatchObject({ paid: 2 });
    world.now += USDC_SETTLE_AFTER_MS + 1_000;
    expect(await world.usdcFinish()).toEqual({ sent: 0, returned: 0, unsure: 2 });
    world.now += USDC_LOOK_AFTER_MS;
    await expect(world.usdcFinish()).rejects.toThrow("USDC payouts need a look on the chain");
    expect(await hostBalance(world.store, stuck.id)).toBe(0);
    world.chain.mining = "works";
    expect(await world.usdcFinish()).toEqual({ sent: 2, returned: 0, unsure: 0 });
    expect(world.subjects()).toEqual(["NeuronPool: Payout Sent"]);
    expect(world.mail.map((one) => (JSON.parse(one.body) as { to: string[] | string }).to).flat()).toEqual([stuck.email]);
  });

  scenario("moves a price one step a day even when the update is cut off and run again", async (world) => {
    const models = (await world.store.listEnabledModels()).filter((model) => model.input_microusd_per_token > 0);
    const before = new Map(models.map((model) => [model.id, model]));
    const listings = models.map((model) => ({ openrouterId: `test/${model.id}`, slug: model.id, promptMicrousd: model.input_microusd_per_token * 40, completionMicrousd: model.output_microusd_per_token * 40 }));
    const stopAt = 1 + Math.floor(world.random() * models.length * 2);
    let writes = 0;
    const cut = new Proxy(world.store, {
      get(target, name) {
        const real = Reflect.get(target, name, target) as unknown;
        if (typeof real !== "function") return real;
        return (...args: unknown[]) => {
          if ((name === "insertPricingChange" || name === "putPricingPolicy") && ++writes >= stopAt) return Promise.reject(new Error("cut off"));
          return (real as (...given: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    await runPricingPolicyTick({ store: cut, now: world.now, listings }).catch(() => undefined);
    for (let minute = 1; minute <= 3; minute++) await runPricingPolicyTick({ store: world.store, now: world.now + minute * 60_000, listings });
    const step = (price: number) => Math.ceil(price * 1.1) + 1;
    for (const model of await world.store.listEnabledModels()) {
      const was = before.get(model.id);
      if (!was) continue;
      expect(model.input_microusd_per_token, model.id).toBeLessThanOrEqual(step(was.input_microusd_per_token));
      expect(model.output_microusd_per_token, model.id).toBeLessThanOrEqual(step(was.output_microusd_per_token));
    }
    world.now += PRICING_INTERVAL_MS + 60_000;
    expect((await runPricingPolicyTick({ store: world.store, now: world.now, listings })).length).toBeGreaterThan(0);
  });

  scenario("prices from what each provider charges, and never counts a discount listing as a provider", async (world) => {
    const policy = await world.store.getPricingPolicy();
    const models = (await world.store.listEnabledModels()).filter((model) => model.input_microusd_per_token > 0 && !model.id.includes("/")).slice(0, 8);
    expect(models.length).toBeGreaterThan(1);
    const perToken = (micro: number) => (micro / 1e12).toFixed(12);
    const middle = (values: number[]) => {
      const sorted = [...values].sort((a, b) => a - b);
      return sorted.length % 2 === 1 ? sorted[(sorted.length - 1) / 2]! : Math.round((sorted[sorted.length / 2 - 1]! + sorted[sorted.length / 2]!) / 2);
    };
    const market = new Map<string, { list: [number, number]; offers: { tier: string | null; price: [number, number] }[]; lookup: "works" | "is down" | "throws" | "is empty" }>();
    for (const model of models) {
      const around = () => Math.round(model.input_microusd_per_token * (1 + world.random() * 40));
      market.set(model.id, {
        list: [around(), around()],
        offers: Array.from({ length: 1 + Math.floor(world.random() * 7) }, () => ({ tier: world.random() < 0.3 ? "flex" : null, price: [around(), around()] as [number, number] })),
        lookup: (["works", "works", "works", "is down", "throws", "is empty"] as const)[Math.floor(world.random() * 6)]!,
      });
    }
    const asked: string[] = [];
    const fake = (async (input: RequestInfo | URL) => {
      const url = String(input);
      asked.push(url);
      if (url.endsWith("/api/v1/models")) {
        return Response.json({
          data: models.flatMap((model) => {
            const { list } = market.get(model.id)!;
            return [
              { id: `maker/${model.id}`, pricing: { prompt: perToken(list[0]), completion: perToken(list[1]) } },
              { id: `maker/${model.id}:batch`, pricing: { prompt: perToken(Math.round(list[0] / 2)), completion: perToken(Math.round(list[1] / 2)) } },
              { id: `maker/${model.id}:free`, pricing: { prompt: "0", completion: "0" } },
            ];
          }),
        });
      }
      const id = models.find((model) => url.endsWith(`/maker/${encodeURIComponent(model.id)}/endpoints`))?.id;
      const seen = id ? market.get(id)! : null;
      if (!seen || seen.lookup === "is down") return new Response("down", { status: 503 });
      if (seen.lookup === "throws") throw new Error("cut off");
      if (seen.lookup === "is empty") return Response.json({ data: { endpoints: [] } });
      return Response.json({ data: { endpoints: seen.offers.map((offer) => ({ provider_name: "one", service_tier: offer.tier, pricing: { prompt: perToken(offer.price[0]), completion: perToken(offer.price[1]) } })) } });
    }) as typeof fetch;

    const changes = await runPricingPolicyTick({ store: world.store, now: world.now, fetch: fake, env: {} });
    expect(asked.filter((url) => new URL(url).pathname.includes(":") || url.includes("%3A"))).toEqual([]);
    for (const model of models) {
      const seen = market.get(model.id)!;
      const standard = seen.offers.filter((offer) => offer.tier === null);
      const counted = seen.lookup === "works" && standard.length > 0 ? standard.map((offer) => offer.price) : [seen.list];
      const median = { promptMicrousd: middle(counted.map((price) => price[0])), completionMicrousd: middle(counted.map((price) => price[1])) };
      const next = applyPricingGuards({ promptMicrousd: model.input_microusd_per_token, completionMicrousd: model.output_microusd_per_token }, median, policy, electricityFloor(model));
      const now = (await world.store.listEnabledModels()).find((one) => one.id === model.id)!;
      const told = `${model.id}: lookup ${seen.lookup}, ${standard.length} of ${seen.offers.length} standard`;
      expect([now.input_microusd_per_token, now.output_microusd_per_token], told).toEqual([next.promptMicrousd, next.completionMicrousd]);
      const change = changes.find((one) => one.modelId === model.id);
      if (change) expect([change.medianPromptMicrousd, change.medianCompletionMicrousd], told).toEqual([median.promptMicrousd, median.completionMicrousd]);
    }
  });

  scenario(
    "offers credits only when payments can be confirmed",
    async (world) => {
      const buyer = await world.person("buyer");
      const unconfirmed = { ...world.env, STRIPE_WEBHOOK_SECRET: undefined } as Bindings;
      expect(await world.page("/dashboard/usage", buyer.cookie, unconfirmed)).not.toContain('action="/checkout"');
      expect((await world.post("/checkout", buyer.cookie, { pack_id: "pack_10" }, unconfirmed)).headers.get("location")).toBe("/dashboard/usage?flash=stripe_unconfigured");
      expect(await world.page("/dashboard/usage", buyer.cookie)).toContain('action="/checkout"');
      expect((await world.post("/checkout", buyer.cookie, { pack_id: "pack_10" })).headers.get("location")).toContain("https://checkout.stripe.test/");

      world.stripe.checkout = "garbled";
      expect((await world.post("/checkout", buyer.cookie, { pack_id: "pack_10" })).headers.get("location")).toBe("/dashboard/usage?flash=checkout_failed");
      const api = await world.app.request(
        "/v1/checkout",
        { method: "POST", headers: { Cookie: `neuronpool_session=${buyer.cookie}`, "Content-Type": "application/json" }, body: JSON.stringify({ pack_id: "pack_10" }) },
        world.env,
      );
      expect(api.status).toBe(502);
      expect(await api.json()).toMatchObject({ error: "stripe_checkout_failed" });
    },
    SEEDS.slice(0, 1),
  );
});
