import { CREDIT_TAKEN_REASON } from "@neuronpool/shared";
import type { NeuronpoolStore } from "../storage/store";
import { creditAccount } from "./metering";
import { REFERRAL_BONUS_MICROUSD, REFERRAL_LEDGER_REASON, REFERRAL_MIN_DEPOSIT_MICROUSD } from "./referral";

const PAYMENT_NOTE_REASON = "credit_payment";
const CENT_MICROUSD = 10_000;
const REFERRAL_ROUNDS_MAX = 50;

export type Taking = { id: string; payment: string; cents: number };

const paymentKey = (payment: string): string => `stripe:payment:${payment}`;
const takenKey = (id: string): string => `stripe:taken:${id}`;
const givenBackKey = (id: string): string => `stripe:taken:${id}:back`;

export async function notePayment(store: NeuronpoolStore, accountId: string, payment: string, now: number): Promise<void> {
  await creditAccount(store, accountId, 0, PAYMENT_NOTE_REASON, paymentKey(payment), now);
}

async function payerOf(store: NeuronpoolStore, payment: string): Promise<string | null> {
  return (await store.getLedgerByKey(paymentKey(payment)))?.account_id ?? null;
}

export async function takeCreditsBack(store: NeuronpoolStore, taking: Taking, now: number): Promise<"taken" | "already_taken" | "unknown_payment"> {
  const accountId = await payerOf(store, taking.payment);
  if (!accountId) return "unknown_payment";
  const first = await creditAccount(store, accountId, -taking.cents * CENT_MICROUSD, CREDIT_TAKEN_REASON, takenKey(taking.id), now);
  await followReferral(store, accountId, now);
  return first ? "taken" : "already_taken";
}

export async function giveCreditsBack(store: NeuronpoolStore, taking: Omit<Taking, "cents">, now: number): Promise<"returned" | "already_returned" | "unknown_payment"> {
  const accountId = await payerOf(store, taking.payment);
  if (!accountId) return "unknown_payment";
  await creditAccount(store, accountId, 0, CREDIT_TAKEN_REASON, takenKey(taking.id), now);
  const taken = await store.getLedgerByKey(takenKey(taking.id));
  const amount = -(taken?.amount_microusd ?? 0);
  const first = amount > 0 && (await creditAccount(store, accountId, amount, CREDIT_TAKEN_REASON, givenBackKey(taking.id), now));
  await followReferral(store, accountId, now);
  return first ? "returned" : "already_returned";
}

async function followReferral(store: NeuronpoolStore, refereeId: string, now: number): Promise<void> {
  const referral = await store.getReferralByReferee(refereeId);
  if (referral?.credited_at == null) return;
  const earned = (await store.getBalance(refereeId, ["credit_pack", CREDIT_TAKEN_REASON])) >= REFERRAL_MIN_DEPOSIT_MICROUSD;
  for (const [who, accountId] of [["referrer", referral.referrer_id], ["referee", refereeId]] as const) {
    for (let round = 1; round <= REFERRAL_ROUNDS_MAX; round++) {
      const [taken, back] = [`referral:${refereeId}:${who}:taken:${round}`, `referral:${refereeId}:${who}:back:${round}`];
      if (await store.getLedgerByKey(back)) continue;
      if (!earned) await creditAccount(store, accountId, -REFERRAL_BONUS_MICROUSD, REFERRAL_LEDGER_REASON, taken, now);
      else if (await store.getLedgerByKey(taken)) await creditAccount(store, accountId, REFERRAL_BONUS_MICROUSD, REFERRAL_LEDGER_REASON, back, now);
      break;
    }
  }
}
