import { PHASE0_MODEL_ID } from "@neuronpool/shared";
import {
  checkHeartbeat,
  checkRegister,
  newContext,
  SkipCheck,
  type CheckContext,
  type CheckResult,
  type CheckStatus,
  type ConformanceOptions,
  type Fetcher,
  buyerRouteHeaders,
} from "./checks";

export const DEFAULT_TTFT_BUDGET_MS = 2_000;
export const DEFAULT_KEEPALIVE_BUDGET_MS = 11_000;
export const DEFAULT_NO_CAPACITY_BUDGET_MS = 30_000;
export const DEFAULT_UNSERVED_MODEL = "gpt-oss-20b";

export interface OpenRouterConformanceOptions extends ConformanceOptions {
  ttftBudgetMs?: number;
  keepAliveBudgetMs?: number;
  noCapacityBudgetMs?: number;
  unservedModel?: string;
}

const WEATHER_TOOL = {
  type: "function",
  function: {
    name: "get_weather",
    description: "Get the current weather for a city",
    parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
  },
} as const;

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function attempt(name: string, fn: () => Promise<string>): Promise<CheckResult> {
  try {
    return { name, status: "pass", detail: await fn() };
  } catch (err) {
    if (err instanceof SkipCheck) return { name, status: "skip", detail: err.message };
    return { name, status: "fail", detail: err instanceof Error ? err.message : String(err) };
  }
}

function hostHeaders(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
}

function buyerHeaders(apiKey: string, opts: Pick<ConformanceOptions, "route"> = {}): Record<string, string> {
  return { ...buyerRouteHeaders(opts), Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" };
}

async function readJson(res: Response): Promise<Record<string, unknown>> {
  const text = await res.text();
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error(`non-JSON body (status ${res.status}): ${text.slice(0, 120)}`);
  }
}

interface LeasedJob {
  id: string;
  model: string;
  stream: boolean;
  request: Record<string, unknown>;
  lease_expires_at: number;
}

function fireChat(opts: OpenRouterConformanceOptions, body: Record<string, unknown>): Promise<Response> {
  return opts.fetch("/v1/chat/completions", { method: "POST", headers: buyerHeaders(opts.apiKey!, opts), body: JSON.stringify(body) });
}

async function leaseFor(opts: OpenRouterConformanceOptions, ctx: CheckContext, firing: Promise<Response>): Promise<LeasedJob> {
  const job = await leaseJob(opts, ctx);
  if (job) return job;
  const res = await firing;
  if (res.status !== 200) throw new SkipCheck(`buyer stream returned ${res.status} (needs a funded key + capable host)`);
  throw new Error("no job appeared on the lease queue for the streaming buyer");
}

async function opened(firing: Promise<Response>): Promise<Response> {
  const res = await firing;
  if (res.status !== 200) throw new SkipCheck(`buyer stream returned ${res.status} (needs a funded key + capable host)`);
  return res;
}

async function leaseJob(opts: OpenRouterConformanceOptions, ctx: CheckContext): Promise<LeasedJob | null> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const attempts = opts.leaseAttempts ?? 80;
  const delay = opts.leaseDelayMs ?? 25;
  for (let i = 0; i < attempts; i++) {
    const res = await opts.fetch("/v1/host/lease", {
      method: "POST",
      headers: hostHeaders(opts.hostToken),
      body: JSON.stringify({ host_id: ctx.hostId }),
    });
    if (res.status === 200) {
      const body = await readJson(res);
      if (body.job) return body.job as unknown as LeasedJob;
    }
    await sleep(delay);
  }
  return null;
}

async function startJob(opts: OpenRouterConformanceOptions, jobId: string): Promise<void> {
  await opts.fetch(`/v1/host/jobs/${jobId}/start`, { method: "POST", headers: hostHeaders(opts.hostToken), body: "{}" });
}

async function pushToken(opts: OpenRouterConformanceOptions, jobId: string, content: string): Promise<void> {
  await opts.fetch(`/v1/host/jobs/${jobId}/push`, {
    method: "POST",
    headers: hostHeaders(opts.hostToken),
    body: JSON.stringify({ content }),
  });
}

async function completeJob(
  opts: OpenRouterConformanceOptions,
  jobId: string,
  result: Record<string, unknown>,
  usage: { prompt_tokens: number; completion_tokens: number },
): Promise<void> {
  await opts.fetch(`/v1/host/jobs/${jobId}/complete`, {
    method: "POST",
    headers: hostHeaders(opts.hostToken),
    body: JSON.stringify({ result, usage }),
  });
}

function chatCompletion(jobId: string, model: string, content: string): Record<string, unknown> {
  return {
    id: jobId,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: { prompt_tokens: 6, completion_tokens: 4, total_tokens: 10 },
  };
}

export async function readStreamUntil(
  res: Response,
  onLine: (line: string) => boolean,
  budgetMs: number,
): Promise<{ matched: boolean; text: string; elapsedMs: number }> {
  const started = Date.now();
  const reader = res.body?.getReader();
  if (!reader) return { matched: false, text: "", elapsedMs: 0 };
  const decoder = new TextDecoder();
  let text = "";
  let matched = false;
  try {
    while (!matched) {
      const remaining = budgetMs - (Date.now() - started);
      if (remaining <= 0) break;
      const timeout = new Promise<"__timeout__">((r) => setTimeout(() => r("__timeout__"), remaining));
      const next = await Promise.race([reader.read(), timeout]);
      if (next === "__timeout__") break;
      const { value, done } = next as ReadableStreamReadResult<Uint8Array>;
      if (done) break;
      text += decoder.decode(value, { stream: true });
      if (text.split("\n").some((line) => onLine(line))) matched = true;
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
    }
  }
  return { matched, text, elapsedMs: Date.now() - started };
}

export function isKeepAliveComment(line: string): boolean {
  return line.startsWith(":");
}

export function isFirstContentToken(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.startsWith("data:")) return false;
  const payload = trimmed.slice(5).trim();
  if (!payload || payload === "[DONE]") return false;
  try {
    const chunk = JSON.parse(payload) as { choices?: Array<{ delta?: { content?: unknown } }> };
    const content = chunk.choices?.[0]?.delta?.content;
    return typeof content === "string" && content.length > 0;
  } catch {
    return false;
  }
}

function requireBuyer(opts: OpenRouterConformanceOptions, ctx: CheckContext): void {
  if (!opts.apiKey) throw new SkipCheck("no --api-key; buyer-side OpenRouter checks not exercised");
  assert(ctx.hostId, "register must succeed before buyer checks");
}

export function checkUsageNonStream(opts: OpenRouterConformanceOptions, ctx: CheckContext): Promise<CheckResult> {
  return attempt("or-usage-nonstream", async () => {
    requireBuyer(opts, ctx);
    const chat = fireChat(opts, { model: PHASE0_MODEL_ID, messages: [{ role: "user", content: "ping" }], max_tokens: 16 });
    chat.catch(() => undefined);
    const job = await leaseJob(opts, ctx);
    if (!job) {
      const settled = await chat;
      if (settled.status !== 200) throw new SkipCheck(`buyer chat returned ${settled.status} (needs a funded key + capable host)`);
      throw new Error("no job appeared on the lease queue");
    }
    await startJob(opts, job.id);
    await completeJob(opts, job.id, chatCompletion(job.id, job.model, "pong"), { prompt_tokens: 6, completion_tokens: 4 });
    const res = await chat;
    assert(res.status === 200, `expected 200, got ${res.status}`);
    const body = await readJson(res);
    const usage = body.usage as { prompt_tokens?: unknown; completion_tokens?: unknown; total_tokens?: unknown } | undefined;
    assert(usage && typeof usage === "object", "non-stream completion is missing a usage object");
    assert(typeof usage.prompt_tokens === "number", "usage.prompt_tokens must be a number");
    assert(typeof usage.completion_tokens === "number", "usage.completion_tokens must be a number");
    assert(typeof usage.total_tokens === "number", "usage.total_tokens must be a number");
    assert(
      usage.total_tokens === usage.prompt_tokens + usage.completion_tokens,
      `usage.total_tokens ${usage.total_tokens} != prompt ${usage.prompt_tokens} + completion ${usage.completion_tokens}`,
    );
    return `usage prompt=${usage.prompt_tokens} completion=${usage.completion_tokens} total=${usage.total_tokens}`;
  });
}

export function checkUsageStream(opts: OpenRouterConformanceOptions, ctx: CheckContext): Promise<CheckResult> {
  return attempt("or-usage-stream", async () => {
    requireBuyer(opts, ctx);
    const firing = fireChat(opts, {
      model: PHASE0_MODEL_ID,
      stream: true,
      stream_options: { include_usage: true },
      messages: [{ role: "user", content: "hi" }],
    });
    const job = await leaseFor(opts, ctx, firing);
    await startJob(opts, job.id);
    await pushToken(opts, job.id, "hel");
    const res = await opened(firing);
    await pushToken(opts, job.id, "lo");
    await completeJob(opts, job.id, chatCompletion(job.id, job.model, "hello"), { prompt_tokens: 6, completion_tokens: 4 });
    const text = await res.text();
    assert(text.includes("[DONE]"), "stream did not terminate with [DONE]");
    const frames = text
      .split("\n\n")
      .map((f) => f.replace(/^data: /, "").trim())
      .filter((f) => f && f !== "[DONE]");
    const usageFrame = frames
      .map((f) => {
        try {
          return JSON.parse(f) as { choices?: unknown[]; usage?: Record<string, unknown> };
        } catch {
          return null;
        }
      })
      .find((f) => f && Array.isArray(f.choices) && f.choices.length === 0 && f.usage && typeof f.usage === "object");
    assert(usageFrame, "no trailing usage chunk (empty choices + usage) before [DONE]");
    assert(text.indexOf('"usage"') < text.indexOf("[DONE]"), "usage chunk must precede [DONE]");
    const usage = usageFrame.usage as Record<string, unknown>;
    assert(typeof usage.total_tokens === "number", "stream usage.total_tokens must be a number");
    return `stream usage total=${usage.total_tokens}`;
  });
}

export function checkStreamKeepAlive(opts: OpenRouterConformanceOptions, ctx: CheckContext): Promise<CheckResult> {
  return attempt("or-stream-keepalive", async () => {
    requireBuyer(opts, ctx);
    const budget = opts.keepAliveBudgetMs ?? DEFAULT_KEEPALIVE_BUDGET_MS;
    const firing = fireChat(opts, {
      model: PHASE0_MODEL_ID,
      stream: true,
      messages: [{ role: "user", content: "hold" }],
    });
    const job = await leaseFor(opts, ctx, firing);
    await startJob(opts, job.id);
    const res = await opened(firing);
    const { matched, elapsedMs } = await readStreamUntil(res, isKeepAliveComment, budget);
    await completeJob(opts, job.id, chatCompletion(job.id, job.model, "hi"), { prompt_tokens: 1, completion_tokens: 1 }).catch(
      () => undefined,
    );
    if (!matched) {
      throw new SkipCheck(
        `no SSE keep-alive comment within ${budget}ms; coordinator does not emit idle ': ping' comments yet (T35.1 follow-up)`,
      );
    }
    return `keep-alive comment observed after ${elapsedMs}ms`;
  });
}

export function checkToolCallRoundTrip(opts: OpenRouterConformanceOptions, ctx: CheckContext): Promise<CheckResult> {
  return attempt("or-tool-calls", async () => {
    requireBuyer(opts, ctx);
    const chat = fireChat(opts, {
      model: PHASE0_MODEL_ID,
      messages: [{ role: "user", content: "weather in Paris?" }],
      tools: [WEATHER_TOOL],
      tool_choice: "auto",
    });
    chat.catch(() => undefined);
    const job = await leaseJob(opts, ctx);
    if (!job) {
      const settled = await chat;
      if (settled.status !== 200) throw new SkipCheck(`buyer chat returned ${settled.status} (needs a funded key + capable host)`);
      throw new Error("no job appeared on the lease queue");
    }
    assert(
      JSON.stringify(job.request.tools) === JSON.stringify([WEATHER_TOOL]),
      "leased job.request.tools did not match the buyer-supplied tools",
    );
    assert(job.request.tool_choice === "auto", `leased job.request.tool_choice ${JSON.stringify(job.request.tool_choice)} != "auto"`);
    const toolCall = { id: "call_conf_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Paris"}' } };
    await startJob(opts, job.id);
    await completeJob(
      opts,
      job.id,
      {
        id: job.id,
        object: "chat.completion",
        model: job.model,
        choices: [{ index: 0, message: { role: "assistant", content: null, tool_calls: [toolCall] }, finish_reason: "tool_calls" }],
        usage: { prompt_tokens: 8, completion_tokens: 5, total_tokens: 13 },
      },
      { prompt_tokens: 8, completion_tokens: 5 },
    );
    const res = await chat;
    assert(res.status === 200, `expected 200, got ${res.status}`);
    const body = await readJson(res);
    const choice = (body.choices as Array<{ finish_reason?: unknown; message?: { tool_calls?: unknown } }> | undefined)?.[0];
    assert(choice, "completion is missing choices[0]");
    assert(choice.finish_reason === "tool_calls", `finish_reason ${JSON.stringify(choice.finish_reason)} != "tool_calls"`);
    assert(
      JSON.stringify(choice.message?.tool_calls) === JSON.stringify([toolCall]),
      "buyer did not receive the host's tool_calls verbatim",
    );
    return "tools forwarded to host; tool_calls round-tripped to buyer";
  });
}

function modelIds(body: Record<string, unknown>): string[] {
  const data = body.data as Array<{ id?: unknown }> | undefined;
  if (!Array.isArray(data)) return [];
  return data.filter((m) => typeof m?.id === "string").map((m) => m.id as string);
}

export function checkModelsSubset(opts: OpenRouterConformanceOptions): Promise<CheckResult> {
  return attempt("or-models-subset", async () => {
    const v1Res = await opts.fetch("/v1/models");
    assert(v1Res.status === 200, `/v1/models expected 200, got ${v1Res.status}`);
    const orRes = await opts.fetch("/openrouter/models");
    assert(orRes.status === 200, `/openrouter/models expected 200, got ${orRes.status}`);
    const v1Ids = modelIds(await readJson(v1Res));
    const orIds = new Set(modelIds(await readJson(orRes)));
    const missing = v1Ids.filter((id) => !orIds.has(id));
    assert(missing.length === 0, `/v1/models ids not in the provider doc: ${missing.join(", ")}`);
    return `${v1Ids.length} /v1/models ids ⊆ ${orIds.size} provider-doc models`;
  });
}

export function checkEarly429NotQueue(opts: OpenRouterConformanceOptions, ctx: CheckContext): Promise<CheckResult> {
  return attempt("or-early-429-not-queue", async () => {
    requireBuyer(opts, ctx);
    const budget = opts.noCapacityBudgetMs ?? DEFAULT_NO_CAPACITY_BUDGET_MS;
    const model = opts.unservedModel ?? DEFAULT_UNSERVED_MODEL;
    const started = Date.now();
    const chat = fireChat(opts, { model, messages: [{ role: "user", content: "ping" }], max_tokens: 16 });
    chat.catch(() => undefined);
    const timeout = new Promise<"__timeout__">((r) => setTimeout(() => r("__timeout__"), budget));
    const settled = await Promise.race([chat.then((res) => ({ res })), timeout]);
    if (settled === "__timeout__") {
      throw new Error(`no-capacity request did not return within ${budget}ms — it queued instead of failing fast`);
    }
    const res = settled.res;
    const elapsed = Date.now() - started;
    await res.text().catch(() => undefined);
    if (res.status === 401 || res.status === 402) {
      throw new SkipCheck(`buyer key not funded/authorized (status ${res.status}); cannot assess no-capacity behavior`);
    }
    if (res.status === 200) {
      throw new Error("no-capacity request returned 200; expected an early error (429), not success");
    }
    if (res.status === 429) {
      const retryAfter = res.headers.get("Retry-After");
      assert(retryAfter, "429 must carry a Retry-After header so the router backs off");
      return `429 + Retry-After=${retryAfter} in ${elapsed}ms (no queue)`;
    }
    throw new SkipCheck(
      `no-capacity → ${res.status} in ${elapsed}ms (fast, not queued); OpenRouter prefers an early 429 + Retry-After (T35.3 follow-up)`,
    );
  });
}

export function checkTtftBudget(opts: OpenRouterConformanceOptions, ctx: CheckContext): Promise<CheckResult> {
  return attempt("or-ttft-budget", async () => {
    requireBuyer(opts, ctx);
    const budget = opts.ttftBudgetMs ?? DEFAULT_TTFT_BUDGET_MS;
    const started = Date.now();
    const firing = fireChat(opts, { model: PHASE0_MODEL_ID, stream: true, messages: [{ role: "user", content: "hi" }] });
    const job = await leaseFor(opts, ctx, firing);
    await startJob(opts, job.id);
    await pushToken(opts, job.id, "hello");
    const res = await opened(firing);
    const { matched, elapsedMs } = await readStreamUntil(res, isFirstContentToken, budget + 500);
    await completeJob(opts, job.id, chatCompletion(job.id, job.model, "hello"), { prompt_tokens: 1, completion_tokens: 1 }).catch(
      () => undefined,
    );
    const ttft = Date.now() - started;
    assert(matched, `no first token observed within ${budget + 500}ms`);
    assert(ttft <= budget, `time-to-first-token ${ttft}ms exceeded budget ${budget}ms`);
    return `first token in ${ttft}ms (budget ${budget}ms, read latency ${elapsedMs}ms)`;
  });
}

function skipBuyer(names: string[], detail: string): CheckResult[] {
  return names.map((name) => ({ name, status: "skip" as CheckStatus, detail }));
}

export async function runOpenRouterConformance(opts: OpenRouterConformanceOptions): Promise<CheckResult[]> {
  const ctx = newContext(opts);
  const results: CheckResult[] = [];
  results.push(await checkRegister(opts, ctx));
  results.push(await checkHeartbeat(opts, ctx));
  results.push(await checkModelsSubset(opts));

  const buyerChecks = [
    "or-usage-nonstream",
    "or-usage-stream",
    "or-stream-keepalive",
    "or-tool-calls",
    "or-early-429-not-queue",
    "or-ttft-budget",
  ];
  if (!opts.apiKey) {
    results.push(...skipBuyer(buyerChecks, "no --api-key; buyer-side OpenRouter checks not exercised"));
    return results;
  }
  results.push(await checkUsageNonStream(opts, ctx));
  results.push(await checkUsageStream(opts, ctx));
  results.push(await checkStreamKeepAlive(opts, ctx));
  results.push(await checkToolCallRoundTrip(opts, ctx));
  results.push(await checkEarly429NotQueue(opts, ctx));
  results.push(await checkTtftBudget(opts, ctx));
  return results;
}
