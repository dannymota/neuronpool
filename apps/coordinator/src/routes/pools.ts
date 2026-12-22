import { computerName } from "../hosts/name";
import { APP_URL, ASK_KEY_NAME, hostOnline } from "@neuronpool/shared";
import { randomId } from "../crypto";
import { joinPageHtml } from "../pages/join";
import {
  poolNotFoundHtml,
  poolPageHtml,
  type PoolPageHost,
  type PoolPageInvite,
  type PoolPageMember,
  type PoolPageUsage,
} from "../pages/pools";
import { DEFAULT_POOL_MEMBER_DAILY_TOKENS, MEMBER_LIMIT_MAX, MEMBER_LIMIT_MIN, memberLimitOf, POOL_USAGE_WINDOW_DAYS, effectivePoolLimits, poolQuotaWarning, type LimitsEnv, utcDayId } from "../pools/pool-quota";
import { filesFor } from "../files";
import { trainingHubFor } from "../training/keeper";
import { endWaiting, leavePool, leavePoolTrainings } from "../pools/leaving";
import { inviteProblem, makeInvite, mayJoin } from "../pools/invites";
import { modelsOn } from "../models/engine-models";
import { privateModels } from "../training/private";
import { accountFromCookie, accountFromManagingKey, changedFields, givenName, hostFromToken, keyHint, readBody, safeJson, speakerFrom, speaksFor, visitorHeaders, textOf, type App, type AppDeps } from "../http";
import type { NeuronpoolStore } from "../storage/store";
import { isPoolSplitMode, normalizePoolSplitMode } from "../billing/pool-split";
import type { Account, Host, Pool, PoolInvite, PoolInviteRole, PoolMember, PoolRole, PoolRoutingMode } from "../types";

const MOST_INVITE_HOURS = 10 * 365 * 24;

const ROUTING_MODES: readonly PoolRoutingMode[] = ["pool", "prefer-pool"];
const POOL_ROLES: readonly PoolRole[] = ["owner", "admin", "member"];
const INVITE_ROLES: readonly PoolInviteRole[] = ["admin", "member"];

function isPoolRole(value: unknown): value is PoolRole {
  return typeof value === "string" && (POOL_ROLES as readonly string[]).includes(value);
}

function isInviteRole(value: unknown): value is PoolInviteRole {
  return typeof value === "string" && (INVITE_ROLES as readonly string[]).includes(value);
}

function inviteUrl(appUrl: string | undefined, code: string): string {
  return `${(appUrl ?? APP_URL).replace(/\/$/, "")}/join/${code}`;
}

function inviteView(invite: PoolInvite, appUrl: string | undefined) {
  return {
    id: invite.id,
    pool_id: invite.pool_id,
    code: invite.code,
    role: invite.role,
    max_uses: invite.max_uses,
    uses: invite.uses,
    expires_at: invite.expires_at,
    created_by: invite.created_by,
    created_at: invite.created_at,
    revoked_at: invite.revoked_at,
    url: inviteUrl(appUrl, invite.code),
  };
}

function isRoutingMode(value: unknown): value is PoolRoutingMode {
  return typeof value === "string" && (ROUTING_MODES as readonly string[]).includes(value);
}

function toFlag(value: unknown): number {
  if (value === true || value === 1 || value === "1" || value === "true") return 1;
  return 0;
}

async function authAccount(
  c: Parameters<typeof accountFromCookie>[0] & { req: { header: (n: string) => string | undefined } },
  store: NeuronpoolStore,
  now: number,
): Promise<Account | null> {
  return (await authManager(c, store, now)) ?? (await hostFromToken(store, c.req.header("Authorization")));
}

async function authManager(
  c: Parameters<typeof accountFromCookie>[0] & { req: { header: (n: string) => string | undefined } },
  store: NeuronpoolStore,
  now: number,
): Promise<Account | null> {
  return (await accountFromCookie(c, now)) ?? (await accountFromManagingKey(store, c.req.header("Authorization")));
}

type RedeemResult =
  | { ok: true; pool: Pool; membership: PoolMember; joined: boolean }
  | { ok: false; status: 400 | 403 | 404 | 410; error: string };

async function redeemInvite(
  store: NeuronpoolStore,
  code: string,
  account: Account,
  now: number,
): Promise<RedeemResult> {
  if (!code) return { ok: false, status: 400, error: "invalid_code" };
  const invite = await store.getPoolInviteByCode(code.toLowerCase());
  if (!invite) return { ok: false, status: 404, error: "invalid_code" };
  const pool = await store.getPool(invite.pool_id);
  if (!pool) return { ok: false, status: 404, error: "invalid_code" };

  const existing = await store.getPoolMembership(pool.id, account.id);
  if (existing) return { ok: true, pool, membership: existing, joined: false };

  const problem = await inviteProblem(store, invite, account.id, now);
  if (problem) return { ok: false, status: 410, error: problem };
  if (!(await mayJoin(store, pool, account.id))) return { ok: false, status: 403, error: "not_in_organization" };

  const joined = (await store.consumePoolInvite(invite.code, account.id, now)) !== null;
  const membership = await store.getPoolMembership(pool.id, account.id);
  return membership ? { ok: true, pool, membership, joined } : { ok: false, status: 410, error: "invite_unavailable" };
}

function finite(limit: number): number | null {
  return Number.isFinite(limit) ? limit : null;
}

async function poolView(env: LimitsEnv, store: NeuronpoolStore, pool: Pool, role: string, now: number, answering: Host[] = []) {
  const limits = effectivePoolLimits(env, pool, answering);
  return {
    id: pool.id,
    owner_account_id: pool.owner_account_id,
    name: pool.name,
    routing_mode: pool.routing_mode,
    allow_public_spend: pool.allow_public_spend,
    org_id: pool.org_id ?? null,
    split_mode: normalizePoolSplitMode(pool.split_mode),
    daily_token_quota: finite(limits.dailyTokenQuota),
    member_daily_tokens: finite(limits.memberDailyTokens),
    max_concurrency: finite(limits.maxConcurrency),
    created_at: pool.created_at,
    updated_at: pool.updated_at,
    role,
  };
}


function poolUsageWindow(now: number) {
  return {
    window_days: POOL_USAGE_WINDOW_DAYS,
    since: now - POOL_USAGE_WINDOW_DAYS * 24 * 60 * 60 * 1000,
    until: now,
  };
}

function poolHostView(id: string, host: Host | null, now: number) {
  if (!host) {
    return {
      id,
      account_id: null,
      hostname: null,
      name: null,
      os: null,
      runner: null,
      arch: null,
      hardware: null,
      models: [] as string[],
      max_concurrency: 1,
      last_heartbeat_at: null,
      revoked_at: null,
      created_at: null,
      online: false,
      paused: false,
    };
  }
  return {
    id: host.id,
    account_id: host.account_id,
    hostname: host.hostname,
    name: computerName(host),
    os: host.os,
    runner: host.runner,
    arch: host.arch ?? null,
    hardware: host.hardware_json ? safeJson(host.hardware_json) : null,
    models: parseModels(host.models_json),
    max_concurrency: host.max_concurrency ?? 1,
    last_heartbeat_at: host.last_heartbeat_at,
    revoked_at: host.revoked_at ?? null,
    created_at: host.created_at,
    online: hostOnline(host.last_heartbeat_at, now),
    paused: host.paused_at != null,
  };
}

export function registerPoolsRoutes(app: App, deps: AppDeps) {
  app.post("/v1/pools", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = await authManager(c, store, now);
    if (!account) return c.json({ error: "unauthorized" }, 401);

    const body = await readBody(c);
    const name = givenName(body.name);
    if (!name) return c.json({ error: "invalid_name" }, 400);
    const routingMode = body.routing_mode ?? "prefer-pool";
    if (!isRoutingMode(routingMode)) return c.json({ error: "invalid_routing_mode" }, 400);

    const orgId = typeof body.org_id === "string" && body.org_id ? body.org_id : null;
    if (orgId) {
      const membership = await store.getOrgMembership(orgId, account.id);
      if (!membership || membership.role === "auditor") return c.json({ error: "forbidden" }, 403);
    }

    const pool = await store.createPool({
      id: randomId(),
      owner_account_id: account.id,
      name,
      routing_mode: routingMode,
      allow_public_spend: toFlag(body.allow_public_spend),
      org_id: orgId,
      created_at: now,
      updated_at: now,
    });
    await store.addPoolMember({ pool_id: pool.id, account_id: account.id, role: "owner", created_at: now, spends_credits: pool.allow_public_spend });
    return c.json({ pool: await poolView(c.env, store, pool, "owner", now) }, 201);
  });

  app.post("/pools", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const account = await accountFromCookie(c, now);
    if (!account) return c.redirect(`/login?next=${encodeURIComponent("/dashboard/pools")}`);
    const body = await readBody(c);
    const name = givenName(body.name);
    const orgId = typeof body.org_id === "string" && body.org_id ? body.org_id : undefined;
    if (!name) return c.redirect("/dashboard/pools?flash=invalid_name");
    const created = await app.request(
      "/v1/pools",
      {
        method: "POST",
        headers: {
          ...visitorHeaders(c),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name, routing_mode: "prefer-pool", org_id: orgId }),
      },
      c.env,
    );
    if (created.status === 401) return c.redirect(`/login?next=${encodeURIComponent("/dashboard/pools")}`);
    if (!created.ok) return c.redirect("/dashboard/pools?flash=invalid_name");
    let poolId = "";
    try {
      const payload = (await created.json()) as { pool?: { id?: string } };
      poolId = payload.pool?.id ?? "";
    } catch {
      poolId = "";
    }
    if (!poolId) return c.redirect("/dashboard/pools?flash=invalid_name");
    return c.redirect(`/pools/${poolId}`);
  });

  app.get("/v1/pools", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = await authAccount(c, store, now);
    if (!account) return c.json({ error: "unauthorized" }, 401);

    const [pools, roles] = await Promise.all([store.listPoolsForAccount(account.id), store.poolRolesOf(account.id)]);
    return c.json({ pools: await Promise.all(pools.map((pool) => poolView(c.env, store, pool, roles.get(pool.id) ?? "member", now))) });
  });

  app.get("/v1/pools/:id", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = await authAccount(c, store, now);
    if (!account) return c.json({ error: "unauthorized" }, 401);

    const pool = await store.getPool(c.req.param("id"));
    const membership = pool ? await store.getPoolMembership(pool.id, account.id) : null;
    if (!pool || !membership) return c.json({ error: "not_found" }, 404);

    const members = await store.listPoolMembers(pool.id);
    const hostIds = await store.listPoolHosts(pool.id);
    const hostById = new Map((await store.listHostsByIds(hostIds)).map((host) => [host.id, host] as const));
    const hosts = hostIds.filter((id) => hostById.get(id)?.revoked_at == null).map((id) => poolHostView(id, hostById.get(id) ?? null, now));
    const usageWindow = poolUsageWindow(now);
    const usageTotals = await store.sumPoolUsage(pool.id, usageWindow.since);
    const answering = [...hostById.values()].filter((host) => host.revoked_at == null && host.paused_at == null && hostOnline(host.last_heartbeat_at, now));
    const limits = effectivePoolLimits(c.env, pool, answering);
    const used = await store.getPoolDailyTokens(pool.id, utcDayId(now));
    return c.json({
      pool: await poolView(c.env, store, pool, membership.role, now, answering),
      members: members.map((m) => ({ account_id: m.account_id, role: m.role, created_at: m.created_at })),
      hosts,
      counts: {
        members: members.length,
        hosts: hosts.length,
        online_hosts: hosts.filter((h) => h.online).length,
      },
      usage: {
        window_days: usageWindow.window_days,
        since: usageWindow.since,
        until: usageWindow.until,
        members: usageTotals,
      },
      quota: {
        used,
        daily_token_quota: finite(limits.dailyTokenQuota),
        member_daily_tokens: finite(limits.memberDailyTokens),
        max_concurrency: finite(limits.maxConcurrency),
      },
    });
  });

  app.post("/v1/pools/:id/hosts", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const speaker = await speakerFrom(c, store, now);
    if (!speaker) return c.json({ error: "unauthorized" }, 401);
    const account = speaker.account;

    const pool = await store.getPool(c.req.param("id"));
    const membership = pool ? await store.getPoolMembership(pool.id, account.id) : null;
    if (!pool || !membership) return c.json({ error: "not_found" }, 404);

    const body = await readBody(c);
    const hostId = typeof body.host_id === "string" ? body.host_id : "";
    const host = hostId ? await store.getHost(hostId) : null;
    if (!host || !speaksFor(speaker, host) || host.revoked_at != null) return c.json({ error: "unknown_host" }, 404);

    const attached = await store.addPoolHost(pool.id, host.id, now);
    if (!attached) c.set("change", null);
    return c.json({ ok: true, attached });
  });

  app.delete("/v1/pools/:id/hosts/:hostId", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const speaker = await speakerFrom(c, store, now);
    if (!speaker) return c.json({ error: "unauthorized" }, 401);
    const account = speaker.account;

    const pool = await store.getPool(c.req.param("id"));
    const membership = pool ? await store.getPoolMembership(pool.id, account.id) : null;
    if (!pool || !membership) return c.json({ error: "not_found" }, 404);

    const host = await store.getHost(c.req.param("hostId"));
    if (!host || !(await store.listPoolHosts(pool.id)).includes(host.id)) return c.json({ error: "unknown_host" }, 404);
    const manages = (membership.role === "owner" || membership.role === "admin") && speaker.computer === null;
    if (!speaksFor(speaker, host) && !manages) return c.json({ error: host.account_id === account.id ? "unknown_host" : "forbidden" }, host.account_id === account.id ? 404 : 403);

    return c.json({ ok: true, detached: await store.removePoolHost(pool.id, host.id) });
  });

  app.patch("/v1/pools/:id", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = await authManager(c, store, now);
    if (!account) return c.json({ error: "unauthorized" }, 401);

    const pool = await store.getPool(c.req.param("id"));
    const membership = pool ? await store.getPoolMembership(pool.id, account.id) : null;
    if (!pool || !membership) return c.json({ error: "not_found" }, 404);
    if (membership.role !== "owner" && membership.role !== "admin") return c.json({ error: "forbidden" }, 403);

    const body = await readBody(c);
    const patch: Partial<Pool> = {};
    if (body.name !== undefined) {
      const name = givenName(body.name);
      if (!name) return c.json({ error: "invalid_name" }, 400);
      patch.name = name;
    }
    if (body.routing_mode !== undefined) {
      if (!isRoutingMode(body.routing_mode)) return c.json({ error: "invalid_routing_mode" }, 400);
      patch.routing_mode = body.routing_mode;
    }
    if (body.allow_public_spend !== undefined) {
      patch.allow_public_spend = toFlag(body.allow_public_spend);
      if (patch.allow_public_spend === 1 && patch.routing_mode === undefined && pool.routing_mode === "pool") patch.routing_mode = "prefer-pool";
    }

    if (body.member_daily_tokens !== undefined) {
      const most = body.member_daily_tokens;
      if (most !== null && !(typeof most === "number" && Number.isInteger(most) && most >= MEMBER_LIMIT_MIN && most <= MEMBER_LIMIT_MAX)) return c.json({ error: "invalid_member_limit" }, 400);
      patch.member_daily_tokens = most === null ? DEFAULT_POOL_MEMBER_DAILY_TOKENS : most === DEFAULT_POOL_MEMBER_DAILY_TOKENS ? most - 1 : most;
    }
    c.set("change", changedFields(pool, patch));

    const updated = await store.updatePool(pool.id, patch, now);
    if (!updated) return c.json({ error: "not_found" }, 404);
    if (patch.allow_public_spend === 1 && pool.allow_public_spend !== 1) await store.setPoolMemberSpending(pool.id, account.id, true);
    return c.json({ pool: await poolView(c.env, store, updated, membership.role, now) });
  });

  app.put("/v1/pools/:id/my-credits", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = await authManager(c, store, now);
    if (!account) return c.json({ error: "unauthorized" }, 401);
    const { spend } = await readBody(c);
    if (typeof spend !== "boolean") return c.json({ error: "invalid_spend" }, 400);
    return (await store.setPoolMemberSpending(c.req.param("id"), account.id, spend)) ? c.json({ spend }) : c.json({ error: "not_found" }, 404);
  });

  app.delete("/v1/pools/:id", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = await authManager(c, store, now);
    if (!account) return c.json({ error: "unauthorized" }, 401);

    const pool = await store.getPool(c.req.param("id"));
    const membership = pool ? await store.getPoolMembership(pool.id, account.id) : null;
    if (!pool || !membership) return c.json({ error: "not_found" }, 404);
    if (membership.role !== "owner") return c.json({ error: "forbidden" }, 403);

    if ((await store.countPoolInFlight(pool.id)) > 0) return c.json({ error: "pool_busy" }, 409);
    await leavePoolTrainings(store, trainingHubFor(store, filesFor(deps, c.env), c.env.TRAINING_ROOM), pool.id, "everyone", now);
    await store.deletePool(pool.id, now);
    return c.json({ ok: true });
  });

  app.post("/v1/pools/:id/invites", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = await authManager(c, store, now);
    if (!account) return c.json({ error: "unauthorized" }, 401);

    const pool = await store.getPool(c.req.param("id"));
    const membership = pool ? await store.getPoolMembership(pool.id, account.id) : null;
    if (!pool || !membership) return c.json({ error: "not_found" }, 404);
    if (membership.role !== "owner" && membership.role !== "admin") return c.json({ error: "forbidden" }, 403);

    const body = await readBody(c);
    const role = body.role === undefined ? "member" : body.role;
    if (!isInviteRole(role)) return c.json({ error: "invalid_role" }, 400);

    let maxUses: number | null = null;
    if (body.max_uses !== undefined && body.max_uses !== null && body.max_uses !== "") {
      const n = Number(body.max_uses);
      if (!Number.isInteger(n) || n < 1) return c.json({ error: "invalid_max_uses" }, 400);
      maxUses = n;
    }

    let expiresAt: number | null = null;
    if (body.expires_in_hours !== undefined && body.expires_in_hours !== null && body.expires_in_hours !== "") {
      const hours = Number(body.expires_in_hours);
      if (!Number.isFinite(hours) || hours <= 0 || hours > MOST_INVITE_HOURS) return c.json({ error: "invalid_expiry" }, 400);
      expiresAt = now + Math.round(hours * 60 * 60 * 1000);
    }

    const invite = await makeInvite(store, { poolId: pool.id, role, maxUses, expiresAt, createdBy: account.id }, now);
    if (!invite) return c.json({ error: "code_generation_failed" }, 500);
    return c.json({ invite: inviteView(invite, c.env.APP_URL) }, 201);
  });

  app.get("/v1/pools/:id/invites", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = await authAccount(c, store, now);
    if (!account) return c.json({ error: "unauthorized" }, 401);

    const pool = await store.getPool(c.req.param("id"));
    const membership = pool ? await store.getPoolMembership(pool.id, account.id) : null;
    if (!pool || !membership) return c.json({ error: "not_found" }, 404);
    if (membership.role !== "owner" && membership.role !== "admin") return c.json({ error: "forbidden" }, 403);

    const manages = (await authManager(c, store, now)) !== null;
    const invites = (await store.listPoolInvites(pool.id)).filter((invite) => manages || invite.role === "member");
    return c.json({ invites: invites.map((i) => inviteView(i, c.env.APP_URL)) });
  });

  app.delete("/v1/pools/:id/invites/:inviteId", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = await authManager(c, store, now);
    if (!account) return c.json({ error: "unauthorized" }, 401);

    const pool = await store.getPool(c.req.param("id"));
    const membership = pool ? await store.getPoolMembership(pool.id, account.id) : null;
    if (!pool || !membership) return c.json({ error: "not_found" }, 404);
    if (membership.role !== "owner" && membership.role !== "admin") return c.json({ error: "forbidden" }, 403);

    const revoked = await store.revokePoolInvite(c.req.param("inviteId"), pool.id, now);
    if (!revoked) return c.json({ error: "not_found" }, 404);
    return c.json({ ok: true });
  });

  app.post("/v1/pools/join", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = await authAccount(c, store, now);
    if (!account) return c.json({ error: "unauthorized" }, 401);

    const body = await readBody(c);
    const code = textOf(body, "code").trim();
    const result = await redeemInvite(store, code, account, now);
    if (!result.ok) return c.json({ error: result.error }, result.status);
    if (!result.joined) c.set("change", null);
    return c.json({ pool: await poolView(c.env, store, result.pool, result.membership.role, now), joined: result.joined });
  });

  app.get("/join/:code", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const code = c.req.param("code");
    const account = await accountFromCookie(c, now);
    const invite = await store.getPoolInviteByCode(code);
    const pool = invite ? await store.getPool(invite.pool_id) : null;
    if (!invite || !pool) return c.html(joinPageHtml({ kind: "invalid", reason: "invalid_code" }, account), 404);
    if (!account) {
      const ended = await inviteProblem(store, invite, null, now);
      return ended ? c.html(joinPageHtml({ kind: "invalid", reason: ended }, null), 410) : c.html(joinPageHtml({ kind: "guest", poolName: pool.name, code }, null));
    }

    const membership = await store.getPoolMembership(pool.id, account.id);
    if (membership) {
      return c.html(
        joinPageHtml({ kind: "already", poolName: pool.name, poolId: pool.id, role: membership.role }, account),
      );
    }
    const problem = await inviteProblem(store, invite, account.id, now);
    if (problem) return c.html(joinPageHtml({ kind: "invalid", reason: problem }, account), 410);
    if (!(await mayJoin(store, pool, account.id))) return c.html(joinPageHtml({ kind: "invalid", reason: "not_in_organization" }, account), 403);
    return c.html(
      joinPageHtml(
        {
          kind: "ready",
          poolName: pool.name,
          code,
          role: invite.role,
          uses: invite.uses,
          maxUses: invite.max_uses,
          expiresAt: invite.expires_at,
        },
        account,
      ),
    );
  });

  app.post("/join/:code", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const code = c.req.param("code");
    const account = await accountFromCookie(c, now);
    if (!account) return c.redirect(`/login?next=${encodeURIComponent(`/join/${code}`)}`);

    const result = await redeemInvite(store, code, account, now);
    if (!result.ok) {
      const status = result.status === 400 ? 404 : result.status;
      return c.html(joinPageHtml({ kind: "invalid", reason: result.error }, account), status);
    }
    if (!result.joined) c.set("change", null);
    return c.redirect(`/pools/${result.pool.id}`);
  });

  app.delete("/v1/pools/:id/members/:accountId", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = await authAccount(c, store, now);
    if (!account) return c.json({ error: "unauthorized" }, 401);

    const pool = await store.getPool(c.req.param("id"));
    const membership = pool ? await store.getPoolMembership(pool.id, account.id) : null;
    if (!pool || !membership) return c.json({ error: "not_found" }, 404);

    const targetId = c.req.param("accountId");
    const target = await store.getPoolMembership(pool.id, targetId);
    if (!target) return c.json({ error: "not_found" }, 404);

    if (targetId === account.id) {
      if (membership.role === "owner") return c.json({ error: "transfer_required" }, 409);
      await leavePool(store, trainingHubFor(store, filesFor(deps, c.env), c.env.TRAINING_ROOM), pool.id, account.id, now);
      await endWaiting(store, c.get("jobs"), pool.id, account.id, now);
      return c.json({ ok: true, left: true });
    }

    if (membership.role !== "owner" && membership.role !== "admin") return c.json({ error: "forbidden" }, 403);
    if (!(await authManager(c, store, now))) return c.json({ error: "forbidden" }, 403);
    if (target.role === "owner") return c.json({ error: "forbidden" }, 403);
    if (membership.role === "admin" && target.role === "admin") return c.json({ error: "forbidden" }, 403);

    await leavePool(store, trainingHubFor(store, filesFor(deps, c.env), c.env.TRAINING_ROOM), pool.id, targetId, now);
    await endWaiting(store, c.get("jobs"), pool.id, targetId, now);
    return c.json({ ok: true, removed: true });
  });

  app.patch("/v1/pools/:id/members/:accountId", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = await authManager(c, store, now);
    if (!account) return c.json({ error: "unauthorized" }, 401);

    const pool = await store.getPool(c.req.param("id"));
    const membership = pool ? await store.getPoolMembership(pool.id, account.id) : null;
    if (!pool || !membership) return c.json({ error: "not_found" }, 404);

    const targetId = c.req.param("accountId");
    const target = await store.getPoolMembership(pool.id, targetId);
    if (!target) return c.json({ error: "not_found" }, 404);

    const body = await readBody(c);
    if (!isPoolRole(body.role)) return c.json({ error: "invalid_role" }, 400);
    const role = body.role;

    if (role === "owner") {
      if (membership.role !== "owner") return c.json({ error: "forbidden" }, 403);
      if (target.role === "owner") return c.json({ error: "already_owner" }, 409);
      c.set("change", { was: target.role, role: "owner" });
      await store.passPoolOn(pool.id, targetId, now);
      return c.json({ member: { account_id: targetId, role: "owner" } });
    }

    if (membership.role !== "owner" && membership.role !== "admin") return c.json({ error: "forbidden" }, 403);
    if (target.role === "owner") return c.json({ error: "forbidden" }, 403);
    if (membership.role === "admin" && target.role === "admin" && targetId !== account.id) return c.json({ error: "forbidden" }, 403);

    c.set("change", role === target.role ? null : { was: target.role, role });
    const updated = await store.setPoolMemberRole(pool.id, targetId, role, now);
    return c.json({ member: { account_id: targetId, role: updated?.role ?? role } });
  });

  app.get("/pools/:id", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const id = c.req.param("id");
    const account = await accountFromCookie(c, now);
    if (!account) return c.redirect(`/login?next=${encodeURIComponent(`/pools/${id}`)}`);

    const pool = await store.getPool(id);
    const membership = pool ? await store.getPoolMembership(pool.id, account.id) : null;
    if (!pool || !membership) return c.html(poolNotFoundHtml({ email: account.email }), 404);

    const usageWindow = poolUsageWindow(now);
    const [memberRows, hostIds, usageTotals, answers] = await Promise.all([
      store.listPoolMembers(pool.id),
      store.listPoolHosts(pool.id),
      store.sumPoolUsage(pool.id, usageWindow.since),
      store.countPoolAnswers([pool.id], usageWindow.since),
    ]);
    const answeredBy = new Map(answers.map((row) => [row.host_id, row.jobs]));
    const canManageInvites = membership.role === "owner" || membership.role === "admin";
    const [hostRows, inviteRows] = await Promise.all([store.listHostsByIds(hostIds), canManageInvites ? store.listPoolInvites(pool.id) : []]);
    const liveInvites = inviteRows.filter((invite) => invite.revoked_at === null && (invite.expires_at === null || invite.expires_at > now) && (invite.max_uses === null || invite.uses < invite.max_uses));
    const emails = await store.listAccountEmails([
      ...memberRows.map((member) => member.account_id),
      ...hostRows.map((host) => host.account_id),
      ...usageTotals.map((usage) => usage.account_id),
      ...liveInvites.map((invite) => invite.created_by),
    ]);
    const emailFor = (accountId: string): string => emails.get(accountId) ?? accountId;

    const members: PoolPageMember[] = memberRows.map((m) => ({ account_id: m.account_id, email: emailFor(m.account_id), role: m.role, created_at: m.created_at }));
    const hostById = new Map(hostRows.map((host) => [host.id, host] as const));
    const hosts: PoolPageHost[] = hostIds.flatMap((id) => {
      const host = hostById.get(id);
      return host && host.revoked_at == null ? [{ host, online: hostOnline(host.last_heartbeat_at, now), ownerEmail: emailFor(host.account_id), models: parseModels(host.models_json), answers: answeredBy.get(host.id) ?? 0 }] : [];
    });
    const usageByMember: PoolPageUsage[] = usageTotals.map((usage) => ({ ...usage, email: emailFor(usage.account_id) }));

    const invites: PoolPageInvite[] = liveInvites.map((i) => ({
      id: i.id,
      code: i.code,
      role: i.role,
      url: inviteUrl(c.env.APP_URL, i.code),
      uses: i.uses,
      max_uses: i.max_uses,
      created_at: i.created_at,
      expires_at: i.expires_at,
      created_by_email: emailFor(i.created_by),
    }));

    const awake = hosts.filter(({ online, host }) => online && host.paused_at == null).map(({ host }) => host);
    const added = new Map((await modelsOn(store, awake, new Set())).filter((row) => row.model_id.includes("/") && row.kind === "chat" && row.state === "ready").map((row) => [row.model_id, row.name] as const));
    const hidden = await privateModels(store, [...new Set(hosts.flatMap((row) => row.models))], account.id);
    const openModels = [...added].filter(([id]) => !hidden.has(id)).map(([id, name]) => ({ id, name }));

    const baseUrl = `${(c.env.APP_URL ?? APP_URL).replace(/\/$/, "")}/v1`;
    const poolKey = (await store.listApiKeys(account.id)).find(
      (k) => k.pool_id === pool.id && k.revoked_at === null && k.name !== ASK_KEY_NAME,
    );
    const keyPrefix = poolKey ? keyHint(poolKey) : null;

    const attachedIds = new Set(hostIds);
    const attachableHosts = (await store.listHosts(account.id))
      .filter((h) => h.revoked_at == null && !attachedIds.has(h.id))
      .map((h) => ({ id: h.id, hostname: computerName(h) }));

    const limits = effectivePoolLimits(c.env, pool);
    const used = await store.getPoolDailyTokens(pool.id, utcDayId(now));
    const quota = {
      used,
      limit: limits.dailyTokenQuota,
      memberLimit: limits.memberDailyTokens,
      maxConcurrency: limits.maxConcurrency,
      warning: poolQuotaWarning(used, limits.dailyTokenQuota),
      exceeded: used >= limits.dailyTokenQuota,
    };

    return c.html(
      poolPageHtml({
        pool,
        role: membership.role,
        members,
        hosts: hosts.map((row) => ({ ...row, models: row.models.filter((id) => !hidden.has(id)) })),
        openModels,
        usageByMember,
        usageWindowDays: usageWindow.window_days,
        canManageInvites,
        invites,
        baseUrl,
        keyPrefix,
        attachableHosts,
        viewerAccountId: account.id,
        spendsCredits: membership.spends_credits === 1,
        user: { email: account.email },
        quota,
        memberLimit: memberLimitOf(pool),
        flash: c.req.query("flash") ?? undefined,
      }),
    );
  });

  app.post("/v1/pools/:id/split-mode", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = await authManager(c, store, now);
    if (!account) return c.json({ error: "unauthorized" }, 401);

    const pool = await store.getPool(c.req.param("id"));
    const membership = pool ? await store.getPoolMembership(pool.id, account.id) : null;
    if (!pool || !membership) return c.json({ error: "not_found" }, 404);
    if (membership.role !== "owner") return c.json({ error: "forbidden" }, 403);

    const body = await readBody(c);
    if (!isPoolSplitMode(body.split_mode)) return c.json({ error: "invalid_split_mode" }, 400);
    const updated = await store.updatePool(pool.id, { split_mode: body.split_mode }, now);
    if (!updated) return c.json({ error: "not_found" }, 404);
    return c.json({ pool: await poolView(c.env, store, updated, membership.role, now) });
  });

  app.post("/pools/:id/split-mode", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const id = c.req.param("id");
    const account = await accountFromCookie(c, now);
    if (!account) return c.redirect(`/login?next=${encodeURIComponent(`/pools/${id}`)}`);
    const store = c.get("store");
    const pool = await store.getPool(id);
    const membership = pool ? await store.getPoolMembership(pool.id, account.id) : null;
    if (!pool || !membership) return c.html(poolNotFoundHtml({ email: account.email }), 404);
    const body = await readBody(c);
    const splitMode = textOf(body, "split_mode").trim();
    if (!isPoolSplitMode(splitMode)) return c.redirect(`/pools/${id}?flash=invalid_split_mode`);
    const patched = await app.request(
      `/v1/pools/${id}/split-mode`,
      {
        method: "POST",
        headers: {
          ...visitorHeaders(c),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ split_mode: splitMode }),
      },
      c.env,
    );
    if (patched.status === 401) return c.redirect(`/login?next=${encodeURIComponent(`/pools/${id}`)}`);
    if (patched.status === 403) return c.redirect(`/pools/${id}?flash=forbidden`);
    if (!patched.ok) return c.redirect(`/pools/${id}?flash=invalid_split_mode`);
    return c.redirect(`/pools/${id}?flash=split_saved`);
  });
}

function parseModels(modelsJson: string | null | undefined): string[] {
  if (!modelsJson) return [];
  try {
    const parsed = JSON.parse(modelsJson);
    return Array.isArray(parsed) ? parsed.map((m) => String(m)) : [];
  } catch {
    return [];
  }
}

