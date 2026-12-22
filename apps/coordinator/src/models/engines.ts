import { ENGINE_REPOS, engineDownloadAllowed, type EngineProduct, type EngineRelease } from "@neuronpool/shared";

export const ENGINE_FRESH_MS = 60 * 60_000;
export const ENGINE_RETRY_MS = 5 * 60_000;
const ENGINE_WAIT_MS = 10_000;
const ENGINE_RELEASES = 10;
const ENGINE_ASSETS = 200;

type Kept = { at: number; tried: number; releases: EngineRelease[] };
type Kv = { get(key: string): Promise<string | null>; put(key: string, value: string): Promise<void> };

const held = new Map<EngineProduct, Kept>();
const inFlight = new Map<EngineProduct, Promise<Kept | null>>();

export function forgetEngineReleases(): void {
  held.clear();
  inFlight.clear();
}

function slim(product: EngineProduct, raw: unknown): EngineRelease[] {
  if (!Array.isArray(raw)) return [];
  const releases: EngineRelease[] = [];
  for (const release of raw.slice(0, ENGINE_RELEASES)) {
    if (!release || typeof release !== "object" || release.draft === true || typeof release.tag_name !== "string") continue;
    const assets = (Array.isArray(release.assets) ? release.assets : [])
      .filter(
        (asset: Record<string, unknown>) =>
          asset &&
          typeof asset.name === "string" &&
          typeof asset.browser_download_url === "string" &&
          engineDownloadAllowed(product, asset.browser_download_url) &&
          typeof asset.digest === "string" &&
          /^sha256:[0-9a-f]{64}$/.test(asset.digest),
      )
      .slice(0, ENGINE_ASSETS)
      .map((asset: Record<string, unknown>) => ({ name: asset.name as string, browser_download_url: asset.browser_download_url as string, size: Number(asset.size) || 0, digest: asset.digest as string }));
    if (assets.length > 0) releases.push({ tag_name: release.tag_name, assets });
  }
  return releases;
}

async function saved(kv: Kv | undefined, product: EngineProduct): Promise<Kept | null> {
  const local = held.get(product);
  if (local) return local;
  try {
    const kept = JSON.parse((await kv?.get(`engine:${product}`)) ?? "null") as Kept | null;
    if (kept && Array.isArray(kept.releases)) {
      held.set(product, kept);
      return kept;
    }
  } catch {}
  return null;
}

async function refresh(opts: { kv?: Kv; fetch: typeof fetch; token?: string }, product: EngineProduct, before: Kept | null, now: number): Promise<Kept | null> {
  let releases: EngineRelease[] = [];
  try {
    const ask = opts.fetch;
    const res = await ask(`https://api.github.com/repos/${ENGINE_REPOS[product]}/releases?per_page=${ENGINE_RELEASES}`, {
      headers: { accept: "application/vnd.github+json", "user-agent": "neuronpool", ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}) },
      signal: AbortSignal.timeout(ENGINE_WAIT_MS),
    });
    if (res.ok) releases = slim(product, await res.json());
    else console.warn(`engine list ${product}: ${res.status}`);
  } catch (err) {
    console.warn(`engine list ${product}: ${err instanceof Error ? err.name : "failed"}`);
  }
  const kept: Kept | null = releases.length > 0 ? { at: now, tried: now, releases } : before ? { ...before, tried: now } : null;
  if (!kept) return null;
  held.set(product, kept);
  try {
    await opts.kv?.put(`engine:${product}`, JSON.stringify(kept));
  } catch {}
  return kept;
}

export async function engineReleases(opts: { kv?: Kv; fetch?: typeof fetch; token?: string; now: number }, product: EngineProduct): Promise<EngineRelease[] | null> {
  const before = await saved(opts.kv, product);
  if (before && (opts.now - before.at < ENGINE_FRESH_MS || opts.now - before.tried < ENGINE_RETRY_MS)) return before.releases;
  let running = inFlight.get(product);
  if (!running) {
    running = refresh({ kv: opts.kv, fetch: opts.fetch ?? fetch, token: opts.token }, product, before, opts.now).finally(() => inFlight.delete(product));
    inFlight.set(product, running);
  }
  return (await running)?.releases ?? null;
}
