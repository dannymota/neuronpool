import { CHALLENGE_INTERVAL_MS, challengeMessage } from "@neuronpool/shared";
import { verifyEd25519 } from "./blessed";
import type { ChallengePosture, TrustLevel } from "../types";

export function coercePosture(input: unknown): ChallengePosture {
  const src = (input ?? {}) as Record<string, unknown>;
  const bit = (v: unknown): boolean | null => (typeof v === "boolean" ? v : null);
  return {
    sip: bit(src.sip),
    secure_boot: bit(src.secure_boot),
    lockdown: bit(src.lockdown),
    debugger_blocked: bit(src.debugger_blocked),
  };
}

export function postureMeetsTier(posture: ChallengePosture, tier: TrustLevel): boolean {
  if (tier !== "software") return true;
  return posture.secure_boot !== false;
}

export type ChallengeVerifyInput = {
  nonce: string;
  issuedAt: number;
  now: number;
  buildHash: string | null;
  posture: ChallengePosture;
  signature: string | null;
  signPubkey: string | null;
  prevSignPubkey?: string | null;
  prevKeyValidUntil?: number | null;
  buildBlessed: boolean;
};

export type ChallengeVerifyResult = {
  ok: boolean;
  tier: TrustLevel;
  reason: "ok" | "stale" | "missing_fields" | "bad_signature" | "unblessed_build" | "posture_rejected";
};

export function verifyChallengeAnswer(input: ChallengeVerifyInput): ChallengeVerifyResult {
  if (input.now - input.issuedAt > CHALLENGE_INTERVAL_MS) {
    return { ok: false, tier: "none", reason: "stale" };
  }
  if (!input.signature || !input.buildHash) {
    return { ok: false, tier: "none", reason: "missing_fields" };
  }
  const pubs: string[] = [];
  if (input.signPubkey) pubs.push(input.signPubkey);
  if (
    input.prevSignPubkey &&
    input.prevKeyValidUntil != null &&
    input.now < input.prevKeyValidUntil
  ) {
    pubs.push(input.prevSignPubkey);
  }
  if (pubs.length === 0) {
    return { ok: false, tier: "none", reason: "missing_fields" };
  }
  const message = challengeMessage(input.nonce, input.buildHash, input.posture);
  if (!pubs.some((pub) => verifyEd25519(pub, message, input.signature!))) {
    return { ok: false, tier: "none", reason: "bad_signature" };
  }
  if (!input.buildBlessed) {
    return { ok: false, tier: "none", reason: "unblessed_build" };
  }
  if (!postureMeetsTier(input.posture, "software")) {
    return { ok: false, tier: "none", reason: "posture_rejected" };
  }
  return { ok: true, tier: "software", reason: "ok" };
}

export { CHALLENGE_FAIL_NOTIFY_STREAK, consecutiveChallengeFailures, notifyIfChallengeStreak } from "../notifications/notify";
