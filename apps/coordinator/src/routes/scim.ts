import { randomId, randomToken, sha256Hex } from "../crypto";
import {
  accountFromManagingKey,
  accountFromCookie,
  readBody,
  WrongType,
  type App,
  type AppDeps,
} from "../http";
import { closeOrgAccess } from "../accounts/org-access";
import { filesFor } from "../files";
import { trainingHubFor, type TrainingHub } from "../training/keeper";
import { emailInVerifiedDomain, jitProvision, JitProvisionError } from "../accounts/sso";
import type { NeuronpoolStore } from "../storage/store";
import type { Account, Bindings, OrgRole, ScimGroup, ScimUser } from "../types";

const USER_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:User";
const GROUP_SCHEMA = "urn:ietf:params:scim:schemas:core:2.0:Group";
const LIST_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:ListResponse";
const ERROR_SCHEMA = "urn:ietf:params:scim:api:messages:2.0:Error";

async function authAccount(
  c: Parameters<typeof accountFromCookie>[0] & { req: { header: (n: string) => string | undefined } },
  store: NeuronpoolStore,
  now: number,
): Promise<Account | null> {
  return (await accountFromCookie(c, now)) ?? (await accountFromManagingKey(store, c.req.header("Authorization")));
}

function plain(value: unknown): string {
  if (value !== null && typeof value === "object") throw new WrongType("value");
  return String(value);
}

function operationsOf(body: Record<string, unknown>): Array<Record<string, unknown>> {
  const listed = body.Operations;
  if (!Array.isArray(listed)) return [];
  if (listed.some((one) => one === null || typeof one !== "object" || Array.isArray(one))) throw new WrongType("Operations");
  return listed as Array<Record<string, unknown>>;
}

export function scimError(status: number, detail: string) {
  return { schemas: [ERROR_SCHEMA], status: plain(status), detail };
}

function parseFilter(raw: string | undefined): { attr: string; value: string } | null {
  if (!raw) return null;
  const m = raw.match(/^\s*(\w+)\s+eq\s+"([^"]*)"\s*$/i);
  return m ? { attr: m[1], value: m[2] } : null;
}

function roleFromGroupName(name: string): OrgRole | null {
  const n = name.trim().toLowerCase();
  if (n === "owner" || n === "owners") return "owner";
  if (n === "admin" || n === "admins") return "admin";
  if (n === "auditor" || n === "auditors") return "auditor";
  if (n === "member" || n === "members") return "member";
  return null;
}

const RANK: Record<OrgRole, number> = { owner: 3, admin: 2, auditor: 1, member: 0 };

async function applyRoles(store: NeuronpoolStore, rooms: TrainingHub, orgId: string, userIds: Iterable<string>, now: number): Promise<void> {
  const named = new Set(userIds);
  if (named.size === 0) return;
  const [users, members, groups] = await Promise.all([store.listScimUsers(orgId), store.listOrgMembers(orgId), store.listScimGroups(orgId)]);
  const due = new Set(users.filter((user) => user.role_due === 1).map((user) => user.id));
  const ids = [...named, ...[...due].filter((id) => !named.has(id))];
  const best = new Map<string, OrgRole>();
  for (const group of groups) {
    const role = roleFromGroupName(group.display_name);
    if (!role) continue;
    for (const id of await store.listScimGroupMembers(group.id)) {
      const held = best.get(id);
      if (!held || RANK[role] > RANK[held]) best.set(id, role);
    }
  }
  const accounts = new Map(users.map((user) => [user.id, user.account_id]));
  const roles = new Map(members.map((member) => [member.account_id, member.role]));
  const changes = ids.flatMap((id) => {
    const accountId = accounts.get(id);
    const was = accountId ? roles.get(accountId) : undefined;
    const role = best.get(id) ?? "member";
    return accountId && was && (was !== role || due.has(id)) ? [{ id, accountId, was, role }] : [];
  });
  changes.sort((a, b) => RANK[b.role] - RANK[a.role]);
  for (const { id, accountId, was, role } of changes) {
    const changed = await store.setOrgMemberRole(orgId, accountId, role);
    if (due.has(id) === Boolean(changed)) await store.updateScimUser(id, { role_due: changed ? 0 : 1 }, now);
    if (changed && role === "auditor") await closeOrgAccess(store, rooms, orgId, accountId, now, was);
  }
}

type GroupChange = { name: string; members: ReadonlySet<string>; named: Iterable<string> };

async function saveGroup(store: NeuronpoolStore, rooms: TrainingHub, orgId: string, current: ScimGroup, change: GroupChange, now: number): Promise<void> {
  const before = new Set(await store.listScimGroupMembers(current.id));
  if (change.name !== current.display_name) await store.updateScimGroup(current.id, { display_name: change.name }, now);
  const gone = [...before].filter((id) => !change.members.has(id));
  const added = [...change.members].filter((id) => !before.has(id));
  for (const id of gone) await store.removeScimGroupMember(current.id, id);
  for (const id of added) await store.setScimGroupMember(current.id, id);
  const was = roleFromGroupName(current.display_name);
  const role = roleFromGroupName(change.name);
  if (!was && !role) return;
  await applyRoles(store, rooms, orgId, was === role ? [...gone, ...added, ...[...change.named].filter((id) => change.members.has(id))] : [...before, ...change.members], now);
}

function memberIds(value: unknown): string[] {
  const rows = Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];
  return rows.map((row) => plain((row && typeof row === "object" ? (row as { value?: unknown }).value : row) ?? "")).filter(Boolean);
}

async function strangerAmong(store: NeuronpoolStore, orgId: string, ids: string[]): Promise<boolean> {
  if (ids.length === 0) return false;
  const known = new Set((await store.listScimUsers(orgId)).map((user) => user.id));
  return ids.some((id) => !known.has(id));
}

type Person = { userName?: string; email?: string; externalId?: string | null; active?: 0 | 1 };

function switchFrom(value: unknown): 0 | 1 | undefined {
  const said = plain(value).toLowerCase();
  if (said === "false" || said === "0") return 0;
  return said === "true" || said === "1" ? 1 : undefined;
}

function emailFrom(value: unknown): string | undefined {
  const rows = (Array.isArray(value) ? value : [value]) as Array<string | { value?: unknown; primary?: unknown } | null | undefined>;
  const row = rows.find((one) => typeof one === "object" && one !== null && one.primary === true) ?? rows[0];
  const email = plain((typeof row === "object" ? row?.value : row) ?? "").trim().toLowerCase();
  return email || undefined;
}

function personFrom(body: Record<string, unknown>): Person {
  const person: Person = {};
  if (body.userName !== undefined) person.userName = plain(body.userName ?? "").trim().toLowerCase();
  if (body.emails !== undefined) person.email = emailFrom(body.emails);
  if (body.externalId !== undefined) person.externalId = body.externalId === null ? null : plain(body.externalId);
  const active = switchFrom(body.active);
  if (active !== undefined) person.active = active;
  return person;
}

function personPatched(ops: Array<Record<string, unknown>>): Person {
  const person: Person = {};
  for (const op of ops) {
    const kind = plain(op.op ?? "").toLowerCase();
    const path = plain(op.path ?? "").toLowerCase();
    if (kind === "remove" && path === "externalid") person.externalId = null;
    if (kind !== "replace" && kind !== "add") continue;
    if (path === "" && op.value && typeof op.value === "object") Object.assign(person, personFrom(op.value as Record<string, unknown>));
    if (path === "active") Object.assign(person, personFrom({ active: op.value }));
    if (path === "username") Object.assign(person, personFrom({ userName: op.value }));
    if (path === "externalid") Object.assign(person, personFrom({ externalId: op.value }));
    if (path.startsWith("emails")) Object.assign(person, personFrom({ emails: op.value }));
  }
  return person;
}

type SaveRefusal = "userName required" | "userName taken" | "last_owner";

async function savePerson(store: NeuronpoolStore, rooms: TrainingHub, current: ScimUser, change: Person, now: number): Promise<ScimUser | SaveRefusal> {
  const userName = change.userName ?? current.user_name;
  const active = change.active ?? current.active;
  if (!userName) return "userName required";
  if (userName !== current.user_name) {
    const holder = await store.getScimUserByUserName(current.org_id, userName);
    if (holder && holder.id !== current.id) return "userName taken";
  }
  if (active === 0 && (await onlyWorkingOwner(store, current.org_id, current.account_id))) return "last_owner";
  const email = change.email ?? (userName !== current.user_name && userName.includes("@") ? userName : undefined);
  if (email) {
    const [account, config] = await Promise.all([store.getAccountById(current.account_id), store.getOrgSsoConfig(current.org_id)]);
    if (account && account.email !== email && emailInVerifiedDomain(config, account.email) && emailInVerifiedDomain(config, email)) {
      if (await store.getAccountByEmail(email)) return "userName taken";
      await store.updateAccount(account.id, { email }, now);
    }
  }
  let updated: ScimUser | null;
  try {
    updated = await store.updateScimUser(current.id, { active, user_name: userName, external_id: change.externalId === undefined ? current.external_id : change.externalId }, now);
  } catch (err) {
    if (plain((err as Error)?.message ?? err).includes("UNIQUE")) return "userName taken";
    throw err;
  }
  if (active === 0) await deprovisionAccount(store, rooms, current.org_id, current.account_id, now);
  return updated ?? current;
}

const MOST_LISTED = 100;

function pageOf<Row>(rows: Row[], startIndex: string | undefined, count: string | undefined): { startIndex: number; rows: Row[] } {
  const start = Math.max(1, Math.floor(Number(startIndex)) || 1);
  const asked = count === undefined ? MOST_LISTED : Math.floor(Number(count));
  const size = Number.isFinite(asked) ? Math.min(MOST_LISTED, Math.max(0, asked)) : MOST_LISTED;
  return { startIndex: start, rows: rows.slice(start - 1, start - 1 + size) };
}

function listed(total: number, startIndex: number, resources: unknown[]) {
  return { schemas: [LIST_SCHEMA], totalResults: total, startIndex, itemsPerPage: resources.length, Resources: resources };
}

function leavesOutMembers(attributes: string | undefined): boolean {
  return (attributes ?? "").toLowerCase().split(",").some((name) => name.trim() === "members");
}

async function onlyWorkingOwner(store: NeuronpoolStore, orgId: string, accountId: string): Promise<boolean> {
  const owners = (await store.listOrgMembers(orgId)).filter((member) => member.role === "owner");
  if (!owners.some((owner) => owner.account_id === accountId)) return false;
  const others = await Promise.all(
    owners
      .filter((owner) => owner.account_id !== accountId)
      .map(async (owner) => !(await store.listScimUsersByAccount(owner.account_id)).some((user) => user.org_id === orgId && user.active === 0)),
  );
  return !others.some(Boolean);
}

export async function deprovisionAccount(store: NeuronpoolStore, rooms: TrainingHub, orgId: string, accountId: string, now: number, was?: OrgRole): Promise<void> {
  await store.deleteSessionsForAccount(accountId);
  for (const key of await store.listApiKeys(accountId)) {
    if (!key.revoked_at) await store.revokeApiKey(key.id, accountId, now);
  }
  const role = was ?? (await store.getOrgMembership(orgId, accountId))?.role;
  await closeOrgAccess(store, rooms, orgId, accountId, now, role);
}

function toScimUser(row: ScimUser, groups?: ScimGroup[]) {
  return {
    schemas: [USER_SCHEMA],
    id: row.id,
    externalId: row.external_id ?? undefined,
    userName: row.user_name,
    active: row.active === 1,
    emails: [{ value: row.user_name, primary: true }],
    groups: (groups ?? []).map((g) => ({ value: g.id, display: g.display_name })),
    meta: { resourceType: "User" },
  };
}

function toScimGroup(row: ScimGroup, members?: string[]) {
  return {
    schemas: [GROUP_SCHEMA],
    id: row.id,
    displayName: row.display_name,
    ...(members ? { members: members.map((id) => ({ value: id })) } : {}),
    meta: { resourceType: "Group" },
  };
}

export function registerScimRoutes(app: App, deps: AppDeps) {
  type Served = { get(name: "store"): NeuronpoolStore; env: Bindings };
  const roomsOf = (c: Served) => trainingHubFor(c.get("store"), filesFor(deps, c.env), c.env.TRAINING_ROOM);

  async function orgFromScimBearer(c: {
    req: { header: (n: string) => string | undefined };
    get: (k: "store") => NeuronpoolStore;
    json: Function;
  }) {
    const header = c.req.header("Authorization") ?? "";
    if (!header.startsWith("Bearer ")) return { error: c.json(scimError(401, "unauthorized"), 401) };
    const token = header.slice(7).trim();
    const hash = await sha256Hex(token);
    const row = await c.get("store").findScimTokenByHash(hash);
    if (!row) return { error: c.json(scimError(401, "unauthorized"), 401) };
    return { orgId: row.org_id };
  }

  app.post("/v1/orgs/:id/scim/token", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = await authAccount(c, store, now);
    if (!account) return c.json({ error: "unauthorized" }, 401);
    const org = await store.getOrg(c.req.param("id"));
    const membership = org ? await store.getOrgMembership(org.id, account.id) : null;
    if (!org || !membership) return c.json({ error: "not_found" }, 404);
    if (membership.role !== "owner") return c.json({ error: "owner_only" }, 403);
    if ((await store.getScimToken(org.id)) && (await readBody(c)).replace !== true) {
      return c.json({ error: "token_exists", message: "A token is already in use. Send {\"replace\": true} to stop it and make a new one." }, 409);
    }
    const token = randomToken("np_scim_", 24);
    const hash = await sha256Hex(token);
    await store.upsertScimToken({ org_id: org.id, token_hash: hash, prefix: token.slice(0, 16), created_at: now });
    return c.json({ token, prefix: token.slice(0, 16), created_at: now });
  });

  app.delete("/v1/orgs/:id/scim/token", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = await authAccount(c, store, now);
    if (!account) return c.json({ error: "unauthorized" }, 401);
    const org = await store.getOrg(c.req.param("id"));
    const membership = org ? await store.getOrgMembership(org.id, account.id) : null;
    if (!org || !membership) return c.json({ error: "not_found" }, 404);
    if (membership.role !== "owner") return c.json({ error: "owner_only" }, 403);
    if (!(await store.deleteScimToken(org.id))) return c.json({ error: "not_found" }, 404);
    return c.json({ ok: true, configured: false });
  });

  app.get("/v1/orgs/:id/scim", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = await authAccount(c, store, now);
    if (!account) return c.json({ error: "unauthorized" }, 401);
    const org = await store.getOrg(c.req.param("id"));
    const membership = org ? await store.getOrgMembership(org.id, account.id) : null;
    if (!org || !membership) return c.json({ error: "not_found" }, 404);
    const tok = await store.getScimToken(org.id);
    return c.json({ configured: Boolean(tok), prefix: tok?.prefix ?? null, created_at: tok?.created_at ?? null });
  });

  app.get("/scim/v2/Users", async (c) => {
    const auth = await orgFromScimBearer(c);
    if ("error" in auth) return auth.error;
    const store = c.get("store");
    const filter = parseFilter(c.req.query("filter"));
    if (c.req.query("filter") && !filter) return c.json(scimError(400, "invalidFilter"), 400);
    const attribute = filter?.attr.toLowerCase();
    if (filter && attribute !== "username" && attribute !== "externalid") return c.json(scimError(400, "invalidFilter"), 400);
    const wanted = filter?.value.trim() ?? "";
    const users = (await store.listScimUsers(auth.orgId)).filter(
      (user) => !filter || (attribute === "username" ? user.user_name.toLowerCase() === wanted.toLowerCase() : user.external_id === wanted),
    );
    const page = pageOf(users, c.req.query("startIndex"), c.req.query("count"));
    const resources = await Promise.all(page.rows.map(async (user) => toScimUser(user, await store.listScimGroupsForUser(user.id))));
    return c.json(listed(users.length, page.startIndex, resources));
  });

  app.post("/scim/v2/Users", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const auth = await orgFromScimBearer(c);
    if ("error" in auth) return auth.error;
    const store = c.get("store");
    const body = await readBody(c);
    const person = personFrom(body);
    const userName = person.userName;
    if (!userName) return c.json(scimError(400, "userName required"), 400);
    const email = person.email ?? userName;
    let account;
    try {
      account = await jitProvision(store, auth.orgId, email, now);
    } catch (err) {
      if (err instanceof JitProvisionError) {
        if (err.code === "domain_not_verified") {
          return c.json(scimError(403, "email domain is not verified for this organization"), 403);
        }
        return c.json(scimError(400, "invalid email"), 400);
      }
      throw err;
    }
    const active = person.active ?? 1;
    try {
      const row = await store.createScimUser({
        id: randomId(),
        org_id: auth.orgId,
        account_id: account.id,
        user_name: userName,
        external_id: person.externalId ?? null,
        active,
        created_at: now,
        updated_at: now,
      });
      if (!active) await deprovisionAccount(store, roomsOf(c), auth.orgId, account.id, now);
      c.header("Location", `/scim/v2/Users/${row.id}`);
      return c.json(toScimUser(row), 201);
    } catch (err) {
      if ((err as { code?: string }).code === "user_name_taken") return c.json(scimError(409, "userName taken"), 409);
      throw err;
    }
  });

  app.get("/scim/v2/Users/:id", async (c) => {
    const auth = await orgFromScimBearer(c);
    if ("error" in auth) return auth.error;
    const store = c.get("store");
    const row = await store.getScimUser(c.req.param("id"));
    if (!row || row.org_id !== auth.orgId) return c.json(scimError(404, "not found"), 404);
    return c.json(toScimUser(row, await store.listScimGroupsForUser(row.id)));
  });

  app.put("/scim/v2/Users/:id", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const auth = await orgFromScimBearer(c);
    if ("error" in auth) return auth.error;
    const store = c.get("store");
    const current = await store.getScimUser(c.req.param("id"));
    if (!current || current.org_id !== auth.orgId) return c.json(scimError(404, "not found"), 404);
    const body = await readBody(c);
    const saved = await savePerson(store, roomsOf(c), current, personFrom(body), now);
    if (typeof saved === "string") return c.json(scimError(saved === "userName required" ? 400 : 409, saved), saved === "userName required" ? 400 : 409);
    return c.json(toScimUser(saved, await store.listScimGroupsForUser(current.id)));
  });

  app.patch("/scim/v2/Users/:id", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const auth = await orgFromScimBearer(c);
    if ("error" in auth) return auth.error;
    const store = c.get("store");
    const current = await store.getScimUser(c.req.param("id"));
    if (!current || current.org_id !== auth.orgId) return c.json(scimError(404, "not found"), 404);
    const body = await readBody(c);
    const ops = operationsOf(body);
    const saved = await savePerson(store, roomsOf(c), current, personPatched(ops), now);
    if (typeof saved === "string") return c.json(scimError(saved === "userName required" ? 400 : 409, saved), saved === "userName required" ? 400 : 409);
    return c.json(toScimUser(saved, await store.listScimGroupsForUser(current.id)));
  });

  app.delete("/scim/v2/Users/:id", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const auth = await orgFromScimBearer(c);
    if ("error" in auth) return auth.error;
    const store = c.get("store");
    const current = await store.getScimUser(c.req.param("id"));
    if (!current || current.org_id !== auth.orgId) return c.json(scimError(404, "not found"), 404);
    const membership = await store.getOrgMembership(auth.orgId, current.account_id);
    if (membership?.role === "owner" && (await store.countOrgOwners(auth.orgId)) <= 1) {
      return c.json(scimError(409, "last_owner"), 409);
    }
    if (membership && !(await store.removeOrgMember(auth.orgId, current.account_id))) return c.json(scimError(409, "last_owner"), 409);
    await deprovisionAccount(store, roomsOf(c), auth.orgId, current.account_id, now, membership?.role);
    await store.deleteScimUser(current.id);
    return c.body(null, 204);
  });

  async function groupSaved(c: Served & { json: Function }, store: NeuronpoolStore, current: ScimGroup, change: GroupChange, named: string[], now: number) {
    if (!change.name) return c.json(scimError(400, "displayName required"), 400);
    if (await strangerAmong(store, current.org_id, named)) return c.json(scimError(400, "invalidValue"), 400);
    if (change.name !== current.display_name && (await store.listScimGroups(current.org_id)).some((group) => group.id !== current.id && group.display_name === change.name)) {
      return c.json(scimError(409, "displayName taken"), 409);
    }
    await saveGroup(store, roomsOf(c), current.org_id, current, change, now);
    return c.json(toScimGroup((await store.getScimGroup(current.id)) ?? current, await store.listScimGroupMembers(current.id)));
  }

  app.get("/scim/v2/Groups", async (c) => {
    const auth = await orgFromScimBearer(c);
    if ("error" in auth) return auth.error;
    const store = c.get("store");
    const filter = parseFilter(c.req.query("filter"));
    if (c.req.query("filter") && filter?.attr.toLowerCase() !== "displayname") return c.json(scimError(400, "invalidFilter"), 400);
    const wanted = filter?.value.trim().toLowerCase();
    const groups = (await store.listScimGroups(auth.orgId)).filter((group) => wanted === undefined || group.display_name.trim().toLowerCase() === wanted);
    const page = pageOf(groups, c.req.query("startIndex"), c.req.query("count"));
    const bare = leavesOutMembers(c.req.query("excludedAttributes"));
    const resources = await Promise.all(page.rows.map(async (group) => toScimGroup(group, bare ? undefined : await store.listScimGroupMembers(group.id))));
    return c.json(listed(groups.length, page.startIndex, resources));
  });

  app.post("/scim/v2/Groups", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const auth = await orgFromScimBearer(c);
    if ("error" in auth) return auth.error;
    const store = c.get("store");
    const body = await readBody(c);
    const displayName = plain(body.displayName ?? "").trim();
    if (!displayName) return c.json(scimError(400, "displayName required"), 400);
    const members = memberIds(body.members);
    if (await strangerAmong(store, auth.orgId, members)) return c.json(scimError(400, "invalidValue"), 400);
    try {
      const row = await store.createScimGroup({
        id: randomId(),
        org_id: auth.orgId,
        display_name: displayName,
        created_at: now,
        updated_at: now,
      });
      await saveGroup(store, roomsOf(c), auth.orgId, row, { name: displayName, members: new Set(members), named: members }, now);
      c.header("Location", `/scim/v2/Groups/${row.id}`);
      return c.json(toScimGroup(row, await store.listScimGroupMembers(row.id)), 201);
    } catch (err) {
      if ((err as { code?: string }).code === "display_name_taken") return c.json(scimError(409, "displayName taken"), 409);
      throw err;
    }
  });

  app.get("/scim/v2/Groups/:id", async (c) => {
    const auth = await orgFromScimBearer(c);
    if ("error" in auth) return auth.error;
    const store = c.get("store");
    const row = await store.getScimGroup(c.req.param("id"));
    if (!row || row.org_id !== auth.orgId) return c.json(scimError(404, "not found"), 404);
    return c.json(toScimGroup(row, leavesOutMembers(c.req.query("excludedAttributes")) ? undefined : await store.listScimGroupMembers(row.id)));
  });

  app.put("/scim/v2/Groups/:id", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const auth = await orgFromScimBearer(c);
    if ("error" in auth) return auth.error;
    const store = c.get("store");
    const current = await store.getScimGroup(c.req.param("id"));
    if (!current || current.org_id !== auth.orgId) return c.json(scimError(404, "not found"), 404);
    const body = await readBody(c);
    const name = body.displayName === undefined ? current.display_name : plain(body.displayName).trim();
    const members = body.members === undefined ? await store.listScimGroupMembers(current.id) : memberIds(body.members);
    return groupSaved(c, store, current, { name, members: new Set(members), named: members }, members, now);
  });

  app.patch("/scim/v2/Groups/:id", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const auth = await orgFromScimBearer(c);
    if ("error" in auth) return auth.error;
    const store = c.get("store");
    const current = await store.getScimGroup(c.req.param("id"));
    if (!current || current.org_id !== auth.orgId) return c.json(scimError(404, "not found"), 404);
    const body = await readBody(c);
    const ops = operationsOf(body);
    let name = current.display_name;
    let members = new Set(await store.listScimGroupMembers(current.id));
    const named = new Set<string>();
    const add = (value: unknown) => {
      for (const id of memberIds(value)) {
        members.add(id);
        named.add(id);
      }
    };
    for (const op of ops) {
      const kind = plain(op.op ?? "").toLowerCase();
      const path = plain(op.path ?? "");
      const lower = path.toLowerCase();
      const whole = path === "" && op.value && typeof op.value === "object" && !Array.isArray(op.value) ? (op.value as Record<string, unknown>) : null;
      const renamed = lower === "displayname" ? op.value : whole?.displayName;
      if ((kind === "replace" || kind === "add") && renamed !== undefined) name = plain(renamed ?? "").trim();
      const people = lower === "members" ? op.value : whole?.members;
      if (kind === "replace" && (lower === "members" || whole?.members !== undefined)) members = new Set();
      if (kind === "replace" || kind === "add") add(people);
      if (kind === "remove" && lower.startsWith("members")) {
        const one = path.match(/^members\[value eq "([^"]+)"\]$/i)?.[1];
        const gone = one ? [one] : lower === "members" && op.value === undefined ? [...members] : memberIds(op.value);
        for (const id of gone) members.delete(id);
      }
    }
    return groupSaved(c, store, current, { name, members, named }, [...named], now);
  });

  app.delete("/scim/v2/Groups/:id", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const auth = await orgFromScimBearer(c);
    if ("error" in auth) return auth.error;
    const store = c.get("store");
    const current = await store.getScimGroup(c.req.param("id"));
    if (!current || current.org_id !== auth.orgId) return c.json(scimError(404, "not found"), 404);
    const members = await store.listScimGroupMembers(current.id);
    await store.deleteScimGroup(current.id);
    if (roleFromGroupName(current.display_name)) await applyRoles(store, roomsOf(c), auth.orgId, members, now);
    return c.body(null, 204);
  });
}
