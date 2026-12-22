import { modelsMatch } from "@neuronpool/shared";
import type { NeuronpoolStore } from "../storage/store";
import type { Host, JobLatency, JobReliability } from "../types";
import { sharesWithStrangers } from "../hosts/sharing";

export const SLO_WINDOW_MS = {
  "7d": 7 * 24 * 60 * 60 * 1000,
  "30d": 30 * 24 * 60 * 60 * 1000,
} as const;

export type SloWindowKey = keyof typeof SLO_WINDOW_MS;

export const SLO_WINDOW_KEYS: readonly SloWindowKey[] = ["7d", "30d"];

export const SLO_SUCCESS_TARGET = 0.95;

export { rankedAt as percentile } from "./latency";

export type SloLatency = {
  p50_ms: number | null;
  p95_ms: number | null;
  samples: number;
};

export type SloWindowStats = {
  completed_jobs: number;
  failed_jobs: number;
  settled_jobs: number;
  success_rate: number | null;
  latency: SloLatency;
  meets_success_slo: boolean;
};

export type ModelSlo = {
  model: string;
  online_hosts: number;
  windows: Record<SloWindowKey, SloWindowStats>;
};

export type NetworkSlo = {
  generated_at: number;
  targets: { success_rate: number };
  window_ms: Record<SloWindowKey, number>;
  online_hosts: number;
  windows: Record<SloWindowKey, SloWindowStats>;
  models: ModelSlo[];
};

export type SloWindowInput = {
  reliability: JobReliability[];
  latencies: JobLatency[];
};

function parseModels(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((m): m is string => typeof m === "string") : [];
  } catch {
    return [];
  }
}

function windowStats(completed: number, failed: number, latency: JobLatency | undefined): SloWindowStats {
  const settled = completed + failed;
  const success_rate = settled > 0 ? completed / settled : null;
  return {
    completed_jobs: completed,
    failed_jobs: failed,
    settled_jobs: settled,
    success_rate,
    latency: { p50_ms: latency?.p50_ms ?? null, p95_ms: latency?.p95_ms ?? null, samples: latency?.samples ?? 0 },
    meets_success_slo: success_rate !== null && success_rate >= SLO_SUCCESS_TARGET,
  };
}

export function evaluateSlo(input: {
  catalog: { id: string }[];
  hosts: Host[];
  now: number;
  windows: Record<SloWindowKey, SloWindowInput>;
}): NetworkSlo {
  const { catalog, hosts, now, windows } = input;

  const online = hosts.filter((h) => sharesWithStrangers(h, now));
  const advertised = online.map((h) => parseModels(h.models_json));

  const relByWindow = {} as Record<SloWindowKey, Map<string, JobReliability>>;
  const latByWindow = {} as Record<SloWindowKey, Map<string | null, JobLatency>>;
  for (const key of SLO_WINDOW_KEYS) {
    const rel = new Map<string, JobReliability>();
    for (const row of windows[key].reliability) rel.set(row.model, row);
    relByWindow[key] = rel;
    latByWindow[key] = new Map(windows[key].latencies.map((row) => [row.model, row]));
  }

  const models: ModelSlo[] = catalog.map((model) => {
    const online_hosts = advertised.filter((list) => modelsMatch(list, model.id)).length;
    const windowsOut = {} as Record<SloWindowKey, SloWindowStats>;
    for (const key of SLO_WINDOW_KEYS) {
      const rel = relByWindow[key].get(model.id);
      const lat = latByWindow[key].get(model.id);
      windowsOut[key] = windowStats(rel?.completed ?? 0, rel?.failed ?? 0, lat);
    }
    return { model: model.id, online_hosts, windows: windowsOut };
  });

  const networkWindows = {} as Record<SloWindowKey, SloWindowStats>;
  for (const key of SLO_WINDOW_KEYS) {
    let completed = 0;
    let failed = 0;
    for (const row of windows[key].reliability) {
      completed += row.completed;
      failed += row.failed;
    }
    networkWindows[key] = windowStats(completed, failed, latByWindow[key].get(null));
  }

  return {
    generated_at: now,
    targets: { success_rate: SLO_SUCCESS_TARGET },
    window_ms: { "7d": SLO_WINDOW_MS["7d"], "30d": SLO_WINDOW_MS["30d"] },
    online_hosts: online.length,
    windows: networkWindows,
    models,
  };
}

export async function computeNetworkSlo(store: NeuronpoolStore, now: number): Promise<NetworkSlo> {
  return (await networkSlo(store, now)).slo;
}

export async function networkSlo(store: NeuronpoolStore, now: number): Promise<{ slo: NetworkSlo; hosts: Host[] }> {
  const since7 = now - SLO_WINDOW_MS["7d"];
  const since30 = now - SLO_WINDOW_MS["30d"];
  const [catalog, hosts, reliability7, reliability30, latency7, latency30] = await Promise.all([
    store.listEnabledModels(),
    store.listHosts(),
    store.reliabilityByModel(since7),
    store.reliabilityByModel(since30),
    store.latencyByModel(since7),
    store.latencyByModel(since30),
  ]);
  const slo = evaluateSlo({
    catalog,
    hosts,
    now,
    windows: {
      "7d": { reliability: reliability7, latencies: latency7 },
      "30d": { reliability: reliability30, latencies: latency30 },
    },
  });
  return { slo, hosts };
}
