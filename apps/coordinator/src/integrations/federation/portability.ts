import { COORDINATOR_ID, TRUST_LEVELS } from "@neuronpool/shared";
import { coordinatorPubkeyB64, type CoordinatorKeyEnv } from "../../hosts/coordinator-key";
import { makeInvite } from "../../pools/invites";
import { randomId } from "../../crypto";
import { accountFromManagingKey, accountFromCookie, readBody, type App, type AppDeps } from "../../http";
import type { NeuronpoolStore } from "../../storage/store";
import type { Account, Host, Pool, PoolInvite, PoolMember, PoolRole, PoolRoutingMode } from "../../types";
import { signFederationPayload, verifyFederationPayload } from "./sign";

export const POOL_BUNDLE_SIGN_DOMAIN = "neuronpool-pool-bundle";

const ROUTING_MODES: readonly PoolRoutingMode[] = ["pool", "self", "public", "prefer-pool"];
const POOL_ROLES: readonly PoolRole[] = ["owner", "admin", "member"];
const IMPORT_INVITE_MS = 7 * 24 * 60 * 60 * 1000;

export type PoolExportHost = {
  id: string;
  sign_pubkey: string | null;
  seal_pubkey: string | null;
  os: Host["os"];
  hostname: string;
  runner: string;
  models: string[];
  trust_level: string;
  sell_idle: number;
};

export type PoolExportMember = {
  account_id: string;
  email: string | null;
  role: PoolRole;
};

export type PoolExportSettings = {
  name: string;
  routing_mode: PoolRoutingMode;
  allow_public_spend: number;
  split_mode: "host_owner" | "pro_rata_tokens";
  daily_token_quota?: number;
  member_daily_tokens?: number;
  max_concurrency?: number;
};

export type PoolExportPayload = {
  version: 1;
  source_coordinator_id: string;
  issued_at: number;
  pool: PoolExportSettings;
  members: PoolExportMember[];
  hosts: PoolExportHost[];
  pubkey: string;
  pubkey_alg: "ed25519";
};

export type PoolExportBundle = PoolExportPayload & { signature: string };

function parseModels(modelsJson: string): string[] {
  try {
    const parsed: unknown = JSON.parse(modelsJson);
    return Array.isArray(parsed) ? parsed.filter((s): s is string => typeof s === "string") : [];
  } catch {
    return [];
  }
}

export async function buildPoolExportPayload(
  store: NeuronpoolStore,
  pool: Pool,
  env: { COORDINATOR_SIGNING_KEY?: string | null },
  now: number,
): Promise<PoolExportPayload> {
  const members = await store.listPoolMembers(pool.id);
  const hostIds = await store.listPoolHosts(pool.id);
  const memberViews: PoolExportMember[] = [];
  for (const m of members) {
    const account = await store.getAccountById(m.account_id);
    memberViews.push({ account_id: m.account_id, email: account?.email ?? null, role: m.role });
  }
  const hosts: PoolExportHost[] = [];
  for (const id of hostIds) {
    const host = await store.getHost(id);
    if (!host) continue;
    hosts.push({
      id: host.id,
      sign_pubkey: host.sign_pubkey ?? null,
      seal_pubkey: host.seal_pubkey ?? null,
      os: host.os,
      hostname: host.hostname,
      runner: host.runner,
      models: parseModels(host.models_json),
      trust_level: host.trust_level ?? "none",
      sell_idle: host.sell_idle ?? 0,
    });
  }
  return {
    version: 1,
    source_coordinator_id: COORDINATOR_ID,
    issued_at: now,
    pool: {
      name: pool.name,
      routing_mode: pool.routing_mode,
      allow_public_spend: pool.allow_public_spend,
      split_mode: pool.split_mode === "pro_rata_tokens" ? "pro_rata_tokens" : "host_owner",
      daily_token_quota: pool.daily_token_quota,
      member_daily_tokens: pool.member_daily_tokens,
      max_concurrency: pool.max_concurrency,
    },
    members: memberViews,
    hosts,
    pubkey: coordinatorPubkeyB64(env),
    pubkey_alg: "ed25519",
  };
}

export function signPoolExport(payload: PoolExportPayload, env?: { COORDINATOR_SIGNING_KEY?: string | null }): PoolExportBundle {
  return { ...payload, signature: signFederationPayload(POOL_BUNDLE_SIGN_DOMAIN, payload, env) };
}

export function verifyPoolExport(bundle: PoolExportBundle): boolean {
  const { signature, ...payload } = bundle;
  if (!signature || !payload.pubkey) return false;
  return verifyFederationPayload(POOL_BUNDLE_SIGN_DOMAIN, payload, payload.pubkey, signature);
}

export function parsePoolExport(value: unknown): PoolExportBundle | null {
  if (!value || typeof value !== "object") return null;
  const rec = value as Record<string, unknown>;
  if (rec.version !== 1 || typeof rec.signature !== "string" || typeof rec.pubkey !== "string") return null;
  if (!rec.pool || typeof rec.pool !== "object") return null;
  if (!Array.isArray(rec.members) || !Array.isArray(rec.hosts)) return null;
  return rec as PoolExportBundle;
}

type Signer = "here" | "partner";

export async function poolExportSigner(store: Pick<NeuronpoolStore, "listFederationPeers">, bundle: PoolExportBundle, env?: CoordinatorKeyEnv | null): Promise<Signer | null> {
  if (!verifyPoolExport(bundle)) return null;
  if (bundle.pubkey === coordinatorPubkeyB64(env)) return "here";
  return (await store.listFederationPeers()).some((peer) => peer.pubkey != null && peer.pubkey === bundle.pubkey) ? "partner" : null;
}

export async function importPoolBundle(
  store: NeuronpoolStore,
  bundle: PoolExportBundle,
  importer: Account,
  now: number,
  env?: CoordinatorKeyEnv | null,
): Promise<{ pool: Pool; hosts: Host[]; members: PoolMember[]; invites: PoolInvite[]; skipped_hosts: string[] } | { error: string }> {
  const signer = await poolExportSigner(store, bundle, env);
  if (!signer) return { error: verifyPoolExport(bundle) ? "unknown_signer" : "bad_signature" };
  const settings = bundle.pool;
  if (!settings.name?.trim()) return { error: "invalid_name" };
  if (!ROUTING_MODES.includes(settings.routing_mode)) return { error: "invalid_routing_mode" };

  const pool = await store.createPool({
    id: randomId(),
    owner_account_id: importer.id,
    name: settings.name.trim(),
    routing_mode: settings.routing_mode === "pool" ? "pool" : "prefer-pool",
    allow_public_spend: settings.allow_public_spend ? 1 : 0,
    split_mode: settings.split_mode,
    daily_token_quota: settings.daily_token_quota,
    member_daily_tokens: settings.member_daily_tokens,
    max_concurrency: settings.max_concurrency,
    created_at: now,
    updated_at: now,
  });
  await store.addPoolMember({ pool_id: pool.id, account_id: importer.id, role: "owner", created_at: now });

  const others = { admin: 0, member: 0 };
  for (const exported of bundle.members) {
    const mine = exported.account_id === importer.id || (exported.email != null && exported.email.toLowerCase() === importer.email.toLowerCase());
    if (mine) continue;
    const role = POOL_ROLES.includes(exported.role) ? exported.role : "member";
    others[role === "member" ? "member" : "admin"] += 1;
  }
  const invites: PoolInvite[] = [];
  for (const role of ["admin", "member"] as const) {
    if (others[role] === 0) continue;
    const invite = await makeInvite(store, { poolId: pool.id, role, maxUses: others[role], expiresAt: now + IMPORT_INVITE_MS, createdBy: importer.id }, now);
    if (invite) invites.push(invite);
  }

  const hosts: Host[] = [];
  const skipped: string[] = [];
  for (const exported of bundle.hosts) {
    const known = await store.getHost(exported.id);
    if (known && (known.account_id !== importer.id || known.revoked_at != null)) {
      skipped.push(exported.id);
      continue;
    }
    const host =
      known ??
      (await store.upsertHost({
        id: exported.id,
        account_id: importer.id,
        os: exported.os === "macos" || exported.os === "windows" ? exported.os : "linux",
        hostname: exported.hostname || "host",
        runner: exported.runner || "llamacpp",
        models_json: JSON.stringify(exported.models ?? []),
        resident_models_json: JSON.stringify(exported.models ?? []),
        sign_pubkey: exported.sign_pubkey,
        seal_pubkey: exported.seal_pubkey,
        trust_level: signer === "here" && (TRUST_LEVELS as readonly string[]).includes(exported.trust_level) ? (exported.trust_level as Host["trust_level"]) : "none",
        sell_idle: exported.sell_idle ? 1 : 0,
        last_heartbeat_at: null,
        created_at: now,
        updated_at: now,
      }));
    await store.addPoolHost(pool.id, host.id, now);
    hosts.push(host);
  }

  return { pool, hosts, members: await store.listPoolMembers(pool.id), invites, skipped_hosts: skipped };
}

async function authAccount(
  c: Parameters<typeof accountFromCookie>[0],
  store: NeuronpoolStore,
  now: number,
): Promise<Account | null> {
  return (await accountFromCookie(c, now)) ?? (await accountFromManagingKey(store, c.req.header("Authorization")));
}

export function registerFederationPortabilityRoutes(app: App, deps: AppDeps) {
  app.get("/v1/pools/:id/export", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = await authAccount(c, store, now);
    if (!account) return c.json({ error: "unauthorized" }, 401);
    const pool = await store.getPool(c.req.param("id"));
    const membership = pool ? await store.getPoolMembership(pool.id, account.id) : null;
    if (!pool || !membership) return c.json({ error: "not_found" }, 404);
    if (membership.role !== "owner" && membership.role !== "admin") return c.json({ error: "forbidden" }, 403);
    const payload = await buildPoolExportPayload(store, pool, c.env, now);
    return c.json(signPoolExport(payload, c.env));
  });

  app.post("/v1/pools/import", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = await authAccount(c, store, now);
    if (!account) return c.json({ error: "unauthorized" }, 401);
    const body = await readBody(c);
    const bundle = parsePoolExport(body);
    if (!bundle) return c.json({ error: "invalid_bundle" }, 400);
    const imported = await importPoolBundle(store, bundle, account, now, c.env);
    if ("error" in imported) return c.json({ error: imported.error }, 400);
    return c.json(
      {
        pool: {
          id: imported.pool.id,
          name: imported.pool.name,
          routing_mode: imported.pool.routing_mode,
          allow_public_spend: imported.pool.allow_public_spend,
          split_mode: imported.pool.split_mode ?? "host_owner",
        },
        hosts: imported.hosts.map((h) => ({
          id: h.id,
          sign_pubkey: h.sign_pubkey ?? null,
          seal_pubkey: h.seal_pubkey ?? null,
        })),
        members: imported.members.map((m) => ({ account_id: m.account_id, role: m.role })),
        invites: imported.invites.map((invite) => ({ code: invite.code, role: invite.role, max_uses: invite.max_uses, expires_at: invite.expires_at })),
        skipped_hosts: imported.skipped_hosts,
      },
      201,
    );
  });
}
