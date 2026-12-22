import { CASHOUT_MIN_MICROUSD, EARNINGS_HOLDBACK_MS, LEASE_MS, PLATFORM_ACCOUNT_ID } from "@neuronpool/shared";
import type { Miniflare } from "miniflare";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { createApp } from "../app";
import { hmacSha256Hex } from "../crypto";
import { MemoryJobHub } from "../jobs/job-hub";
import { enforcePoolQuota, utcDayId } from "../pools/pool-quota";
import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { NeuronpoolStore } from "../storage/store";
import { startD1 } from "../test-d1";
import { seeded, signup, testEnv } from "../test-helpers";
import type { Bindings, Job } from "../types";
import { releaseMaturedEarnings } from "./holdback";
import { abandonJob, cashOut, hostBalance, hostHeldBalance, reserveJob, SETTLE_RETRY_AFTER_MS, settleMissedJobs } from "./metering";
import { finishPayouts, PAYOUT_RETRY_AFTER_MS, PAYOUT_RETRY_UNTIL_MS } from "./payouts";
import { payableCents, type StripeHttp } from "./stripe";

const START = Date.UTC(2026, 11, 17, 9);
const MODEL = "llama-3.1-8b-instruct";
const CREDIT = 10_000_000;

const MONEY_WRITES = new Set(["insertLedger", "insertLedgerIfBalance", "updateJob", "settleLedger", "releaseFailedHold"]);

function unreliable(store: NeuronpoolStore, fails: () => boolean): NeuronpoolStore {
  return new Proxy(store, {
    get(target, name) {
      const value = Reflect.get(target, name) as unknown;
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        if (MONEY_WRITES.has(String(name)) && fails()) return Promise.reject(new Error("write_failed"));
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}

type Subscription = { id: string; customer: string; status: string; cancel_at: number | null; metadata: Record<string, string> };

class FakeStripe {
  subscriptions = new Map<string, Subscription>();
  sessions = new Map<string, { url: string; accountId: string; customer: string }>();
  configurations: { id: string; metadata: Record<string, string> }[] = [];
  transfers = new Map<string, number>();
  bank: "works" | "loses replies" | "down" | "refuses" = "works";
  private count = 0;

  http: StripeHttp = async (path, init) => {
    const body = new URLSearchParams(init.body instanceof URLSearchParams ? init.body : undefined);
    const reply = (value: unknown, status = 200) => Response.json(value, { status });
    if (path === "/v1/transfers") {
      if (this.bank === "down") throw new Error("connection reset");
      const key = new Headers(init.headers).get("Idempotency-Key")!;
      const cents = Number(body.get("amount"));
      if (this.bank === "refuses" && !this.transfers.has(key)) return reply({ error: { type: "invalid_request_error", message: "account closed" } }, 400);
      if ((this.transfers.get(key) ?? cents) !== cents) return reply({ error: { type: "idempotency_error", message: "reused" } }, 400);
      this.transfers.set(key, cents);
      if (this.bank === "loses replies") throw new Error("connection reset");
      return reply({ id: `tr_${key}` });
    }
    if (path === "/v1/customers") return reply({ id: this.id("cus") });
    if (path === "/v1/checkout/sessions") {
      const key = new Headers(init.headers).get("Idempotency-Key") ?? this.id("key");
      const session = this.sessions.get(key) ?? { url: `https://checkout.stripe.test/${this.id("cs")}`, accountId: body.get("metadata[account_id]")!, customer: body.get("customer")! };
      this.sessions.set(key, session);
      return reply(session);
    }
    if (path.startsWith("/v1/billing_portal/configurations")) {
      if (init.method === "GET") return reply({ data: this.configurations });
      const configuration = { id: this.id("bpc"), metadata: { app: body.get("metadata[app]")! } };
      this.configurations.push(configuration);
      return reply(configuration);
    }
    if (path === "/v1/billing_portal/sessions") return reply({ url: `https://billing.stripe.test/${body.get("customer")}` });
    const subscription = this.subscriptions.get(path.replace("/v1/subscriptions/", ""));
    if (!subscription) return reply({ error: { message: "missing" } }, 404);
    if (init.method === "DELETE") subscription.status = "canceled";
    return reply(subscription);
  };

  subscribe(accountId: string, customer: string): Subscription {
    const subscription: Subscription = { id: this.id("sub"), customer, status: "active", cancel_at: null, metadata: { account_id: accountId, plan: "plus" } };
    this.subscriptions.set(subscription.id, subscription);
    return subscription;
  }

  private id(prefix: string): string {
    this.count += 1;
    return `${prefix}_${this.count}`;
  }
}

class World {
  now = START;
  stripe = new FakeStripe();
  env: Bindings = testEnv({ STRIPE_SECRET_KEY: "sk_test_x", STRIPE_WEBHOOK_SECRET: "whsec_test", PAYOUT_FEE_BPS: "1500" });
  failing = false;
  app: ReturnType<typeof createApp>;
  private events = 0;

  constructor(
    readonly store: NeuronpoolStore,
    readonly random: () => number,
    readonly name: string,
  ) {
    this.app = createApp({
      store: unreliable(store, () => this.failing && this.random() < 0.3),
      jobs: new MemoryJobHub(),
      stripeHttp: this.stripe.http,
      now: () => this.now,
    });
  }

  async person(name: string) {
    const { cookie, body } = await signup(this.app, this.env, `${name}@example.com`);
    return { id: body.account.id, cookie };
  }

  async post(path: string, cookie: string, form: Record<string, string> = {}) {
    return this.app.request(
      path,
      { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(form).toString() },
      this.env,
    );
  }

  async stripeEvent(type: string, object: Record<string, unknown>): Promise<{ applied: boolean; reason: string }> {
    this.events += 1;
    const payload = JSON.stringify({ id: `evt_${this.name}_${this.events}`, type, livemode: false, data: { object } });
    const at = Math.floor(this.now / 1000);
    const signature = `t=${at},v1=${await hmacSha256Hex("whsec_test", `${at}.${payload}`)}`;
    const res = await this.app.request("/v1/stripe/webhook", { method: "POST", headers: { "Stripe-Signature": signature }, body: payload }, this.env);
    expect(res.status).toBe(200);
    return res.json();
  }

  async computer(cookie: string): Promise<{ id: string; token: string }> {
    const json = { "Content-Type": "application/json" };
    const made = await this.app.request("/v1/host-tokens", { method: "POST", headers: { ...json, Cookie: `neuronpool_session=${cookie}` }, body: "{}" }, this.env);
    const { token } = (await made.json()) as { token: string };
    const auth = { ...json, Authorization: `Bearer ${token}` };
    const registered = await this.app.request("/v1/host/register", { method: "POST", headers: auth, body: JSON.stringify({ sell_idle: true, os: "linux", hostname: "desk", models: [MODEL] }) }, this.env);
    const { host } = (await registered.json()) as { host: { id: string } };
    return { id: host.id, token };
  }

  async host(computer: { token: string }, path: string, body: unknown): Promise<number> {
    const res = await this.app.request(
      path,
      { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${computer.token}` }, body: JSON.stringify(body) },
      this.env,
    );
    return res.status;
  }

  jobRow(index: number, buyer: string, hostId: string): Job {
    const id = `job_${this.name}_${index}`;
    return {
      id, buyer_account_id: buyer, host_id: hostId, status: "running", model: MODEL, stream: 0, request_json: "{}", result_json: null, error: null,
      prompt_tokens: null, completion_tokens: null, gross_microusd: null, lease_expires_at: this.now + LEASE_MS, created_at: this.now, updated_at: this.now, completed_at: null,
    } as unknown as Job;
  }

  async paidJob(index: number, buyer: string, hostId: string): Promise<Job> {
    const job = await this.store.createJob(this.jobRow(index, buyer, hostId));
    expect(await reserveJob(this.store, buyer, job.id, 5_000, this.now)).toBe(true);
    return job;
  }
}

let mf: Miniflare;
let d1: D1Database;

beforeAll(async () => {
  ({ mf, d1 } = await startD1());
}, 60_000);

afterAll(async () => {
  await mf.dispose();
});

const BACKENDS: [string, () => NeuronpoolStore, number][] = [
  ["memory", () => new MemoryNeuronpoolStore(), 60],
  ["d1", () => new D1Store(d1), 15],
];

describe.each(BACKENDS)("money simulation on %s", (backend, open, jobs) => {
  const named = (name: string, seed: number) => `${name}-${backend}-${seed}`;

  it.each([1, 2, 3])("every paid answer is charged once and paid once, whatever fails (seed %i)", async (seed) => {
    const world = new World(open(), seeded(seed), named("world", seed));
    const buyer = await world.person(named("buyer", seed));
    const owner = await world.person(named("owner", seed));
    const computer = await world.computer(owner.cookie);
    await world.stripeEvent("checkout.session.completed", { payment_status: "paid", metadata: { account_id: buyer.id, microusd: String(CREDIT) } });
    const platformBefore = await world.store.getBalance(PLATFORM_ACCOUNT_ID);

    const refunded: string[] = [];
    for (let index = 0; index < jobs; index += 1) {
      world.now += 1_000;
      const job = await world.paidJob(index, buyer.id, computer.id);
      const usage = { prompt_tokens: 100 + Math.floor(world.random() * 400), completion_tokens: 50 + Math.floor(world.random() * 900) };
      const complete = () => world.host(computer, `/v1/host/jobs/${job.id}/complete`, { result: { choices: [{ message: { content: "ok" } }] }, usage });
      if (world.random() < 0.2) {
        await abandonJob(world.store, job.id, "timeout", world.now);
        refunded.push(job.id);
        expect(await complete()).toBe(409);
        continue;
      }
      world.failing = true;
      const tries = [await complete(), await complete()];
      world.failing = false;
      if (!tries.includes(200) && (await world.store.getJob(job.id))?.status !== "completed") expect(await complete()).toBe(200);
    }

    world.now += SETTLE_RETRY_AFTER_MS + 1;
    await settleMissedJobs(world.store, world.now);
    expect(await settleMissedJobs(world.store, world.now)).toBe(0);

    const spent = CREDIT - (await world.store.getBalance(buyer.id, ["credit_pack", "reserve", "release", "inference"]));
    const earned = await hostHeldBalance(world.store, owner.id);
    const fees = (await world.store.getBalance(PLATFORM_ACCOUNT_ID)) - platformBefore;
    expect(spent).toBeGreaterThan(0);
    expect(fees).toBe(0);
    expect(earned).toBe(spent);
    for (const id of refunded) {
      expect((await world.store.getJob(id))?.status).toBe("failed");
      expect(await world.store.getLedgerByKey(`job:${id}:buyer`)).toBeNull();
    }

    world.now += EARNINGS_HOLDBACK_MS + 1;
    for (let tick = 0; tick < 12; tick += 1) await releaseMaturedEarnings({ store: world.store, now: world.now, limit: 5 });
    expect(await hostBalance(world.store, owner.id)).toBe(earned);
    expect(await hostHeldBalance(world.store, owner.id)).toBe(0);
  }, 60_000);

  it("pays each cash-out once, whatever the bank does", async () => {
    const world = new World(open(), seeded(7), named("world", 7));
    const owner = await world.person(named("cashing", 7));
    await world.store.updateAccount(owner.id, { stripe_connect_id: "acct_bank", connect_payouts_ready: 1 }, world.now);
    const banked = () => [...world.stripe.transfers.values()].reduce((sum, cents) => sum + cents * 10_000, 0);
    const kept = () => world.store.getBalance(PLATFORM_ACCOUNT_ID);
    const sent = async () => banked() + (await kept());
    const finish = () => finishPayouts({ store: world.store, now: world.now, stripeHttp: world.stripe.http, feeBps: 1_500 });
    if (backend === "memory") vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void) => queueMicrotask(run)) as unknown as typeof setTimeout);
    let earned = 0;
    const moods = backend === "memory" ? 60 : 5;
    for (let index = 0; index < moods; index += 1) {
      world.now += 60_000;
      const amount = 10_000_000 + Math.floor(world.random() * 9_000_000);
      await world.store.insertLedger({ id: named(`earn-${index}`, 7), account_id: owner.id, amount_microusd: amount, reason: "host_earn", job_id: null, idempotency_key: named(`earn-${index}`, 7), created_at: world.now });
      earned += amount;
      world.stripe.bank = (["works", "loses replies", "down", "refuses"] as const)[(index + Math.floor(world.random() * 4)) % 4]!;
      if (world.random() < 0.2) {
        const { microusd } = payableCents(await hostBalance(world.store, owner.id));
        await cashOut(world.store, owner.id, microusd, CASHOUT_MIN_MICROUSD, world.now, named(`crash-${index}`, 7));
      } else {
        expect((await world.post("/cashout", owner.cookie)).status).toBe(302);
      }
      if (world.random() < 0.3) {
        world.now += PAYOUT_RETRY_AFTER_MS + 1;
        await finish();
      }
      expect((await sent()) + (await hostBalance(world.store, owner.id))).toBeLessThanOrEqual(earned);
    }
    world.stripe.bank = "works";
    world.now += PAYOUT_RETRY_AFTER_MS + 1;
    for (let tick = 0; tick < 4; tick += 1) await finish();
    vi.restoreAllMocks();
    expect(await world.store.listOpenCashouts(world.now, 100)).toEqual([]);
    expect(world.stripe.transfers.size).toBeGreaterThan(0);
    expect((await sent()) + (await hostBalance(world.store, owner.id))).toBe(earned);
    expect(await kept()).toBeGreaterThanOrEqual((await sent()) * 0.15);
    expect(await kept()).toBeLessThan((await sent()) * 0.15 + world.stripe.transfers.size * 10_000);

    await world.store.insertLedger({ id: named("old", 7), account_id: owner.id, amount_microusd: -1, reason: "cashout", job_id: null, idempotency_key: named("old", 7), created_at: world.now });
    world.now += PAYOUT_RETRY_UNTIL_MS + 1;
    await expect(finish()).rejects.toThrow("need a look in Stripe");
  }, 60_000);

  it("counts what a pool question really used toward the daily limit", async () => {
    const world = new World(open(), seeded(6), named("world", 6));
    const owner = await world.person(named("pool-owner", 6));
    const computer = await world.computer(owner.cookie);
    const pool = await world.store.createPool({
      id: named("pool", 6), owner_account_id: owner.id, name: "Friends", routing_mode: "pool", allow_public_spend: 0, split_mode: "host_owner", created_at: world.now, updated_at: world.now,
    });
    let used = 0;
    for (let index = 0; index < 8; index += 1) {
      const prompt = 1 + Math.floor(world.random() * 60);
      const answer = Math.floor(world.random() * 900);
      const quota = await enforcePoolQuota({ env: world.env, store: world.store, pool, accountId: owner.id, tokens: prompt, now: world.now });
      expect(quota.ok).toBe(true);
      const job = await world.store.createJob({ ...world.jobRow(index, owner.id, computer.id), pool_id: pool.id, billable: 0 });
      expect(await world.host(computer, `/v1/host/jobs/${job.id}/complete`, { content: "tide ".repeat(answer), usage: { prompt_tokens: prompt, completion_tokens: answer } })).toBe(200);
      used += prompt + answer;
    }
    expect(await world.store.getPoolDailyTokens(pool.id, utcDayId(world.now))).toBe(used);
    expect(await world.store.getPoolMemberDailyTokens(pool.id, owner.id, utcDayId(world.now))).toBe(used);
  });

  it("credits a slow payment when it clears and never for a plan", async () => {
    const world = new World(open(), seeded(4), named("world", 4));
    const buyer = await world.person(named("slow", 4));
    const object = { metadata: { account_id: buyer.id, microusd: String(CREDIT) } };
    expect(await world.stripeEvent("checkout.session.completed", { ...object, payment_status: "unpaid" })).toMatchObject({ applied: false });
    expect(await world.store.getBalance(buyer.id)).toBe(0);
    expect(await world.stripeEvent("checkout.session.async_payment_succeeded", { ...object, payment_status: "paid" })).toMatchObject({ applied: true });
    expect(await world.stripeEvent("invoice.payment_succeeded", { id: named("in", 4), amount_paid: 1_000, billing_reason: "subscription_cycle", metadata: { account_id: buyer.id } })).toMatchObject({ applied: false });
    expect(await world.store.getBalance(buyer.id)).toBe(CREDIT);
  });
});
