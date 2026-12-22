import { eachAlone } from "../cron";
import { withAccountLock } from "../accounts/account-lock-client";
import { randomId } from "../crypto";
import { notifyPayoutReturned, notifyPayoutSent, type NotifyEnv, type NotifyKv } from "../notifications/notify";
import type { NeuronpoolStore } from "../storage/store";
import type { Account } from "../types";
import { PLATFORM_ACCOUNT_ID, splitPayout } from "@neuronpool/shared";
import { creditAccount } from "./metering";
import { connectTransfersActive, defaultStripeHttp, payableCents, transferExists, transferToConnectWithRetry, type StripeHttp } from "./stripe";

export const PAYOUT_RETRY_AFTER_MS = 5 * 60 * 1000;
export const PAYOUT_RETRY_UNTIL_MS = 20 * 60 * 60 * 1000;

const PAYOUTS_PER_RUN = 25;

export type PayoutOutcome = "sent" | "returned" | "unsure";

type Notifications = { env?: NotifyEnv | null; kv?: NotifyKv | null; fetch?: typeof fetch; keep?: (work: Promise<unknown>) => void };

export function payoutSentKey(key: string): string {
  return `${key}:sent`;
}

export function payoutReturnedKey(key: string): string {
  return `${key}:reverse`;
}

export function payoutFeeKey(key: string): string {
  return `${key}:fee`;
}

export function payoutFeeReturnedKey(key: string): string {
  return `${key}:fee_reverse`;
}

export const PAYOUT_FEE_REASON = "payout_fee";
export const PAYOUT_FEE_REVERSE_REASON = "payout_fee_reverse";
const CENT_MICROUSD = 10_000;

export async function holdPayoutFee(store: NeuronpoolStore, key: string, amount: number, feeBps: number, unitMicrousd: number, now: number): Promise<number> {
  const recorded = await store.getLedgerByKey(payoutFeeKey(key));
  if (recorded) return recorded.amount_microusd;
  const fee = splitPayout(amount, feeBps, unitMicrousd).platform;
  if (fee > 0) await creditAccount(store, PLATFORM_ACCOUNT_ID, fee, PAYOUT_FEE_REASON, payoutFeeKey(key), now);
  return fee;
}

export async function returnPayoutFee(store: NeuronpoolStore, key: string, fee: number, now: number): Promise<void> {
  if (fee > 0) await creditAccount(store, PLATFORM_ACCOUNT_ID, -fee, PAYOUT_FEE_REVERSE_REASON, payoutFeeReturnedKey(key), now);
}

export async function payoutFees(store: Pick<NeuronpoolStore, "ledgerAmounts">, keys: readonly string[]): Promise<Map<string, number>> {
  const amounts = await store.ledgerAmounts(keys.map(payoutFeeKey));
  return new Map(keys.map((key) => [key, amounts.get(payoutFeeKey(key)) ?? 0]));
}

export async function payoutFee(store: Pick<NeuronpoolStore, "getLedgerByKey">, key: string | null | undefined): Promise<number> {
  return key ? ((await store.getLedgerByKey(payoutFeeKey(key)))?.amount_microusd ?? 0) : 0;
}

export async function sendPayout(
  opts: { store: NeuronpoolStore; http: StripeHttp; account: Account; key: string; amount: number; feeBps: number; now: number } & Notifications,
): Promise<PayoutOutcome> {
  const { store, http, account, key, amount, now } = opts;
  if (!account.stripe_connect_id) return "unsure";
  const fee = await holdPayoutFee(store, key, amount, opts.feeBps, CENT_MICROUSD, now);
  const transfer = await transferToConnectWithRetry({
    http,
    destination: account.stripe_connect_id,
    amountCents: payableCents(amount - fee).cents,
    idempotencyKey: key,
  });
  if ("error" in transfer) {
    if (!transfer.refused) return "unsure";
    await returnPayout(opts, fee);
    if ((await connectTransfersActive({ http, accountId: account.stripe_connect_id }).catch(() => null)) === false) {
      await store.updateAccount(account.id, { connect_payouts_ready: 0 }, now);
    }
    return "returned";
  }
  await markPayoutSent(opts, fee);
  return "sent";
}

async function returnPayout(opts: { store: NeuronpoolStore; account: Account; key: string; amount: number; now: number } & Notifications, fee: number): Promise<void> {
  const { store, account, key, amount, now } = opts;
  await creditAccount(store, account.id, amount, "cashout_reverse", payoutReturnedKey(key), now);
  await returnPayoutFee(store, key, fee, now);
  const told = notifyPayoutReturned({ account, amount_microusd: amount - fee, now, env: opts.env, kv: opts.kv, fetch: opts.fetch, dedupe_id: key }).catch(() => undefined);
  if (opts.keep) opts.keep(told);
  else await told;
}

async function markPayoutSent(opts: { store: NeuronpoolStore; account: Account; key: string; amount: number; now: number } & Notifications, fee: number): Promise<void> {
  const { store, account, key, amount, now } = opts;
  await store.insertLedger({
    id: randomId(),
    account_id: account.id,
    amount_microusd: 0,
    reason: "cashout_sent",
    job_id: null,
    idempotency_key: payoutSentKey(key),
    created_at: now,
  });
  const told = notifyPayoutSent({ account, amount_microusd: amount - fee, now, env: opts.env, kv: opts.kv, fetch: opts.fetch, dedupe_id: key }).catch(() => undefined);
  if (opts.keep) opts.keep(told);
  else await told;
}

async function settleOldPayout(
  opts: { store: NeuronpoolStore; http: StripeHttp; account: Account; key: string; amount: number; now: number } & Notifications,
): Promise<PayoutOutcome> {
  const { store, http, account, key, amount, now } = opts;
  const fee = await payoutFee(store, key);
  if (!account.stripe_connect_id) {
    await returnPayout(opts, fee);
    return "returned";
  }
  const found = await transferExists({ http, destination: account.stripe_connect_id, group: key }).catch(() => null);
  if (found === null) return "unsure";
  if (found) {
    await markPayoutSent(opts, fee);
    return "sent";
  }
  await returnPayout(opts, fee);
  return "returned";
}

export async function refreshPayoutReady(store: NeuronpoolStore, account: Account, now: number, http: StripeHttp | null): Promise<Account> {
  if (!http || !account.stripe_connect_id || account.connect_payouts_ready === 1) return account;
  const active = await connectTransfersActive({ http, accountId: account.stripe_connect_id }).catch(() => null);
  if (active !== true) return account;
  return (await store.updateAccount(account.id, { connect_payouts_ready: 1 }, now)) ?? account;
}

export async function finishPayouts(
  deps: { store: NeuronpoolStore; now: number; feeBps?: number; stripeHttp?: StripeHttp; stripeSecret?: string; accountLock?: DurableObjectNamespace } & Notifications,
): Promise<Record<PayoutOutcome, number>> {
  const { store, now } = deps;
  const result: Record<PayoutOutcome, number> = { sent: 0, returned: 0, unsure: 0 };
  const http = deps.stripeHttp ?? (deps.stripeSecret ? defaultStripeHttp(deps.stripeSecret) : null);
  const expired: string[] = [];
  const broken = await eachAlone("finish_payouts", await store.listOpenCashouts(now - PAYOUT_RETRY_AFTER_MS, PAYOUTS_PER_RUN), async (entry) => {
    const key = entry.idempotency_key;
    if (!key) return;
    const old = entry.created_at < now - PAYOUT_RETRY_UNTIL_MS;
    if (!http) {
      if (old) expired.push(entry.id);
      return;
    }
    const outcome = await withAccountLock(deps.accountLock, entry.account_id, async () => {
      if ((await store.getLedgerByKey(payoutSentKey(key))) || (await store.getLedgerByKey(payoutReturnedKey(key)))) return null;
      const account = await store.getAccountById(entry.account_id);
      if (!account) return "unsure";
      const payout = { ...deps, http, account, key, amount: -entry.amount_microusd };
      return old ? settleOldPayout(payout) : sendPayout({ ...payout, feeBps: deps.feeBps ?? 0 });
    });
    if (outcome) result[outcome] += 1;
    if (old && outcome === "unsure") expired.push(entry.id);
  });
  result.unsure += broken;
  if (expired.length > 0) throw new Error(`Payouts need a look in Stripe: ${expired.join(", ")}`);
  return result;
}
