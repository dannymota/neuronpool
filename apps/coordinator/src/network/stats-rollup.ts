import { hostOnline, USD_MICRO } from "@neuronpool/shared";
import type { NeuronpoolStore } from "../storage/store";
import type { Host, OrgModelUsage, UsageSummary } from "../types";

export const DAY_MS = 24 * 60 * 60 * 1000;
export const WINDOW_7D_MS = 7 * DAY_MS;
export const WINDOW_30D_MS = 30 * DAY_MS;

export const DEFAULT_CLOUD_USD_PER_MTOK = 5;

export type CloudPriceMap = Record<string, number>;

export type WindowUsage = UsageSummary & { total_tokens: number };

export type ModelSavings = {
  model: string;
  jobs: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  spend_microusd: number;
  cloud_microusd: number;
  saved_microusd: number;
  cloud_usd_per_mtok: number;
};

export type OrgPilotRollup = {
  org_id: string;
  until: number;
  endpoints: { enrolled: number; online: number; edr: number };
  usage_7d: WindowUsage;
  usage_30d: WindowUsage;
  in_tenant_7d: WindowUsage;
  in_tenant_30d: WindowUsage;
  zero_egress_jobs_7d: number;
  zero_egress_jobs_30d: number;
  savings_30d: {
    models: ModelSavings[];
    spend_microusd: number;
    cloud_microusd: number;
    saved_microusd: number;
  };
};

export function emptyUsage(): WindowUsage {
  return { jobs: 0, prompt_tokens: 0, completion_tokens: 0, spend_microusd: 0, total_tokens: 0 };
}

export function withTotal(summary: UsageSummary): WindowUsage {
  return {
    ...summary,
    total_tokens: summary.prompt_tokens + summary.completion_tokens,
  };
}

export function parseUsdPerMtok(raw: unknown, fallback = DEFAULT_CLOUD_USD_PER_MTOK): number {
  const n = typeof raw === "number" ? raw : Number.parseFloat(String(raw ?? ""));
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.round(n * 100) / 100;
}

export function parseCloudPrices(raw: string | null | undefined): CloudPriceMap {
  if (!raw) return {};
  try {
    const decoded = decodeURIComponent(raw);
    const parsed: unknown = JSON.parse(decoded);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: CloudPriceMap = {};
    for (const [model, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!model.trim()) continue;
      out[model] = parseUsdPerMtok(value);
    }
    return out;
  } catch {
    return {};
  }
}

export function encodeCloudPrices(prices: CloudPriceMap): string {
  return encodeURIComponent(JSON.stringify(prices));
}

export function cloudCostMicrousd(totalTokens: number, usdPerMtok: number): number {
  if (totalTokens <= 0 || usdPerMtok <= 0) return 0;
  return Math.round((totalTokens / 1_000_000) * usdPerMtok * USD_MICRO);
}

const insideOnly = (rows: OrgModelUsage[]) => rows.filter((row) => row.inside);

function total(rows: UsageSummary[]): WindowUsage {
  const summary = emptyUsage();
  for (const row of rows) {
    summary.jobs += row.jobs;
    summary.prompt_tokens += row.prompt_tokens;
    summary.completion_tokens += row.completion_tokens;
    summary.spend_microusd += row.spend_microusd;
  }
  summary.total_tokens = summary.prompt_tokens + summary.completion_tokens;
  return summary;
}

function savingsOf(rows: OrgModelUsage[], prices: CloudPriceMap): OrgPilotRollup["savings_30d"] {
  const byModel = new Map<string, OrgModelUsage[]>();
  for (const row of rows) byModel.set(row.model, [...(byModel.get(row.model) ?? []), row]);
  const models: ModelSavings[] = [...byModel.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([model, parts]) => {
      const row = total(parts);
      const usdPerMtok = prices[model] ?? DEFAULT_CLOUD_USD_PER_MTOK;
      const cloud = cloudCostMicrousd(row.total_tokens, usdPerMtok);
      return {
        model,
        jobs: row.jobs,
        prompt_tokens: row.prompt_tokens,
        completion_tokens: row.completion_tokens,
        total_tokens: row.total_tokens,
        spend_microusd: row.spend_microusd,
        cloud_microusd: cloud,
        saved_microusd: cloud - row.spend_microusd,
        cloud_usd_per_mtok: usdPerMtok,
      };
    });
  return {
    models,
    spend_microusd: models.reduce((s, m) => s + m.spend_microusd, 0),
    cloud_microusd: models.reduce((s, m) => s + m.cloud_microusd, 0),
    saved_microusd: models.reduce((s, m) => s + m.saved_microusd, 0),
  };
}

export function endpointCounts(hosts: Host[], now: number): OrgPilotRollup["endpoints"] {
  let online = 0;
  let edr = 0;
  for (const h of hosts) {
    if (hostOnline(h.last_heartbeat_at, now)) online += 1;
    if ((h.trust_level ?? "none") === "edr") edr += 1;
  }
  return { enrolled: hosts.length, online, edr };
}

export async function rollupOrgPilot(
  store: NeuronpoolStore,
  orgId: string,
  now: number,
  prices: CloudPriceMap = {},
): Promise<OrgPilotRollup> {
  const since7 = now - WINDOW_7D_MS;
  const since30 = now - WINDOW_30D_MS;
  const [hosts, week, month] = await Promise.all([store.listHostsForOrg(orgId), store.orgUsageByModel(orgId, since7), store.orgUsageByModel(orgId, since30)]);
  const inside7 = total(insideOnly(week));
  const inside30 = total(insideOnly(month));
  return {
    org_id: orgId,
    until: now,
    endpoints: endpointCounts(hosts, now),
    usage_7d: total(week),
    usage_30d: total(month),
    in_tenant_7d: inside7,
    in_tenant_30d: inside30,
    zero_egress_jobs_7d: inside7.jobs,
    zero_egress_jobs_30d: inside30.jobs,
    savings_30d: savingsOf(month, prices),
  };
}
