import type { NeuronpoolStore } from "../storage/store";
import type { Host, Job } from "../types";
export const EWMA_ALPHA = 0.3;

export function ewma(previous: number | null | undefined, sample: number, alpha: number = EWMA_ALPHA): number {
  if (!Number.isFinite(sample) || sample < 0) return previous ?? 0;
  if (previous == null || !Number.isFinite(previous)) return sample;
  const a = Number.isFinite(alpha) ? Math.min(1, Math.max(0, alpha)) : EWMA_ALPHA;
  return a * sample + (1 - a) * previous;
}

export function tokensPerSecond(completionTokens: number, elapsedMs: number): number | null {
  if (!Number.isFinite(completionTokens) || completionTokens <= 0) return null;
  if (!Number.isFinite(elapsedMs) || elapsedMs <= 0) return null;
  return completionTokens / (elapsedMs / 1000);
}

export const REPUTATION_START = 50;
export const REPUTATION_MAX = 100;
export const REPUTATION_MIN = 0;
export const QUARANTINE_THRESHOLD = 40;
export const PROBATION_MIN_PASSES = 20;
export const PROBATION_MIN_AGE_MS = 24 * 60 * 60 * 1000;
export const PROBATION_MIN_SUCCESSES = 50;
export const SUCCESSES_PER_POINT = 5;
export const PASS_REWARD = 2;
export const CONFIRM_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const MISMATCH_PENALTY = 10;
export const TIMEOUT_PENALTY = 5;

export type ReputationState = {
  reputation: number;
  probation: number;
  quarantined: number;
  canary_passes: number;
  success_count: number;
};

export type ReputationEvent = "success" | "canary_pass" | "mismatch" | "timeout";

export function eventLoss(event: ReputationEvent): number {
  return event === "mismatch" ? MISMATCH_PENALTY : event === "timeout" ? TIMEOUT_PENALTY : 0;
}

export function initialReputation(): ReputationState {
  return { reputation: REPUTATION_START, probation: 1, quarantined: 0, canary_passes: 0, success_count: 0 };
}

export function reputationState(host: Partial<ReputationState>): ReputationState {
  return {
    reputation: host.reputation ?? REPUTATION_START,
    probation: host.probation ?? 1,
    quarantined: host.quarantined ?? 0,
    canary_passes: host.canary_passes ?? 0,
    success_count: host.success_count ?? 0,
  };
}

function clampReputation(value: number): number {
  return Math.max(REPUTATION_MIN, Math.min(REPUTATION_MAX, Math.round(value)));
}

function lowered(reputation: number, by: number, pastTheLine: boolean): number {
  const floor = pastTheLine || reputation < QUARANTINE_THRESHOLD ? REPUTATION_MIN : QUARANTINE_THRESHOLD;
  return Math.max(floor, clampReputation(reputation - by));
}

export function applyEvent(
  current: Partial<ReputationState>,
  event: ReputationEvent,
  opts: { ageMs?: number; confirmed?: boolean } = {},
): ReputationState {
  const state = reputationState(current);
  const next: ReputationState = { ...state };

  switch (event) {
    case "success": {
      next.success_count = state.success_count + 1;
      if (next.success_count % SUCCESSES_PER_POINT === 0) {
        next.reputation = clampReputation(state.reputation + 1);
      }
      break;
    }
    case "canary_pass": {
      next.canary_passes = state.canary_passes + 1;
      next.reputation = clampReputation(state.reputation + PASS_REWARD);
      break;
    }
    case "mismatch": {
      next.reputation = lowered(state.reputation, MISMATCH_PENALTY, opts.confirmed === true);
      if (opts.confirmed) next.quarantined = 1;
      break;
    }
    case "timeout": {
      next.reputation = lowered(state.reputation, TIMEOUT_PENALTY, false);
      break;
    }
  }

  const ageMs = opts.ageMs ?? 0;
  const proven = next.canary_passes >= PROBATION_MIN_PASSES || next.success_count >= PROBATION_MIN_SUCCESSES;
  if (next.probation === 1 && proven && ageMs >= PROBATION_MIN_AGE_MS) {
    next.probation = 0;
  }


  return next;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export async function creditSuccess(store: Pick<NeuronpoolStore, "applyHostEvent" | "firstAnswerToday">, host: Pick<Host, "id" | "account_id">, job: Pick<Job, "buyer_account_id">, now: number): Promise<void> {
  if (host.account_id === job.buyer_account_id) return;
  if (await store.firstAnswerToday(host.id, job.buyer_account_id, Math.floor(now / DAY_MS))) await store.applyHostEvent(host.id, "success", {}, now);
}

export function isPublicEligible(host: Partial<ReputationState> & { unverifiable?: number }): boolean {
  const state = reputationState(host);
  if ((host.unverifiable ?? 0) === 1) return false;
  return state.quarantined !== 1 && state.probation !== 1;
}

export type ReputationBand = { label: string; kind: "good" | "warn" | "bad" };

export { justQuarantined, notifyIfQuarantined } from "../notifications/notify";

export function reputationBand(host: Partial<ReputationState>): ReputationBand {
  const state = reputationState(host);
  if (state.quarantined === 1) return { label: "Quarantined", kind: "bad" };
  if (state.probation === 1) return { label: `Probation ${state.reputation}`, kind: "warn" };
  if (state.reputation >= 70) return { label: `Trusted ${state.reputation}`, kind: "good" };
  return { label: `Watch ${state.reputation}`, kind: "warn" };
}
