import { OFFLINE_AFTER_MS, hostOnline, isTrustLevel, modelsMatch, trustMeets, type TrustLevel } from "@neuronpool/shared";
import { isPublicEligible } from "../hosts/reputation";
import { sharesWithStrangers } from "../hosts/sharing";
import { isOpenModel, type CatalogModel } from "../catalog";
import { candidatesNow } from "./placement";
import { selectHost } from "./scoring";
import type { NeuronpoolStore } from "../storage/store";
import { isOrgRegion, type Account, type ApiKey, type Host, type Org, type Pool, type PoolRoutingMode } from "../types";

const ROUTE_MODES: readonly PoolRoutingMode[] = ["pool", "self", "public", "prefer-pool"];

export const DEFAULT_MIN_TRUST: TrustLevel = "software";

export function resolveMinTrust(
  header: string | undefined | null,
  key: Pick<ApiKey, "min_trust">,
  policyFloor?: TrustLevel | null,
): TrustLevel {
  const candidate = header?.trim().toLowerCase();
  let chosen: TrustLevel = DEFAULT_MIN_TRUST;
  if (candidate && isTrustLevel(candidate)) chosen = candidate;
  else if (key.min_trust && isTrustLevel(key.min_trust)) chosen = key.min_trust;
  if (policyFloor && !trustMeets(chosen, policyFloor)) return policyFloor;
  return chosen;
}

export async function publicHostsMeetingMinTrust(
  store: NeuronpoolStore,
  modelId: string,
  now: number,
  minTrust: TrustLevel,
): Promise<{ capable: Host[]; meeting: Host[] }> {
  const capable = await onlineCapable(store, modelId, now);
  return {
    capable,
    meeting: capable.filter((h) => trustMeets((h.trust_level ?? "none") as TrustLevel, minTrust)),
  };
}

export const EU_COUNTRIES = [
  "AT",
  "BE",
  "BG",
  "HR",
  "CY",
  "CZ",
  "DK",
  "EE",
  "FI",
  "FR",
  "DE",
  "GR",
  "HU",
  "IE",
  "IT",
  "LV",
  "LT",
  "LU",
  "MT",
  "NL",
  "PL",
  "PT",
  "RO",
  "SK",
  "SI",
  "ES",
  "SE",
  "IS",
  "LI",
  "NO",
] as const;

export const US_COUNTRIES = ["US"] as const;

export function parseHostModelIds(json: string | null | undefined): string[] {
  if (!json) return [];
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.filter((m): m is string => typeof m === "string") : [];
  } catch {
    return [];
  }
}

export function hostResidentModels(host: Pick<Host, "resident_models_json" | "models_json">): string[] {
  if (host.resident_models_json == null || host.resident_models_json === "") {
    return parseHostModelIds(host.models_json);
  }
  return parseHostModelIds(host.resident_models_json);
}

export function normalizeOrgRegion(region: string | null | undefined): "us" | "eu" | "auto" {
  const known = region?.trim().toLowerCase();
  return isOrgRegion(known) ? known : "auto";
}

export function parseAllowedCountries(json: string | null | undefined): string[] | null {
  if (json == null || json.trim() === "") return null;
  try {
    const parsed = JSON.parse(json) as unknown;
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    const codes = parsed
      .filter((c): c is string => typeof c === "string")
      .map((c) => c.trim().toUpperCase())
      .filter(Boolean);
    return codes.length > 0 ? codes : null;
  } catch {
    return null;
  }
}

export function hostCountry(host: Pick<Host, "country_code">): string | null {
  return host.country_code?.trim().toUpperCase() || null;
}

export function residencyCountries(
  org: Pick<Org, "region" | "allowed_countries_json"> | null | undefined,
): string[] | null {
  if (!org) return null;
  const explicit = parseAllowedCountries(org.allowed_countries_json);
  if (explicit) return explicit;
  const region = normalizeOrgRegion(org.region);
  if (region === "eu") return [...EU_COUNTRIES];
  if (region === "us") return [...US_COUNTRIES];
  return null;
}

export function hostAllowedForOrg(
  host: Pick<Host, "country_code">,
  org: Pick<Org, "region" | "allowed_countries_json"> | null | undefined,
): boolean {
  const allowed = residencyCountries(org);
  if (!allowed) return true;
  const country = hostCountry(host);
  return country !== null && allowed.includes(country);
}

export function filterHostsByOrgResidency<T extends Pick<Host, "country_code">>(
  hosts: T[],
  org: Pick<Org, "region" | "allowed_countries_json"> | null | undefined,
): T[] {
  if (!residencyCountries(org)) return hosts;
  return hosts.filter((h) => hostAllowedForOrg(h, org));
}

export function jobBridgeLocationHint(
  region: string | null | undefined,
): DurableObjectLocationHint | undefined {
  const pinned = normalizeOrgRegion(region);
  if (pinned === "us") return "enam";
  if (pinned === "eu") return "weur";
  return undefined;
}

export function resolveRoute(header: string | undefined | null, key: Pick<ApiKey, "pool_id">): PoolRoutingMode {
  const candidate = header?.trim().toLowerCase();
  if (candidate && (ROUTE_MODES as readonly string[]).includes(candidate)) {
    return key.pool_id && candidate === "public" ? "prefer-pool" : (candidate as PoolRoutingMode);
  }
  return key.pool_id ? "prefer-pool" : "public";
}

export function spillsToNetwork(asked: PoolRoutingMode, model: CatalogModel, pool: Pool | null | undefined, org?: Pick<Org, "strict_pool"> | null): boolean {
  return asked !== "pool" && !isOpenModel(model) && allowsPublicSpend(pool, org);
}

export function allowsPublicSpend(
  pool: Pool | null | undefined,
  org?: Pick<Org, "strict_pool"> | null,
): boolean {
  if ((org?.strict_pool ?? 0) === 1) return false;
  return Boolean(pool && pool.allow_public_spend === 1 && pool.routing_mode !== "pool");
}

async function onlineCapable(store: NeuronpoolStore, modelId: string, now: number, accountId?: string): Promise<Host[]> {
  const hosts = await store.listHostsOnline(now - OFFLINE_AFTER_MS, accountId);
  return hosts.filter((h) => hostOnline(h.last_heartbeat_at, now) && h.paused_at == null && modelsMatch(hostResidentModels(h), modelId));
}

export async function publicMinTrustFilter(
  store: NeuronpoolStore,
  account: Pick<Account, "id">,
  modelId: string,
  now: number,
  minTrust: TrustLevel,
  org?: Org | null,
): Promise<{ meeting: Host[]; deny: boolean; barred: boolean }> {
  const checked = await eligibleHosts(store, "public", account, modelId, now, org, minTrust);
  if (checked.length > 0) return { meeting: checked, deny: false, barred: false };
  const everyone = (await onlineCapable(store, modelId, now)).filter((h) => sharesWithStrangers(h, now) && h.account_id !== account.id);
  const sharing = filterHostsByOrgResidency(everyone, org);
  if (sharing.length === 0 && everyone.length > 0) return { meeting: [], deny: false, barred: true };
  const deny = minTrust === "hardware" || (minTrust === "edr" && sharing.length > 0);
  return { meeting: deny ? [] : sharing, deny, barred: false };
}

export function openToNetwork(hosts: Host[], now: number): Host[] {
  return hosts.filter((h) => sharesWithStrangers(h, now) && h.trust_level !== "none" && isPublicEligible(h));
}

export async function eligibleHosts(
  store: NeuronpoolStore,
  mode: PoolRoutingMode,
  account: Pick<Account, "id">,
  modelId: string,
  now: number,
  org?: Org | null,
  minTrust?: TrustLevel,
): Promise<Host[]> {
  const capable = await onlineCapable(store, modelId, now, mode === "self" ? account.id : undefined);
  if (mode === "self") {
    return filterHostsByOrgResidency(
      capable.filter((h) => h.account_id === account.id),
      org,
    );
  }
  if (mode === "public") {
    const trusted = openToNetwork(capable, now).filter((h) => h.account_id !== account.id);
    const meeting = minTrust
      ? trusted.filter((h) => trustMeets((h.trust_level ?? "none") as TrustLevel, minTrust))
      : trusted;
    return filterHostsByOrgResidency(meeting, org);
  }
  const [pools, attached] = await Promise.all([store.listPoolsForAccount(account.id), store.hostsOfPoolsWith(account.id)]);
  const orgs = org ? new Map<string, Org | null>() : await orgsOf(store, pools);
  const byId = new Map(capable.map((h) => [h.id, h] as const));
  const hosts: Host[] = [];
  const seen = new Set<string>();
  for (const pool of pools) {
    const poolOrg = org ?? orgs.get(pool.org_id ?? "") ?? null;
    for (const id of attached.get(pool.id) ?? []) {
      const host = byId.get(id);
      if (!host || seen.has(id) || !hostAllowedForOrg(host, poolOrg)) continue;
      seen.add(id);
      hosts.push(host);
    }
  }
  return hosts;
}

async function orgsOf(store: NeuronpoolStore, pools: readonly Pool[], known?: Org | null): Promise<Map<string, Org | null>> {
  const ids = [...new Set(pools.flatMap((pool) => pool.org_id ?? []))];
  return new Map(await Promise.all(ids.map(async (id) => [id, id === known?.id ? known : await store.getOrg(id)] as const)));
}

export type PoolBinding = { pool: Pool | null; hosts: Host[]; barred: boolean };

type PoolKey = Pick<ApiKey, "pool_id"> & Partial<Pick<ApiKey, "org_id">>;

async function poolCandidates(
  store: NeuronpoolStore,
  account: Pick<Account, "id">,
  key: PoolKey,
  org: Org | null | undefined,
): Promise<Pool[]> {
  const companyId = key.org_id ?? org?.id ?? null;
  if (key.pool_id) {
    const pool = await store.getPool(key.pool_id);
    if (!pool || (org?.strict_pool === 1 && pool.org_id !== companyId)) return [];
    return [pool];
  }
  const pools = await store.listPoolsForAccount(account.id);
  return companyId ? pools.filter((pool) => pool.org_id === companyId) : pools;
}

export async function resolvePoolBinding(
  store: NeuronpoolStore,
  account: Pick<Account, "id">,
  key: PoolKey,
  modelId: string,
  now: number,
  org?: Org | null,
): Promise<PoolBinding> {
  const [capable, candidates, attached] = await Promise.all([
    onlineCapable(store, modelId, now),
    poolCandidates(store, account, key, org),
    key.pool_id ? store.hostsOfPools([key.pool_id]) : store.hostsOfPoolsWith(account.id),
  ]);
  const orgs = await orgsOf(store, candidates, org);
  const byId = new Map(capable.map((h) => [h.id, h] as const));
  let preferred: Pool | null = null;
  let barred = false;
  for (const pool of candidates) {
    if (!preferred) preferred = pool;
    const raw = (attached.get(pool.id) ?? []).map((id) => byId.get(id)).filter((h): h is Host => Boolean(h));
    const poolOrg = orgs.get(pool.org_id ?? "") ?? null;
    const hosts = filterHostsByOrgResidency(filterHostsByOrgResidency(raw, poolOrg), org);
    if (hosts.length > 0) return { pool, hosts, barred: false };
    barred = barred || raw.length > 0;
  }
  return { pool: preferred, hosts: [], barred };
}

export async function pausedInPool(store: NeuronpoolStore, pool: Pick<Pool, "id"> | null, modelId: string, now: number): Promise<boolean> {
  if (!pool) return false;
  const hosts = await store.listHostsByIds(await store.listPoolHosts(pool.id));
  return hosts.some((host) => host.paused_at != null && host.revoked_at == null && hostOnline(host.last_heartbeat_at, now) && modelsMatch(hostResidentModels(host), modelId));
}

export async function percentReady(store: NeuronpoolStore, hostIds: readonly string[], modelId: string, now: number): Promise<number | null> {
  const coming = (await store.listHostModels(hostIds)).filter((row) => (row.model_id === modelId || row.alias === modelId) && row.state !== "ready" && row.state !== "failed");
  if (coming.length === 0) return null;
  const hosts = new Map((await store.listHostsByIds(coming.map((row) => row.host_id))).map((host) => [host.id, host]));
  const live = coming.filter((row) => {
    const host = hosts.get(row.host_id);
    return host !== undefined && host.revoked_at == null && host.paused_at == null && hostOnline(host.last_heartbeat_at, now);
  });
  return live.length === 0 ? null : Math.max(...live.map((row) => (row.state === "starting" ? 99 : row.size_bytes > 0 ? Math.min(99, Math.floor((row.done_bytes / row.size_bytes) * 100)) : 0)));
}

export async function modeForModel(
  store: NeuronpoolStore,
  mode: PoolRoutingMode,
  account: Pick<Account, "id">,
  key: Pick<ApiKey, "pool_id"> & Partial<Pick<ApiKey, "org_id" | "min_trust">>,
  model: CatalogModel,
  now: number,
  asked?: { route?: string | null; minTrust?: string | null },
  org?: Org | null,
): Promise<PoolRoutingMode> {
  if (mode === "self" || mode === "pool") return mode;
  const open = isOpenModel(model);
  const wantsCheckedHardware = Boolean(asked?.minTrust) || (key.min_trust != null && key.min_trust !== "none" && key.min_trust !== "software");
  if (!open && (mode !== "public" || key.org_id || wantsCheckedHardware || asked?.route?.trim().toLowerCase() === "public")) return mode;
  const [own, binding] = await Promise.all([
    eligibleHosts(store, "self", account, model.id, now, org),
    open || mode === "prefer-pool" ? resolvePoolBinding(store, account, key, model.id, now, org) : null,
  ]);
  if (mode === "prefer-pool" && binding && binding.hosts.length > 0) return "pool";
  if (own.length > 0) return "self";
  return open ? "pool" : mode;
}

export type OrgRouteOk = { ok: true; mode: PoolRoutingMode };
export type OrgRouteErr = { ok: false; status: 400 | 503; error: string };
export type OrgRouteDecision = OrgRouteOk | OrgRouteErr;

export function resolveOrgRoute(
  header: string | undefined | null,
  key: Pick<ApiKey, "pool_id">,
  org: Pick<Org, "strict_pool"> | null | undefined,
): OrgRouteDecision {
  if ((org?.strict_pool ?? 0) === 1) {
    const candidate = header?.trim().toLowerCase();
    if (candidate && candidate !== "pool") {
      return { ok: false, status: 400, error: "strict_pool_required" };
    }
    return { ok: true, mode: "pool" };
  }
  const wanted = header?.trim().toLowerCase();
  if (wanted && !(ROUTE_MODES as readonly string[]).includes(wanted)) return { ok: false, status: 400, error: "unknown_route" };
  return { ok: true, mode: resolveRoute(header, key) };
}
