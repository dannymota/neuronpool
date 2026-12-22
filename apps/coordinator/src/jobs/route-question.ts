import { computerName } from "../hosts/name";
import { pausedComputers, resumeCopy } from "../hosts/pause";
import { farAddress, modelsMatch, trustMeets } from "@neuronpool/shared";
import { recordAudit } from "../accounts/audit";
import { creditsOnSale } from "../billing/stripe";
import { DEFAULT_MAX_OUTPUT_TOKENS, effectiveMaxTokens } from "../billing/metering";
import { companyRules, createRegexDlpHook, rulesForKey, type CompanyRules, type DlpHook, type PolicyAuditEvent } from "../accounts/policy";
import { hasModality, type CatalogModel } from "../catalog";
import { isPolicyDeniedResult, prepareChatJob, type ChatJobError, type PolicyChatJobResult, type PreparedRoute, type ShortOfCredits } from "../http";
import { log } from "../log";
import { outsideFetch } from "../outside";
import { hourBucket } from "./demand";
import { enforcePoolQuota, poolBusy, releasePoolQuota, type PoolQuotaDenied, type PoolQuotaOk } from "../pools/pool-quota";
import { consumeBuyerQuota, estimatePromptTokens, isUnlimitedLimit, quotaCounterFor, quotaWindowId, quotaWindowResetUnix, sharedQuotaCounter, type BuyerRateLimit, type QuotaCounter } from "../rate-limit";
import type { NeuronpoolStore } from "../storage/store";
import type { Account, ApiKey, Bindings, ChatRequest, Host, Org, PoolRoutingMode, TrustLevel } from "../types";
import {
  allowsPublicSpend,
  eligibleHosts,
  filterHostsByOrgResidency,
  hostResidentModels,
  jobBridgeLocationHint,
  modeForModel,
  publicMinTrustFilter,
  resolveMinTrust,
  resolveOrgRoute,
  pausedInPool,
  percentReady,
  resolvePoolBinding,
  spillsToNetwork,
} from "./routing";

export type Refusal =
  | { kind: "request"; message: string; status: 400 | 503; param?: string }
  | { kind: "too_many"; retryAfterSec: number }
  | { kind: "trust"; minTrust: TrustLevel }
  | { kind: "country" }
  | { kind: "own_computers"; paused: string | null }
  | { kind: "loading"; percent: number }
  | { kind: "pool_computers"; paused: boolean }
  | { kind: "pool_limit"; quota: PoolQuotaDenied }
  | { kind: "policy"; error: string; reason: string }
  | { kind: "job"; error: ChatJobError; tried: "own" | "network" | "pool_then_network"; retryAfterSec?: number; short?: ShortOfCredits & { onSale: boolean } };

export type RoutedQuestion = {
  ok: true;
  jobId: string;
  stream: boolean;
  poolId: string | null;
  poolQuota: Pick<PoolQuotaOk, "warning"> | null;
  locationHint: DurableObjectLocationHint | undefined;
  limits: BuyerRateLimit;
};

export type Routed = RoutedQuestion | { ok: false; refusal: Refusal; org: Org | null; limits: BuyerRateLimit };

export type Question = {
  store: NeuronpoolStore;
  env: Pick<Bindings, "STRIPE_SECRET_KEY" | "STRIPE_WEBHOOK_SECRET" | "STRIPE_MODE" | "AIR_GAPPED" | "POOL_LIMITS" | "ALLOW_PRIVATE_ADDRESSES" | "OUTSIDE" | "ACCOUNT_LOCK">;
  account: Account;
  key: ApiKey;
  request: ChatRequest;
  model: CatalogModel;
  route?: string;
  minTrust?: string;
  now: number;
  dlp?: DlpHook;
  outsideFetch?: typeof fetch;
  endpoint?: "chat" | "embeddings";
  estimateMicrousd?: number;
  mediaUnits?: number;
  counter?: QuotaCounter;
};

const NO_LIMIT = -1;
const STOPPED_EVERY_MS = 60_000;
const STOPPED_KEPT = 1_000;
const lastStopped = new WeakMap<NeuronpoolStore, Map<string, number>>();

function stoppedLately(store: NeuronpoolStore, what: string, now: number): boolean {
  const seen = lastStopped.get(store) ?? new Map<string, number>();
  lastStopped.set(store, seen);
  const last = seen.get(what);
  if (last !== undefined && now - last < STOPPED_EVERY_MS) return true;
  if (seen.size >= STOPPED_KEPT) seen.clear();
  seen.set(what, now);
  return false;
}

async function writeDown(question: Question, prepared: PolicyChatJobResult): Promise<void> {
  const events: PolicyAuditEvent[] = ("found" in prepared && prepared.found) || [];
  const company = events.find((event) => event.org_id)?.org_id;
  if (!company) return;
  const { store, account, key, now } = question;
  const stopped = events.find((event) => event.type === "policy.denied");
  const hits = events.filter((event) => event.type === "dlp.hit");
  const found = [...new Set(hits.map((event) => event.rule_id))].join(", ");
  if (stopped && stoppedLately(store, `${key.id} ${stopped.reason} ${found}`, now)) return;
  await recordAudit(store, {
    org_id: company,
    actor_id: account.id,
    action: stopped ? "policy.denied" : "dlp.hit",
    target_type: "api_key",
    target_id: key.id,
    meta: {
      ...(stopped ? { reason: stopped.reason } : { action: hits.some((event) => event.reason === "redact") ? "redact" : "log" }),
      ...(found ? { found } : {}),
      ...(prepared.ok ? { job_id: prepared.jobId } : {}),
    },
    ts: now,
  }).catch((error: unknown) => log("error", "audit.question_unwritten", { org_id: company, error: String(error) }));
}

function trusted(hosts: Host[], rules: CompanyRules): Host[] {
  const least = rules.doc.min_trust;
  return least === "hardware" || least === "edr" ? hosts.filter((host) => trustMeets(host.trust_level ?? "none", least)) : hosts;
}

const OLD_TOOL_FIELDS = ["functions", "function_call"] as const;

export function toolTrouble(request: { tools?: unknown; tool_choice?: unknown }): { param: string; message: string } | null {
  const { tools, tool_choice: choice } = request;
  const old = OLD_TOOL_FIELDS.find((name) => (request as Record<string, unknown>)[name] != null);
  if (old) return { param: old, message: `${old} is from an older API. Send ${old === "functions" ? "tools" : "tool_choice"} instead.` };
  if (tools != null && !Array.isArray(tools)) return { param: "tools", message: "tools must be a list." };
  const names = (tools ?? []).map((tool: { function?: { name?: unknown } } | null) => tool?.function?.name);
  if (names.some((name: unknown) => typeof name !== "string" || name === "")) return { param: "tools", message: "Every tool needs a function with a name." };
  if (choice == null || choice === "none" || choice === "auto") return null;
  if (choice === "required") return names.length > 0 ? null : { param: "tool_choice", message: "tool_choice is required, but the request has no tools." };
  const wanted = typeof choice === "object" ? (choice as { function?: { name?: unknown } }).function?.name : undefined;
  if (typeof wanted !== "string") return { param: "tool_choice", message: "tool_choice must be none, auto, required or one of the tools." };
  return names.includes(wanted) ? null : { param: "tool_choice", message: `tool_choice names ${wanted.slice(0, 80)}, which is not one of the tools.` };
}

export function unmetWish(request: { messages?: unknown; n?: unknown; logprobs?: unknown; logit_bias?: unknown }): { param: string; message: string } | null {
  if (request.n != null && request.n !== 1) return { param: "n", message: "One answer comes back per request. Leave n out, and send the request again for another." };
  if (request.logprobs != null && request.logprobs !== false) return { param: "logprobs", message: "Answers carry no logprobs. Leave logprobs out." };
  if (request.logit_bias != null && Object.keys(request.logit_bias).length > 0) return { param: "logit_bias", message: "logit_bias does not work here. Leave it out." };
  if (farAddress(request.messages)) return { param: "messages", message: "Send pictures and sound as data: addresses. Computers here open no web links." };
  return null;
}

export async function routeQuestion(question: Question): Promise<Routed> {
  const { store, account, key, model, now } = question;
  const { max_tokens, max_completion_tokens, ...plain } = question.request;
  const length = max_tokens ?? max_completion_tokens ?? NO_LIMIT;
  const request: ChatRequest = length === NO_LIMIT ? plain : { ...plain, max_tokens: length };
  const asker = await rulesForKey(store, key);
  let org = asker.org;
  const writes = question.endpoint !== "embeddings" && (plain.kind ?? "chat") === "chat";
  const tokens = estimatePromptTokens(plain) + (writes ? Math.min(DEFAULT_MAX_OUTPUT_TOKENS, effectiveMaxTokens(length === NO_LIMIT ? undefined : length)) : 0);
  const most = isUnlimitedLimit(key.tpm) ? Infinity : key.tpm!;
  const limits = await consumeBuyerQuota({
    counter: question.counter ?? quotaCounterFor(key, question.env.ACCOUNT_LOCK),
    keyId: key.id,
    rpm: key.rpm,
    tpm: key.tpm,
    tokens,
    now,
  });
  const refuse = (refusal: Refusal): Routed => ({ ok: false, refusal, org, limits });
  if (tokens > most) return refuse({ kind: "request", status: 400, param: "max_tokens", message: `This request can use ${tokens} tokens, and this key allows ${most} a minute. Shorten it, lower max_tokens, or raise the key's limit.` });
  if (!limits.allowed) return refuse({ kind: "too_many", retryAfterSec: limits.retryAfterSec });
  const unreadable: Refusal = { kind: "policy", error: "policy_denied", reason: "rules_unreadable" };
  if (asker.unreadable) return refuse(unreadable);
  if (writes && !hasModality(model, "text")) return refuse({ kind: "request", status: 400, param: "model", message: `${model.id} does not write text, so it cannot answer here.` });

  if (length !== NO_LIMIT && !(Number.isInteger(length) && length >= 1)) return refuse({ kind: "request", status: 400, param: "max_tokens", message: "max_tokens must be a whole number of 1 or more." });
  if (!request.messages.every((message) => message !== null && typeof message === "object")) return refuse({ kind: "request", status: 400, param: "messages", message: "Every message needs a role and content." });

  const trouble = (writes && unmetWish(request)) || toolTrouble(request);
  if (trouble) return refuse({ kind: "request", status: 400, ...trouble });

  const asked = resolveOrgRoute(question.route, key, org);
  if (!asked.ok) return refuse({ kind: "request", message: asked.error, status: asked.status });
  const mode = await modeForModel(store, asked.mode, account, key, model, now, { route: question.route, minTrust: question.minTrust }, org);

  const tooMany = async (rules: CompanyRules): Promise<Refusal | null> => {
    const limit = rules.doc.max_rpm;
    if (limit == null) return null;
    const used = await (question.counter ?? sharedQuotaCounter(question.env.ACCOUNT_LOCK)).add(`${key.id}:company`, 1, quotaWindowId(now));
    return used > limit ? { kind: "too_many", retryAfterSec: Math.max(1, quotaWindowResetUnix(now) - Math.floor(now / 1000)) } : null;
  };

  const prepare = async (rules: CompanyRules, routeMode: PoolRoutingMode, route: Omit<PreparedRoute, "eligibleHostIds"> & { hosts: Host[] }): Promise<PolicyChatJobResult> => {
    const prepared = await prepareChatJob(
      store,
      account,
      request,
      now,
      { ...route, model, eligibleHostIds: route.hosts.map((host) => host.id), ...(question.mediaUnits === undefined ? {} : { mediaUnits: question.mediaUnits }) },
      { key, routeMode, dlp: question.dlp ?? createRegexDlpHook({ fetch: outsideFetch(question.env, question.outsideFetch) }), endpoint: question.endpoint, rules },
    );
    await writeDown(question, prepared);
    return prepared;
  };

  const placed = (prepared: { jobId: string; stream: boolean }, poolId: string | null, poolQuota: PoolQuotaOk | null): Routed => ({
    ok: true,
    jobId: prepared.jobId,
    stream: prepared.stream,
    poolId,
    poolQuota,
    locationHint: jobBridgeLocationHint(org?.region),
    limits,
  });

  const refused = (prepared: Exclude<PolicyChatJobResult, { ok: true }>, tried: "own" | "network" | "pool_then_network" = "own"): Refusal =>
    isPolicyDeniedResult(prepared) ? { kind: "policy", error: prepared.error, reason: prepared.reason } : { kind: "job", error: prepared.error, tried, ...(prepared.retryAfterSec ? { retryAfterSec: prepared.retryAfterSec } : {}), ...(prepared.short ? { short: { ...prepared.short, onSale: creditsOnSale(question.env) } } : {}) };

  const onNetwork = async (rules: CompanyRules, turnedAway: Refusal | null, tried: "network" | "pool_then_network"): Promise<Routed> => {
    const minTrust = resolveMinTrust(question.minTrust, key, rules.doc.min_trust);
    const { meeting, deny, barred } = await publicMinTrustFilter(store, account, model.id, now, minTrust, rules.org);
    if (barred) return refuse(turnedAway ?? { kind: "country" });
    if (deny) return refuse(turnedAway ?? { kind: "trust", minTrust });
    const prepared = await prepare(rules, mode, { poolId: null, billable: true, hosts: meeting, ...(question.estimateMicrousd != null ? { estimateMicrousd: question.estimateMicrousd } : {}) });
    if (prepared.ok) return placed(prepared, null, null);
    if (prepared.error === "no_hosts" || prepared.error === "overloaded") await store.noteTurnedAway(model.id, hourBucket(now), account.id);
    return refuse(turnedAway && !isPolicyDeniedResult(prepared) ? turnedAway : refused(prepared, tried));
  };

  if (mode === "public") {
    const limit = await tooMany(asker);
    return limit ? refuse(limit) : onNetwork(asker, null, "network");
  }

  if (mode === "self") {
    const own = await eligibleHosts(store, "self", account, model.id, now);
    const near = filterHostsByOrgResidency(own, org);
    const hosts = trusted(near, asker);
    if (hosts.length === 0 && near.length > 0) return refuse({ kind: "trust", minTrust: asker.doc.min_trust! });
    if (hosts.length === 0 && own.length > 0) return refuse({ kind: "country" });
    if (hosts.length === 0) {
      const mine = await store.listHosts(account.id);
      const percent = await percentReady(store, mine.map((host) => host.id), model.id, now);
      if (percent !== null) return refuse({ kind: "loading", percent });
      const paused = pausedComputers(mine, now).find((host) => modelsMatch(hostResidentModels(host), model.id));
      return refuse({ kind: "own_computers", paused: paused ? `${computerName(paused)} is paused. ${resumeCopy(paused, now)}` : null });
    }
    const limit = await tooMany(asker);
    if (limit) return refuse(limit);
    const prepared = await prepare(asker, mode, { poolId: null, billable: false, hosts });
    return prepared.ok ? placed(prepared, null, null) : refuse(refused(prepared));
  }

  const { pool, hosts: inPool, barred } = await resolvePoolBinding(store, account, key, model.id, now, org);
  const rules = org || !pool?.org_id ? asker : await companyRules(store, pool.org_id);
  if (rules.unreadable) return refuse(unreadable);
  const hosts = trusted(inPool, rules);
  const limit = await tooMany(rules);
  if (limit) return refuse(limit);
  const allowed = rules.doc.routes?.allow ?? [];
  const mayLeave =
    (allowed.length === 0 || allowed.includes(mode)) && allowsPublicSpend(pool, rules.org) && (await store.getPoolMembership(pool!.id, account.id))?.spends_credits === 1;
  const spills = mayLeave && spillsToNetwork(asked.mode, model, pool, rules.org);
  let turnedAway: Refusal | null = null;

  if (hosts.length > 0 && pool) {
    const tokens = estimatePromptTokens(request);
    const quota = await enforcePoolQuota({ store, env: question.env, pool, accountId: account.id, tokens, now, computers: hosts });
    if (quota.ok) {
      const prepared = await prepare(rules, mode, { poolId: pool.id, billable: false, hosts, poolMost: quota.limits.maxConcurrency });
      if (prepared.ok) return placed(prepared, pool.id, quota);
      await releasePoolQuota({ store, pool, accountId: account.id, tokens, now });
      turnedAway = prepared.error === "pool_busy" ? { kind: "pool_limit", quota: poolBusy(quota, now) } : refused(prepared);
      if (prepared.error !== "overloaded" && prepared.error !== "pool_busy") return refuse(turnedAway);
    } else turnedAway = { kind: "pool_limit", quota };
    if (!spills) return refuse(turnedAway);
  }

  if (!turnedAway && (mode === "pool" || !mayLeave)) {
    if (barred) return refuse({ kind: "country" });
    if (inPool.length > 0) return refuse({ kind: "trust", minTrust: rules.doc.min_trust! });
    const percent = pool && (await percentReady(store, await store.listPoolHosts(pool.id), model.id, now));
    if (percent !== null) return refuse({ kind: "loading", percent });
    return refuse({ kind: "pool_computers", paused: await pausedInPool(store, pool, model.id, now) });
  }
  org = rules.org;
  return onNetwork(rules, turnedAway, "pool_then_network");
}
