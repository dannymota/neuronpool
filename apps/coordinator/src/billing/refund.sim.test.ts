import { readFileSync } from "node:fs";
import { BUYER_REFUND_REASON, CREDIT_PACKS, EARNINGS_HOLDBACK_MS, splitPayout } from "@neuronpool/shared";
import { describe, expect, it } from "vitest";
import { applyOutcome, SITE_JUDGE } from "../jobs/outcome";
import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { NeuronpoolStore } from "../storage/store";
import { startSqlite } from "../test-d1";
import { finalizeAccountDeletion } from "../accounts/account-deletion";
import { makeApp, seeded, signup } from "../test-helpers";
import type { Host, Job } from "../types";
import { forfeitHeldEarnings, recountAnswer, refundKey, releaseMaturedEarnings, returnUnreadableAnswer } from "./holdback";
import { runMonthlyInvoices } from "./invoicing";
import { applyReferralCode, creditReferralOnDeposit, getOrCreateReferralCode } from "./referral";
import type { StripeHttp } from "./stripe";
import { buyerBalance, creditAccount, hostBalance, hostHeldBalance, reserveJob, settleJob } from "./metering";

const START = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;
const SEEDS = Array.from({ length: Number(process.env.SIM_SEEDS ?? 40) }, (_, at) => 2_601 + at);

type World = { store: NeuronpoolStore; buyers: string[]; owners: string[]; hosts: Host[] };

async function build(store: NeuronpoolStore, buyers: number, owners: number, computers: number): Promise<World> {
  const made = async (name: string) => (await store.createAccount(`${name}@example.com`, "hash", START)).id;
  const world: World = { store, buyers: [], owners: [], hosts: [] };
  for (let at = 0; at < buyers; at += 1) world.buyers.push(await made(`buyer-${at}`));
  for (let at = 0; at < owners; at += 1) world.owners.push(await made(`owner-${at}`));
  for (let at = 0; at < computers; at += 1) {
    const host: Host = { id: `computer-${at}`, account_id: world.owners[at % owners]!, os: "linux", hostname: `box-${at}`, runner: "llamacpp", models_json: "[]", last_heartbeat_at: START, created_at: START - 90 * 24 * HOUR, updated_at: START, reputation: 60, probation: 0, quarantined: 0, canary_passes: 20, success_count: 0 };
    await store.upsertHost(host);
    world.hosts.push(host);
  }
  for (const buyer of world.buyers) await creditAccount(store, buyer, 50_000_000, "credit_pack", `pack:${buyer}`, START);
  return world;
}

function job(id: string, buyer: string, host: string, at: number, prompt: number, completion: number, paid: boolean): Job {
  return { id, buyer_account_id: buyer, host_id: host, status: "completed", model: "llamacpp", stream: 0, request_json: "{}", result_json: "{}", error: null, prompt_tokens: prompt, completion_tokens: completion, gross_microusd: null, lease_expires_at: null, created_at: at, updated_at: at, completed_at: at, pool_id: null, billable: paid ? 1 : 0, assigned_host_id: null };
}

async function money(world: World) {
  const { store } = world;
  return {
    buyers: await Promise.all(world.buyers.map((id) => buyerBalance(store, id))),
    held: await Promise.all(world.owners.map((id) => hostHeldBalance(store, id))),
    cashable: await Promise.all(world.owners.map((id) => hostBalance(store, id))),
  };
}

const total = (all: { buyers: number[]; held: number[]; cashable: number[] }) => [...all.buyers, ...all.held, ...all.cashable].reduce((sum, value) => sum + value, 0);

describe("one person with many accounts, simulated", () => {
  it.each(SEEDS)("never takes out more than they put in, whatever they refer, ask and answer (seed %i)", async (seed) => {
    const random = seeded(seed);
    const pick = <T,>(from: readonly T[]) => from[Math.floor(random() * from.length)]!;
    const store = new MemoryNeuronpoolStore();
    const size = 2 + Math.floor(random() * 5);
    const world = await build(store, 0, size, size);
    const people = world.owners;
    let paidIn = 0;
    for (const [at, person] of people.entries()) {
      if (at > 0) await applyReferralCode(store, person, (await getOrCreateReferralCode(store, pick(people.slice(0, at)), START)).code, START);
      const { microusd } = pick(CREDIT_PACKS);
      paidIn += microusd;
      await creditAccount(store, person, microusd, "credit_pack", `in:${person}`, START);
      await creditReferralOnDeposit(store, person, microusd, START);
    }
    for (const host of world.hosts) if (random() < 0.5) await store.notePoolWork(host.id, Math.floor(START / 86_400_000));
    let asked = 0;
    for (const person of people) {
      for (let left = await buyerBalance(store, person); left > 0 && asked < 400; left = await buyerBalance(store, person)) {
        const host = pick(world.hosts);
        const row = job(`ring-${asked++}`, person, host.id, START, 10, 4_000_000, true);
        await reserveJob(store, person, row.id, Math.min(left, 6_000_000), START);
        await store.createJob(row);
        const before = await buyerBalance(store, person);
        await settleJob(store, row, START);
        if (host.account_id === person) {
          expect((await store.getJob(row.id))!.gross_microusd).toBe(0);
          expect(await buyerBalance(store, person)).toBeGreaterThan(before);
        }
      }
    }
    const { held, cashable } = await money({ ...world, buyers: people });
    const fee = Number(/"PAYOUT_FEE_BPS": "(\d+)"/.exec(readFileSync("wrangler.jsonc", "utf8"))![1]);
    const out = [...held, ...cashable].reduce((sum, amount) => sum + splitPayout(amount, fee).owner, 0);
    expect(out, `seed ${seed}: ${size} accounts`).toBeLessThan(paidIn);
  });
});

describe("a company that pays by invoice, simulated", () => {
  it.each(SEEDS.slice(0, 20))("counts each month's use once, across refunds, recounts and a month that turns (seed %i)", async (seed) => {
    const random = seeded(seed);
    const { d1, close } = await startSqlite();
    try {
      const turn = Date.UTC(2027, 0, 1);
      const [from, to] = [turn, Date.UTC(2027, 1, 1)];
      const plan = Array.from({ length: 20 }, () => ({ asked: turn + Math.floor((random() - 0.4) * 60 * 60_000), took: Math.floor(random() * 25 * 60_000), words: 50 + Math.floor(random() * 2_000), recount: random() < 0.3, forfeit: random() < 0.2 }));
      for (const store of [new D1Store(d1), new MemoryNeuronpoolStore()] as NeuronpoolStore[]) {
        const world = await build(store, 1, 1, 1);
        const buyer = (await store.createAccount("company@example.com", "hash", START)).id;
        await store.updateAccount(buyer, { billing_mode: "invoice", monthly_cap_microusd: 0 }, START);
        let used = 0;
        for (const [at, one] of plan.entries()) {
          const row = { ...job(`month-${seed}-${at}`, buyer, world.hosts[0]!.id, one.asked, 10, one.words, true), completed_at: one.asked + one.took };
          expect(await reserveJob(store, buyer, row.id, 5_000, one.asked)).toBe(true);
          await store.createJob(row);
          await settleJob(store, row, one.asked + one.took);
          if (one.recount) await recountAnswer(store, row.id, { prompt: 10, completion: 20 }, one.asked + one.took);
          else if (one.forfeit) await returnUnreadableAnswer(store, row.id, one.asked + one.took);
          const cost = one.forfeit && !one.recount ? 0 : (await store.getJob(row.id))!.gross_microusd!;
          if (one.asked + one.took >= turn) used += cost;
        }
        expect(await store.monthInvoiceUsage(buyer, from, to)).toBe(used);
        expect(await store.monthInferenceDebits(buyer, from, to)).toBe(used);
        await store.updateAccount(buyer, { monthly_cap_microusd: used + 5_000 }, turn);
        expect(await reserveJob(store, buyer, `over-${seed}`, 5_001, turn + 2 * HOUR)).toBe(false);
        expect(await reserveJob(store, buyer, `last-${seed}`, 5_000, turn + 2 * HOUR)).toBe(true);
      }
    } finally {
      close();
    }
  });

  it("shows everything paid out however many questions came after", async () => {
    const now = Date.UTC(2027, 0, 10);
    const { app, env, store } = makeApp({ now: () => now });
    const { cookie, body } = await signup(app, env, "paid@example.com");
    const id = body.account.id;
    await creditAccount(store, id, 90_000_000, "host_earn", "earned", now - 9 * HOUR);
    await creditAccount(store, id, -37_000_000, "cashout", "cashout:one", now - 8 * HOUR);
    await store.insertLedger({ id: "sent-one", account_id: id, amount_microusd: 0, reason: "cashout_sent", job_id: null, idempotency_key: "cashout:one:sent", created_at: now - 7 * HOUR });
    await creditAccount(store, id, 4_321_000, "host_earn_held", "held", now - 6 * HOUR);
    const page = async () => (await app.request("/dashboard/earnings", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env)).text();
    const before = await page();
    expect(before).toContain("$37.00");
    for (let at = 0; at < 260; at += 1) await creditAccount(store, id, -1, "inference", `asked-${at}`, now - HOUR + at);
    const after = await page();
    for (const amount of ["$37.00", "$4.32"]) expect(after.split(amount).length, amount).toBe(before.split(amount).length);
  });

  it("gets its last invoice at its own address after closing its account", async () => {
    for (const customer of [null, "cus_before"]) {
      const sent: string[] = [];
      const stripeHttp: StripeHttp = async (path, init) => {
        sent.push(`${path} ${decodeURIComponent(String(init.body ?? ""))}`);
        const id = path.endsWith("/customers") ? "cus_new" : path.includes("invoiceitems") ? "ii_1" : "in_1";
        return Response.json({ id, status: "open", hosted_invoice_url: "https://example.com/in_1" });
      };
      let now = Date.UTC(2027, 0, 10);
      const { app, env, store } = makeApp({ stripeHttp, now: () => now });
      const { cookie, body } = await signup(app, env, "company@example.com");
      const id = body.account.id;
      await store.updateAccount(id, { billing_mode: "invoice", monthly_cap_microusd: 0, stripe_customer_id: customer }, now);
      await creditAccount(store, id, -48_000_000, "inference", "spent", now);
      expect((await app.request("/v1/account/delete", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: "{}" }, env)).status).toBe(200);
      const kept = customer ?? "cus_new";
      expect((await store.getAccountById(id))?.stripe_customer_id).toBe(kept);
      now = Date.UTC(2027, 1, 20);
      expect(await finalizeAccountDeletion(store, id, now)).toBe(true);
      expect((await store.getAccountById(id))?.stripe_customer_id).toBe(kept);
      expect((await runMonthlyInvoices({ store, now, stripeHttp })).issued).toBe(1);
      expect(sent.join("\n")).toContain(kept);
      expect(sent.join("\n")).not.toContain("invalid.invalid");
      expect((await store.getAccountById(id))?.stripe_customer_id).toBeNull();
    }
  });
});

describe("a computer whose answers were confirmed bad", () => {
  it.each(SEEDS)("gives its held earnings back to the people who paid (seed %i)", async (seed) => {
    const random = seeded(seed);
    const { d1, close } = await startSqlite();
    try {
      const sizes = [2 + Math.floor(random() * 4), 2 + Math.floor(random() * 2), 3 + Math.floor(random() * 3)] as const;
      const worlds = [await build(new D1Store(d1), ...sizes), await build(new MemoryNeuronpoolStore(), ...sizes)];
      const [real] = worlds;
      const count = 30 + Math.floor(random() * 90);
      const bad = Math.floor(random() * sizes[2]);
      const paidBy: number[] = [];
      const answeredBy: number[] = [];
      const charged: number[] = [];
      const when: number[] = [];
      for (let at = 0; at < count; at += 1) {
        const buyer = Math.floor(random() * sizes[0]);
        const host = Math.floor(random() * sizes[2]);
        const time = START + Math.floor(random() * 7 * 24 * HOUR);
        const tokens = [1 + Math.floor(random() * 4_000), 1 + Math.floor(random() * 2_000)] as const;
        const paid = random() < 0.85;
        const gross: number[] = [];
        for (const world of worlds) {
          const row = job(`job-${seed}-${at}`, world.buyers[buyer]!, world.hosts[host]!.id, time, tokens[0], tokens[1], paid);
          await world.store.createJob(row);
          gross.push((await settleJob(world.store, row, time)).gross);
        }
        expect(gross[1], `seed ${seed} job ${at}`).toBe(gross[0]);
        paidBy.push(buyer);
        answeredBy.push(host);
        charged.push(gross[0]!);
        when.push(time);
      }
      const now = START + (7 + Math.floor(random() * 4)) * 24 * HOUR;
      for (const world of worlds) await releaseMaturedEarnings({ store: world.store, now });
      const stillHeld = (at: number) => when[at]! > now - EARNINGS_HOLDBACK_MS;
      const before = await Promise.all(worlds.map(money));
      expect(before[1], `seed ${seed}`).toEqual(before[0]);

      for (const world of worlds) await applyOutcome(world.store, world.hosts[bad]!.id, "mismatch", "checker-a", new Set(["checker-b", SITE_JUDGE]), now + 1);
      const after = await Promise.all(worlds.map(money));
      expect(after[1], `seed ${seed}`).toEqual(after[0]);
      expect(total(after[0]!), `seed ${seed}`).toBe(total(before[0]!));

      const owed = real!.buyers.map(() => 0);
      let taken = 0;
      for (let at = 0; at < count; at += 1) {
        if (answeredBy[at] !== bad || !stillHeld(at)) continue;
        owed[paidBy[at]!]! += charged[at]!;
        taken += charged[at]!;
      }
      const owner = bad % sizes[1];
      expect(after[0]!.buyers.map((value, at) => value - before[0]!.buyers[at]!), `seed ${seed}`).toEqual(owed);
      expect(after[0]!.held.map((value, at) => before[0]!.held[at]! - value), `seed ${seed}`).toEqual(real!.owners.map((_, at) => (at === owner ? taken : 0)));
      expect(after[0]!.cashable, `seed ${seed}`).toEqual(before[0]!.cashable);
      expect((await real!.store.getHost(real!.hosts[bad]!.id))!.quarantined, `seed ${seed}`).toBe(1);
      for (let at = 0; at < count; at += 1) {
        const refund = await real!.store.getLedgerByKey(refundKey(`job-${seed}-${at}`));
        const due = answeredBy[at] === bad && stillHeld(at) && charged[at]! > 0;
        expect(refund ? [refund.reason, refund.amount_microusd, refund.account_id] : null, `seed ${seed} job ${at}`).toEqual(due ? [BUYER_REFUND_REASON, charged[at], real!.buyers[paidBy[at]!]] : null);
      }

      for (const world of worlds) {
        expect((await forfeitHeldEarnings(world.store, world.hosts[bad]!, now + 2)).forfeited, `seed ${seed}`).toBe(0);
        await applyOutcome(world.store, world.hosts[bad]!.id, "mismatch", "checker-c", new Set(["checker-a"]), now + 3);
      }
      expect(await money(real!), `seed ${seed}`).toEqual(after[0]);

      const later = now + EARNINGS_HOLDBACK_MS + HOUR;
      for (const world of worlds) await releaseMaturedEarnings({ store: world.store, now: later });
      const end = await Promise.all(worlds.map(money));
      expect(end[1], `seed ${seed}`).toEqual(end[0]);
      expect(end[0]!.buyers, `seed ${seed}`).toEqual(after[0]!.buyers);
      expect(end[0]!.held.every((value) => value === 0), `seed ${seed}`).toBe(true);
      expect(total(end[0]!), `seed ${seed}`).toBe(total(before[0]!));
    } finally {
      await close();
    }
  });
});

function failing(store: NeuronpoolStore, times: number): NeuronpoolStore {
  let left = times;
  return new Proxy(store, {
    get(target, name) {
      const value = Reflect.get(target, name) as unknown;
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => (name === "settleLedger" && left-- > 0 ? Promise.reject(new Error("write_failed")) : (value as (...a: unknown[]) => unknown).apply(target, args));
    },
  });
}

describe("charges that fail at first or go back, simulated", () => {
  it.each(SEEDS)("shows what was really spent and counts each answer's pool work once (seed %i)", async (seed) => {
    const { d1, close } = await startSqlite();
    try {
      for (const store of [new D1Store(d1), new MemoryNeuronpoolStore()] as NeuronpoolStore[]) {
        const random = seeded(seed);
        const world = await build(store, 1, 3, 3);
        const buyer = world.buyers[0]!;
        await store.createPool({ id: "shared", owner_account_id: world.owners[0]!, name: "Shared", routing_mode: "pool", allow_public_spend: 0, split_mode: "host_owner", created_at: START, updated_at: START });
        await store.updatePool("shared", { split_mode: "pro_rata_tokens" }, START);
        for (const host of world.hosts) await store.addPoolHost("shared", host.id, START);
        const answered = world.hosts.map(() => 0);
        const back = new Map<string, number>();
        let kept = 0;
        for (let at = 0; at < 25; at += 1) {
          const by = Math.floor(random() * 3);
          const row = job(`net-${at}`, buyer, world.hosts[by]!.id, START, 10 + Math.floor(random() * 500), 1 + Math.floor(random() * 900), true);
          await store.createJob(row);
          const failures = Math.floor(random() * 3);
          const shaky = failing(store, failures);
          for (let round = 0; round < failures; round += 1) await expect(settleJob(shaky, row, START)).rejects.toThrow("write_failed");
          const unread = random() < 0.3;
          if (!unread || random() < 0.5) await settleJob(shaky, row, START);
          if (!unread && random() < 0.5) await settleJob(store, row, START);
          answered[by]! += 1;
          if (unread) await returnUnreadableAnswer(store, row.id, START + 1);
          const now = (await store.getJob(row.id))!;
          expect(now.gross_microusd, `seed ${seed} answer ${at}`).toBeGreaterThan(0);
          back.set(row.id, unread ? now.gross_microusd! : 0);
          kept += unread ? 0 : now.gross_microusd!;
        }
        expect(await buyerBalance(store, buyer), `seed ${seed}`).toBe(50_000_000 - kept);
        expect((await store.usageForAccount(buyer, 0)).spend_microusd, `seed ${seed}`).toBe(kept);
        expect((await store.usageByDay(buyer, 0, 0)).reduce((sum, row) => sum + row.spend_microusd, 0), `seed ${seed}`).toBe(kept);
        for (const line of await store.listJobsForAccount(buyer, 0, 100)) expect(line.refunded_microusd, `seed ${seed} ${line.id}`).toBe(back.get(line.id));
        const shares = await store.poolWorkShares(world.hosts[0]!.id, 0);
        expect(world.owners.map((id) => shares.find((share) => share.account_id === id)?.answers), `seed ${seed}`).toEqual(answered);
        const paid = await money(world);
        expect(paid.held.reduce((sum, value) => sum + value, 0), `seed ${seed}`).toBe(kept);
      }
    } finally {
      close();
    }
  });

  it.each(SEEDS.slice(0, 12))("never releases more than an account still holds (seed %i)", async (seed) => {
    const { d1, close } = await startSqlite();
    try {
      for (const store of [new D1Store(d1), new MemoryNeuronpoolStore()] as NeuronpoolStore[]) {
        const random = seeded(seed);
        const world = await build(store, 1, 3, 3);
        const kept: number[] = [];
        for (const [at, owner] of world.owners.entries()) {
          let earned = 0;
          for (let one = 0; one < 3 + Math.floor(random() * 20); one += 1) {
            const amount = 1 + Math.floor(random() * 5_000);
            earned += amount;
            await creditAccount(store, owner, amount, "host_earn_held", `held-${at}-${one}`, START + one);
          }
          const lost = at === 0 ? 0 : Math.floor(earned * random());
          if (lost > 0) await creditAccount(store, owner, -lost, "host_forfeit", `lost-${at}`, START + 100);
          kept.push(earned - lost);
        }
        for (let minute = 0; minute < 3; minute += 1) await releaseMaturedEarnings({ store, now: START + EARNINGS_HOLDBACK_MS + HOUR + minute });
        const after = await money(world);
        expect([after.cashable, after.held], `seed ${seed}`).toEqual([kept, [0, 0, 0]]);
        expect(await store.listHeldEarnings(START + 2 * EARNINGS_HOLDBACK_MS, 10)).toEqual([]);
      }
    } finally {
      close();
    }
  });

  it("takes back 1,200 earnings, and releases as many, in a few steps", async () => {
    const { d1, close } = await startSqlite();
    try {
      let asked = 0;
      const counted = new Proxy(d1, {
        get(target, name) {
          const value = Reflect.get(target, name) as unknown;
          if (typeof value !== "function") return value;
          return (...args: unknown[]) => {
            asked += name === "prepare" ? 1 : 0;
            return (value as (...a: unknown[]) => unknown).apply(target, args);
          };
        },
      });
      const store = new D1Store(counted);
      const world = await build(store, 1, 2, 2);
      for (let at = 0; at < 2_400; at += 1) {
        const row = job(`many-${at}`, world.buyers[0]!, world.hosts[at % 2]!.id, START, 100, 200, true);
        await store.createJob(row);
        await settleJob(store, row, START);
      }
      const before = await money(world);
      asked = 0;
      const { forfeited, refunded } = await forfeitHeldEarnings(store, world.hosts[0]!, START + 1);
      expect(asked).toBeLessThan(60);
      expect([forfeited, refunded]).toEqual([before.held[0], before.held[0]]);
      asked = 0;
      for (let released = 1; released > 0; ) released = await releaseMaturedEarnings({ store, now: START + EARNINGS_HOLDBACK_MS + HOUR });
      expect(asked).toBeLessThan(60);
      expect(await money(world)).toEqual({ buyers: [before.buyers[0]! + forfeited], held: [0, 0], cashable: [0, before.held[1]] });
    } finally {
      close();
    }
  }, 60_000);
});
