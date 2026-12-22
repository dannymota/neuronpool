import { closeOrgAccess } from "../accounts/org-access";
import { filesFor } from "../files";
import { trainingHubFor } from "../training/keeper";
import { parseOrgArtifacts, type ModelArtifact, type OrgModelArtifacts } from "../catalog";
import { randomId } from "../crypto";
import { accountFromManagingKey, accountFromCookie, changedFields, following, givenName, readBody, textOf, type App, type AppDeps } from "../http";
import { isValidKeyScope, parseOrgPolicyDoc, unknownRule } from "../accounts/policy";
import { parseAllowedCountries } from "../jobs/routing";
import { outsideAddress, outsideFetch } from "../outside";
import { log } from "../log";
import { notifyOrgAdded } from "../notifications/notify";
import type { NeuronpoolStore } from "../storage/store";
import {
  isOrgModelId,
  isOrgModelVisibility,
  isOrgRole,
  normalizeCountryCodes,
  type Account,
  type Org,
  type OrgModel,
  type OrgRole,
  isOrgRegion,
  type OrgRegion,
} from "../types";

async function authAccount(
  c: Parameters<typeof accountFromCookie>[0] & { req: { header: (n: string) => string | undefined } },
  store: NeuronpoolStore,
  now: number,
): Promise<Account | null> {
  return (
    (await accountFromCookie(c, now)) ?? (await accountFromManagingKey(store, c.req.header("Authorization")))
  );
}

function slugify(text: string): string {
  return (
    text
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "org"
  );
}

function slugSuffix(): string {
  return randomId().replace(/-/g, "").slice(0, 6);
}

function orgView(org: Org, role: string) {
  return {
    id: org.id,
    slug: org.slug,
    name: org.name,
    region: org.region,
    allowed_countries: parseAllowedCountries(org.allowed_countries_json) ?? [],
    created_at: org.created_at,
    role,
  };
}

function allowedCountriesJson(input: unknown): string | null | undefined {
  const codes = normalizeCountryCodes(input);
  if (codes === null) return undefined;
  return codes.length === 0 ? null : JSON.stringify(codes);
}

function canManage(role: OrgRole): boolean {
  return role === "owner" || role === "admin";
}

function artifactView(artifact: ModelArtifact | undefined) {
  if (!artifact) return undefined;
  return { sha256: artifact.sha256, size: artifact.size, source: artifact.source ?? null };
}

function orgModelView(row: OrgModel) {
  const artifacts = parseOrgArtifacts(row.artifacts_json);
  return {
    org_id: row.org_id,
    model_id: row.model_id,
    context_length: row.context_length,
    visibility: row.visibility,
    artifacts: {
      ...(artifacts.gguf ? { gguf: artifactView(artifacts.gguf) } : {}),
      ...(artifacts.mlx ? { mlx: artifactView(artifacts.mlx) } : {}),
    },
  };
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

function parseArtifactInput(value: unknown): ModelArtifact | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  const url = typeof obj.url === "string" ? obj.url.trim() : "";
  if (!url.startsWith("https://")) return null;
  try {
    new URL(url);
  } catch {
    return null;
  }
  const sha256 = typeof obj.sha256 === "string" ? obj.sha256.trim().toLowerCase() : "";
  if (!SHA256_HEX.test(sha256)) return null;
  const size = typeof obj.size === "string" && obj.size.trim() ? Number(obj.size) : obj.size;
  if (typeof size !== "number" || !Number.isInteger(size) || size <= 0) return null;
  const source = obj.source === undefined || obj.source === null || obj.source === "" ? undefined : obj.source;
  if (source !== undefined && source !== "r2" && source !== "s3" && source !== "hub") return null;
  return { url, sha256, size, ...(source ? { source } : {}) };
}

function parseArtifactsInput(value: unknown): OrgModelArtifacts | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  const out: OrgModelArtifacts = {};
  for (const key of Object.keys(obj)) {
    if (key !== "gguf" && key !== "mlx") return null;
    if (obj[key] === undefined || obj[key] === null) continue;
    const artifact = parseArtifactInput(obj[key]);
    if (!artifact) return null;
    out[key] = artifact;
  }
  return out;
}

function regionFrom(body: Record<string, unknown>): OrgRegion | null | undefined {
  const region = textOf(body, "region").trim().toLowerCase();
  if (!region) return null;
  return isOrgRegion(region) ? region : undefined;
}

export function registerOrgsRoutes(app: App, deps: AppDeps) {
  app.post("/v1/orgs", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = await authAccount(c, store, now);
    if (!account) return c.json({ error: "unauthorized" }, 401);

    const body = await readBody(c);
    const name = givenName(body.name);
    if (!name) return c.json({ error: "invalid_name" }, 400);

    const region = regionFrom(body);
    if (region === undefined) return c.json({ error: "invalid_region" }, 400);

    const allowedCountries = allowedCountriesJson(body.allowed_countries);
    if (allowedCountries === undefined) return c.json({ error: "invalid_countries" }, 400);

    const baseSlug =
      typeof body.slug === "string" && body.slug.trim() ? slugify(body.slug) : slugify(name);

    let org: Org | null = null;
    for (let attempt = 0; attempt < 5 && !org; attempt++) {
      const slug = attempt === 0 ? baseSlug : `${baseSlug}-${slugSuffix()}`;
      try {
        org = await store.createOrg({
          id: randomId(),
          slug,
          name,
          plan: "community",
          region,
          allowed_countries_json: allowedCountries,
          created_at: now,
        });
      } catch (err) {
        if ((err as { code?: string }).code !== "slug_taken") throw err;
      }
    }
    if (!org) return c.json({ error: "slug_generation_failed" }, 500);

    await store.addOrgMember({ org_id: org.id, account_id: account.id, role: "owner", created_at: now });
    return c.json({ org: orgView(org, "owner") }, 201);
  });

  app.get("/v1/orgs", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = await authAccount(c, store, now);
    if (!account) return c.json({ error: "unauthorized" }, 401);

    const [orgs, roles] = await Promise.all([store.listOrgsForAccount(account.id), store.orgRolesOf(account.id)]);
    return c.json({ orgs: orgs.map((org) => orgView(org, roles.get(org.id) ?? "member")) });
  });

  app.get("/v1/orgs/:id", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = await authAccount(c, store, now);
    if (!account) return c.json({ error: "unauthorized" }, 401);

    const org = await store.getOrg(c.req.param("id"));
    const membership = org ? await store.getOrgMembership(org.id, account.id) : null;
    if (!org || !membership) return c.json({ error: "not_found" }, 404);

    const members = await store.listOrgMembers(org.id);
    return c.json({
      org: orgView(org, membership.role),
      members: members.map((m) => ({ account_id: m.account_id, role: m.role, created_at: m.created_at })),
      counts: { members: members.length },
    });
  });

  app.patch("/v1/orgs/:id", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = await authAccount(c, store, now);
    if (!account) return c.json({ error: "unauthorized" }, 401);

    const org = await store.getOrg(c.req.param("id"));
    const membership = org ? await store.getOrgMembership(org.id, account.id) : null;
    if (!org || !membership) return c.json({ error: "not_found" }, 404);
    if (!canManage(membership.role)) return c.json({ error: "forbidden" }, 403);

    const body = await readBody(c);
    const patch: Partial<Org> = {};
    if (body.name !== undefined) {
      const name = givenName(body.name);
      if (!name) return c.json({ error: "invalid_name" }, 400);
      patch.name = name;
    }
    if (body.region !== undefined) {
      const region = regionFrom(body);
      if (region === undefined) return c.json({ error: "invalid_region" }, 400);
      patch.region = region;
    }
    if (body.allowed_countries !== undefined) {
      const allowedCountries = allowedCountriesJson(body.allowed_countries);
      if (allowedCountries === undefined) return c.json({ error: "invalid_countries" }, 400);
      patch.allowed_countries_json = allowedCountries;
    }

    c.set("change", changedFields(org, patch));
    const updated = await store.updateOrg(org.id, patch);
    if (!updated) return c.json({ error: "not_found" }, 404);
    return c.json({ org: orgView(updated, membership.role) });
  });

  app.get("/v1/orgs/:id/models", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = await authAccount(c, store, now);
    if (!account) return c.json({ error: "unauthorized" }, 401);

    const org = await store.getOrg(c.req.param("id"));
    const membership = org ? await store.getOrgMembership(org.id, account.id) : null;
    if (!org || !membership) return c.json({ error: "not_found" }, 404);

    const rows = await store.listOrgModels(org.id);
    return c.json({ models: rows.map(orgModelView) });
  });

  app.put("/v1/orgs/:id/models/:modelId", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = await authAccount(c, store, now);
    if (!account) return c.json({ error: "unauthorized" }, 401);

    const org = await store.getOrg(c.req.param("id"));
    const membership = org ? await store.getOrgMembership(org.id, account.id) : null;
    if (!org || !membership) return c.json({ error: "not_found" }, 404);
    if (!canManage(membership.role)) return c.json({ error: "forbidden" }, 403);

    const modelId = c.req.param("modelId");
    if (!isOrgModelId(modelId)) return c.json({ error: "invalid_model_id" }, 400);
    if (await store.getModel(modelId)) return c.json({ error: "model_id_conflict" }, 409);

    const body = await readBody(c);
    const existing = await store.getOrgModel(org.id, modelId);

    const rawContext =
      typeof body.context_length === "string" && body.context_length.trim()
        ? Number(body.context_length)
        : body.context_length;
    const contextLength = rawContext === undefined ? existing?.context_length : rawContext;
    if (typeof contextLength !== "number" || !Number.isInteger(contextLength) || contextLength <= 0) {
      return c.json({ error: "invalid_context_length" }, 400);
    }

    const visibility = body.visibility === undefined ? (existing?.visibility ?? "private") : body.visibility;
    if (!isOrgModelVisibility(visibility)) return c.json({ error: "invalid_visibility" }, 400);

    let artifactsJson = existing?.artifacts_json ?? "{}";
    if (body.artifacts !== undefined) {
      const artifacts = parseArtifactsInput(body.artifacts);
      if (!artifacts) return c.json({ error: "invalid_artifacts" }, 400);
      artifactsJson = JSON.stringify(artifacts);
    }

    const row = await store.upsertOrgModel({
      org_id: org.id,
      model_id: modelId,
      artifacts_json: artifactsJson,
      context_length: contextLength,
      visibility,
    });
    return c.json({ model: orgModelView(row) }, existing ? 200 : 201);
  });

  app.delete("/v1/orgs/:id/models/:modelId", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = await authAccount(c, store, now);
    if (!account) return c.json({ error: "unauthorized" }, 401);

    const org = await store.getOrg(c.req.param("id"));
    const membership = org ? await store.getOrgMembership(org.id, account.id) : null;
    if (!org || !membership) return c.json({ error: "not_found" }, 404);
    if (!canManage(membership.role)) return c.json({ error: "forbidden" }, 403);

    const removed = await store.deleteOrgModel(org.id, c.req.param("modelId"));
    if (!removed) return c.json({ error: "not_found" }, 404);
    return c.json({ ok: true, removed: true });
  });

  app.post("/v1/orgs/:id/members", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = await authAccount(c, store, now);
    if (!account) return c.json({ error: "unauthorized" }, 401);

    const org = await store.getOrg(c.req.param("id"));
    const membership = org ? await store.getOrgMembership(org.id, account.id) : null;
    if (!org || !membership) return c.json({ error: "not_found" }, 404);
    if (!canManage(membership.role)) return c.json({ error: "forbidden" }, 403);

    const body = await readBody(c);
    const targetId = textOf(body, "account_id").trim();
    if (!targetId) return c.json({ error: "invalid_account" }, 400);

    const role = body.role === undefined ? "member" : body.role;
    if (!isOrgRole(role)) return c.json({ error: "invalid_role" }, 400);
    if ((role === "owner" || role === "admin") && membership.role !== "owner") {
      return c.json({ error: "forbidden" }, 403);
    }

    const target = await store.getAccountById(targetId);
    if (!target) return c.json({ error: "unknown_account" }, 404);

    c.set("change", { role });
    const already = await store.getOrgMembership(org.id, targetId);
    if (already) return c.json({ error: "already_member", role: already.role }, 409);
    const added = await store.addOrgMember({
      org_id: org.id,
      account_id: targetId,
      role,
      created_at: now,
    });
    following(c).keep(
      notifyOrgAdded({ account: target, org: { id: org.id, name: org.name }, by: account.email, now, env: c.env, kv: c.env.STATS_KV, fetch: outsideFetch(c.env, deps.outsideFetch) }).catch((error) => log("error", "notify.send", { condition: "org_added", status: "failed", error: String(error) })),
    );
    return c.json({ member: { account_id: added.account_id, role: added.role } }, 201);
  });

  app.delete("/v1/orgs/:id/members/:accountId", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = await authAccount(c, store, now);
    if (!account) return c.json({ error: "unauthorized" }, 401);

    const org = await store.getOrg(c.req.param("id"));
    const membership = org ? await store.getOrgMembership(org.id, account.id) : null;
    if (!org || !membership) return c.json({ error: "not_found" }, 404);

    const targetId = c.req.param("accountId");
    const target = await store.getOrgMembership(org.id, targetId);
    if (!target) return c.json({ error: "member_not_found" }, 404);

    if (targetId === account.id) {
      if (membership.role === "owner" && (await store.countOrgOwners(org.id)) <= 1) {
        return c.json({ error: "last_owner" }, 409);
      }
      if (!(await store.removeOrgMember(org.id, account.id))) return c.json({ error: "last_owner" }, 409);
      await closeOrgAccess(store, trainingHubFor(store, filesFor(deps, c.env), c.env.TRAINING_ROOM), org.id, account.id, now, membership.role);
      return c.json({ ok: true, left: true });
    }

    if (!canManage(membership.role)) return c.json({ error: "forbidden" }, 403);
    if (target.role === "owner") {
      if (membership.role !== "owner") return c.json({ error: "forbidden" }, 403);
      if ((await store.countOrgOwners(org.id)) <= 1) return c.json({ error: "last_owner" }, 409);
    }
    if (membership.role === "admin" && target.role === "admin") return c.json({ error: "forbidden" }, 403);

    if (!(await store.removeOrgMember(org.id, targetId))) return c.json({ error: "last_owner" }, 409);
    await closeOrgAccess(store, trainingHubFor(store, filesFor(deps, c.env), c.env.TRAINING_ROOM), org.id, targetId, now, target.role);
    return c.json({ ok: true, removed: true });
  });

  app.patch("/v1/orgs/:id/members/:accountId", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = await authAccount(c, store, now);
    if (!account) return c.json({ error: "unauthorized" }, 401);

    const org = await store.getOrg(c.req.param("id"));
    const membership = org ? await store.getOrgMembership(org.id, account.id) : null;
    if (!org || !membership) return c.json({ error: "not_found" }, 404);
    if (!canManage(membership.role)) return c.json({ error: "forbidden" }, 403);

    const targetId = c.req.param("accountId");
    const target = await store.getOrgMembership(org.id, targetId);
    if (!target) return c.json({ error: "member_not_found" }, 404);

    const body = await readBody(c);
    if (!isOrgRole(body.role)) return c.json({ error: "invalid_role" }, 400);
    const role: OrgRole = body.role;

    if ((role === "owner" || target.role === "owner") && membership.role !== "owner") {
      return c.json({ error: "forbidden" }, 403);
    }
    if (membership.role === "admin" && (role === "owner" || role === "admin" || target.role === "admin")) {
      return c.json({ error: "forbidden" }, 403);
    }
    if (target.role === "owner" && role !== "owner" && (await store.countOrgOwners(org.id)) <= 1) {
      return c.json({ error: "last_owner" }, 409);
    }

    c.set("change", role === target.role ? null : { was: target.role, role });
    const updated = await store.setOrgMemberRole(org.id, targetId, role);
    if (!updated) return c.json({ error: "last_owner" }, 409);
    if (role === "auditor") await closeOrgAccess(store, trainingHubFor(store, filesFor(deps, c.env), c.env.TRAINING_ROOM), org.id, targetId, now, target.role);
    return c.json({ member: { account_id: targetId, role: updated?.role ?? role } });
  });

  app.get("/v1/orgs/:id/policy", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = await authAccount(c, store, now);
    if (!account) return c.json({ error: "unauthorized" }, 401);

    const org = await store.getOrg(c.req.param("id"));
    const membership = org ? await store.getOrgMembership(org.id, account.id) : null;
    if (!org || !membership) return c.json({ error: "not_found" }, 404);

    const row = await store.getOrgPolicy(org.id);
    if (!row) return c.json({ policy: null });
    const parsed = parseOrgPolicyDoc(safePolicyJson(row.doc_json));
    return c.json({
      policy: {
        org_id: row.org_id,
        version: row.version,
        doc: parsed.ok ? parsed.doc : {},
        updated_at: row.updated_at,
      },
    });
  });

  app.put("/v1/orgs/:id/policy", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = await authAccount(c, store, now);
    if (!account) return c.json({ error: "unauthorized" }, 401);

    const org = await store.getOrg(c.req.param("id"));
    const membership = org ? await store.getOrgMembership(org.id, account.id) : null;
    if (!org || !membership) return c.json({ error: "not_found" }, 404);
    if (!canManage(membership.role)) return c.json({ error: "forbidden" }, 403);

    const body = await readBody(c);
    const parsed = parseOrgPolicyDoc(body);
    if (!parsed.ok) return c.json({ error: "invalid_policy" }, 400);
    const odd = unknownRule(body);
    if (odd) return c.json({ error: "unknown_rule", message: odd }, 400);
    const checker = parsed.doc.dlp?.classifier_url;
    if (checker && !outsideAddress(checker, c.env)) return c.json({ error: "address_refused" }, 400);

    const row = await store.putOrgPolicy(org.id, JSON.stringify(parsed.doc), now);
    if (!row) return c.json({ error: "not_found" }, 404);
    c.set("change", { version: row.version });
    return c.json({
      policy: { org_id: row.org_id, version: row.version, doc: parsed.doc, updated_at: row.updated_at },
    });
  });

  app.put("/v1/orgs/:id/keys/:keyId/scopes", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = await authAccount(c, store, now);
    if (!account) return c.json({ error: "unauthorized" }, 401);

    const org = await store.getOrg(c.req.param("id"));
    const membership = org ? await store.getOrgMembership(org.id, account.id) : null;
    if (!org || !membership) return c.json({ error: "not_found" }, 404);
    if (!canManage(membership.role)) return c.json({ error: "forbidden" }, 403);

    const body = await readBody(c);
    const scopes = Array.isArray(body.scopes) ? body.scopes : null;
    if (!scopes || !scopes.every((s) => typeof s === "string" && isValidKeyScope(s))) {
      return c.json({ error: "invalid_scopes" }, 400);
    }
    for (const scope of scopes) {
      if (scope.startsWith("pool:")) {
        const pool = await store.getPool(scope.slice(5));
        if (!pool) return c.json({ error: "unknown_pool" }, 404);
      }
    }

    const updated = await store.setApiKeyScopes(c.req.param("keyId"), org.id, scopes);
    if (!updated) return c.json({ error: "not_found" }, 404);
    return c.json({ key: { id: updated.id, org_id: updated.org_id ?? null, scopes: updated.scopes ?? [] } });
  });
}

function safePolicyJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}
