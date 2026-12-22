import { endWaitingForKey } from "../pools/leaving";
import { API_KEY_PREFIX, HOST_TOKEN_PREFIX } from "@neuronpool/shared";
import { randomId, randomToken, sha256Hex } from "../crypto";
import { renderDashboard, stashNewSecret } from "../pages/dashboard-data";
import { loginRedirect } from "../pages/account";
import type { Context } from "hono";
import { accountFromCookie, managingKey, endingOf, givenName, readBody, safeJson, textOf, type App, type AppDeps, type Vars } from "../http";
import { KEY_SCOPE_MANAGE, MANAGING_KEY_SCOPES } from "../accounts/policy";
import { DEFAULT_API_KEY_RPM, DEFAULT_API_KEY_TPM, MOST_API_KEY_RPM, MOST_API_KEY_TPM } from "../rate-limit";
import { isApiKeyChannel, type Account, type Bindings } from "../types";

type Limits = { rpm: number; tpm: number };

function limitsFrom(body: Record<string, unknown>, now: Limits): Limits | { error: string; message: string } {
  const read = (value: unknown, held: number, usual: number, least: number, most: number) => {
    if (value === undefined) return held;
    if (value === null) return usual;
    return typeof value === "number" && Number.isInteger(value) && value >= least && value <= most ? value : null;
  };
  const rpm = read(body.rpm, now.rpm, DEFAULT_API_KEY_RPM, 1, MOST_API_KEY_RPM);
  const tpm = read(body.tpm, now.tpm, DEFAULT_API_KEY_TPM, 0, MOST_API_KEY_TPM);
  if (rpm === null) return { error: "invalid_rpm", message: `rpm must be a whole number from 1 to ${MOST_API_KEY_RPM.toLocaleString("en-US")}.` };
  if (tpm === null) return { error: "invalid_tpm", message: `tpm must be a whole number from 0 (no limit) to ${MOST_API_KEY_TPM.toLocaleString("en-US")}.` };
  return { rpm, tpm };
}

async function keyManager(c: Context<{ Bindings: Bindings; Variables: Vars }>, now: number): Promise<{ account: Account; byKey: string | null } | null> {
  const person = await accountFromCookie(c, now);
  if (person) return { account: person, byKey: null };
  const managing = await managingKey(c.get("store"), c.req.header("Authorization"));
  return managing && { account: managing.account, byKey: managing.key.id };
}

export function registerKeysRoutes(app: App, deps: AppDeps) {
  app.post("/api-keys", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const account = await accountFromCookie(c, now);
    if (!account) return c.redirect(loginRedirect("/dashboard"));
    const body = await readBody(c);
    const store = c.get("store");
    const worksWith = textOf(body, "works_with");
    const poolId = worksWith.startsWith("pool:") ? worksWith.slice("pool:".length) : null;
    if (poolId && !(await store.getPoolMembership(poolId, account.id))) {
      return c.html(await renderDashboard(c, account, now, { page: "overview", flash: "unknown_pool" }), 403);
    }
    const orgField = worksWith.startsWith("org:") ? worksWith.slice("org:".length) : body.org_id;
    const orgId = typeof orgField === "string" && orgField ? orgField : null;
    if (orgId) {
      const membership = await store.getOrgMembership(orgId, account.id);
      if (!membership || membership.role === "auditor") {
        return c.html(await renderDashboard(c, account, now, { page: "overview", flash: "forbidden" }), 403);
      }
      c.set("company_id", orgId);
    }
    const plaintext = randomToken(API_KEY_PREFIX);
    const id = randomId();
    c.set("change", { target: id });
    await store.createApiKey({
      id,
      account_id: account.id,
      name: givenName(body.name),
      prefix: plaintext.slice(0, 16),
      ending: endingOf(plaintext),
      key_hash: await sha256Hex(plaintext),
      pool_id: poolId,
      org_id: orgId,
      ...(worksWith === "manage" ? { scopes: MANAGING_KEY_SCOPES } : {}),
      created_at: now,
    });
    stashNewSecret(c, "key", account.id, plaintext);
    return c.redirect("/dashboard");
  });

  app.post("/v1/api-keys", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const manager = await keyManager(c, now);
    if (!manager) return c.json({ error: "unauthorized" }, 401);
    const { account } = manager;
    const body = await readBody(c);
    const store = c.get("store");
    const poolId = typeof body.pool_id === "string" && body.pool_id ? body.pool_id : null;
    if (poolId) {
      const membership = await store.getPoolMembership(poolId, account.id);
      if (!membership) return c.json({ error: "forbidden" }, 403);
    }
    const orgId = typeof body.org_id === "string" && body.org_id ? body.org_id : null;
    if (orgId) {
      const membership = await store.getOrgMembership(orgId, account.id);
      if (!membership || membership.role === "auditor") return c.json({ error: "forbidden" }, 403);
    }
    const channel = body.channel === undefined ? "direct" : body.channel;
    if (!isApiKeyChannel(channel)) return c.json({ error: "invalid_channel" }, 400);
    if (body.manage != null && typeof body.manage !== "boolean") return c.json({ error: "invalid_manage" }, 400);
    if (body.manage === true && (poolId || orgId)) return c.json({ error: "manage_needs_own_key" }, 400);
    if (manager.byKey && body.manage === true) {
      return c.json({ error: "sign_in_required", message: "A managing key can't make another managing key. Make one on the site while signed in." }, 403);
    }
    const plaintext = randomToken(API_KEY_PREFIX);
    const limits = limitsFrom(body, { rpm: DEFAULT_API_KEY_RPM, tpm: DEFAULT_API_KEY_TPM });
    if ("error" in limits) return c.json(limits, 400);
    const row = await store.createApiKey({
      ...limits,
      id: randomId(),
      account_id: account.id,
      name: givenName(body.name),
      prefix: plaintext.slice(0, 16),
      ending: endingOf(plaintext),
      key_hash: await sha256Hex(plaintext),
      pool_id: poolId,
      org_id: orgId,
      channel,
      ...(body.manage === true ? { scopes: MANAGING_KEY_SCOPES } : {}),
      created_at: now,
    });
    return c.json({
      id: row.id,
      name: row.name,
      prefix: row.prefix,
      ending: row.ending ?? null,
      pool_id: row.pool_id ?? null,
      org_id: row.org_id ?? null,
      channel: row.channel ?? "direct",
      ...limits,
      manage: (row.scopes ?? []).includes(KEY_SCOPE_MANAGE),
      key: plaintext,
    });
  });

  app.get("/v1/api-keys", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const manager = await keyManager(c, now);
    if (!manager) return c.json({ error: "unauthorized" }, 401);
    const { account } = manager;
    const store = c.get("store");
    const keys = await store.listApiKeys(account.id);
    const keysWithPools = await Promise.all(
      keys.map(async (k) => {
        const pool = k.pool_id ? await store.getPool(k.pool_id) : null;
        return {
          id: k.id,
          name: k.name,
          prefix: k.prefix,
          ending: k.ending ?? null,
          pool_id: k.pool_id ?? null,
          pool: pool ? { id: pool.id, name: pool.name } : null,
          org_id: k.org_id ?? null,
          channel: k.channel ?? "direct",
          min_trust: k.min_trust ?? "software",
          rpm: k.rpm ?? DEFAULT_API_KEY_RPM,
          tpm: k.tpm ?? DEFAULT_API_KEY_TPM,
          scopes: k.scopes ?? [],
          revoked_at: k.revoked_at,
          created_at: k.created_at,
        };
      }),
    );
    return c.json({ keys: keysWithPools });
  });

  app.patch("/v1/api-keys/:id", async (c) => {
    const manager = await keyManager(c, deps.now?.() ?? Date.now());
    if (!manager) return c.json({ error: "unauthorized" }, 401);
    const store = c.get("store");
    const key = (await store.listApiKeys(manager.account.id)).find((row) => row.id === c.req.param("id") && row.revoked_at == null);
    if (!key) return c.json({ error: "not_found" }, 404);
    if (manager.byKey && (key.scopes ?? []).includes(KEY_SCOPE_MANAGE)) {
      return c.json({ error: "sign_in_required", message: "A managing key can change ordinary keys. Change managing keys on the site while signed in." }, 403);
    }
    const limits = limitsFrom(await readBody(c), { rpm: key.rpm ?? DEFAULT_API_KEY_RPM, tpm: key.tpm ?? DEFAULT_API_KEY_TPM });
    if ("error" in limits) return c.json(limits, 400);
    await store.setApiKeyLimits(key.id, limits.rpm, limits.tpm);
    return c.json({ id: key.id, ...limits });
  });

  app.delete("/v1/api-keys/:id", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const manager = await keyManager(c, now);
    if (!manager) return c.json({ error: "unauthorized" }, 401);
    const { account } = manager;
    const id = c.req.param("id");
    if (manager.byKey && id !== manager.byKey) {
      const target = (await c.get("store").listApiKeys(account.id)).find((key) => key.id === id);
      if (target && (target.scopes ?? []).includes(KEY_SCOPE_MANAGE)) {
        return c.json({ error: "sign_in_required", message: "A managing key can remove itself and ordinary keys. Remove other managing keys on the site while signed in." }, 403);
      }
    }
    const revoked = await c.get("store").revokeApiKey(id, account.id, now);
    if (!revoked) return c.json({ error: "not_found" }, 404);
    await endWaitingForKey(c.get("store"), c.get("jobs"), id, now);
    return c.json({ ok: true, id });
  });

  app.post("/host-tokens", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const account = await accountFromCookie(c, now);
    if (!account) return c.redirect(loginRedirect("/dashboard/machines"));
    const body = await readBody(c);
    const orgId = typeof body.org_id === "string" && body.org_id ? body.org_id : null;
    if (orgId) {
      const membership = await c.get("store").getOrgMembership(orgId, account.id);
      if (!membership || membership.role === "auditor") return c.redirect("/dashboard/machines?flash=org_forbidden");
      c.set("company_id", orgId);
    }
    const plaintext = randomToken(HOST_TOKEN_PREFIX);
    const id = randomId();
    c.set("change", { target: id });
    await c.get("store").createHostToken({
      id,
      account_id: account.id,
      prefix: plaintext.slice(0, 16),
      ending: endingOf(plaintext),
      token_hash: await sha256Hex(plaintext),
      created_at: now,
      org_id: orgId,
    });
    stashNewSecret(c, "token", account.id, plaintext);
    return c.redirect("/dashboard/machines");
  });

  app.post("/v1/host-tokens", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const manager = await keyManager(c, now);
    if (!manager) return c.json({ error: "unauthorized" }, 401);
    const { account } = manager;
    const raw = await c.req.text();
    const body = (raw ? (safeJson(raw) as Record<string, unknown> | null) : null) ?? {};
    const orgId = typeof body.org_id === "string" && body.org_id ? body.org_id : null;
    if (orgId) {
      const membership = await c.get("store").getOrgMembership(orgId, account.id);
      if (!membership || membership.role === "auditor") return c.json({ error: "forbidden" }, 403);
      c.set("company_id", orgId);
    }
    const plaintext = randomToken(HOST_TOKEN_PREFIX);
    const row = await c.get("store").createHostToken({
      id: randomId(),
      account_id: account.id,
      prefix: plaintext.slice(0, 16),
      ending: endingOf(plaintext),
      token_hash: await sha256Hex(plaintext),
      created_at: now,
      org_id: orgId,
    });
    return c.json({ id: row.id, prefix: row.prefix, ending: row.ending ?? null, token: plaintext });
  });

  app.get("/v1/host-tokens", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const manager = await keyManager(c, now);
    if (!manager) return c.json({ error: "unauthorized" }, 401);
    const { account } = manager;
    const tokens = await c.get("store").listHostTokens(account.id);
    return c.json({
      tokens: tokens.map((t) => ({
        id: t.id,
        prefix: t.prefix,
        ending: t.ending ?? null,
        name: t.name ?? null,
        created_at: t.created_at,
        revoked_at: t.revoked_at,
      })),
    });
  });

  app.delete("/v1/host-tokens/:id", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const manager = await keyManager(c, now);
    if (!manager) return c.json({ error: "unauthorized" }, 401);
    const { account } = manager;
    const id = c.req.param("id");
    const revoked = await c.get("store").revokeHostToken(id, account.id, now);
    if (!revoked) return c.json({ error: "not_found" }, 404);
    return c.json({ ok: true, id });
  });
}
