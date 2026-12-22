import { USD_MICRO } from "@neuronpool/shared";
import { creditAccount } from "./metering";
import type { NeuronpoolStore } from "../storage/store";
import type { Referral, ReferralCode } from "../types";

export const REFERRAL_BONUS_MICROUSD = 2 * USD_MICRO;
export const REFERRAL_MIN_DEPOSIT_MICROUSD = 25 * USD_MICRO;
export const REFERRAL_LEDGER_REASON = "credit_referral";

const CODE_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

export function normalizeReferralCode(raw: string): string {
  return raw.trim().toLowerCase();
}

export function generateReferralCode(len = 8): string {
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  let out = "";
  for (const b of bytes) out += CODE_ALPHABET[b % CODE_ALPHABET.length];
  return out;
}

export async function getOrCreateReferralCode(
  store: NeuronpoolStore,
  accountId: string,
  now: number,
): Promise<ReferralCode> {
  const existing = await store.getReferralCode(accountId);
  if (existing) return existing;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      return await store.createReferralCode({
        account_id: accountId,
        code: generateReferralCode(),
        created_at: now,
      });
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "referral_exists") {
        const raced = await store.getReferralCode(accountId);
        if (raced) return raced;
      }
      if (code !== "referral_code_taken") throw err;
    }
  }
  const fallback = await store.getReferralCode(accountId);
  if (fallback) return fallback;
  throw Object.assign(new Error("code_generation_failed"), { code: "code_generation_failed" });
}

export type ApplyReferralResult =
  | { ok: true; referral: Referral }
  | { ok: false; error: "unknown_code" | "self_referral" | "already_applied" | "already_deposited" };

export async function applyReferralCode(
  store: NeuronpoolStore,
  refereeId: string,
  rawCode: string,
  now: number,
  opts: { requireNoPriorDeposit?: boolean } = {},
): Promise<ApplyReferralResult> {
  const code = normalizeReferralCode(rawCode);
  if (!code) return { ok: false, error: "unknown_code" };
  const existing = await store.getReferralByReferee(refereeId);
  if (existing) return { ok: false, error: "already_applied" };
  const owner = await store.getReferralCodeByCode(code);
  if (!owner) return { ok: false, error: "unknown_code" };
  if (owner.account_id === refereeId) return { ok: false, error: "self_referral" };
  if (opts.requireNoPriorDeposit !== false) {
    const deposited = await store.getBalance(refereeId, ["credit_pack"]);
    if (deposited > 0) return { ok: false, error: "already_deposited" };
  }
  const referral = await store.applyReferral({
    referee_id: refereeId,
    referrer_id: owner.account_id,
    code: owner.code,
    applied_at: now,
    credited_at: null,
  });
  if (!referral) return { ok: false, error: "already_applied" };
  return { ok: true, referral };
}

export async function creditReferralOnDeposit(
  store: NeuronpoolStore,
  refereeId: string,
  depositMicrousd: number,
  now: number,
  metadataCode?: string,
): Promise<boolean> {
  if (depositMicrousd < REFERRAL_MIN_DEPOSIT_MICROUSD) return false;
  const packBalance = await store.getBalance(refereeId, ["credit_pack"]);
  if (packBalance !== depositMicrousd) return false;

  let referral = await store.getReferralByReferee(refereeId);
  if (!referral && metadataCode) {
    const applied = await applyReferralCode(store, refereeId, metadataCode, now, {
      requireNoPriorDeposit: false,
    });
    if (applied.ok) referral = applied.referral;
  }
  if (!referral || referral.credited_at != null) return false;

  const marked = await store.markReferralCredited(refereeId, now);
  if (!marked) return false;

  await creditAccount(
    store,
    referral.referrer_id,
    REFERRAL_BONUS_MICROUSD,
    REFERRAL_LEDGER_REASON,
    `referral:${refereeId}:referrer`,
    now,
  );
  await creditAccount(
    store,
    refereeId,
    REFERRAL_BONUS_MICROUSD,
    REFERRAL_LEDGER_REASON,
    `referral:${refereeId}:referee`,
    now,
  );
  return true;
}
