import { forfeitHeldEarnings } from "../billing/holdback";
import { CONFIRM_WINDOW_MS, notifyIfQuarantined } from "../hosts/reputation";
import type { NotifyEnv, NotifyKv } from "../notifications/notify";
import type { NeuronpoolStore } from "../storage/store";

export const SITE_JUDGE = "site";
const LOOK_BACK = 50;

export type OutcomeNotify = { env?: NotifyEnv | null; kv?: NotifyKv | null; fetch?: typeof fetch };

export async function mismatchJudges(store: NeuronpoolStore, hostId: string, now: number): Promise<Set<string>> {
  const since = now - CONFIRM_WINDOW_MS;
  const judges = new Set<string>();
  const checked = new Set<string>();
  for (const check of await store.listVerifyJobsForHost(hostId, LOOK_BACK)) {
    if (check.shadow_id) checked.add(check.shadow_id);
    if (check.verdict !== "mismatch" || (check.resolved_at ?? 0) < since || !check.verifier_host_id) continue;
    const checker = await store.getHost(check.verifier_host_id);
    if (checker) judges.add(checker.account_id);
  }
  for (const test of await store.listShadowJobsForHost(hostId, LOOK_BACK)) {
    if (test.verdict === "mismatch" && (test.resolved_at ?? 0) >= since && !checked.has(test.id)) judges.add(SITE_JUDGE);
  }
  return judges;
}

export async function applyOutcome(
  store: NeuronpoolStore,
  hostId: string,
  verdict: "pass" | "mismatch",
  judge: string,
  earlier: ReadonlySet<string>,
  now: number,
  notify?: OutcomeNotify,
): Promise<void> {
  const confirmed = verdict === "mismatch" && [...earlier].some((other) => other !== judge || other === SITE_JUDGE);
  const done = await store.applyHostEvent(hostId, verdict === "pass" ? "canary_pass" : "mismatch", { confirmed }, now);
  if (!done?.quarantinedNow) return;
  const canceled = await forfeitHeldEarnings(store, done.host, now);
  await notifyIfQuarantined({ prev: { quarantined: 0 }, next: done.host, host: done.host, store, now, env: notify?.env, kv: notify?.kv, fetch: notify?.fetch, canceled_microusd: canceled.own });
}
