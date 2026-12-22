import { OUTSIDE_WAIT_MS } from "../outside";
import { SESSION_COOKIE } from "@neuronpool/shared";
import { parseCookie, randomId, sha256Hex } from "../crypto";
import { isEgressAllowed } from "../env";
import { resolveAuditActor, type AppDeps, type AuditActor, type Change } from "../http";
import { FLASH_OK } from "../pages/flash";
import { verifyUnsubscribeToken } from "../notifications/notify";
import type { NeuronpoolStore } from "../storage/store";
import type { AuditEvent, AuditSiemState, Bindings } from "../types";
import { bearerMatches, bearerOf } from "../ops-auth";

export const SIEM_BATCH_LIMIT = 500;
export const AUDIT_PAGE_DEFAULT = 100;
export const AUDIT_PAGE_MAX = 500;
const SIEM_BACKOFF_CAP_MS = 30 * 60 * 1000;
const SIEM_STATE_ID = "default";

const BLOCKED_META = new Set([
  "prompt",
  "response",
  "messages",
  "content",
  "password",
  "secret",
  "token",
  "access_token",
  "authorization",
  "cookie",
  "key",
  "key_hash",
  "plaintext",
  "plaintextkey",
  "request_json",
  "result_json",
  "choices",
  "delta",
  "input",
  "output",
]);

export type AuditRecordInput = {
  org_id?: string | null;
  actor_type?: string;
  actor_id: string;
  action: string;
  target_type: string;
  target_id?: string | null;
  ip?: string | null;
  ua?: string | null;
  meta?: Record<string, unknown> | null;
  ts: number;
  id?: string;
};

export type AuditClassify = {
  action: string;
  target_type: string;
  targetGroup?: number;
};

type AuditRule = AuditClassify & { method: string; pattern: RegExp };

const SSO_DOMAIN_ACTION = "org.sso.verify_domain";

const AUDIT_RULES: AuditRule[] = [
  { method: "POST", pattern: /^\/v1\/auth\/signup\/?$/, action: "auth.signup", target_type: "account" },
  { method: "POST", pattern: /^\/v1\/auth\/login\/?$/, action: "auth.login", target_type: "account" },
  { method: "POST", pattern: /^\/v1\/auth\/logout\/?$/, action: "auth.logout", target_type: "session" },
  { method: "POST", pattern: /^\/signup\/?$/, action: "auth.signup", target_type: "account" },
  { method: "POST", pattern: /^\/login\/?$/, action: "auth.login", target_type: "account" },
  { method: "POST", pattern: /^\/logout\/?$/, action: "auth.logout", target_type: "session" },
  { method: "POST", pattern: /^\/v1\/api-keys\/?$/, action: "key.create", target_type: "api_key" },
  { method: "DELETE", pattern: /^\/v1\/api-keys\/([^/]+)\/?$/, action: "key.revoke", target_type: "api_key", targetGroup: 1 },
  { method: "PATCH", pattern: /^\/v1\/api-keys\/([^/]+)\/?$/, action: "key.update", target_type: "api_key", targetGroup: 1 },
  { method: "POST", pattern: /^\/api-keys\/?$/, action: "key.create", target_type: "api_key" },
  { method: "POST", pattern: /^\/v1\/host-tokens\/?$/, action: "host_token.create", target_type: "host_token" },
  { method: "DELETE", pattern: /^\/v1\/host-tokens\/([^/]+)\/?$/, action: "host_token.revoke", target_type: "host_token", targetGroup: 1 },
  { method: "POST", pattern: /^\/host-tokens\/?$/, action: "host_token.create", target_type: "host_token" },
  { method: "POST", pattern: /^\/v1\/hosts\/([^/]+)\/revoke\/?$/, action: "host.revoke", target_type: "host", targetGroup: 1 },
  { method: "PATCH", pattern: /^\/v1\/hosts\/([^/]+)\/?$/, action: "host.rename", target_type: "host", targetGroup: 1 },
  { method: "POST", pattern: /^\/v1\/hosts\/([^/]+)\/sell-idle\/?$/, action: "host.sell_idle", target_type: "host", targetGroup: 1 },
  { method: "POST", pattern: /^\/v1\/hosts\/([^/]+)\/models\/?$/, action: "host.model.add", target_type: "host", targetGroup: 1 },
  { method: "POST", pattern: /^\/v1\/library\/add\/?$/, action: "host.model.add", target_type: "host" },
  { method: "POST", pattern: /^\/v1\/hosts\/([^/]+)\/models\/remove\/?$/, action: "host.model.remove", target_type: "host", targetGroup: 1 },
  { method: "POST", pattern: /^\/v1\/hosts\/([^/]+)\/models\/retry\/?$/, action: "host.model.retry", target_type: "host", targetGroup: 1 },
  { method: "POST", pattern: /^\/v1\/pools\/?$/, action: "pool.create", target_type: "pool" },
  { method: "POST", pattern: /^\/v1\/pools\/import\/?$/, action: "pool.import", target_type: "pool" },
  { method: "PATCH", pattern: /^\/v1\/pools\/([^/]+)\/?$/, action: "pool.update", target_type: "pool", targetGroup: 1 },
  { method: "DELETE", pattern: /^\/v1\/pools\/([^/]+)\/?$/, action: "pool.delete", target_type: "pool", targetGroup: 1 },
  { method: "POST", pattern: /^\/v1\/pools\/([^/]+)\/hosts\/?$/, action: "pool.host.add", target_type: "pool", targetGroup: 1 },
  { method: "DELETE", pattern: /^\/v1\/pools\/([^/]+)\/hosts\/([^/]+)\/?$/, action: "pool.host.remove", target_type: "host", targetGroup: 2 },
  { method: "POST", pattern: /^\/v1\/pools\/([^/]+)\/invites\/?$/, action: "pool.invite.create", target_type: "pool", targetGroup: 1 },
  { method: "DELETE", pattern: /^\/v1\/pools\/([^/]+)\/invites\/([^/]+)\/?$/, action: "pool.invite.revoke", target_type: "pool_invite", targetGroup: 2 },
  { method: "POST", pattern: /^\/v1\/pools\/join\/?$/, action: "pool.join", target_type: "pool" },
  { method: "POST", pattern: /^\/join\/([^/]+)\/?$/, action: "pool.join", target_type: "pool" },
  { method: "DELETE", pattern: /^\/v1\/pools\/([^/]+)\/members\/([^/]+)\/?$/, action: "pool.member.remove", target_type: "account", targetGroup: 2 },
  { method: "PATCH", pattern: /^\/v1\/pools\/([^/]+)\/members\/([^/]+)\/?$/, action: "pool.member.update", target_type: "account", targetGroup: 2 },
  { method: "POST", pattern: /^\/v1\/trainings\/?$/, action: "training.start", target_type: "training" },
  { method: "POST", pattern: /^\/v1\/trainings\/([^/]+)\/share\/?$/, action: "training.share", target_type: "training", targetGroup: 1 },
  { method: "POST", pattern: /^\/v1\/trainings\/([^/]+)\/finish\/?$/, action: "training.finish", target_type: "training", targetGroup: 1 },
  { method: "POST", pattern: /^\/v1\/trainings\/([^/]+)\/stop\/?$/, action: "training.stop", target_type: "training", targetGroup: 1 },
  { method: "POST", pattern: /^\/v1\/trainings\/([^/]+)\/remove\/?$/, action: "training.remove", target_type: "training", targetGroup: 1 },
  { method: "POST", pattern: /^\/v1\/trainings\/([^/]+)\/computers(?:\/remove)?\/?$/, action: "training.computers", target_type: "training", targetGroup: 1 },
  { method: "POST", pattern: /^\/v1\/orgs\/?$/, action: "org.create", target_type: "org" },
  { method: "PATCH", pattern: /^\/v1\/orgs\/([^/]+)\/?$/, action: "org.update", target_type: "org", targetGroup: 1 },
  { method: "POST", pattern: /^\/v1\/orgs\/([^/]+)\/members\/?$/, action: "org.member.add", target_type: "account" },
  { method: "DELETE", pattern: /^\/v1\/orgs\/([^/]+)\/members\/([^/]+)\/?$/, action: "org.member.remove", target_type: "account", targetGroup: 2 },
  { method: "PATCH", pattern: /^\/v1\/orgs\/([^/]+)\/members\/([^/]+)\/?$/, action: "org.member.update", target_type: "account", targetGroup: 2 },
  { method: "PUT", pattern: /^\/v1\/orgs\/([^/]+)\/policy\/?$/, action: "org.policy.update", target_type: "org", targetGroup: 1 },
  { method: "PATCH", pattern: /^\/v1\/orgs\/([^/]+)\/policy\/?$/, action: "org.policy.update", target_type: "org", targetGroup: 1 },
  { method: "PUT", pattern: /^\/v1\/orgs\/([^/]+)\/models\/([^/]+)\/?$/, action: "org.model.update", target_type: "model", targetGroup: 2 },
  { method: "DELETE", pattern: /^\/v1\/orgs\/([^/]+)\/models\/([^/]+)\/?$/, action: "org.model.delete", target_type: "model", targetGroup: 2 },
  { method: "PUT", pattern: /^\/v1\/orgs\/([^/]+)\/sso\/?$/, action: "org.sso.update", target_type: "org", targetGroup: 1 },
  { method: "POST", pattern: /^\/v1\/orgs\/([^/]+)\/sso\/verify-domain\/?$/, action: SSO_DOMAIN_ACTION, target_type: "org", targetGroup: 1 },
  { method: "POST", pattern: /^\/org\/pilot\/?$/, action: "org.pilot.update", target_type: "org" },
  { method: "POST", pattern: /^\/v1\/orgs\/([^/]+)\/scim\/token\/?$/, action: "org.scim.token", target_type: "org", targetGroup: 1 },
  { method: "DELETE", pattern: /^\/v1\/orgs\/([^/]+)\/scim\/token\/?$/, action: "org.scim.token.remove", target_type: "org", targetGroup: 1 },
  { method: "POST", pattern: /^\/scim\/v2\/Users\/?$/, action: "org.scim.user.create", target_type: "scim_user" },
  { method: "PUT", pattern: /^\/scim\/v2\/Users\/([^/]+)\/?$/, action: "org.scim.user.replace", target_type: "scim_user", targetGroup: 1 },
  { method: "PATCH", pattern: /^\/scim\/v2\/Users\/([^/]+)\/?$/, action: "org.scim.user.patch", target_type: "scim_user", targetGroup: 1 },
  { method: "DELETE", pattern: /^\/scim\/v2\/Users\/([^/]+)\/?$/, action: "org.scim.user.delete", target_type: "scim_user", targetGroup: 1 },
  { method: "POST", pattern: /^\/scim\/v2\/Groups\/?$/, action: "org.scim.group.create", target_type: "scim_group" },
  { method: "PUT", pattern: /^\/scim\/v2\/Groups\/([^/]+)\/?$/, action: "org.scim.group.replace", target_type: "scim_group", targetGroup: 1 },
  { method: "PATCH", pattern: /^\/scim\/v2\/Groups\/([^/]+)\/?$/, action: "org.scim.group.patch", target_type: "scim_group", targetGroup: 1 },
  { method: "DELETE", pattern: /^\/scim\/v2\/Groups\/([^/]+)\/?$/, action: "org.scim.group.delete", target_type: "scim_group", targetGroup: 1 },
  { method: "PUT", pattern: /^\/v1\/orgs\/([^/]+)\/keys\/([^/]+)\/scopes\/?$/, action: "org.key.scopes", target_type: "api_key", targetGroup: 2 },
  { method: "POST", pattern: /^\/org\/edr\/?$/, action: "org.edr.update", target_type: "org" },
  { method: "POST", pattern: /^\/device\/approve\/?$/, action: "device.approve", target_type: "device" },
  { method: "POST", pattern: /^\/v1\/device\/token\/?$/, action: "device.token", target_type: "host_token" },
  { method: "POST", pattern: /^\/v1\/referral\/register\/?$/, action: "referral.register", target_type: "account" },
  { method: "POST", pattern: /^\/v1\/referral\/apply\/?$/, action: "referral.apply", target_type: "account" },
  { method: "POST", pattern: /^\/cashout\/?$/, action: "billing.cashout", target_type: "account" },
  { method: "POST", pattern: /^\/v1\/checkout\/?$/, action: "billing.checkout", target_type: "account" },
  { method: "POST", pattern: /^\/checkout\/?$/, action: "billing.checkout", target_type: "account" },
  { method: "POST", pattern: /^\/connect\/onboard\/?$/, action: "billing.connect", target_type: "account" },
  { method: "POST", pattern: /^\/v1\/billing\/invoice\/?$/, action: "billing.invoice", target_type: "invoice" },
  { method: "POST", pattern: /^\/auto-payout\/?$/, action: "billing.auto_payout", target_type: "account" },
  { method: "POST", pattern: /^\/usdc-payout\/?$/, action: "billing.usdc_payout", target_type: "account" },
  { method: "POST", pattern: /^\/v1\/pools\/([^/]+)\/split-mode\/?$/, action: "pool.split_mode", target_type: "pool", targetGroup: 1 },
  { method: "POST", pattern: /^\/v1\/account\/delete\/?$/, action: "account.delete", target_type: "account" },
  { method: "POST", pattern: /^\/v1\/account\/password\/?$/, action: "account.password", target_type: "account" },
  { method: "POST", pattern: /^\/v1\/account\/sign-ins\/end-others\/?$/, action: "account.sign_out_others", target_type: "account" },
  { method: "DELETE", pattern: /^\/v1\/account\/sign-ins\/([^/]+)\/?$/, action: "account.sign_out", target_type: "account" },
  { method: "POST", pattern: /^\/v1\/account\/notify-email\/?$/, action: "account.notify_email", target_type: "account" },
  { method: "POST", pattern: /^\/notify\/unsubscribe\/?$/, action: "notify.unsubscribe", target_type: "account" },
  { method: "POST", pattern: /^\/sso\/([^/]+)\/saml\/acs\/?$/, action: "auth.sso", target_type: "account" },
  { method: "GET", pattern: /^\/sso\/(?:callback|finish)\/?$/, action: "auth.sso", target_type: "account" },
  { method: "GET", pattern: /^\/auth\/google\/callback\/?$/, action: "auth.google", target_type: "account" },
  { method: "POST", pattern: /^\/v1\/federation\/peers\/?$/, action: "federation.peer.add", target_type: "federation_peer" },
  { method: "POST", pattern: /^\/v1\/releases\/manifest\/?$/, action: "release.manifest", target_type: "release" },
];

const HOT_PATH = /^(?:\/v1\/chat(?:\/|$)|\/v1\/completions(?:\/|$)|\/v1\/embeddings(?:\/|$)|\/v1\/messages(?:\/|$)|\/v1\/responses(?:\/|$)|\/v1\/host(?:\/|$)|\/poe(?:\/|$))/;

export function isHotInferencePath(path: string): boolean {
  return HOT_PATH.test(path);
}

export function classifyAuditRequest(method: string, path: string): (AuditClassify & { target_id: string | null }) | null {
  if (isHotInferencePath(path)) return null;
  const verb = method.toUpperCase();
  for (const rule of AUDIT_RULES) {
    if (rule.method !== verb) continue;
    const match = rule.pattern.exec(path);
    if (!match) continue;
    const target_id = rule.targetGroup ? (match[rule.targetGroup] ?? null) : null;
    return { action: rule.action, target_type: rule.target_type, target_id };
  }
  return null;
}

const SSO_STEP = /^\/sso\/(?:finish|[^/]+\/start)\/?$/;

function isLoginRedirect(location?: string | null): boolean {
  const raw = String(location ?? "").trim();
  if (!raw) return false;
  try {
    const url = /^https?:\/\//i.test(raw) ? new URL(raw) : new URL(raw, "https://neuronpool.invalid");
    return url.pathname === "/login";
  } catch {
    return raw === "/login" || raw.startsWith("/login?");
  }
}

function saysRefused(location?: string | null): boolean {
  const flash = /[?&]flash=([^&#]*)/.exec(String(location ?? ""))?.[1];
  return flash !== undefined && !FLASH_OK.has(flash);
}

function isSsoStep(location?: string | null): boolean {
  const raw = String(location ?? "").trim();
  if (!raw) return false;
  try {
    const url = /^https?:\/\//i.test(raw) ? new URL(raw) : new URL(raw, "https://neuronpool.invalid");
    return SSO_STEP.test(url.pathname);
  } catch {
    return SSO_STEP.test(raw.split("?")[0] ?? "");
  }
}

export function shouldAuditStatus(action: string, status: number, location?: string | null): boolean {
  if (status >= 200 && status < 300) return true;
  if (status === 401 && action.startsWith("auth.")) return true;
  if (status === 302) {
    if (isLoginRedirect(location) || saysRefused(location)) return false;
    if ((action === "auth.login" || action === "auth.sso") && isSsoStep(location)) return false;
    return true;
  }
  return false;
}

export function sanitizeMeta(meta: Record<string, unknown> | null | undefined): Record<string, unknown> {
  if (!meta) return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(meta)) {
    if (BLOCKED_META.has(key.toLowerCase())) continue;
    if (value !== null && typeof value === "object") {
      if (Array.isArray(value)) continue;
      out[key] = sanitizeMeta(value as Record<string, unknown>);
    } else if (typeof value === "string" || typeof value === "number" || typeof value === "boolean" || value === null) {
      out[key] = value;
    }
  }
  return out;
}

export function sanitizeMetaJson(meta: Record<string, unknown> | null | undefined): string {
  return JSON.stringify(sanitizeMeta(meta));
}

export function canonicalAuditRow(row: {
  id: string;
  org_id: string | null;
  actor_type: string;
  actor_id: string;
  action: string;
  target_type: string;
  target_id: string | null;
  ip: string | null;
  ua: string | null;
  meta_json: string;
  ts: number;
}): string {
  return [
    row.id,
    row.org_id ?? "",
    row.actor_type,
    row.actor_id,
    row.action,
    row.target_type,
    row.target_id ?? "",
    row.ip ?? "",
    row.ua ?? "",
    row.meta_json,
    String(row.ts),
  ].join("\n");
}

export async function hashAuditRow(
  row: Parameters<typeof canonicalAuditRow>[0],
  prevHash: string,
): Promise<string> {
  return sha256Hex(prevHash + canonicalAuditRow(row));
}

export function nextAuditTs(previousTs: number | null | undefined, ts: number): number {
  if (previousTs == null) return ts;
  return ts > previousTs ? ts : previousTs + 1;
}

export function lastOfEachChain(rows: Array<{ org_id: string | null; ts: number; id: string; hash: string }>): Array<{ chain: string; hash: string; ts: number }> {
  const last = new Map<string, { chain: string; hash: string; ts: number; id: string }>();
  for (const row of rows) {
    const chain = row.org_id ?? "";
    const held = last.get(chain);
    if (!held || row.ts > held.ts || (row.ts === held.ts && row.id > held.id)) last.set(chain, { chain, hash: row.hash, ts: row.ts, id: row.id });
  }
  return [...last.values()].map(({ chain, hash, ts }) => ({ chain, hash, ts }));
}

export async function verifyAuditChain(
  events: AuditEvent[],
  anchor: string | null = null,
): Promise<{ ok: true } | { ok: false; broken_at: string }> {
  let prev = anchor ?? "";
  for (const event of events) {
    if (event.prev_hash !== prev) return { ok: false, broken_at: event.id };
    const expected = await hashAuditRow(event, event.prev_hash);
    if (expected !== event.hash) return { ok: false, broken_at: event.id };
    prev = event.hash;
  }
  return { ok: true };
}

export const AUDIT_IP_MAX = 64;
export const AUDIT_UA_MAX = 256;
export const AUDIT_REFUSED_EVERY_MS = 60 * 60 * 1000;

export async function recordAudit(store: NeuronpoolStore, input: AuditRecordInput): Promise<AuditEvent> {
  return store.appendAuditLog({
    id: input.id ?? randomId(),
    org_id: input.org_id ?? null,
    actor_type: input.actor_type ?? "account",
    actor_id: input.actor_id,
    action: input.action,
    target_type: input.target_type,
    target_id: input.target_id ?? null,
    ip: input.ip?.slice(0, AUDIT_IP_MAX) ?? null,
    ua: input.ua?.slice(0, AUDIT_UA_MAX) ?? null,
    meta_json: sanitizeMetaJson(input.meta),
    ts: input.ts,
  });
}

export async function loadAuditChain(store: NeuronpoolStore, orgId: string): Promise<AuditEvent[]> {
  const all: AuditEvent[] = [];
  let afterId: string | undefined;
  for (;;) {
    const page = await store.listAuditLog({ orgId, afterId, limit: AUDIT_PAGE_MAX });
    if (page.length === 0) break;
    all.push(...page);
    afterId = page[page.length - 1]!.id;
    if (page.length < AUDIT_PAGE_MAX) break;
  }
  return all;
}

export function orgIdFromPath(path: string): string | null {
  const match = /^\/v1\/orgs\/([^/]+)/.exec(path);
  return match?.[1] ?? null;
}

export function orgIdFromLocation(location?: string | null): string | null {
  const raw = String(location ?? "").trim();
  if (!raw) return null;
  try {
    const url = /^https?:\/\//i.test(raw) ? new URL(raw) : new URL(raw, "https://neuronpool.invalid");
    const org = url.searchParams.get("org");
    return org && org.trim() ? org.trim() : null;
  } catch {
    return null;
  }
}

export function poolIdFromLocation(location?: string | null): string | null {
  return /^\/pools\/([^/?#]+)/.exec(String(location ?? "").trim())?.[1] ?? null;
}

type SafeIds = { orgId?: string; accountId?: string; targetId?: string };

function pickSafeIds(body: unknown): SafeIds {
  if (!body || typeof body !== "object") return {};
  const rec = body as Record<string, unknown>;
  const nested = (value: unknown, key: string): string | undefined => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const id = (value as Record<string, unknown>)[key];
    return typeof id === "string" && id ? id : undefined;
  };
  const str = (value: unknown): string | undefined => (typeof value === "string" && value ? value : undefined);
  return {
    orgId: nested(rec.org, "id") ?? str(rec.org_id) ?? nested(rec.pool, "org_id"),
    accountId: nested(rec.account, "id"),
    targetId:
      nested(rec.org, "id") ??
      nested(rec.pool, "id") ??
      nested(rec.peer, "id") ??
      nested(rec.invite, "id") ??
      nested(rec.member, "account_id") ??
      (typeof rec.id === "string" && rec.id && rec.id !== nested(rec.account, "id") ? rec.id : undefined) ??
      str(rec.version),
  };
}

type AuditContext = {
  req: {
    method: string;
    url: string;
    header: (n: string) => string | undefined;
  };
  res: Response;
  get: { (k: "store"): NeuronpoolStore; (k: "change"): Change | undefined };
  env?: Bindings;
};

const INBOUND_SCIM_ACTION = /^org\.scim\.(?:user|group)\./;

async function resolveScimAuditActor(
  c: AuditContext,
): Promise<{ actor_type: "scim"; actor_id: string; org_id: string } | null> {
  const token = bearerOf(c.req.header("Authorization"));
  if (!token?.startsWith("np_scim_")) return null;
  const row = await c.get("store").findScimTokenByHash(await sha256Hex(token));
  if (!row) return null;
  return { actor_type: "scim", actor_id: row.prefix, org_id: row.org_id };
}

async function resolveDeviceTokenAuditActor(
  store: NeuronpoolStore,
  body: unknown,
): Promise<{ actor_id: string; target_id: string } | null> {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const rec = body as Record<string, unknown>;
  const plaintext =
    (typeof rec.access_token === "string" && rec.access_token) ||
    (typeof rec.token === "string" && rec.token) ||
    "";
  if (!plaintext) return null;
  const row = await store.findHostTokenByHash(await sha256Hex(plaintext));
  if (!row) return null;
  return { actor_id: row.account_id, target_id: row.id };
}

async function resolveUnsubscribeAuditActor(
  c: AuditContext,
): Promise<{ actor_id: string } | null> {
  if (!c.env) return null;
  let token = "";
  try {
    token = new URL(c.req.url).searchParams.get("token") ?? "";
  } catch {
    return null;
  }
  const verified = await verifyUnsubscribeToken(token, c.env);
  if (!verified.ok) return null;
  return { actor_id: verified.accountId };
}

function resolveOpsAuditActor(c: AuditContext): { actor_type: "ops"; actor_id: string } | null {
  const header = c.req.header("Authorization") ?? "";
  const token = c.env?.OPS_KEY || c.env?.FEDERATION_ADMIN_TOKEN;
  if (!bearerMatches(header, token)) return null;
  return { actor_type: "ops", actor_id: "ops" };
}

function sessionIdFromResponse(res: Response): string | null {
  const cookies =
    typeof res.headers.getSetCookie === "function"
      ? res.headers.getSetCookie()
      : [res.headers.get("set-cookie") ?? ""];
  for (const cookie of cookies) {
    const id = parseCookie(cookie, SESSION_COOKIE);
    if (id) return id;
  }
  return null;
}

export type AuditBefore = { actor: AuditActor; orgId: string | null };

async function companyOf(store: NeuronpoolStore, path: string, classified: { target_type: string; target_id: string | null }, actor: AuditActor): Promise<string | null> {
  const poolId = /^\/v1\/pools\/([^/]+)/.exec(path)?.[1];
  if (poolId && poolId !== "join" && poolId !== "import") return (await store.getPool(poolId))?.org_id ?? null;
  const id = classified.target_id;
  if (!id) return null;
  if (classified.target_type === "training") {
    const poolId = (await store.getTraining(id))?.pool_id;
    return poolId ? ((await store.getPool(poolId))?.org_id ?? null) : null;
  }
  if (classified.target_type === "host") return (await store.getHost(id))?.org_id ?? null;
  if (actor.actor_type !== "account") return null;
  if (classified.target_type === "api_key") return (await store.listApiKeys(actor.actor_id)).find((key) => key.id === id)?.org_id ?? null;
  if (classified.target_type === "host_token") return (await store.listHostTokens(actor.actor_id)).find((token) => token.id === id)?.org_id ?? null;
  return null;
}

export async function auditBeforeRequest(c: Pick<AuditContext, "req" | "get">, now: number): Promise<AuditBefore | null> {
  const path = new URL(c.req.url).pathname;
  const classified = classifyAuditRequest(c.req.method, path);
  if (!classified) return null;
  const actor = await resolveAuditActor(c, now);
  return { actor, orgId: actor.actor_type === "anonymous" ? null : await companyOf(c.get("store"), path, classified, actor) };
}

export async function auditAfterRequest(c: AuditContext, deps: AppDeps = {}, companyId?: string, before?: AuditBefore | null): Promise<AuditEvent | null> {
  let path: string;
  try {
    path = new URL(c.req.url).pathname;
  } catch {
    return null;
  }
  const classified = classifyAuditRequest(c.req.method, path);
  if (!classified) return null;
  const status = c.res.status;
  if (status < 400 && c.get("change") === null) return null;
  if (!shouldAuditStatus(classified.action, status, c.res.headers.get("location"))) return null;

  const store = c.get("store");
  const now = deps.now?.() ?? Date.now();
  const actor = before?.actor ?? (await resolveAuditActor(c, now));

  let orgId = companyId ?? before?.orgId ?? orgIdFromPath(path) ?? orgIdFromLocation(c.res.headers.get("location"));
  let targetId = classified.action === "pool.join" ? poolIdFromLocation(c.res.headers.get("location")) : classified.target_id;
  let actorId = actor.actor_id;
  let actorType: string = actor.actor_type;

  let jsonBody: unknown;
  const contentType = c.res.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    try {
      jsonBody = await c.res.clone().json();
      const ids = pickSafeIds(jsonBody);
      orgId = orgId ?? ids.orgId ?? null;
      targetId = targetId ?? ids.targetId ?? null;
      if (actorType === "anonymous" && ids.accountId) {
        actorType = "account";
        actorId = ids.accountId;
      }
    } catch {
    }
  }
  if (INBOUND_SCIM_ACTION.test(classified.action)) {
    const scim = await resolveScimAuditActor(c);
    if (scim) {
      orgId = orgId ?? scim.org_id;
      if (actorType === "anonymous") {
        actorType = scim.actor_type;
        actorId = scim.actor_id;
      }
    }
  }
  if (classified.action.startsWith("federation.") || (classified.action === SSO_DOMAIN_ACTION && actorType === "anonymous")) {
    const ops = resolveOpsAuditActor(c);
    if (ops) {
      actorType = ops.actor_type;
      actorId = ops.actor_id;
    }
  }
  if (classified.action === "release.manifest" && actorType === "anonymous") {
    actorType = "release";
    actorId = "release_key";
  }
  if (classified.action === "device.token") {
    const minted = await resolveDeviceTokenAuditActor(store, jsonBody);
    if (minted) {
      actorType = "account";
      actorId = minted.actor_id;
      targetId = targetId ?? minted.target_id;
    }
  }
  if (classified.action === "notify.unsubscribe") {
    const unsub = await resolveUnsubscribeAuditActor(c);
    if (unsub) {
      actorType = "account";
      actorId = unsub.actor_id;
    }
  }
  if (actorType === "anonymous" || classified.action.startsWith("auth.")) {
    const sid = sessionIdFromResponse(c.res);
    if (sid) {
      const session = await store.getSession(sid);
      if (session) {
        actorType = "account";
        actorId = session.account_id;
      }
    }
  }
  if (classified.action === "auth.sso" && !orgId) {
    const slug = /^\/sso\/([^/]+)\/saml\/acs\/?$/.exec(path)?.[1];
    if (slug) {
      const org = (await store.getOrg(slug)) ?? (await store.getOrgBySlug(slug));
      if (org) orgId = org.id;
    }
  }
  if (!orgId && classified.target_type === "pool" && targetId) orgId = (await store.getPool(targetId))?.org_id ?? null;
  const { target, ...change } = c.get("change") ?? {};
  targetId = targetId ?? target ?? null;
  if (!targetId && classified.target_type === "org" && orgId) targetId = orgId;
  if (!targetId && classified.target_type === "account" && actorType === "account") targetId = actorId;

  const ip = (c.req.header("CF-Connecting-IP") ?? null)?.slice(0, AUDIT_IP_MAX) ?? null;
  if (status === 401 && actorType === "anonymous" && !orgId && (await store.auditSeen(classified.action, actorType, ip, now - AUDIT_REFUSED_EVERY_MS))) return null;

  return recordAudit(store, {
    org_id: orgId,
    actor_type: actorType,
    actor_id: actorId,
    action: classified.action,
    target_type: classified.target_type,
    target_id: targetId,
    ip,
    ua: c.req.header("User-Agent") ?? null,
    meta: { status, ...change, ...(actor.via ? { via: actor.via, via_id: actor.via_id } : {}) },
    ts: now,
  });
}

export function auditEventPublic(event: AuditEvent): Record<string, unknown> {
  let meta: unknown = {};
  try {
    meta = JSON.parse(event.meta_json);
  } catch {
    meta = {};
  }
  return {
    id: event.id,
    org_id: event.org_id,
    actor_type: event.actor_type,
    actor_id: event.actor_id,
    action: event.action,
    target_type: event.target_type,
    target_id: event.target_id,
    ip: event.ip,
    ua: event.ua,
    ts: event.ts,
    prev_hash: event.prev_hash,
    hash: event.hash,
    meta: sanitizeMeta(meta && typeof meta === "object" && !Array.isArray(meta) ? (meta as Record<string, unknown>) : {}),
  };
}

function csvEscape(value: string): string {
  const text = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export const AUDIT_CSV_HEADER = "id,ts,org_id,actor_type,actor_id,action,target_type,target_id,ip,hash,time,actor_email,target_email";

export function formatAuditCsv(events: AuditEvent[], emails: Map<string, string> = new Map()): string {
  return [AUDIT_CSV_HEADER, ...auditCsvRows(events, emails)].join("\n");
}

export function auditCsvRows(events: AuditEvent[], emails: Map<string, string>): string[] {
  return events.map((e) =>
    [
      e.id,
      String(e.ts),
      e.org_id ?? "",
      e.actor_type,
      e.actor_id,
      e.action,
      e.target_type,
      e.target_id ?? "",
      e.ip ?? "",
      e.hash,
      new Date(e.ts).toISOString(),
      emails.get(e.actor_id) ?? "",
      e.target_id ? (emails.get(e.target_id) ?? "") : "",
    ]
      .map(csvEscape)
      .join(","),
  );
}

export function formatAuditJsonl(events: AuditEvent[]): string {
  return events.map((e) => JSON.stringify(auditEventPublic(e))).join("\n");
}

export type SiemHecEnvelope = {
  time: number;
  host: string;
  source: "neuronpool-audit";
  sourcetype: "_json";
  event: ReturnType<typeof auditEventPublic>;
};

export function formatSiemWebhook(events: AuditEvent[]): { events: ReturnType<typeof auditEventPublic>[] } {
  return { events: events.map(auditEventPublic) };
}

export function formatSiemHec(events: AuditEvent[], host = "neuronpool"): SiemHecEnvelope[] {
  return events.map((event) => ({
    time: event.ts / 1000,
    host,
    source: "neuronpool-audit" as const,
    sourcetype: "_json" as const,
    event: auditEventPublic(event),
  }));
}

export function siemHecBody(events: AuditEvent[], host = "neuronpool"): string {
  return formatSiemHec(events, host)
    .map((row) => JSON.stringify(row))
    .join("\n");
}

export function siemAuthHeader(url: string, token: string): string {
  let host = "";
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    host = url.toLowerCase();
  }
  if (host.includes("humio") || host.includes("logscale") || host.includes("crowdstrike")) {
    return `Bearer ${token}`;
  }
  return `Splunk ${token}`;
}

function emptySiemState(): AuditSiemState {
  return {
    id: SIEM_STATE_ID,
    last_exported_id: null,
    last_exported_ts: 0,
    last_ok_at: null,
    last_error: null,
    fail_count: 0,
    backoff_until: 0,
  };
}

function backoffMs(failCount: number): number {
  const exp = Math.min(Math.max(failCount, 1), 10);
  return Math.min(SIEM_BACKOFF_CAP_MS, 60_000 * 2 ** (exp - 1));
}

export type SiemPushResult = { sent: number; skipped?: string; error?: string };

export type SiemPushDeps = {
  store: NeuronpoolStore;
  env: Partial<Pick<Bindings, "SIEM_WEBHOOK_URL" | "SIEM_HEC_TOKEN" | "APP_NAME" | "AIR_GAPPED">>;
  now: number;
  fetch?: typeof fetch;
  limit?: number;
};

export const SIEM_SETTLE_MS = 2 * 60_000;

export async function pushSiemBatch(deps: SiemPushDeps): Promise<SiemPushResult> {
  const url = deps.env.SIEM_WEBHOOK_URL?.trim() ?? "";
  if (!url) return { sent: 0, skipped: "unconfigured" };
  if (!isEgressAllowed(deps.env, url)) return { sent: 0, skipped: "air_gapped" };

  const state = (await deps.store.getAuditSiemState()) ?? emptySiemState();
  if (state.backoff_until > deps.now) return { sent: 0, skipped: "backoff" };

  const limit = Math.min(Math.max(deps.limit ?? SIEM_BATCH_LIMIT, 0), SIEM_BATCH_LIMIT);
  const events = await deps.store.listAuditLog({
    afterTs: state.last_exported_ts,
    afterId: state.last_exported_id,
    untilTs: deps.now - SIEM_SETTLE_MS,
    limit,
  });
  if (events.length === 0) return { sent: 0 };

  const host = deps.env.APP_NAME || "neuronpool";
  const token = deps.env.SIEM_HEC_TOKEN?.trim() ?? "";
  const hec = token.length > 0;
  const body = hec ? siemHecBody(events, host) : JSON.stringify(formatSiemWebhook(events));
  const headers: Record<string, string> = {
    "content-type": hec ? "application/json" : "application/json",
  };
  if (hec) headers.authorization = siemAuthHeader(url, token);

  const fetchImpl = deps.fetch ?? fetch;
  let ok = false;
  let error = "siem_push_failed";
  try {
    const res = await fetchImpl(url, { method: "POST", headers, body, signal: AbortSignal.timeout(OUTSIDE_WAIT_MS) });
    ok = res.ok;
    if (!ok) error = `http_${res.status}`;
  } catch {
    ok = false;
    error = "network";
  }

  if (!ok) {
    const failCount = state.fail_count + 1;
    await deps.store.putAuditSiemState({
      ...state,
      fail_count: failCount,
      last_error: error,
      backoff_until: deps.now + backoffMs(failCount),
    });
    return { sent: 0, error };
  }

  const last = events[events.length - 1]!;
  await deps.store.putAuditSiemState({
    id: SIEM_STATE_ID,
    last_exported_id: last.id,
    last_exported_ts: last.ts,
    last_ok_at: deps.now,
    last_error: null,
    fail_count: 0,
    backoff_until: 0,
  });
  return { sent: events.length };
}
