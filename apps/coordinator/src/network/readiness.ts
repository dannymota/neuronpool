import { hostOnline, modelsMatch } from "@neuronpool/shared";
import { hostResidentModels } from "../jobs/routing";
import type { NeuronpoolStore } from "../storage/store";
import type { Host, JobReliability, TrustLevel } from "../types";

export const MIN_READY_HOSTS = 3;
export const MIN_READY_ACCOUNTS = 2;
export const MIN_READY_SUCCESS_RATE = 0.95;
export const MIN_JUDGED_ANSWERS = 100;
export const READY_SUCCESS_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export function isSoftwareTrustOrBetter(level: TrustLevel | null | undefined): boolean {
  return level != null && level !== "none";
}

export type ReadinessReason =
  | "insufficient_hosts"
  | "insufficient_accounts"
  | "insufficient_success_rate";

export type ModelReadiness = {
  model: string;
  is_ready: boolean;
  software_trust_hosts: number;
  distinct_accounts: number;
  success_rate: number | null;
  completed_jobs: number;
  failed_jobs: number;
  settled_jobs: number;
  reasons: ReadinessReason[];
};

export type NetworkReadiness = {
  is_ready: boolean;
  thresholds: {
    min_hosts: number;
    min_accounts: number;
    min_success_rate: number;
    window_ms: number;
  };
  software_trust_hosts: number;
  distinct_accounts: number;
  success_rate: number | null;
  completed_jobs: number;
  failed_jobs: number;
  settled_jobs: number;
  reasons: ReadinessReason[];
  models: ModelReadiness[];
};

type Outcome = { completed: number; failed: number };

function evaluate(hosts: Host[], outcome: Outcome): {
  is_ready: boolean;
  software_trust_hosts: number;
  distinct_accounts: number;
  success_rate: number | null;
  completed_jobs: number;
  failed_jobs: number;
  settled_jobs: number;
  reasons: ReadinessReason[];
} {
  const distinctAccounts = new Set(hosts.map((h) => h.account_id));
  const settled = outcome.completed + outcome.failed;
  const successRate = settled > 0 ? outcome.completed / settled : null;

  const reasons: ReadinessReason[] = [];
  if (hosts.length < MIN_READY_HOSTS) reasons.push("insufficient_hosts");
  if (distinctAccounts.size < MIN_READY_ACCOUNTS) reasons.push("insufficient_accounts");
  if (successRate !== null && settled >= MIN_JUDGED_ANSWERS && successRate < MIN_READY_SUCCESS_RATE) reasons.push("insufficient_success_rate");

  return {
    is_ready: reasons.length === 0,
    software_trust_hosts: hosts.length,
    distinct_accounts: distinctAccounts.size,
    success_rate: successRate,
    completed_jobs: outcome.completed,
    failed_jobs: outcome.failed,
    settled_jobs: settled,
    reasons,
  };
}

export function evaluateReadiness(input: {
  catalog: { id: string }[];
  hosts: Host[];
  reliability: JobReliability[];
  now: number;
}): NetworkReadiness {
  const { catalog, hosts, reliability, now } = input;

  const trustedOnline = hosts.filter(
    (h) => hostOnline(h.last_heartbeat_at, now) && isSoftwareTrustOrBetter(h.trust_level),
  );
  const resident = trustedOnline.map((h) => ({ host: h, models: hostResidentModels(h) }));

  const outcomeByModel = new Map<string, Outcome>();
  let networkCompleted = 0;
  let networkFailed = 0;
  for (const row of reliability) {
    outcomeByModel.set(row.model, { completed: row.completed, failed: row.failed });
    networkCompleted += row.completed;
    networkFailed += row.failed;
  }

  const models: ModelReadiness[] = catalog.map((model) => {
    const modelHosts = resident.filter((a) => modelsMatch(a.models, model.id)).map((a) => a.host);
    const outcome = outcomeByModel.get(model.id) ?? { completed: 0, failed: 0 };
    const e = evaluate(modelHosts, outcome);
    return { model: model.id, ...e };
  });

  const network = evaluate(trustedOnline, { completed: networkCompleted, failed: networkFailed });

  return {
    is_ready: network.is_ready,
    thresholds: {
      min_hosts: MIN_READY_HOSTS,
      min_accounts: MIN_READY_ACCOUNTS,
      min_success_rate: MIN_READY_SUCCESS_RATE,
      window_ms: READY_SUCCESS_WINDOW_MS,
    },
    software_trust_hosts: network.software_trust_hosts,
    distinct_accounts: network.distinct_accounts,
    success_rate: network.success_rate,
    completed_jobs: network.completed_jobs,
    failed_jobs: network.failed_jobs,
    settled_jobs: network.settled_jobs,
    reasons: network.reasons,
    models,
  };
}

export async function computeNetworkReadiness(store: NeuronpoolStore, now: number): Promise<NetworkReadiness> {
  const since = now - READY_SUCCESS_WINDOW_MS;
  const [catalog, hosts, reliability] = await Promise.all([
    store.listEnabledModels(),
    store.listHosts(),
    store.reliabilityByModel(since),
  ]);
  return evaluateReadiness({ catalog, hosts, reliability, now });
}

export function readinessByModel(readiness: NetworkReadiness): Map<string, boolean> {
  return new Map(readiness.models.map((m) => [m.model, m.is_ready]));
}
