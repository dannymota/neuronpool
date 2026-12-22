import { eachAlone } from "../../cron";
import { randomId } from "../../crypto";
import { prefersHtml, type App, type AppDeps } from "../../http";
import { usdCopy } from "../../pages/html";
import { opsAccessPage } from "../../pages/view";
import { timeCopy } from "../../time-zone";
import type { NeuronpoolStore } from "../../storage/store";
import type { Bindings, FederationPeer, FederationSettlement } from "../../types";
import { parseCapacitySummary, verifyCapacitySummary, type CapacitySummary } from "./summary";
import { bearerMatches } from "../../ops-auth";
import { isAirGapped } from "../../env";
import { OUTSIDE_WAIT_MS, allowsPrivateAddresses, outsideAddress, outsideFetch } from "../../outside";

const HOUR_MS = 60 * 60 * 1000;
const DEFAULT_SHARE_BPS = 8000;

export function requireFederationOps(
  env: Pick<Bindings, "OPS_KEY" | "FEDERATION_ADMIN_TOKEN">,
  authorization: string | undefined,
): { ok: true } | { ok: false; status: 401 | 503; error: string } {
  const token = env.OPS_KEY || env.FEDERATION_ADMIN_TOKEN;
  if (!token) return { ok: false, status: 503, error: "ops_unconfigured" };
  if (!bearerMatches(authorization, token)) return { ok: false, status: 401, error: "unauthorized" };
  return { ok: true };
}

function normalizePeerUrl(raw: string, env: Bindings): string | null {
  const url = outsideAddress(raw.trim(), env);
  return url ? `${url.origin}${url.pathname.replace(/\/+$/, "")}` : null;
}

const WRONG_IDENTITY = new Set(["bad_signature", "key_changed"]);

export function peerIsWhoItWas(peer: Pick<FederationPeer, "last_error">): boolean {
  return !peer.last_error || !WRONG_IDENTITY.has(peer.last_error);
}

function clampShareBps(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return DEFAULT_SHARE_BPS;
  return Math.max(0, Math.min(10_000, Math.floor(n)));
}

const FEDERATION_FETCH_COPY: Record<string, string> = {
  fetch_failed: "Could not reach the peer",
  invalid_summary: "Invalid capacity summary",
  bad_signature: "Bad signature",
  key_changed: "Signed with a different key",
};

export function federationFetchCopy(code: string): string {
  if (FEDERATION_FETCH_COPY[code]) return FEDERATION_FETCH_COPY[code];
  const http = /^http_(\d{3})$/.exec(code);
  if (http) return `HTTP ${http[1]}`;
  return code;
}

export function federationLastFetchedCopy(at: number | null): string {
  return at == null ? "Never" : timeCopy(at);
}

export type FederationSettlementTotals = {
  count: number;
  gross_microusd: number;
  peer_share_microusd: number;
  last_settlement_at: number | null;
};

export function settlementTotals(settlements: readonly FederationSettlement[]): FederationSettlementTotals {
  let gross = 0;
  let share = 0;
  let last: number | null = null;
  for (const s of settlements) {
    gross += s.gross_microusd;
    share += s.peer_share_microusd;
    if (last == null || s.created_at > last) last = s.created_at;
  }
  return { count: settlements.length, gross_microusd: gross, peer_share_microusd: share, last_settlement_at: last };
}

export async function loadPeerSettlementTotals(store: NeuronpoolStore, peerId: string): Promise<FederationSettlementTotals> {
  return settlementTotals(await store.listFederationSettlements(peerId));
}

export function publicPeerView(
  peer: FederationPeer,
  summary: CapacitySummary | null = null,
  settlements: FederationSettlementTotals = settlementTotals([]),
) {
  return {
    id: peer.id,
    url: peer.url,
    name: peer.name,
    coordinator_id: peer.coordinator_id,
    pubkey: peer.pubkey,
    share_bps: peer.share_bps,
    last_fetched_at: peer.last_fetched_at,
    last_error: peer.last_error,
    created_at: peer.created_at,
    updated_at: peer.updated_at,
    settlements,
    summary: summary
      ? {
          coordinator_id: summary.coordinator_id,
          issued_at: summary.issued_at,
          models: summary.models.map((m) => ({ id: m.id, ready: m.ready, trust_tiers: m.trust_tiers })),
        }
      : null,
  };
}

export type FederationFetch = (input: string, init?: RequestInit) => Promise<Response>;

export async function fetchAndStorePeerSummary(
  store: NeuronpoolStore,
  peer: FederationPeer,
  now: number,
  fetchImpl: FederationFetch = fetch,
): Promise<{ ok: true; summary: CapacitySummary } | { ok: false; error: string }> {
  let raw: unknown;
  try {
    const res = await fetchImpl(`${peer.url}/.well-known/neuronpool-capacity.json`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(OUTSIDE_WAIT_MS),
    });
    if (!res.ok) {
      await store.updateFederationPeer(peer.id, { last_fetched_at: now, last_error: `http_${res.status}` }, now);
      return { ok: false, error: `http_${res.status}` };
    }
    raw = await res.json();
  } catch {
    await store.updateFederationPeer(peer.id, { last_fetched_at: now, last_error: "fetch_failed" }, now);
    return { ok: false, error: "fetch_failed" };
  }

  const doc = parseCapacitySummary(raw);
  if (!doc) {
    await store.updateFederationPeer(peer.id, { last_fetched_at: now, last_error: "invalid_summary" }, now);
    return { ok: false, error: "invalid_summary" };
  }
  if (!verifyCapacitySummary(doc, peer.pubkey) || (peer.coordinator_id && doc.coordinator_id !== peer.coordinator_id)) {
    const error = verifyCapacitySummary(doc) ? "key_changed" : "bad_signature";
    await store.updateFederationPeer(peer.id, { last_fetched_at: now, last_error: error }, now);
    return { ok: false, error };
  }

  await store.putFederationSummary({
    peer_id: peer.id,
    coordinator_id: doc.coordinator_id,
    payload_json: JSON.stringify(doc),
    signature: doc.signature,
    fetched_at: now,
  });
  await store.updateFederationPeer(
    peer.id,
    {
      last_fetched_at: now,
      last_error: null,
      coordinator_id: doc.coordinator_id,
      pubkey: doc.pubkey,
      name: peer.name ?? doc.name ?? null,
    },
    now,
  );
  return { ok: true, summary: doc };
}

export async function refreshFederationPeers(opts: {
  store: NeuronpoolStore;
  now: number;
  env: Bindings;
  fetchImpl?: FederationFetch;
  minAgeMs?: number;
}): Promise<{ fetched: number; stored: number; rejected: number }> {
  if (isAirGapped(opts.env) && !allowsPrivateAddresses(opts.env)) return { fetched: 0, stored: 0, rejected: 0 };
  const minAge = opts.minAgeMs ?? HOUR_MS;
  const peers = await opts.store.listFederationPeers();
  let fetched = 0;
  let stored = 0;
  let rejected = 0;
  const broken = await eachAlone("federation", peers, async (peer) => {
    if (peer.last_fetched_at != null && opts.now - peer.last_fetched_at < minAge) return;
    fetched += 1;
    const result = await fetchAndStorePeerSummary(opts.store, peer, opts.now, opts.fetchImpl ?? outsideFetch(opts.env));
    if (result.ok) stored += 1;
    else rejected += 1;
  });
  rejected += broken;
  return { fetched, stored, rejected };
}

export function registerFederationPeerRoutes(app: App, deps: AppDeps) {
  app.post("/v1/federation/peers", async (c) => {
    const gate = requireFederationOps(c.env, c.req.header("Authorization"));
    if (!gate.ok) return c.json({ error: gate.error }, gate.status);
    const now = deps.now?.() ?? Date.now();
    const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const url = typeof body.url === "string" ? normalizePeerUrl(body.url, c.env) : null;
    if (!url) return c.json({ error: "invalid_url" }, 400);
    const existing = (await c.get("store").listFederationPeers()).find((p) => p.url === url);
    if (existing && typeof body.pubkey === "string" && body.pubkey !== existing.pubkey) {
      const pinned = await c.get("store").updateFederationPeer(existing.id, { pubkey: body.pubkey, coordinator_id: typeof body.coordinator_id === "string" ? body.coordinator_id : null, last_error: null }, now);
      const fetched = await fetchAndStorePeerSummary(c.get("store"), pinned ?? existing, now, deps.federationFetch ?? outsideFetch(c.env, deps.outsideFetch));
      return c.json({ peer: publicPeerView((await c.get("store").getFederationPeer(existing.id)) ?? existing, fetched.ok ? fetched.summary : await loadPeerSummary(c.get("store"), existing.id)), fetch: fetched.ok ? "stored" : fetched.error });
    }
    if (existing) {
      const totals = await loadPeerSettlementTotals(c.get("store"), existing.id);
      return c.json({ error: "peer_exists", peer: publicPeerView(existing, null, totals) }, 409);
    }

    const peer = await c.get("store").upsertFederationPeer({
      id: randomId(),
      url,
      name: typeof body.name === "string" ? body.name.trim() || null : null,
      coordinator_id: typeof body.coordinator_id === "string" ? body.coordinator_id : null,
      pubkey: typeof body.pubkey === "string" ? body.pubkey : null,
      federation_key: typeof body.federation_key === "string" ? body.federation_key : null,
      share_bps: clampShareBps(body.share_bps),
      last_fetched_at: null,
      last_error: null,
      created_at: now,
      updated_at: now,
    });
    const fetched = await fetchAndStorePeerSummary(c.get("store"), peer, now, deps.federationFetch ?? outsideFetch(c.env, deps.outsideFetch));
    const summary = fetched.ok ? fetched.summary : await loadPeerSummary(c.get("store"), peer.id);
    return c.json({ peer: publicPeerView(peer, summary), fetch: fetched.ok ? "stored" : fetched.error }, 201);
  });

  app.get("/v1/federation/peers", async (c) => {
    const gate = requireFederationOps(c.env, c.req.header("Authorization"));
    if (!gate.ok) return c.json({ error: gate.error }, gate.status);
    const peers = await c.get("store").listFederationPeers();
    const views = await Promise.all(
      peers.map(async (peer) =>
        publicPeerView(
          peer,
          await loadPeerSummary(c.get("store"), peer.id),
          await loadPeerSettlementTotals(c.get("store"), peer.id),
        ),
      ),
    );
    return c.json({ peers: views });
  });

  app.get("/ops/federation", async (c) => {
    const gate = requireFederationOps(c.env, c.req.header("Authorization"));
    if (!gate.ok) {
      if (prefersHtml(c)) {
        c.header("Cache-Control", "no-store");
        return c.html(opsAccessPage(gate.error), gate.status);
      }
      return c.json({ error: gate.error }, gate.status);
    }
    const peers = await c.get("store").listFederationPeers();
    const rows = await Promise.all(
      peers.map(async (peer) => {
        const summary = await loadPeerSummary(c.get("store"), peer.id);
        const totals = await loadPeerSettlementTotals(c.get("store"), peer.id);
        const models = summary?.models.filter((m) => m.ready > 0).map((m) => `${m.id}:${m.ready}`) ?? [];
        return [
          peer.url,
          peer.coordinator_id ?? "",
          models.join(", "),
          peer.last_error ? { text: federationFetchCopy(peer.last_error), bad: true } : "OK",
          federationLastFetchedCopy(peer.last_fetched_at),
          String(totals.count),
          usdCopy(totals.gross_microusd),
          usdCopy(totals.peer_share_microusd),
          federationLastFetchedCopy(totals.last_settlement_at),
        ];
      }),
    );
    const { federationOpsPageHtml } = await import("../../pages/federation-ops");
    return c.html(federationOpsPageHtml(rows));
  });
}

export async function loadPeerSummary(store: NeuronpoolStore, peerId: string): Promise<CapacitySummary | null> {
  const row = await store.getFederationSummary(peerId);
  if (!row) return null;
  try {
    return parseCapacitySummary(JSON.parse(row.payload_json));
  } catch {
    return null;
  }
}
