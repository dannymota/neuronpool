import { OFFLINE_AFTER_MS, boundedHardware, modelsMatch } from "@neuronpool/shared";
import { latestBlessedBuildForPlatform } from "../hosts/blessed";
import { hostPseudonym } from "../jobs/job-hub";
import { isPublicEligible, reputationBand, type ReputationBand } from "../hosts/reputation";
import type { NeuronpoolStore } from "../storage/store";
import type { BlessedBuild, Host, HostChallenge, Job, PublicQuestion } from "../types";
import { offeredToStrangers, sharesWithStrangers, shownToStrangers } from "../hosts/sharing";

export type PublicLastJob = {
  status: Job["status"];
  model: string;
  created_at: number;
  completed_at: number | null;
  os: Host["os"] | null;
  runner: string | null;
};

export type PublicMarketplaceStats = {
  online_hosts: number;
  last_job: PublicLastJob | null;
};

export function toPublicLastJob(job: PublicQuestion, host: Host | null): PublicLastJob {
  return {
    status: job.status,
    model: job.model,
    created_at: job.created_at,
    completed_at: job.completed_at,
    os: host?.os ?? null,
    runner: host?.runner ?? null,
  };
}

export function publicStatsPayload(stats: PublicMarketplaceStats): PublicMarketplaceStats {
  return {
    online_hosts: Number.isFinite(stats.online_hosts) ? Math.max(0, Math.floor(stats.online_hosts)) : 0,
    last_job: stats.last_job
      ? {
          status: stats.last_job.status,
          model: stats.last_job.model,
          created_at: stats.last_job.created_at,
          completed_at: stats.last_job.completed_at,
          os: stats.last_job.os,
          runner: stats.last_job.runner,
        }
      : null,
  };
}

export async function loadMarketplaceStats(store: NeuronpoolStore, now: number): Promise<PublicMarketplaceStats> {
  const hosts = await store.listHostsOnline(now - OFFLINE_AFTER_MS);
  const online_hosts = hosts.filter((h) => offeredToStrangers(h) && sharesWithStrangers(h, now)).length;
  const job = await store.latestPublicQuestion();
  const host = job?.host_id ? await store.getHost(job.host_id) : null;
  return publicStatsPayload({
    online_hosts,
    last_job: job ? toPublicLastJob(job, host) : null,
  });
}

type ReportedGpu = { vendor?: string; model?: string; vram_gb?: number };
type ReportedHardware = { arch?: string; cpu?: string; ram_gb?: number; gpus?: ReportedGpu[] };

export type PublicChipCount = { chip: string; count: number };
export type PublicVramBucket = { bucket: string; count: number };

export type PublicHardwareInventory = {
  gpu_count: number;
  total_vram_gb: number;
  cpu_only_hosts: number;
  chips: PublicChipCount[];
  vram_buckets: PublicVramBucket[];
};

export type PublicModelProviders = { model: string; providers: number };

export type PublicStatsSample = { t: number; online_hosts: number; gpu_count: number };

export type PublicNetworkStats = {
  online_hosts: number;
  total_hosts: number;
  hardware: PublicHardwareInventory;
  models: PublicModelProviders[];
  series: PublicStatsSample[];
};

const VRAM_TIERS: readonly { bucket: string; min: number; max: number }[] = [
  { bucket: "<8", min: 0, max: 8 },
  { bucket: "8-15", min: 8, max: 16 },
  { bucket: "16-23", min: 16, max: 24 },
  { bucket: "24-47", min: 24, max: 48 },
  { bucket: "48+", min: 48, max: Infinity },
];

function vramBucket(vramGb: number): string | null {
  if (!Number.isFinite(vramGb) || vramGb <= 0) return null;
  for (const tier of VRAM_TIERS) {
    if (vramGb >= tier.min && vramGb < tier.max) return tier.bucket;
  }
  return null;
}

export const PUBLIC_CHIPS_MAX = 20;

function parseHardware(raw: string | null | undefined): ReportedHardware | null {
  if (!raw) return null;
  try {
    return boundedHardware(JSON.parse(raw)) as ReportedHardware | null;
  } catch {
    return null;
  }
}

function parseModels(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((m): m is string => typeof m === "string") : [];
  } catch {
    return [];
  }
}

export function hardwareInventory(onlineHosts: Host[]): PublicHardwareInventory {
  let gpu_count = 0;
  let total_vram_gb = 0;
  let cpu_only_hosts = 0;
  const chipCounts = new Map<string, number>();
  const bucketCounts = new Map<string, number>();

  for (const host of onlineHosts) {
    const hw = parseHardware(host.hardware_json);
    const gpus = Array.isArray(hw?.gpus) ? hw!.gpus : [];
    if (gpus.length === 0) {
      cpu_only_hosts += 1;
      continue;
    }
    for (const gpu of gpus) {
      gpu_count += 1;
      const chip = typeof gpu.model === "string" && gpu.model.trim() ? gpu.model.trim() : String(gpu.vendor ?? "GPU");
      chipCounts.set(chip, (chipCounts.get(chip) ?? 0) + 1);
      const vram = Number(gpu.vram_gb ?? 0);
      if (Number.isFinite(vram) && vram > 0) total_vram_gb += Math.round(vram);
      const bucket = vramBucket(vram);
      if (bucket) bucketCounts.set(bucket, (bucketCounts.get(bucket) ?? 0) + 1);
    }
  }

  const chips = [...chipCounts.entries()]
    .map(([chip, count]) => ({ chip, count }))
    .sort((a, b) => b.count - a.count || (a.chip < b.chip ? -1 : a.chip > b.chip ? 1 : 0))
    .slice(0, PUBLIC_CHIPS_MAX);
  const vram_buckets = VRAM_TIERS.filter((t) => bucketCounts.has(t.bucket)).map((t) => ({
    bucket: t.bucket,
    count: bucketCounts.get(t.bucket)!,
  }));

  return { gpu_count, total_vram_gb, cpu_only_hosts, chips, vram_buckets };
}

export function modelProviderCounts(onlineHosts: Host[], models: { id: string }[]): PublicModelProviders[] {
  const advertised = onlineHosts.map((h) => parseModels(h.models_json));
  return models
    .map((model) => ({
      model: model.id,
      providers: advertised.filter((list) => modelsMatch(list, model.id)).length,
    }))
    .filter((row) => row.providers > 0)
    .sort((a, b) => b.providers - a.providers || (a.model < b.model ? -1 : a.model > b.model ? 1 : 0));
}

export const STATS_SERIES_KEY = "stats:series:v1";
export const SERIES_MINUTE_MS = 60_000;
export const SERIES_WINDOW_MS = 30 * SERIES_MINUTE_MS;
const SERIES_MAX_SAMPLES = 30;

function minuteStart(now: number): number {
  return Math.floor(now / SERIES_MINUTE_MS) * SERIES_MINUTE_MS;
}

function withinWindow(sample: PublicStatsSample, now: number): boolean {
  return (
    typeof sample?.t === "number" &&
    Number.isFinite(sample.t) &&
    sample.t > now - SERIES_WINDOW_MS &&
    sample.t <= minuteStart(now)
  );
}

async function readRawSeries(kv: KVNamespace | undefined | null): Promise<PublicStatsSample[]> {
  if (!kv) return [];
  try {
    const raw = await kv.get(STATS_SERIES_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as PublicStatsSample[]) : [];
  } catch {
    return [];
  }
}

export async function readStatsSeries(kv: KVNamespace | undefined | null, now: number): Promise<PublicStatsSample[]> {
  const raw = await readRawSeries(kv);
  return raw
    .filter((s) => withinWindow(s, now))
    .sort((a, b) => a.t - b.t)
    .slice(-SERIES_MAX_SAMPLES);
}

export async function recordStatsSample(
  kv: KVNamespace | undefined | null,
  now: number,
  sample: { online_hosts: number; gpu_count: number },
): Promise<void> {
  if (!kv) return;
  const minute = minuteStart(now);
  const next: PublicStatsSample = {
    t: minute,
    online_hosts: Math.max(0, Math.floor(sample.online_hosts)),
    gpu_count: Math.max(0, Math.floor(sample.gpu_count)),
  };
  try {
    const raw = await readRawSeries(kv);
    const current = raw.find((s) => s.t === minute);
    if (current && current.online_hosts === next.online_hosts && current.gpu_count === next.gpu_count) return;
    const existing = raw.filter((s) => withinWindow(s, now) && s.t !== minute);
    const merged = [...existing, next].sort((a, b) => a.t - b.t).slice(-SERIES_MAX_SAMPLES);
    await kv.put(STATS_SERIES_KEY, JSON.stringify(merged));
  } catch {
  }
}

export async function loadNetworkStats(
  store: NeuronpoolStore,
  now: number,
  series: PublicStatsSample[] = [],
): Promise<PublicNetworkStats> {
  const hosts = (await store.listHosts()).filter(offeredToStrangers);
  const online = hosts.filter((h) => sharesWithStrangers(h, now));
  const models = await store.listEnabledModels();
  return {
    online_hosts: online.length,
    total_hosts: hosts.length,
    hardware: hardwareInventory(online.filter(isPublicEligible)),
    models: modelProviderCounts(online, models),
    series,
  };
}

export async function recordNetworkStatsSample(
  store: NeuronpoolStore,
  kv: KVNamespace | undefined | null,
  now: number,
): Promise<void> {
  if (!kv) return;
  const stats = await loadNetworkStats(store, now);
  await recordStatsSample(kv, now, { online_hosts: stats.online_hosts, gpu_count: stats.hardware.gpu_count });
}

export function pseudonym(prefix: string, id: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < id.length; i++) {
    hash ^= id.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${prefix}-${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

function hostGpuTotals(host: Host): { gpus: number; vram_gb: number } {
  const hw = parseHardware(host.hardware_json);
  const gpus = Array.isArray(hw?.gpus) ? hw!.gpus : [];
  let vram_gb = 0;
  for (const gpu of gpus) {
    const vram = Number(gpu.vram_gb ?? 0);
    if (Number.isFinite(vram) && vram > 0) vram_gb += Math.round(vram);
  }
  return { gpus: gpus.length, vram_gb };
}

export type PublicLeaderboardHost = {
  id: string;
  os: Host["os"];
  runner: string;
  gpus: number;
  vram_gb: number;
  models: number;
};

export type PublicLeaderboardPool = {
  id: string;
  hosts_online: number;
  hosts_total: number;
};

export type PublicLeaderboard = {
  hosts: PublicLeaderboardHost[];
  pools: PublicLeaderboardPool[];
};

export const LEADERBOARD_DEFAULT_LIMIT = 10;
export const LEADERBOARD_MAX_LIMIT = 50;

function clampLimit(limit: number | undefined): number {
  if (!Number.isFinite(limit ?? NaN)) return LEADERBOARD_DEFAULT_LIMIT;
  return Math.max(1, Math.min(LEADERBOARD_MAX_LIMIT, Math.floor(limit!)));
}

export async function loadLeaderboard(
  store: NeuronpoolStore,
  now: number,
  limit: number = LEADERBOARD_DEFAULT_LIMIT,
): Promise<PublicLeaderboard> {
  const take = clampLimit(limit);
  const hosts = (await store.listHosts()).filter(offeredToStrangers);
  const onlineById = new Map<string, Host>();
  for (const host of hosts) if (sharesWithStrangers(host, now)) onlineById.set(host.id, host);

  const hostRows: PublicLeaderboardHost[] = [...onlineById.values()]
    .filter(isPublicEligible)
    .map((host) => {
      const { gpus, vram_gb } = hostGpuTotals(host);
      return {
        id: pseudonym("host", host.id),
        os: host.os,
        runner: host.runner,
        gpus,
        vram_gb,
        models: parseModels(host.models_json).length,
      };
    })
    .sort(
      (a, b) =>
        b.vram_gb - a.vram_gb ||
        b.gpus - a.gpus ||
        b.models - a.models ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    )
    .slice(0, take);

  const pools = await store.listPools();
  const attached = await store.hostsOfPools(pools.map((pool) => pool.id));
  const poolRows: PublicLeaderboardPool[] = pools
    .map((pool) => {
      const hostIds = attached.get(pool.id)!;
      const hosts_online = hostIds.filter((id) => onlineById.has(id)).length;
      return { id: pseudonym("pool", pool.id), hosts_online, hosts_total: hostIds.length };
    })
    .sort(
      (a, b) =>
        b.hosts_online - a.hosts_online ||
        b.hosts_total - a.hosts_total ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    )
    .slice(0, take);

  return { hosts: hostRows, pools: poolRows };
}

export type PublicNetworkTotals = {
  online_hosts: number;
  total_hosts: number;
  pools: number;
  gpus: number;
  total_vram_gb: number;
  models_available: number;
};

export async function loadNetworkTotals(store: NeuronpoolStore, now: number): Promise<PublicNetworkTotals> {
  const hosts = (await store.listHosts()).filter(offeredToStrangers);
  const online = hosts.filter((h) => sharesWithStrangers(h, now));
  const models = await store.listEnabledModels();
  const pools = await store.listPools();
  const hardware = hardwareInventory(online.filter(isPublicEligible));
  return {
    online_hosts: online.length,
    total_hosts: hosts.length,
    pools: pools.length,
    gpus: hardware.gpu_count,
    total_vram_gb: hardware.total_vram_gb,
    models_available: modelProviderCounts(online, models).length,
  };
}

export type PublicHostAttestation = {
  host: string;
  os: Host["os"];
  trust_level: NonNullable<Host["trust_level"]>;
  build_hash: string | null;
  version: string | null;
  sign_pubkey: string | null;
  last_challenge_at: number | null;
  reputation_band: ReputationBand["kind"];
};

function hostReleasePlatform(host: Host): string {
  if (host.os === "macos") return host.arch === "x64" ? "darwin-x64" : "darwin-arm64";
  if (host.os === "windows") return "windows-x64";
  return host.arch === "arm64" ? "linux-arm64" : "linux-x64";
}

export async function toPublicHostAttestation(
  host: Host,
  challenge: HostChallenge | null,
  build: BlessedBuild | null,
): Promise<PublicHostAttestation> {
  const trusted = (host.trust_level ?? "none") !== "none";
  return {
    host: await hostPseudonym(host.id),
    os: host.os,
    trust_level: host.trust_level ?? "none",
    build_hash: trusted ? (build?.sha256 ?? null) : null,
    version: trusted ? (build?.version ?? null) : null,
    sign_pubkey: host.sign_pubkey ?? null,
    last_challenge_at: challenge?.answered_at ?? challenge?.issued_at ?? null,
    reputation_band: reputationBand(host).kind,
  };
}

export const ATTESTATION_PAGE = 1_000;

export function attestationPage(rows: PublicHostAttestation[], after: string | undefined, limit: number | undefined): { rows: PublicHostAttestation[]; next: string | null } {
  const size = Number.isInteger(limit) && limit! >= 1 ? Math.min(limit!, ATTESTATION_PAGE) : ATTESTATION_PAGE;
  const from = after ? rows.findIndex((row) => row.host > after) : 0;
  const page = from < 0 ? [] : rows.slice(from, from + size);
  return { rows: page, next: from >= 0 && from + size < rows.length ? page.at(-1)!.host : null };
}

export async function loadProviderAttestation(store: NeuronpoolStore, now: number): Promise<PublicHostAttestation[]> {
  const hosts = (await store.listHostsOnline(now - OFFLINE_AFTER_MS)).filter((h) => shownToStrangers(h, now));
  const [builds, challenges] = await Promise.all([store.listBlessedBuilds(), store.latestHostChallenges(hosts.map((host) => host.id))]);
  const rows = await Promise.all(
    hosts.map(async (host) => {
      const challenge = challenges.get(host.id) ?? null;
      const build =
        (host.trust_level ?? "none") === "none"
          ? null
          : latestBlessedBuildForPlatform(builds, hostReleasePlatform(host));
      return toPublicHostAttestation(host, challenge, build);
    }),
  );
  return rows.sort((a, b) => (a.host < b.host ? -1 : a.host > b.host ? 1 : 0));
}
