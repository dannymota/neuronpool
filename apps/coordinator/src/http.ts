import type { SharedCache } from "./shared-cache";
import { bearerOf } from "./ops-auth";
import type { Hono } from "hono";
import { OVERLOAD_RETRY_AFTER_SEC, ATTEMPT_HEADER, HOST_ID_HEADER, OFFLINE_AFTER_MS, hostOnline, isApiKey, isHostToken, modelsMatch, packById, SESSION_COOKIE, USD_MICRO, type CreditPackId, trySeal } from "@neuronpool/shared";
import type { RekorClient } from "./hosts/blessed";
import { askPrice, getModel, isFreeModel, isOpenModel, priceForModel, type CatalogModel } from "./catalog";
import type { EdrHttpClient } from "./hosts/edr/types";
import { sharesWithStrangers } from "./hosts/sharing";
import { browserName, renewal, SESSION_TTL_MS } from "./accounts/sign-ins";
import { parseCookie, randomId, sessionCookieHeader, sha256Hex } from "./crypto";
import { isAirGapped } from "./env";
import { isQueueOverloaded, orgOverlayHosts, rememberJobPlaintext } from "./jobs/failover";
import type { JobHub } from "./jobs/job-hub";
import type { Ring } from "./jobs/ring";
import {
  buyerBalance,
  effectiveMaxTokens,
  isInvoiceAccount,
  releaseReserve,
  holdFor,
  utcMonthBounds,
} from "./billing/metering";
import { ASK_KEY_NAME, ASK_POOL_HEADER } from "@neuronpool/shared";
import { PAGE_ACCOUNT_HEADER } from "@/lib/page-account";
import { eraseAt } from "./accounts/retention";
import { isCrossSiteRequest } from "./hardening";
import { DEFAULT_API_KEY_RPM, DEFAULT_API_KEY_TPM, type QuotaCounter, type RateLimitBindings } from "./rate-limit";
import { checkPolicy, isPolicyJobError, KEY_SCOPE_MANAGE, type DlpHook, rulesForKey, useOf, type PolicyAuditEvent, type PolicyContext, type PolicyJobError } from "./accounts/policy";
import { textsAround, withTexts } from "./accounts/request-texts";
import { conversationOf, placeOrWait } from "./jobs/placement";
import { isConnectReady } from "./jobs/scoring";
import { createCoordinatorChannel, dropCoordinatorChannel } from "./jobs/seal";
import type { OidcHttp, OidcVerifier, SamlVerifier } from "./accounts/sso";
import { applyReferralCode } from "./billing/referral";
import { seeing } from "./models/sight";
import type { NeuronpoolStore } from "./storage/store";
import { createCheckoutSession, defaultStripeHttp, type StripeHttp } from "./billing/stripe";
import type { Account, ApiKey, Bindings, ChatRequest, Host, HostToken, Job, Session } from "./types";


export type AppDeps = {
  sharedCache?: SharedCache;
  store?: NeuronpoolStore;
  jobs?: JobHub;
  ring?: Ring;
  stripeHttp?: StripeHttp;
  now?: () => number;
  rateLimits?: RateLimitBindings;
  quotaCounter?: QuotaCounter;
  rekor?: RekorClient;
  firstTokenDeadlineMs?: number;
  patience?: { quietMs?: number; everyMs?: number };
  oidcHttp?: OidcHttp;
  oidcVerifier?: OidcVerifier;
  samlVerifier?: SamlVerifier;
  edrHttp?: EdrHttpClient;
  dlp?: DlpHook;
  outsideFetch?: typeof fetch;
  federationFetch?: (input: string, init?: RequestInit) => Promise<Response>;
  hubFetch?: import("./models/hub").HubFetch;
  files?: import("./files").FileStore;
  dnsTxt?: (name: string) => Promise<string[]>;
  chainFetch?: typeof fetch;
  engineFetch?: typeof fetch;
  noticeFetch?: typeof fetch;
};

export type Vars = {
  store: NeuronpoolStore;
  jobs: JobHub;
  ring: Ring;
  account: Account | null;
  host: Host | null;
  request_id?: string;
  company_id?: string;
  renewed?: { token: string; until: number };
  change?: Change | null;
};

export type Change = { target?: string; role?: string; was?: string; on?: boolean; fields?: string; name?: string; wallet?: string; version?: number; most?: number | null };

export function changedFields<Row extends object>(before: Row, patch: Partial<Row>): Change | null {
  const names = (Object.keys(patch) as (keyof Row & string)[]).filter((name) => (patch[name] ?? null) !== (before[name] ?? null));
  return names.length > 0 ? { fields: names.map((name) => name.replace(/_json$/, "")).join(", ") } : null;
}

export type App = Hono<{ Bindings: Bindings; Variables: Vars }>;

export async function accountFromCookie(
  c: { req: { header: (n: string) => string | undefined }; get: (k: "store") => NeuronpoolStore },
  now: number,
) {
  const token = parseCookie(c.req.header("Cookie") ?? null, SESSION_COOKIE);
  if (!token) return null;
  const store = c.get("store");
  const opened = await store.openSession(token);
  if (!opened || opened.session.expires_at < now || opened.account.deletion_requested_at != null) return null;
  const { session, account } = opened;
  const until = renewal(session, now);
  if (until) {
    await store.useSession(token, now, until);
    if (until > session.expires_at) (c as unknown as { set?: (name: "renewed", value: { token: string; until: number }) => void }).set?.("renewed", { token, until });
  }
  return account;
}

export type AuditActor = { actor_type: "account" | "anonymous"; actor_id: string; via?: "api_key" | "computer"; via_id?: string };

export async function resolveAuditActor(
  c: { req: { header: (n: string) => string | undefined }; get: (k: "store") => NeuronpoolStore },
  now: number,
): Promise<AuditActor> {
  const store = c.get("store");
  const account = await accountFromCookie(c, now);
  if (account) return { actor_type: "account", actor_id: account.id };
  const header = c.req.header("Authorization");
  const key = await apiKeyFromHeader(store, header);
  if (key) return { actor_type: "account", actor_id: key.account_id, via: "api_key", via_id: key.id };
  const token = await hostTokenRowFromHeader(store, header);
  if (token) return { actor_type: "account", actor_id: token.account_id, via: "computer", via_id: token.id };
  return { actor_type: "anonymous", actor_id: "anonymous" };
}

export async function accountFromApiKey(store: NeuronpoolStore, header: string | undefined) {
  return (await askerByKey(store, header))?.account ?? null;
}

export async function askerByKey(store: NeuronpoolStore, header: string | undefined): Promise<{ key: ApiKey; account: Account } | null> {
  const key = bearerOf(header);
  return key && isApiKey(key) ? store.openApiKey(await sha256Hex(key)) : null;
}

export async function managingKey(store: NeuronpoolStore, header: string | undefined): Promise<{ key: ApiKey; account: Account } | null> {
  const asker = await askerByKey(store, header);
  return asker && !asker.key.pool_id && !asker.key.org_id && (asker.key.scopes ?? []).includes(KEY_SCOPE_MANAGE) ? asker : null;
}

export async function accountFromManagingKey(store: NeuronpoolStore, header: string | undefined) {
  return (await managingKey(store, header))?.account ?? null;
}

export async function apiKeyFromHeader(store: NeuronpoolStore, header: string | undefined): Promise<ApiKey | null> {
  const key = bearerOf(header);
  if (!key || !isApiKey(key)) return null;
  const hash = await sha256Hex(key);
  return store.findApiKeyByHash(hash);
}

export async function hostTokenRowFromHeader(store: NeuronpoolStore, header: string | undefined) {
  const key = bearerOf(header);
  if (!key || !isHostToken(key)) return null;
  return store.findHostTokenByHash(await sha256Hex(key));
}

export type Asker = { ok: true; key: ApiKey; account: Account } | { ok: false; status: 401 | 403; error: string };

const NO_ASKER: Asker = { ok: false, status: 401, error: "invalid_api_key" };

export async function askerFrom(c: Parameters<typeof accountFromCookie>[0] & { env: Bindings; req: { url: string } }, now: number): Promise<Asker> {
  const store = c.get("store");
  const header = c.req.header("Authorization");
  if (header) {
    const asker = await askerByKey(store, header);
    return asker ? { ok: true, ...asker } : NO_ASKER;
  }
  const elsewhere = isCrossSiteRequest({ url: c.req.url, appUrl: c.env.APP_URL ?? "", origin: c.req.header("Origin"), secFetchSite: c.req.header("Sec-Fetch-Site"), host: c.req.header("Host") });
  if (elsewhere || !c.req.header(PAGE_ACCOUNT_HEADER)) return NO_ASKER;
  const account = await accountFromCookie(c, now);
  if (!account) return NO_ASKER;
  const poolId = c.req.header(ASK_POOL_HEADER) || null;
  if (poolId && !(await store.getPoolMembership(poolId, account.id))) return { ok: false, status: 403, error: "not_pool_member" };
  const key: ApiKey = { id: `page:${account.id}`, account_id: account.id, name: ASK_KEY_NAME, prefix: "", key_hash: "", created_at: now, revoked_at: null, rpm: DEFAULT_API_KEY_RPM, tpm: DEFAULT_API_KEY_TPM, pool_id: poolId, org_id: null, channel: "direct" };
  return { ok: true, key, account };
}

export type Speaker = { account: Account; computer: string | null };

export async function speakerFrom(
  c: Parameters<typeof accountFromCookie>[0] & { req: { header: (n: string) => string | undefined } },
  store: NeuronpoolStore,
  now: number,
): Promise<Speaker | null> {
  const person = (await accountFromCookie(c, now)) ?? (await accountFromManagingKey(store, c.req.header("Authorization")));
  if (person) return { account: person, computer: null };
  const computer = await computerFrom(store, c.req.header("Authorization"));
  return computer && { account: computer.account, computer: computer.tokenId };
}

export function speaksFor(speaker: Speaker, host: Pick<Host, "account_id" | "token_id">): boolean {
  return host.account_id === speaker.account.id && (speaker.computer === null || host.token_id === speaker.computer);
}

export type Computer = { account: Account; tokenId: string };

export async function computerToken(store: NeuronpoolStore, header: string | undefined): Promise<{ token: HostToken; account: Account } | null> {
  const key = bearerOf(header);
  return key && isHostToken(key) ? store.openHostToken(await sha256Hex(key)) : null;
}

export async function computerFrom(store: NeuronpoolStore, header: string | undefined): Promise<Computer | null> {
  const opened = await computerToken(store, header);
  return opened && { account: opened.account, tokenId: opened.token.id };
}

export function isComputer(computer: Computer, host: Pick<Host, "account_id" | "token_id">): boolean {
  return host.account_id === computer.account.id && (host.token_id == null || host.token_id === computer.tokenId);
}

export async function hostFromToken(store: NeuronpoolStore, header: string | undefined) {
  return (await computerToken(store, header))?.account ?? null;
}

type CookieRequest = { env: Bindings; req?: { url: string; header: (name: string) => string | undefined } };

export function overHttps(c: CookieRequest): boolean {
  const forwarded = (c.req?.header("X-Forwarded-Proto") ?? "").split(",")[0]!.trim().toLowerCase();
  return (c.env.APP_URL ?? "").startsWith("https://") || forwarded === "https" || (c.req?.url ?? "").startsWith("https://");
}

export function setSession(c: CookieRequest & { header: (k: string, v: string, opts?: { append?: boolean }) => void }, sessionId: string, lastsMs = SESSION_TTL_MS) {
  c.header("Set-Cookie", sessionCookieHeader(SESSION_COOKIE, sessionId, Math.floor(lastsMs / 1000), overHttps(c)), { append: true });
}

export async function startSession(c: CookieRequest & { get: (k: "store") => NeuronpoolStore; header: (k: string, v: string, opts?: { append?: boolean }) => void }, accountId: string, now: number, renews = true): Promise<Session> {
  const session = await c.get("store").createSession(accountId, now, SESSION_TTL_MS, { browser: browserName(c.req?.header("User-Agent")), renews });
  setSession(c, session.id);
  return session;
}

export function visitorHeaders(c: { req: { header: (name: string) => string | undefined } }): Record<string, string> {
  const kept = ["Cookie", "CF-Connecting-IP", "User-Agent"].flatMap((name) => {
    const value = c.req.header(name);
    return value === undefined ? [] : [[name, value] as const];
  });
  return { ...Object.fromEntries(kept), Accept: "application/json" };
}

export function following(c: { get: (k: "ring") => Ring; req: { raw: Request }; executionCtx: { waitUntil(work: Promise<unknown>): void } }) {
  return {
    ring: c.get("ring"),
    reader: c.req.raw.signal,
    keep: (work: Promise<unknown>) => {
      try {
        c.executionCtx.waitUntil(work);
      } catch {
        void work;
      }
    },
  };
}

export async function authorizeHostJob(
  c: {
    req: { param: (k: string) => string; header: (n: string) => string | undefined };
    get: (k: "store") => NeuronpoolStore;
  },
  now: number,
  finished = false,
) {
  const store = c.get("store");
  const speaker = c.req.header(HOST_ID_HEADER);
  const [computer, job, named] = await Promise.all([computerFrom(store, c.req.header("Authorization")), store.getJob(c.req.param("id")), speaker ? store.getHost(speaker) : null]);
  if (!computer) return { error: "unauthorized", status: 401 as const };
  if (!job) return { error: "unknown_job", status: 404 as const };
  if (!job.host_id) return { error: "not_leased", status: 409 as const };
  if (speaker && speaker !== job.host_id) return { error: "held_elsewhere", status: 409 as const };
  const attempt = c.req.header(ATTEMPT_HEADER);
  if (attempt && Number(attempt) !== (job.attempt ?? 0)) return { error: "held_elsewhere", status: 409 as const };
  const host = named ?? (await store.getHost(job.host_id));
  if (!host || !isComputer(computer, host)) return { error: "unknown_job", status: 404 as const };
  if (host.revoked_at != null) return { error: "host_revoked", status: 403 as const };
  if (job.status !== "leased" && job.status !== "running" && !(finished && job.status === "completed")) return { error: "bad_status", status: 409 as const };
  void now;
  return { job, host, account: computer.account };
}

export const NEW_ACCOUNT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const NEW_ACCOUNT_CAP_MICROUSD = 25 * USD_MICRO;
export const CHECKOUT_OPEN_MS = 31 * 60 * 1000;

export function underNewAccountCap(account: Pick<Account, "created_at" | "billing_mode">, now: number): boolean {
  return now - account.created_at < NEW_ACCOUNT_WINDOW_MS && account.billing_mode !== "invoice";
}

export async function holdNewAccountPurchase(store: NeuronpoolStore, account: Account, microusd: number, now: number, openMs: number): Promise<string | null | false> {
  if (!underNewAccountCap(account, now)) return null;
  const id = randomId();
  const held = await store.holdPurchase({ id, account_id: account.id, amount_microusd: microusd, expires_at: now + openMs, created_at: now }, NEW_ACCOUNT_CAP_MICROUSD);
  return held ? id : false;
}

export async function startCheckout(
  c: {
    env: Bindings;
    json: Function;
    redirect: Function;
    get: (k: "store") => NeuronpoolStore;
  },
  account: Account,
  packId: string,
  kind: "html" | "json",
  now: number,
  stripeHttp?: StripeHttp,
  referralCode?: string,
) {
  const pack = packById(packId);
  if (!pack) {
    return kind === "html" ? c.redirect("/dashboard/usage?flash=unknown_pack") : c.json({ error: "unknown_pack" }, 400);
  }

  const secret = isAirGapped(c.env) || !c.env.STRIPE_WEBHOOK_SECRET ? undefined : c.env.STRIPE_SECRET_KEY;
  if (!secret) {
    return kind === "html"
      ? c.redirect("/dashboard/usage?flash=stripe_unconfigured")
      : c.json({ error: "stripe_unconfigured" }, 503);
  }
  const store = c.get("store");
  const hold = await holdNewAccountPurchase(store, account, pack.microusd, now, CHECKOUT_OPEN_MS + 60_000);
  if (hold === false) {
    return kind === "html"
      ? c.redirect("/dashboard/usage?flash=new_account_cap")
      : c.json({ error: "new_account_cap" }, 403);
  }
  if (referralCode) await applyReferralCode(store, account.id, referralCode, now);
  const applied = await store.getReferralByReferee(account.id);
  const http = stripeHttp ?? defaultStripeHttp(secret);
  const result = await createCheckoutSession({
    http,
    appUrl: c.env.APP_URL,
    accountId: account.id,
    email: account.email,
    packId: pack.id as CreditPackId,
    integrationSuffix: randomId().slice(0, 8),
    referralCode: applied?.code,
    holdId: hold ?? undefined,
    expiresAt: now + CHECKOUT_OPEN_MS,
  });
  if ("error" in result) {
    if (hold) await store.releasePurchaseHold(hold);
    return kind === "html"
      ? c.redirect("/dashboard/usage?flash=checkout_failed")
      : c.json({ error: result.error }, result.status);
  }
  return c.redirect(result.url);
}

export const NAME_MAX = 80;

export const keyHint = (key: { prefix: string; ending?: string | null }): string => `${key.prefix}…${key.ending ?? ""}`;

export const endingOf = (secret: string): string => secret.slice(-4);

export function givenName(value: unknown): string {
  if (typeof value !== "string") return "";
  const letters = [...value.replace(/\s+/g, " ").replace(/[\p{Cc}\u202A-\u202E\u2066-\u2069]/gu, "").trim()];
  if (letters.length <= NAME_MAX) return letters.join("");
  const start = letters.slice(0, NAME_MAX - 1).join("");
  const words = start.slice(0, Math.max(0, start.lastIndexOf(" ")));
  return `${words.length >= start.length / 2 ? words : start}…`;
}

type Headed = { req: { header: (name: string) => string | undefined } };

export function prefersHtml(c: Headed): boolean {
  const accept = (c.req.header("accept") ?? "").toLowerCase();
  return accept.includes("text/html") && !accept.includes("application/json");
}

export function sentByPage(c: Headed): boolean {
  const type = (c.req.header("content-type") ?? "").toLowerCase();
  return type.includes("www-form-urlencoded") || type.includes("multipart/form-data") || prefersHtml(c);
}

export class UnreadableForm extends Error {}

export class WrongType extends Error {
  constructor(readonly field: string) {
    super(`${field} must be text`);
  }
}

export function textOf(body: Record<string, unknown>, field: string): string {
  const value = body[field];
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) return String(value);
  throw new WrongType(field);
}

export async function jsonBody(c: { req: { json: () => Promise<unknown> } }): Promise<Record<string, unknown>> {
  const body = await c.req.json();
  if (body === null || typeof body !== "object" || Array.isArray(body)) throw new SyntaxError("The body must be a JSON object.");
  return body as Record<string, unknown>;
}

export async function formBody<T>(read: Promise<T>): Promise<T> {
  return read.catch(() => {
    throw new UnreadableForm();
  });
}

export async function readBody(c: {
  req: {
    header: (n: string) => string | undefined;
    parseBody: () => Promise<Record<string, unknown>>;
    json: () => Promise<Record<string, unknown>>;
  };
}): Promise<Record<string, unknown>> {
  const ct = c.req.header("Content-Type") ?? "";
  if (ct.includes("application/json")) return jsonBody(c);
  if (ct.includes("form")) return formBody(c.req.parseBody());
  try {
    return await jsonBody(c);
  } catch {
    try {
      return await c.req.parseBody();
    } catch {
      return {};
    }
  }
}

export function safeJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return [];
  }
}

const MEDIA_PART_CHARS = 4_000;
const LONGEST_TEXT_RUN = 20_000;

function promptChars(value: unknown): number {
  if (typeof value === "string") return value.startsWith("data:") || (value.length > LONGEST_TEXT_RUN && !/\s/.test(value.slice(0, 2_000))) ? MEDIA_PART_CHARS : value.length;
  if (Array.isArray(value)) return value.reduce((sum: number, part) => sum + promptChars(part), 0);
  if (value && typeof value === "object") return Object.entries(value).reduce((sum, [key, inner]) => sum + (key === "type" || key === "role" ? 0 : promptChars(inner)), 0);
  return typeof value === "number" || typeof value === "boolean" ? String(value).length : 0;
}

export function estPromptTokens(request: { messages: unknown; tools?: unknown }): number {
  return Math.max(1, Math.ceil((promptChars(request.messages) + promptChars(request.tools)) / 4));
}

export type ShortOfCredits = { needs: number; has: number };

const SHORTEST_FITTED_ANSWER = 256;

function longestAffordable(costOf: (tokens: number) => number, credits: number, most: number): number | null {
  if (most <= SHORTEST_FITTED_ANSWER || costOf(SHORTEST_FITTED_ANSWER) > credits) return null;
  let [fits, over] = [SHORTEST_FITTED_ANSWER, most];
  while (over - fits > 1) {
    const middle = Math.floor((fits + over) / 2);
    if (costOf(middle) <= credits) fits = middle;
    else over = middle;
  }
  return fits;
}

export type ChatJobError = "no_messages" | "model_not_found" | "no_sight" | "insufficient_credits" | "invoice_cap" | "no_hosts" | "overloaded" | "pool_busy";

export type PolicyDeniedResult = { ok: false; error: PolicyJobError; reason: string; found?: PolicyAuditEvent[] };

export type ChatJobResult = { ok: true; jobId: string; stream: boolean; found?: PolicyAuditEvent[] } | { ok: false; error: ChatJobError; retryAfterSec?: number; short?: ShortOfCredits };

export type PolicyChatJobResult = ChatJobResult | PolicyDeniedResult;

export function isPolicyDeniedResult(result: PolicyChatJobResult): result is PolicyDeniedResult {
  return !result.ok && isPolicyJobError(result.error);
}

export type PreparedRoute = {
  poolId: string | null;
  billable: boolean;
  eligibleHostIds: string[] | null;
  hosts?: Host[];
  model?: CatalogModel;
  estimateMicrousd?: number;
  mediaUnits?: number;
  poolMost?: number;
};

export async function prepareChatJob(
  store: NeuronpoolStore,
  account: Account,
  request: ChatRequest,
  now: number,
  route: PreparedRoute | undefined,
  policy: PolicyContext,
): Promise<PolicyChatJobResult>;
export async function prepareChatJob(
  store: NeuronpoolStore,
  account: Account,
  request: ChatRequest,
  now: number,
  route?: PreparedRoute,
): Promise<ChatJobResult>;
export async function prepareChatJob(
  store: NeuronpoolStore,
  account: Account,
  request: ChatRequest,
  now: number,
  route?: PreparedRoute,
  policy?: PolicyContext,
): Promise<PolicyChatJobResult> {
  let billable = route?.billable ?? true;
  if (!Array.isArray(request.messages) || request.messages.length === 0) {
    return { ok: false, error: "no_messages" };
  }
  const model = route?.model ?? (await getModel(store, request.model ?? "", policy?.key.org_id, account.id));
  if (!model) return { ok: false, error: "model_not_found" };
  if (isFreeModel(model)) billable = false;
  if (isOpenModel(model) && !route?.eligibleHostIds) return { ok: false, error: "no_hosts" };
  const { max_completion_tokens: wantedTokens, ...asked } = request;
  const rules = policy ? (policy.rules ?? (await rulesForKey(store, policy.key))) : null;
  const askedTokens = request.max_tokens ?? (typeof wantedTokens === "number" ? wantedTokens : undefined);
  const maxTokens = askedTokens == null ? Math.min(effectiveMaxTokens(undefined), rules?.doc.max_tokens ?? Infinity) : effectiveMaxTokens(askedTokens);
  let found: PolicyAuditEvent[] = [];
  let forwarded: ChatRequest = { ...asked, model: model.id, max_tokens: maxTokens };
  if (policy && rules) {
    const around = rules.doc.dlp ? textsAround(forwarded) : [];
    const decision = await checkPolicy({
      store,
      key: policy.key,
      dlp: policy.dlp,
      rules,
      request: {
        model: model.id,
        maxTokens,
        messages: [...request.messages, ...around.map((content) => ({ role: "user", content }))],
        route: policy.routeMode ?? "public",
        inPool: route?.poolId != null,
        endpoint: policy.endpoint ?? useOf(request.kind),
        poolId: route?.poolId ?? policy.key.pool_id ?? null,
      },
    });
    if (!decision.allow) return { ok: false, error: decision.code, reason: decision.reason, found: decision.events };
    found = decision.events;
    forwarded = { ...forwarded, messages: decision.messages.slice(0, request.messages.length) };
    if (around.length > 0) forwarded = withTexts(forwarded, decision.messages.slice(request.messages.length).map((message) => message.content));
  }
  const hosts = (route?.hosts ?? (route?.eligibleHostIds ? await store.listHostsByIds(route.eligibleHostIds) : await store.listHostsOnline(now - OFFLINE_AFTER_MS))).filter((h) => hostOnline(h.last_heartbeat_at, now) && h.revoked_at == null);
  let capable = hosts.filter((h) => modelsMatch(safeJson(h.models_json) as string[], model.id));
  if (route?.eligibleHostIds) {
    const eligible = new Set(route.eligibleHostIds);
    capable = capable.filter((h) => eligible.has(h.id));
  }
  if (model.org_id) capable = await orgOverlayHosts(store, model.org_id, capable);
  if (route?.poolId == null && route?.billable !== false && !model.org_id) capable = capable.filter((h) => sharesWithStrangers(h, now));
  if (capable.length === 0) return { ok: false, error: "no_hosts" };
  capable = await seeing(store, capable, model.id, request.messages);
  if (capable.length === 0) return { ok: false, error: "no_sight" };
  const costOf = (tokens: number) => route?.estimateMicrousd ?? priceForModel(model, request.embedding ? Math.max(1, promptChars(forwarded.messages)) : estPromptTokens(forwarded), tokens);
  let estimate = costOf(maxTokens);
  const [credits, waiting, place] = await Promise.all([
    billable && !isInvoiceAccount(account) ? buyerBalance(store, account.id) : 0,
    billable ? store.queueDepth(model.id) : 0,
    placeOrWait(store, capable, now, model.id, billable ? "public" : "private", request.embedding ? null : conversationOf(account.id, request.messages)),
  ]);
  const refuse = (refusal: Exclude<ChatJobResult, { ok: true }>): PolicyChatJobResult => {
    if ("host" in place) place.landed();
    return refusal;
  };
  if (billable) {
    if (isInvoiceAccount(account)) {
      const cap = account.monthly_cap_microusd ?? 0;
      if (cap > 0) {
        const { start, end } = utcMonthBounds(now);
        const used = await store.monthInvoiceUsage(account.id, start, end);
        if (used + estimate > cap) return refuse({ ok: false, error: "invoice_cap" });
      }
    } else {
      const fits = credits < estimate && askedTokens == null && !request.embedding ? longestAffordable(costOf, credits, maxTokens) : null;
      if (fits !== null) {
        forwarded = { ...forwarded, max_tokens: fits };
        estimate = costOf(fits);
      } else if (credits < estimate) return refuse({ ok: false, error: "insufficient_credits", short: { needs: estimate, has: credits } });
    }
  }
  const jobId = randomId();
  if (billable) {
    const room = capable.reduce((total, host) => total + Math.max(1, Math.floor(host.max_concurrency ?? 1)), 0);
    if (isQueueOverloaded(waiting, room)) return refuse({ ok: false, error: "overloaded" });
  }
  if ("freeInMs" in place) return { ok: false, error: "overloaded", retryAfterSec: Math.min(OVERLOAD_RETRY_AFTER_SEC, Math.max(1, Math.ceil(place.freeInMs / 1000))) };
  const winner = place.host;
  let job;
  try {
    const sealed = isConnectReady(winner) ? trySeal(winner.seal_pubkey!, JSON.stringify(forwarded)) : null;
    const requestJson = JSON.stringify(sealed ? { sealed, coordinator_epk: createCoordinatorChannel(jobId) } : forwarded);
    const row: Job = {
      id: jobId,
      buyer_account_id: account.id,
      host_id: null,
      status: "queued",
      model: model.id,
      stream: request.stream ? 1 : 0,
      request_json: requestJson,
      result_json: null,
      error: null,
      prompt_tokens: null,
      completion_tokens: null,
      gross_microusd: null,
      lease_expires_at: null,
      created_at: now,
      updated_at: now,
      completed_at: null,
      pool_id: route?.poolId ?? null,
      billable: billable ? 1 : 0,
      assigned_host_id: winner.id,
      org_id: model.org_id ?? null,
      kind: request.kind ?? "chat",
      media_units: route?.mediaUnits ?? null,
      key_id: policy?.key.id ?? null,
      ask_price: billable ? askPrice(model) : null,
      erase_at: eraseAt(rules?.doc.retention_days, now),
    };
    const hold = billable ? holdFor(account.id, account, jobId, estimate, now) : null;
    job = hold ? await store.createHeldJob(row, hold.entry, hold.limit) : route?.poolId && route.poolMost !== undefined ? await store.createPoolJob(row, route.poolMost) : await store.createJob(row);
    if (!job) return !hold ? { ok: false, error: "pool_busy" } : isInvoiceAccount(account) ? { ok: false, error: "invoice_cap" } : { ok: false, error: "insufficient_credits", short: { needs: estimate, has: await buyerBalance(store, account.id) } };
  } catch (err) {
    await store.failJobIfOpen(jobId, "internal_error", now).catch(() => null);
    if (billable) await releaseReserve(store, account.id, jobId, now);
    throw err;
  } finally {
    if (!job) dropCoordinatorChannel(jobId);
    place.landed();
  }
  rememberJobPlaintext(job.id, { forwarded, eligibleHostIds: route?.eligibleHostIds ?? null, orgId: model.org_id ?? null, placedOn: winner.id });
  return { ok: true, jobId: job.id, stream: Boolean(request.stream), ...(found.length > 0 ? { found } : {}) };
}
