import { modelsMatch, OFFLINE_AFTER_MS } from "@neuronpool/shared";
import type { CatalogModel } from "../catalog";
import type { NeuronpoolStore } from "../storage/store";
import type { Host, ModelDemand } from "../types";
import { sharesWithStrangers } from "../hosts/sharing";

export const HOUR_MS = 60 * 60 * 1000;
export function hourBucket(ts: number): number {
  return Math.floor(ts / HOUR_MS) * HOUR_MS;
}

const SETTLES_WITHIN_MS = 10 * 60 * 1000;

export async function runDemandRollup({ store, now }: { store: NeuronpoolStore; now: number }): Promise<ModelDemand[]> {
  const hour = hourBucket(now);
  const oldest = hour - DEMAND_WINDOW_MS;
  const counted = Math.max(0, ...(await store.listModelDemandSince(oldest)).map((row) => row.updated_at));
  const from = Math.min(hour, Math.max(oldest, hourBucket(counted - SETTLES_WITHIN_MS)));
  const [counts, open] = await Promise.all([store.countDemand(from), store.countOpenQuestions()]);
  const waiting = new Map(open.map((row) => [row.model, row.open]));
  const waitingOnly = open.filter((row) => !counts.some((count) => count.model === row.model && count.hour === hour)).map(({ model }) => ({ model, hour, requests: 0, unmet: 0, open: 0 }));
  const online = waiting.size > 0 ? (await store.listHostsOnline(now - OFFLINE_AFTER_MS)).filter((host) => sharesWithStrangers(host, now)).map((host) => advertisedModels(host.models_json)) : [];
  const rows = [...counts, ...waitingOnly].map(({ model, hour: asked, requests, unmet, open: unanswered }): ModelDemand => {
    const served = online.some((models) => modelsMatch(models, model));
    return { model, hour: asked, requests, unmet: served ? unmet : unmet + unanswered, queue_depth: asked === hour ? (waiting.get(model) ?? 0) : 0, updated_at: now };
  });
  await store.saveModelDemand(rows);
  return rows;
}

export const DEMAND_WINDOW_MS = 24 * HOUR_MS;
export const RECOMMENDATION_LIMIT = 5;

export type FoldedDemand = {
  model: string;
  requests: number;
  unmet: number;
  queue_depth: number;
};

export type ModelRecommendation = {
  model: string;
  score: number;
  unmet: number;
  requests: number;
  queue_depth: number;
  min_ram_gb: number | null;
  hosts_online: number;
  fits_ram: boolean;
};

export function hostRamGb(hardwareJson: string | null | undefined): number {
  if (!hardwareJson) return 0;
  try {
    const parsed = JSON.parse(hardwareJson) as { ram_gb?: unknown };
    const ram = Number(parsed.ram_gb);
    return Number.isFinite(ram) && ram > 0 ? ram : 0;
  } catch {
    return 0;
  }
}

export function modelFitsHostRam(minRamGb: number | null | undefined, ramGb: number): boolean {
  if (minRamGb == null || minRamGb <= 0) return true;
  return ramGb >= minRamGb;
}

export function isOversupplied(unmet: number, hostsOnline: number): boolean {
  return hostsOnline > 0 && unmet <= 0;
}

export function recommendationScore(unmet: number, fitsRam: boolean, hostsOnline: number): number {
  if (!fitsRam || unmet <= 0 || isOversupplied(unmet, hostsOnline)) return 0;
  return unmet / (1 + Math.max(0, hostsOnline));
}

export function foldDemand(rows: ModelDemand[]): FoldedDemand[] {
  const map = new Map<string, FoldedDemand & { hour: number }>();
  for (const { turned_away: turnedAway = 0, ...counted } of rows) {
    const row = { ...counted, requests: counted.requests + turnedAway, unmet: counted.unmet + turnedAway };
    const existing = map.get(row.model);
    if (!existing) {
      map.set(row.model, {
        model: row.model,
        requests: row.requests,
        unmet: row.unmet,
        queue_depth: row.queue_depth,
        hour: row.hour,
      });
      continue;
    }
    existing.requests += row.requests;
    existing.unmet += row.unmet;
    if (row.hour >= existing.hour) {
      existing.queue_depth = row.queue_depth;
      existing.hour = row.hour;
    }
  }
  return [...map.values()].map(({ hour: _hour, ...rest }) => rest);
}

export function advertisedModels(modelsJson: string): string[] {
  try {
    const parsed: unknown = JSON.parse(modelsJson);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
  } catch {
    return [];
  }
}

export function supplyByModel(hosts: Host[], now: number): Map<string, number> {
  const supply = new Map<string, number>();
  for (const host of hosts) {
    if (!sharesWithStrangers(host, now)) continue;
    for (const model of advertisedModels(host.models_json)) {
      supply.set(model, (supply.get(model) ?? 0) + 1);
    }
  }
  return supply;
}

export function scoreRecommendations(opts: {
  demand: ModelDemand[];
  catalog: CatalogModel[];
  hostRamGb: number;
  supply: Map<string, number>;
  has?: string[];
  limit?: number;
}): ModelRecommendation[] {
  const folded = new Map(foldDemand(opts.demand).map((row) => [row.model, row]));
  const ranked: ModelRecommendation[] = [];
  for (const model of opts.catalog) {
    if (modelsMatch(opts.has ?? [], model.id)) continue;
    const demand = folded.get(model.id) ?? { model: model.id, requests: 0, unmet: 0, queue_depth: 0 };
    const hostsOnline = opts.supply.get(model.id) ?? 0;
    const fits = modelFitsHostRam(model.min_ram_gb, opts.hostRamGb);
    const score = recommendationScore(demand.unmet, fits, hostsOnline);
    if (score <= 0) continue;
    ranked.push({
      model: model.id,
      score,
      unmet: demand.unmet,
      requests: demand.requests,
      queue_depth: demand.queue_depth,
      min_ram_gb: model.min_ram_gb,
      hosts_online: hostsOnline,
      fits_ram: fits,
    });
  }
  ranked.sort(
    (a, b) => b.score - a.score || b.unmet - a.unmet || (a.model < b.model ? -1 : a.model > b.model ? 1 : 0),
  );
  const limit = opts.limit ?? RECOMMENDATION_LIMIT;
  return ranked.slice(0, Math.max(0, limit));
}

export async function recommendForHost(
  store: NeuronpoolStore,
  host: Host,
  now: number,
  opts: { limit?: number; windowMs?: number } = {},
): Promise<ModelRecommendation[]> {
  const windowMs = opts.windowMs ?? DEMAND_WINDOW_MS;
  const demand = await store.listModelDemandSince(hourBucket(now - windowMs));
  if (!demand.some((row) => row.unmet > 0)) return [];
  const [catalog, hosts] = await Promise.all([store.listEnabledModels(), store.listHostsOnline(now - OFFLINE_AFTER_MS)]);
  return scoreRecommendations({
    demand,
    catalog,
    hostRamGb: hostRamGb(host.hardware_json),
    supply: supplyByModel(hosts, now),
    has: advertisedModels(host.models_json),
    limit: opts.limit,
  });
}
