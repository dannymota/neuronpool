import { CASHOUT_MIN_MICROUSD, EARNINGS_HOLDBACK_MS, HOST_EARN_HELD_REASON } from "@neuronpool/shared";
import { describe, expect, it, vi } from "vitest";
import {
  payoutIdempotencyKey,
  payoutWeekId,
  runWeeklyAutoPayouts,
} from "./auto-payout";
import { hostBalance, hostHeldBalance } from "./metering";
import { payoutReturnedKey } from "./payouts";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { StripeHttp } from "./stripe";
import { testEnv } from "../test-helpers";
import type { Account, Bindings } from "../types";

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

const T0 = Date.UTC(2026, 7, 31, 12, 0, 0);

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
  pinned.setUTCDate(pinned.getUTCDate() + ((8 - pinned.getUTCDay()) % 7));
  pinned.setUTCMinutes(CRON_GATES.payouts.at, 0, 0);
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

function recordingStripe(opts: { failOnce?: boolean } = {}): {
  http: StripeHttp;
  transfers: Array<{ key: string; amount: string; dest: string }>;
} {
  const transfers: Array<{ key: string; amount: string; dest: string }> = [];
  let failed = false;
  const http: StripeHttp = async (path, init) => {
    if (path !== "/v1/transfers") {
      return new Response(JSON.stringify({ error: { message: path } }), { status: 404 });
    }
    const body = String(init.body ?? "");
    const params = new URLSearchParams(body);
    const headers = (init.headers ?? {}) as Record<string, string>;
    transfers.push({
      key: headers["Idempotency-Key"] ?? "",
      amount: params.get("amount") ?? "",
      dest: params.get("destination") ?? "",
    });
    if (opts.failOnce && !failed) {
      failed = true;
      return new Response(JSON.stringify({ error: { message: "transfer_failed" } }), { status: 400 });
    }
    return new Response(JSON.stringify({ id: `tr_${transfers.length}` }), { status: 200 });
  };
  return { http, transfers };
}

async function seedAccount(
  store: MemoryNeuronpoolStore,
  overrides: Partial<Account> & { email: string },
): Promise<Account> {
  const account = await store.createAccount(overrides.email, "pw", T0);
  return (await store.updateAccount(
    account.id,
    {
      stripe_connect_id: "stripe_connect_id" in overrides ? overrides.stripe_connect_id ?? null : "acct_host",
      connect_payouts_ready: overrides.connect_payouts_ready ?? 1,
      auto_payout: overrides.auto_payout ?? 0,
    },
    T0,
  ))!;
}

async function seedEarn(
  store: MemoryNeuronpoolStore,
  accountId: string,
  amount: number,
  key: string,
  reason = "host_earn",
) {
  await store.insertLedger({
    id: key,
    account_id: accountId,
    amount_microusd: amount,
    reason,
    job_id: null,
    idempotency_key: key,
    created_at: T0,
  });
}

describe("weekly auto-payout keys", () => {
  it("uses payout:<account>:<ISO-week> and is stable within the same week", () => {
    expect(payoutWeekId(T0)).toBe("2026-W36");
    expect(payoutIdempotencyKey("acct_1", T0)).toBe("payout:acct_1:2026-W36");
    expect(payoutIdempotencyKey("acct_1", T0 + 2 * 24 * 60 * 60 * 1000)).toBe("payout:acct_1:2026-W36");
    expect(payoutIdempotencyKey("acct_1", T0 + 8 * 24 * 60 * 60 * 1000)).toBe("payout:acct_1:2026-W37");
  });
});

describe("runWeeklyAutoPayouts", () => {
  it("does not pay accounts that have not opted in", async () => {
    const store = new MemoryNeuronpoolStore();
    const account = await seedAccount(store, { email: "off@example.com", auto_payout: 0 });
    await seedEarn(store, account.id, CASHOUT_MIN_MICROUSD, "earn-off");
    const { http, transfers } = recordingStripe();

    const result = await runWeeklyAutoPayouts({ store, now: T0, stripeHttp: http });
    expect(result).toMatchObject({ considered: 0, paid: 0 });
    expect(transfers).toHaveLength(0);
    expect(await hostBalance(store, account.id)).toBe(CASHOUT_MIN_MICROUSD);
    expect(await store.getLedgerByKey(payoutIdempotencyKey(account.id, T0))).toBeNull();
  });

  it("pays released earnings over the minimum via Connect and is idempotent for the same week", async () => {
    const store = new MemoryNeuronpoolStore();
    const account = await seedAccount(store, { email: "on@example.com", auto_payout: 1 });
    await seedEarn(store, account.id, 32_500_000, "earn-on");
    const { http, transfers } = recordingStripe();

    const first = await runWeeklyAutoPayouts({ store, now: T0, stripeHttp: http });
    expect(first.paid).toBe(1);
    expect(transfers).toHaveLength(1);
    expect(transfers[0]).toMatchObject({
      key: payoutIdempotencyKey(account.id, T0),
      amount: "3250",
      dest: "acct_host",
    });
    expect(await hostBalance(store, account.id)).toBe(0);
    const debit = await store.getLedgerByKey(payoutIdempotencyKey(account.id, T0));
    expect(debit).toMatchObject({ reason: "cashout", amount_microusd: -32_500_000 });

    const second = await runWeeklyAutoPayouts({ store, now: T0 + 60_000, stripeHttp: http });
    expect(second.paid).toBe(0);
    expect(transfers).toHaveLength(1);
    expect(await hostBalance(store, account.id)).toBe(0);
  });

  it("skips balances below the $10 cash-out floor", async () => {
    const store = new MemoryNeuronpoolStore();
    const account = await seedAccount(store, { email: "small@example.com", auto_payout: 1 });
    await seedEarn(store, account.id, CASHOUT_MIN_MICROUSD - 1, "earn-small");
    const { http, transfers } = recordingStripe();

    const result = await runWeeklyAutoPayouts({ store, now: T0, stripeHttp: http });
    expect(result.paid).toBe(0);
    expect(transfers).toHaveLength(0);
    expect(await hostBalance(store, account.id)).toBe(CASHOUT_MIN_MICROUSD - 1);
  });

  it("does not pay held (unreleased) earnings; pays after the holdback window", async () => {
    const store = new MemoryNeuronpoolStore();
    const account = await seedAccount(store, { email: "held@example.com", auto_payout: 1 });
    await seedEarn(store, account.id, 35_000_000, "held-row", HOST_EARN_HELD_REASON);
    const { http, transfers } = recordingStripe();

    const before = await runWeeklyAutoPayouts({ store, now: T0, stripeHttp: http });
    expect(before.paid).toBe(0);
    expect(transfers).toHaveLength(0);
    expect(await hostBalance(store, account.id)).toBe(0);
    expect(await hostHeldBalance(store, account.id)).toBe(35_000_000);

    const { releaseMaturedEarnings } = await import("./holdback");
    await releaseMaturedEarnings({ store, now: T0 + EARNINGS_HOLDBACK_MS });
    expect(await hostBalance(store, account.id)).toBe(35_000_000);

    const after = await runWeeklyAutoPayouts({
      store,
      now: T0 + EARNINGS_HOLDBACK_MS,
      stripeHttp: http,
    });
    expect(after.paid).toBe(1);
    expect(transfers).toHaveLength(1);
    expect(await hostBalance(store, account.id)).toBe(0);
    expect(await hostHeldBalance(store, account.id)).toBe(0);
  });

  it("skips accounts without a Connect destination", async () => {
    const store = new MemoryNeuronpoolStore();
    const account = await seedAccount(store, {
      email: "noconnect@example.com",
      auto_payout: 1,
      stripe_connect_id: null,
    });
    await seedEarn(store, account.id, CASHOUT_MIN_MICROUSD, "earn-nc");
    const { http, transfers } = recordingStripe();

    const result = await runWeeklyAutoPayouts({ store, now: T0, stripeHttp: http });
    expect(result.paid).toBe(0);
    expect(transfers).toHaveLength(0);
    expect(await hostBalance(store, account.id)).toBe(CASHOUT_MIN_MICROUSD);
  });

  it("reverses the debit when Stripe transfer fails so the week does not double-pay", async () => {
    const store = new MemoryNeuronpoolStore();
    const account = await seedAccount(store, { email: "fail@example.com", auto_payout: 1 });
    await seedEarn(store, account.id, CASHOUT_MIN_MICROUSD, "earn-fail");
    const { http, transfers } = recordingStripe({ failOnce: true });

    const first = await runWeeklyAutoPayouts({ store, now: T0, stripeHttp: http });
    expect(first.failed).toBe(1);
    expect(transfers).toHaveLength(1);
    expect(await hostBalance(store, account.id)).toBe(CASHOUT_MIN_MICROUSD);
    expect(await store.getLedgerByKey(payoutReturnedKey(payoutIdempotencyKey(account.id, T0)))).toMatchObject({
      reason: "cashout_reverse",
    });

    const second = await runWeeklyAutoPayouts({ store, now: T0, stripeHttp: http });
    expect(second.paid).toBe(0);
    expect(transfers).toHaveLength(1);
    expect(await hostBalance(store, account.id)).toBe(CASHOUT_MIN_MICROUSD);
  });
});

describe("weekly auto-payout under AIR_GAPPED", () => {
  const env = { STRIPE_SECRET_KEY: "sk_test_x", AIR_GAPPED: "1" };

  it("the cron tick never reaches Stripe and leaves the balance untouched", async () => {
    const store = new MemoryNeuronpoolStore();
    const account = await seedAccount(store, { email: "gapped@example.com", auto_payout: 1 });
    await seedEarn(store, account.id, 32_500_000, "earn-gapped");
    const { http, transfers } = recordingStripe();

    expect(await runCronTick(store, http, env)).toEqual([]);
    expect(transfers).toHaveLength(0);
    expect(await hostBalance(store, account.id)).toBe(32_500_000);

    expect(await runCronTick(store, http, { ...env, AIR_GAPPED: "0" })).toEqual(["/v1/transfers"]);
    expect(transfers).toHaveLength(1);
    expect(transfers[0]).toMatchObject({ amount: "3250", dest: "acct_host" });
    expect(await hostBalance(store, account.id)).toBe(0);
  });
});
