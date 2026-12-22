import { LEVEL_NAMES } from "@/lib/levels";
import { TRUST_LEVELS, modelsMatch, type TrustLevel } from "@neuronpool/shared";
import type { App, AppDeps } from "../http";
import { networkSlo, percentile, type ModelSlo, type NetworkSlo } from "../network/slo";
import type { HostSpeed } from "../jobs/speed";
import type { Host } from "../types";
import Speed, { type SpeedProps } from "@/pages/speed";
import { countCopy, modelCopy, originOf, shareCopy, sitePage, waitCopy } from "./view";
import { sharesWithStrangers } from "../hosts/sharing";

export const BENCHMARKS_CACHE_CONTROL = "public, max-age=300";

export type TrustTierBench = {
  trust: TrustLevel;
  host_count: number;
  ttft_p50_ms: number | null;
  ttft_p95_ms: number | null;
  tps_p50: number | null;
};

export type ModelBench = {
  model: string;
  online_hosts: number;
  success_7d: number | null;
  latency_p50_ms: number | null;
  latency_p95_ms: number | null;
  latency_samples: number;
  tiers: TrustTierBench[];
};

export type BenchmarkReport = {
  generated_at: number;
  online_hosts: number;
  sparse: boolean;
  models: ModelBench[];
};

function parseModels(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((m): m is string => typeof m === "string") : [];
  } catch {
    return [];
  }
}

function finiteSamples(values: Array<number | null | undefined>): number[] {
  return values.filter((n): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0);
}

function trustOf(host: Host): TrustLevel {
  return host.trust_level ?? "none";
}

function tierFor(hosts: Host[], model: string, trust: TrustLevel, speeds: HostSpeed[]): TrustTierBench {
  const matching = hosts.filter((h) => trustOf(h) === trust && modelsMatch(parseModels(h.models_json), model));
  const ids = new Set(matching.map((h) => h.id));
  const measured = speeds.filter((row) => row.model === model && ids.has(row.host_id));
  const ttft = finiteSamples(measured.map((row) => row.first_ms)).sort((a, b) => a - b);
  const tps = finiteSamples(measured.map((row) => row.tps)).sort((a, b) => a - b);
  return {
    trust,
    host_count: matching.length,
    ttft_p50_ms: percentile(ttft, 50),
    ttft_p95_ms: percentile(ttft, 95),
    tps_p50: percentile(tps, 50),
  };
}

function modelBench(model: ModelSlo, onlineHosts: Host[], speeds: HostSpeed[]): ModelBench {
  const w7 = model.windows["7d"];
  return {
    model: model.model,
    online_hosts: model.online_hosts,
    success_7d: w7.success_rate,
    latency_p50_ms: w7.latency.p50_ms,
    latency_p95_ms: w7.latency.p95_ms,
    latency_samples: w7.latency.samples,
    tiers: TRUST_LEVELS.map((trust) => tierFor(onlineHosts, model.model, trust, speeds)),
  };
}

export function evaluateBenchmarks(input: { slo: NetworkSlo; hosts: Host[]; speeds: HostSpeed[]; now: number }): BenchmarkReport {
  const online = input.hosts.filter((h) => sharesWithStrangers(h, input.now));
  const settled = input.slo.windows["7d"].settled_jobs;
  return {
    generated_at: input.slo.generated_at,
    online_hosts: input.slo.online_hosts,
    sparse: settled === 0 && input.slo.online_hosts === 0,
    models: input.slo.models.map((model) => modelBench(model, online, input.speeds)),
  };
}

function tokensCopy(tps: number | null): string {
  return tps == null ? "" : String(Math.round(tps * 10) / 10);
}

export function speedView(report: BenchmarkReport): SpeedProps {
  return {
    models: report.models
      .filter((model) => model.online_hosts > 0 || model.latency_samples > 0)
      .map((model) => ({
        id: model.model,
        name: modelCopy(model.model),
        about: [
          countCopy(model.online_hosts, "computer"),
          model.success_7d == null ? null : `${shareCopy(model.success_7d)} answered`,
          model.latency_p50_ms == null ? null : `a full answer takes about ${waitCopy(model.latency_p50_ms)}`,
        ]
          .filter(Boolean)
          .join(", "),
        tiers: model.tiers
          .filter((tier) => tier.host_count > 0)
          .map((tier) => ({ level: LEVEL_NAMES[tier.trust], computers: tier.host_count, first: waitCopy(tier.ttft_p50_ms), slow: waitCopy(tier.ttft_p95_ms), words: tokensCopy(tier.tps_p50) })),
      })),
  };
}

export function benchmarksPageHtml(report: BenchmarkReport, origin: string): string {
  return sitePage("speed", Speed, speedView(report), {
    title: "Speed",
    description: "How fast network computers on NeuronPool answer, for each open model, measured on real requests.",
    path: "/benchmarks",
    origin,
  });
}

export function registerBenchmarksPage(app: App, deps: AppDeps) {
  app.get("/benchmarks", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const [{ slo, hosts }, speeds] = await Promise.all([networkSlo(store, now), store.hostSpeeds("public")]);
    const report = evaluateBenchmarks({ slo, hosts, speeds, now });
    c.header("Cache-Control", BENCHMARKS_CACHE_CONTROL);
    return c.html(benchmarksPageHtml(report, originOf(c)));
  });
}
