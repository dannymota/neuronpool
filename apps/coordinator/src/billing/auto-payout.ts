import { eachAlone } from "../cron";
import { CASHOUT_MIN_MICROUSD, HOST_CASHABLE_LEDGER_REASONS } from "@neuronpool/shared";
import { randomId } from "../crypto";
import { hostBalance } from "./metering";
import type { NotifyEnv, NotifyKv } from "../notifications/notify";
import { sendPayout } from "./payouts";
import { defaultStripeHttp, payableCents, type StripeHttp } from "./stripe";
import { PAYOUT_KEY_PREFIX, type NeuronpoolStore } from "../storage/store";
import type { Account } from "../types";
import { withAccountLock } from "../accounts/account-lock-client";

export const AUTO_PAYOUT_LIMIT = 50;

const DAY_MS = 24 * 60 * 60 * 1000;

export function payoutWeekId(now: number): string {
  const date = new Date(now);
  const utc = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = utc.getUTCDay() || 7;
  utc.setUTCDate(utc.getUTCDate() + 4 - day);
  const year = utc.getUTCFullYear();
  const yearStart = new Date(Date.UTC(year, 0, 1));
  const week = Math.ceil(((utc.getTime() - yearStart.getTime()) / DAY_MS + 1) / 7);
  return `${year}-W${String(week).padStart(2, "0")}`;
}

export const isPayoutDay = (now: number): boolean => new Date(now).getUTCDay() === 1;

export function payoutIdempotencyKey(accountId: string, now: number): string {
  return `${PAYOUT_KEY_PREFIX.stripe}${accountId}:${payoutWeekId(now)}`;
}

export type AutoPayoutDeps = {
  store: NeuronpoolStore;
  now: number;
  feeBps?: number;
  stripeHttp?: StripeHttp;
  stripeSecret?: string;
  accountLock?: DurableObjectNamespace;
  limit?: number;
  env?: NotifyEnv | null;
  kv?: NotifyKv | null;
  fetch?: typeof fetch;
};

export type AutoPayoutOutcome = "paid" | "skipped" | "failed";

export type AutoPayoutResult = {
  considered: number;
  paid: number;
  skipped: number;
  failed: number;
};

function resolveHttp(deps: AutoPayoutDeps): StripeHttp | null {
  if (deps.stripeHttp) return deps.stripeHttp;
  if (deps.stripeSecret) return defaultStripeHttp(deps.stripeSecret);
  return null;
}

export async function runWeeklyAutoPayouts(deps: AutoPayoutDeps): Promise<AutoPayoutResult> {
  const limit = deps.limit ?? AUTO_PAYOUT_LIMIT;
  if (!isPayoutDay(deps.now)) return { considered: 0, paid: 0, skipped: 0, failed: 0 };
  const accounts = await deps.store.listPayoutDue("stripe", payoutWeekId(deps.now), CASHOUT_MIN_MICROUSD, limit);
  const result: AutoPayoutResult = { considered: accounts.length, paid: 0, skipped: 0, failed: 0 };
  const http = resolveHttp(deps);
  const broken = await eachAlone("auto_payouts", accounts, async (account) => {
    const outcome = await withAccountLock(deps.accountLock, account.id, () =>
      payoutOneAccount({
        store: deps.store,
        account,
        now: deps.now,
        feeBps: deps.feeBps ?? 0,
        http,
        env: deps.env,
        kv: deps.kv,
        fetch: deps.fetch,
      }),
    );
    if (outcome === "paid") result.paid += 1;
    else if (outcome === "failed") result.failed += 1;
    else result.skipped += 1;
  });
  result.failed += broken;
  return result;
}

async function payoutOneAccount(opts: {
  store: NeuronpoolStore;
  account: Account;
  now: number;
  feeBps: number;
  http: StripeHttp | null;
  env?: NotifyEnv | null;
  kv?: NotifyKv | null;
  fetch?: typeof fetch;
}): Promise<AutoPayoutOutcome> {
  const { store, account, now, http } = opts;
  const key = payoutIdempotencyKey(account.id, now);
  if (await store.getLedgerByKey(key)) return "skipped";
  if (!http || !account.stripe_connect_id) return "skipped";
  const { microusd: amount } = payableCents(await hostBalance(store, account.id));
  if (amount < CASHOUT_MIN_MICROUSD) return "skipped";

  const inserted = await store.insertLedgerIfBalance(
    {
      id: randomId(),
      account_id: account.id,
      amount_microusd: -amount,
      reason: "cashout",
      job_id: null,
      idempotency_key: key,
      created_at: now,
    },
    amount,
    HOST_CASHABLE_LEDGER_REASONS,
  );
  if (!inserted) return "skipped";

  const outcome = await sendPayout({ store, http, account, key, amount, feeBps: opts.feeBps, now, env: opts.env, kv: opts.kv, fetch: opts.fetch });
  return outcome === "sent" ? "paid" : "failed";
}
