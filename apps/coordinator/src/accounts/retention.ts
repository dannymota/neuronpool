import { ASK_KEY_NAME } from "@neuronpool/shared";
import type { NeuronpoolStore } from "../storage/store";

const DAY_MS = 24 * 60 * 60 * 1000;
export const JOB_BODY_RETENTION_MS = 7 * DAY_MS;
export const JOB_ROW_RETENTION_MS = 30 * DAY_MS;
const NOT_KEPT_MS = 60 * 60 * 1000;
export const DEVICE_CODE_RETENTION_MS = DAY_MS;
export const AUDIT_ORG_RETENTION_MS = 365 * DAY_MS;
export const AUDIT_OTHER_RETENTION_MS = 90 * DAY_MS;
const DEMAND_KEPT_MS = 30 * DAY_MS;
const TURNED_AWAY_KEPT_MS = 2 * DAY_MS;
const STATS_KEPT_MS = 90 * DAY_MS;
export const CHECKS_KEPT_MS = 7 * DAY_MS;
const STEP_LIMIT = 500;
const LONGEST_RUN_MS = 20_000;

export function eraseAt(days: number | null | undefined, now: number): number | null {
  if (days == null || days * DAY_MS >= JOB_BODY_RETENTION_MS) return null;
  return now + Math.max(NOT_KEPT_MS, days * DAY_MS);
}

export async function runRetentionPurge(deps: {
  store: NeuronpoolStore;
  now: number;
  hourly?: boolean;
  longestMs?: number;
}): Promise<{ scrubbed: number; deleted: number; deviceCodes: number; audit: number }> {
  const { store, now } = deps;
  const total = { scrubbed: 0, deleted: 0, deviceCodes: 0, audit: 0 };
  const until = Date.now() + (deps.longestMs ?? LONGEST_RUN_MS);
  const drain = async (step: () => Promise<number>): Promise<number> => {
    let count = 0;
    for (;;) {
      const removed = await step();
      count += removed;
      if (removed < STEP_LIMIT || Date.now() >= until) return count;
    }
  };
  if (deps.hourly) {
    total.deviceCodes = await drain(() => store.purgeDeviceCodes(now - DEVICE_CODE_RETENTION_MS, STEP_LIMIT));
    await drain(() => store.purgeSignInStates(now - DEVICE_CODE_RETENTION_MS, STEP_LIMIT));
    total.audit = await drain(() => store.purgeAuditLog(now - AUDIT_ORG_RETENTION_MS, now - AUDIT_OTHER_RETENTION_MS, STEP_LIMIT, now));
    await drain(() => store.purgeHostChallenges(now - CHECKS_KEPT_MS, STEP_LIMIT));
    await store.revokeOldKeysNamed(ASK_KEY_NAME, now - JOB_ROW_RETENTION_MS, now);
    await store.purgeHostAskers(Math.floor(now / DAY_MS));
    await store.purgeUpkeep(now - DEMAND_KEPT_MS, now - STATS_KEPT_MS, now - STATS_KEPT_MS, now - TURNED_AWAY_KEPT_MS);
  }
  total.scrubbed = await drain(() => store.eraseDueWords(now, STEP_LIMIT));
  for (;;) {
    const page = await store.purgeJobs(now - JOB_BODY_RETENTION_MS, now - JOB_ROW_RETENTION_MS, STEP_LIMIT);
    total.scrubbed += page.scrubbed;
    total.deleted += page.deleted;
    if (!page.more || Date.now() >= until) return total;
  }
}
