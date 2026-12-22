import { OUTSIDE_WAIT_MS } from "../outside";
import { PRICE_TOKEN_SCALE } from "../catalog";
import { assertEgressAllowed, type AirGapEnv } from "../env";
import { USD_MICRO } from "@neuronpool/shared";

export const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models";

export type OpenRouterListing = {
  openrouterId: string;
  slug: string;
  promptMicrousd: number;
  completionMicrousd: number;
};

export type CatalogMedianPrice = {
  catalogId: string;
  promptMicrousd: number;
  completionMicrousd: number;
  sampleSize: number;
};

export type FetchOpenRouterOpts = {
  fetch?: typeof fetch;
  env?: AirGapEnv;
};

export const MOST_PROVIDER_LOOKUPS = 40;
const PROVIDER_LOOKUP_MS = 10_000;

export function isVariantListing(id: string): boolean {
  return id.includes(":");
}

export function openRouterEndpointsUrl(id: string): string {
  return `${OPENROUTER_MODELS_URL}/${id.split("/").map(encodeURIComponent).join("/")}/endpoints`;
}

export function usdPerTokenToMicrousdPerMillion(value: unknown): number | null {
  const n = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n * PRICE_TOKEN_SCALE * USD_MICRO);
}

export function openRouterSlug(id: string): string {
  const base = id.split("/").pop() ?? id;
  return base.split(":")[0]!.toLowerCase();
}

export function normalizeModelKey(id: string): string {
  return openRouterSlug(id).replace(/[._-]/g, "");
}

function parsePricing(pricing: unknown): { prompt: number; completion: number } | null {
  if (!pricing || typeof pricing !== "object") return null;
  const rec = pricing as Record<string, unknown>;
  const prompt = usdPerTokenToMicrousdPerMillion(rec.prompt);
  const completion = usdPerTokenToMicrousdPerMillion(rec.completion);
  if (prompt === null || completion === null) return null;
  if (prompt === 0 && completion === 0) return null;
  return { prompt, completion };
}

export function parseOpenRouterModelList(payload: unknown): OpenRouterListing[] {
  if (!payload || typeof payload !== "object") return [];
  const data = (payload as { data?: unknown }).data;
  if (!Array.isArray(data)) return [];
  const out: OpenRouterListing[] = [];
  for (const row of data) {
    if (!row || typeof row !== "object") continue;
    const rec = row as Record<string, unknown>;
    if (typeof rec.id !== "string" || !rec.id.trim() || isVariantListing(rec.id)) continue;
    const priced = parsePricing(rec.pricing);
    if (!priced) continue;
    out.push({
      openrouterId: rec.id,
      slug: openRouterSlug(rec.id),
      promptMicrousd: priced.prompt,
      completionMicrousd: priced.completion,
    });
  }
  return out;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid]!;
  return Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

export function parseOpenRouterEndpoints(payload: unknown, openrouterId: string): OpenRouterListing[] {
  const data = (payload as { data?: { endpoints?: unknown } } | null)?.data;
  if (!data || !Array.isArray(data.endpoints)) return [];
  const out: OpenRouterListing[] = [];
  for (const row of data.endpoints) {
    if (!row || typeof row !== "object") continue;
    const rec = row as Record<string, unknown>;
    if (typeof rec.service_tier === "string" && rec.service_tier) continue;
    const priced = parsePricing(rec.pricing);
    if (priced) out.push({ openrouterId, slug: openRouterSlug(openrouterId), promptMicrousd: priced.prompt, completionMicrousd: priced.completion });
  }
  return out;
}

function catalogKeys(catalogIds: readonly string[]): Map<string, string> {
  const catalogByKey = new Map<string, string>();
  for (const id of catalogIds) {
    catalogByKey.set(normalizeModelKey(id), id);
    catalogByKey.set(openRouterSlug(id), id);
  }
  return catalogByKey;
}

function catalogIdOf(listing: OpenRouterListing, catalogByKey: Map<string, string>): string | undefined {
  return catalogByKey.get(normalizeModelKey(listing.openrouterId)) ?? catalogByKey.get(listing.slug);
}

export async function providerListings(listings: readonly OpenRouterListing[], catalogIds: readonly string[], opts: FetchOpenRouterOpts = {}): Promise<OpenRouterListing[]> {
  const catalogByKey = catalogKeys(catalogIds);
  const sold = listings.filter((listing) => catalogIdOf(listing, catalogByKey));
  const fetchFn = opts.fetch ?? globalThis.fetch;
  const perModel = await Promise.all(
    sold.map(async (listing, index) => {
      if (index >= MOST_PROVIDER_LOOKUPS) return [listing];
      try {
        const url = openRouterEndpointsUrl(listing.openrouterId);
        assertEgressAllowed(opts.env ?? {}, url);
        const res = await fetchFn(url, { signal: AbortSignal.timeout(PROVIDER_LOOKUP_MS) });
        const offers = res.ok ? parseOpenRouterEndpoints(await res.json(), listing.openrouterId) : [];
        return offers.length > 0 ? offers : [listing];
      } catch {
        return [listing];
      }
    }),
  );
  return perModel.flat();
}

export function medianPricePerCatalogModel(
  listings: readonly OpenRouterListing[],
  catalogIds: readonly string[],
): CatalogMedianPrice[] {
  const catalogByKey = catalogKeys(catalogIds);

  const grouped = new Map<string, { prompt: number[]; completion: number[] }>();
  for (const listing of listings) {
    const catalogId = catalogIdOf(listing, catalogByKey);
    if (!catalogId) continue;
    const bucket = grouped.get(catalogId) ?? { prompt: [], completion: [] };
    bucket.prompt.push(listing.promptMicrousd);
    bucket.completion.push(listing.completionMicrousd);
    grouped.set(catalogId, bucket);
  }

  return [...grouped.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([catalogId, bucket]) => ({
      catalogId,
      promptMicrousd: median(bucket.prompt),
      completionMicrousd: median(bucket.completion),
      sampleSize: bucket.prompt.length,
    }));
}

export async function fetchOpenRouterModelList(opts: FetchOpenRouterOpts = {}): Promise<unknown> {
  assertEgressAllowed(opts.env ?? {}, OPENROUTER_MODELS_URL);
  const fetchFn = opts.fetch ?? globalThis.fetch;
  const res = await fetchFn(OPENROUTER_MODELS_URL, { signal: AbortSignal.timeout(OUTSIDE_WAIT_MS) });
  if (!res.ok) throw new Error(`openrouter models ${res.status}`);
  return res.json();
}
