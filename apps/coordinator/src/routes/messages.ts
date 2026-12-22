import { JOB_WAIT_MS } from "@neuronpool/shared";
import { getModel } from "../catalog";
import { waitWithFailover } from "../jobs/failover";
import { patiently } from "../jobs/patience";
import { askerByKey, jsonBody, following, type App, type AppDeps, type ChatJobError } from "../http";
import { applyPoolQuotaHeaders, type PoolQuotaResult } from "../pools/pool-quota";
import { estimatePromptTokens, questionRateLimit, setBuyerRateLimitHeaders } from "../rate-limit";
import { routeQuestion, type Refusal } from "../jobs/route-question";
import { creditsShort, JOB_REFUSALS, NO_COUNTRY, LOADING_RETRY_AFTER_SEC, noPoolComputer, stillLoading, noTrust, overloadedWait } from "./openai-refusal";
import type { NeuronpoolStore } from "../storage/store";
import { anthropicEvents, anthropicMessage, AnthropicProblem, anthropicToChat, wantsThoughts, type AnthropicRequest, type Finished } from "./anthropic";
import { retell } from "./chunks";
import type { ChatRequest } from "../types";

function anthropicError(type: string, message: string) {
  return { type: "error" as const, error: { type, message } };
}

const ANTHROPIC_TYPES: Record<ChatJobError, string> = {
  no_messages: "invalid_request_error",
  model_not_found: "not_found_error",
  no_sight: "invalid_request_error",
  insufficient_credits: "invalid_request_error",
  invoice_cap: "invalid_request_error",
  no_hosts: "api_error",
  pool_busy: "rate_limit_error",
  overloaded: "overloaded_error",
};

function messagesRefusal(refusal: Refusal, appUrl: string): Response {
  const say = (status: number, type: string, message: string, headers?: HeadersInit) => Response.json(anthropicError(type, message), { status, headers });
  switch (refusal.kind) {
    case "request":
      return say(refusal.status, "invalid_request_error", refusal.message);
    case "too_many":
      return say(429, "rate_limit_error", "rate_limit_exceeded", { "Retry-After": String(refusal.retryAfterSec) });
    case "trust":
      return say(503, "api_error", noTrust(refusal.minTrust));
    case "country":
      return say(503, "api_error", NO_COUNTRY);
    case "own_computers":
      return say(503, "api_error", refusal.paused ?? "no_self_hosts");
    case "loading":
      return say(503, "api_error", stillLoading(refusal.percent), { "Retry-After": String(LOADING_RETRY_AFTER_SEC) });
    case "pool_computers":
      return say(503, "api_error", noPoolComputer(refusal.paused));
    case "pool_limit": {
      const headers = new Headers({ "Retry-After": String(refusal.quota.retryAfterSec) });
      applyPoolQuotaHeaders(headers, refusal.quota);
      return say(429, "rate_limit_error", refusal.quota.code, headers);
    }
    case "policy":
      return say(403, "permission_error", refusal.error);
    case "job": {
      const { status, message } = JOB_REFUSALS[refusal.error];
      if (refusal.error !== "overloaded") return say(status, ANTHROPIC_TYPES[refusal.error], refusal.error === "insufficient_credits" ? creditsShort(refusal, appUrl) : message);
      const wait = overloadedWait(refusal);
      return say(status, ANTHROPIC_TYPES.overloaded, wait.message, { "Retry-After": String(wait.seconds) });
    }
  }
}

async function translateNonStream(upstream: Response, store: NeuronpoolStore, jobId: string, model: string, thoughts: boolean): Promise<Response> {
  if (!upstream.ok) {
    const raw = (await upstream.json().catch(() => ({}))) as { error?: { message?: string } };
    return Response.json(anthropicError(upstream.status === 400 ? "invalid_request_error" : upstream.status === 504 ? "timeout_error" : "api_error", raw.error?.message ?? "upstream_error"), { status: upstream.status });
  }
  const openai = (await upstream.json()) as { choices?: Array<{ message?: Finished; finish_reason?: unknown }>; usage?: { prompt_tokens?: number; completion_tokens?: number } };
  const choice = openai.choices?.[0];
  const told = openai.usage;
  const job = told?.prompt_tokens == null || told.completion_tokens == null ? await store.getJob(jobId) : null;
  const usage = { input_tokens: told?.prompt_tokens ?? job?.prompt_tokens ?? 0, output_tokens: told?.completion_tokens ?? job?.completion_tokens ?? 0 };
  return Response.json(anthropicMessage(jobId, model, choice?.message ?? {}, choice?.finish_reason, usage, thoughts));
}

const streamFailure = ({ message, type }: { message?: string; type?: string }) => anthropicError(type === "invalid_request_error" ? type : "api_error", message ?? "upstream_error");

function withMessagesHeaders(
  res: Response,
  poolId: string | null,
  poolQuota?: Pick<PoolQuotaResult, "warning"> | null,
): Response {
  if (!poolId && !poolQuota?.warning) return res;
  const headers = new Headers(res.headers);
  if (poolId) headers.set("X-NeuronPool-Pool", poolId);
  if (poolQuota) applyPoolQuotaHeaders(headers, poolQuota);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

export function registerMessagesRoutes(app: App, deps: AppDeps) {
  app.post("/v1/messages", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const xApiKey = c.req.header("x-api-key");
    const asker = await askerByKey(store, xApiKey ? `Bearer ${xApiKey}` : c.req.header("Authorization"));
    if (!asker) return c.json(anthropicError("authentication_error", "invalid_api_key"), 401);
    const { key: keyRow, account } = asker;

    const rl = await questionRateLimit(deps, c.env, keyRow);
    if (!rl.allowed) {
      c.header("Retry-After", String(rl.retryAfterSec));
      return c.json(anthropicError("rate_limit_error", "rate_limit_exceeded"), 429);
    }

    const body = (await jsonBody(c)) as AnthropicRequest;
    let chatRequest: ChatRequest;
    try {
      chatRequest = anthropicToChat(body);
    } catch (error) {
      if (error instanceof AnthropicProblem) return c.json(anthropicError("invalid_request_error", error.message), 400);
      throw error;
    }
    if (chatRequest.messages.length === 0) {
      return messagesRefusal({ kind: "job", error: "no_messages", tried: "own" }, c.env.APP_URL);
    }
    const model = await getModel(store, chatRequest.model ?? "", keyRow.org_id, keyRow.account_id);
    if (!model) return messagesRefusal({ kind: "job", error: "model_not_found", tried: "own" }, c.env.APP_URL);
    const routed = await routeQuestion({
      store,
      env: c.env,
      account,
      key: keyRow,
      request: chatRequest,
      model,
      route: c.req.header("X-NeuronPool-Route"),
      minTrust: c.req.header("X-NeuronPool-Min-Trust"),
      now,
      dlp: deps.dlp,
      outsideFetch: deps.outsideFetch,
      counter: deps.quotaCounter,
    });
    setBuyerRateLimitHeaders(c, routed.limits);
    if (!routed.ok) return messagesRefusal(routed.refusal, c.env.APP_URL);
    c.header("Inference-Id", routed.jobId);
    const reply = waitWithFailover({
      ...following(c),
      store,
      jobs: c.get("jobs"),
      locationHint: routed.locationHint,
      jobId: routed.jobId,
      stream: routed.stream,
      timeoutMs: JOB_WAIT_MS,
      ttftMs: deps.firstTokenDeadlineMs,
      includeUsage: true,
      now: () => deps.now?.() ?? Date.now(),
    }).then(async (upstream) => {
      const named = body.model ?? "";
      const thoughts = wantsThoughts(body);
      const ask = { jobId: routed.jobId, model: named, thoughts, inputTokens: estimatePromptTokens(chatRequest), failure: streamFailure };
      const translated = routed.stream && upstream.ok ? retell(upstream, (heard) => anthropicEvents(heard, ask)) : await translateNonStream(upstream, store, routed.jobId, named, thoughts);
      return withMessagesHeaders(translated, routed.poolId, routed.poolQuota);
    });
    return routed.stream ? reply : patiently(reply, deps.patience);
  });
}
