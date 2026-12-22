import { modelsOn } from "../models/engine-models";
import { privateModels } from "../training/private";
import type { Context } from "hono";
import { COORDINATOR_ID, hostOnline, JOB_WAIT_MS, OFFLINE_AFTER_MS, SERVICE_ID } from "@neuronpool/shared";
import { getModel, isOrgPrivateModel, kindOf, listEnabledModels, listingPricing, servedContext } from "../catalog";
import { waitWithFailover } from "../jobs/failover";
import { MAX_MESSAGES, messageCount } from "../hardening";
import { apiKeyFromHeader, askerFrom, jsonBody, following, safeJson, type App, type AppDeps, type Vars } from "../http";
import { hostPseudonym } from "../jobs/job-hub";
import { patiently } from "../jobs/patience";
import { applyPoolQuotaHeaders, type PoolQuotaResult } from "../pools/pool-quota";
import {
  applyBuyerRateLimitHeaders,
  deniedBuyerRateLimit,
  questionRateLimit,
  setBuyerRateLimitHeaders,
  type BuyerRateLimit,
} from "../rate-limit";
import { hostResidentModels } from "../jobs/routing";
import { routeQuestion } from "../jobs/route-question";
import { openaiRefusal } from "./openai-refusal";
import type { NeuronpoolStore } from "../storage/store";
import { isReseller, type ApiKey, type Bindings, type ChatRequest, type Host, type HostModel, type Job } from "../types";
import { VERIFIED_HEADER, verifiedHeaderValue } from "../jobs/verify";
import { proxyChatToPeer } from "../integrations/federation/proxy";
import { sharesWithStrangers } from "../hosts/sharing";

const jobsForVerifiedHeader = new Map<string, Job>();

async function reachableHosts(store: NeuronpoolStore, key: ApiKey | null, now: number): Promise<Host[]> {
  const hosts = await store.listHostsOnline(now - OFFLINE_AFTER_MS);
  if (!key) return hosts.filter((host) => sharesWithStrangers(host, now));
  const pools = key.pool_id ? [{ id: key.pool_id }] : await store.listPoolsForAccount(key.account_id);
  const near = new Set([...(await store.hostsOfPools(pools.map((pool) => pool.id))).values()].flat());
  const answering = (host: Host) => hostOnline(host.last_heartbeat_at, now) && host.paused_at == null && host.revoked_at == null;
  return hosts.filter((host) => sharesWithStrangers(host, now) || (answering(host) && (host.account_id === key.account_id || near.has(host.id))));
}

function onlineProviders(hosts: Pick<Host, "resident_models_json" | "models_json">[]): Map<string, number> {
  const providers = new Map<string, number>();
  for (const host of hosts) {
    for (const id of hostResidentModels(host)) {
      providers.set(id, (providers.get(id) ?? 0) + 1);
    }
  }
  return providers;
}

async function servingHost(store: NeuronpoolStore, jobId: string): Promise<Host | null> {
  const job = await store.getJob(jobId);
  if (job) jobsForVerifiedHeader.set(jobId, job);
  const id = job?.host_id ?? job?.assigned_host_id ?? null;
  return id ? store.getHost(id) : null;
}

async function withGatewayHeaders(
  res: Response,
  jobId: string,
  poolId: string | null,
  host: Host | null,
  quota?: BuyerRateLimit | null,
  poolQuota?: Pick<PoolQuotaResult, "warning"> | null,
): Promise<Response> {
  const headers = new Headers(res.headers);
  headers.set("Inference-Id", jobId);
  if (poolId) headers.set("X-NeuronPool-Pool", poolId);
  headers.set("X-NeuronPool-Coordinator", COORDINATOR_ID);
  if (host) {
    headers.set("X-NeuronPool-Host", await hostPseudonym(host.id));
    headers.set("X-NeuronPool-Trust", host.trust_level ?? "none");
  }
  const job = jobsForVerifiedHeader.get(jobId) ?? null;
  jobsForVerifiedHeader.delete(jobId);
  headers.set(VERIFIED_HEADER, verifiedHeaderValue(job));
  if (quota) applyBuyerRateLimitHeaders(headers, quota);
  if (poolQuota) applyPoolQuotaHeaders(headers, poolQuota);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

async function openModelsFor(store: NeuronpoolStore, key: ApiKey, reachable: readonly Host[], catalog: ReadonlySet<string>): Promise<HostModel[]> {
  const hosts = new Set((await store.listHosts(key.account_id)).filter((host) => host.revoked_at == null).map((host) => host.id));
  const pools = key.pool_id ? [{ id: key.pool_id }] : await store.listPoolsForAccount(key.account_id);
  for (const ids of (await store.hostsOfPools(pools.map((pool) => pool.id))).values()) for (const id of ids) hosts.add(id);
  const rows = await modelsOn(store, reachable.filter((host) => hosts.has(host.id)), catalog);
  const ready = [...new Map(rows.filter((row) => row.state === "ready").map((row) => [row.model_id, row])).values()];
  const hidden = await privateModels(store, ready.map((row) => row.model_id), key.account_id);
  return ready.filter((row) => !hidden.has(row.model_id));
}

type Asking = Context<{ Bindings: Bindings; Variables: Vars }>;
const inSeconds = (ms: number): number => Math.floor(ms / 1000);

export function registerGatewayRoutes(app: App, deps: AppDeps) {
  const listed = async (c: Asking) => {
    const store = c.get("store");
    const auth = c.req.header("Authorization") ?? (c.req.header("x-api-key") ? `Bearer ${c.req.header("x-api-key")}` : undefined);
    const keyRow = await apiKeyFromHeader(store, auth);
    if (auth && !keyRow) return null;
    const [reachable, catalog] = await Promise.all([reachableHosts(store, keyRow, deps.now?.() ?? Date.now()), listEnabledModels(store, keyRow?.org_id)]);
    const providers = onlineProviders(reachable);
    const open = keyRow ? await openModelsFor(store, keyRow, reachable, new Set(catalog.map((model) => model.id))) : [];
    const shared = catalog
      .filter((m) => isOrgPrivateModel(m) || providers.has(m.id))
      .map((m) => ({
        id: m.id,
        object: "model",
        created: inSeconds(m.created_at),
        owned_by: SERVICE_ID,
        kind: kindOf(m),
        modalities: JSON.parse(m.modalities_json) as string[],
        context_length: servedContext(m),
        pricing: listingPricing(m),
        providers_online: providers.get(m.id) ?? 0,
        ...(isOrgPrivateModel(m) ? { visibility: "private" as const } : {}),
      }));
    const yours = open
      .filter((m) => providers.has(m.model_id))
      .map((m) => ({ id: m.model_id, object: "model", created: inSeconds(m.created_at), owned_by: m.model_id.includes("/") ? m.model_id.split("/")[0] : SERVICE_ID, kind: m.kind, providers_online: providers.get(m.model_id) ?? 0, visibility: "private" as const }));
    return [...yours, ...shared];
  };
  const badKey = { error: { message: "invalid_api_key", type: "invalid_request_error" } };

  app.get("/v1/models", async (c) => {
    const data = await listed(c);
    return data ? c.json({ object: "list", data }) : c.json(badKey, 401);
  });

  app.get("/v1/models/:id{.+}", async (c) => {
    const data = await listed(c);
    if (!data) return c.json(badKey, 401);
    const found = data.find((model) => model.id === c.req.param("id"));
    return found ? c.json(found) : c.json({ error: { message: "model_not_found", type: "invalid_request_error", param: "model" } }, 404);
  });

  app.post("/v1/chat/completions", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const asker = await askerFrom(c, now);
    if (!asker.ok) return c.json({ error: { message: asker.error, type: "invalid_request_error" } }, asker.status);
    const { key: keyRow, account } = asker;
    const rl = await questionRateLimit(deps, c.env, keyRow);
    if (!rl.allowed) {
      const denied = deniedBuyerRateLimit({ rpm: keyRow.rpm, tpm: keyRow.tpm, now, retryAfterSec: rl.retryAfterSec });
      setBuyerRateLimitHeaders(c, denied);
      c.header("Retry-After", String(rl.retryAfterSec));
      return c.json({ error: { message: "rate_limit_exceeded", type: "rate_limit_exceeded" } }, 429);
    }
    const { kind: _kind, embedding: _embedding, input: _input, prompt: _prompt, audio_id: _audioId, audio_b64: _audio, ...body } = (await jsonBody(c)) as ChatRequest;
    if (messageCount(body) > MAX_MESSAGES) {
      return c.json({ error: { message: "too_many_messages", type: "invalid_request_error" } }, 413);
    }
    const includeUsage = Boolean(body.stream_options?.include_usage);
    if (!Array.isArray(body.messages) || body.messages.length === 0) return openaiRefusal({ kind: "job", error: "no_messages", tried: "own" }, c.env.APP_URL);
    const model = await getModel(store, body.model ?? "", keyRow.org_id, keyRow.account_id);
    if (!model) return openaiRefusal({ kind: "job", error: "model_not_found", tried: "own" }, c.env.APP_URL);
    const routed = await routeQuestion({
      store,
      env: c.env,
      account,
      key: keyRow,
      request: body,
      model,
      route: c.req.header("X-NeuronPool-Route"),
      minTrust: c.req.header("X-NeuronPool-Min-Trust"),
      now,
      dlp: deps.dlp,
      outsideFetch: deps.outsideFetch,
      counter: deps.quotaCounter,
    });
    setBuyerRateLimitHeaders(c, routed.limits);
    if (!routed.ok) {
      const { refusal, org } = routed;
      const partnerMayAnswer = refusal.kind === "job" && refusal.error === "no_hosts" && refusal.tried !== "own" && !org;
      const proxied = partnerMayAnswer ? await proxyChatToPeer({ ...following(c), store, env: c.env, account, request: body, modelId: model.id, now, fetchImpl: deps.federationFetch }) : null;
      return proxied ?? openaiRefusal(refusal, c.env.APP_URL, isReseller(keyRow));
    }
    const reply = waitWithFailover({
      ...following(c),
      store,
      jobs: c.get("jobs"),
      locationHint: routed.locationHint,
      jobId: routed.jobId,
      stream: routed.stream,
      timeoutMs: JOB_WAIT_MS,
      ttftMs: deps.firstTokenDeadlineMs,
      includeUsage,
      model: typeof body.model === "string" ? body.model : undefined,
      now: () => deps.now?.() ?? Date.now(),
    }).then(async (res) => withGatewayHeaders(res, routed.jobId, routed.poolId, await servingHost(store, routed.jobId), routed.limits, routed.poolQuota));
    if (routed.stream) return reply;
    c.header("Inference-Id", routed.jobId);
    return patiently(reply, deps.patience);
  });
}
