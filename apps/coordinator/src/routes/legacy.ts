import { JOB_WAIT_MS, unpackEmbeddings } from "@neuronpool/shared";
import { getModel, hasModality, type CatalogModel } from "../catalog";
import { waitWithFailover } from "../jobs/failover";
import { askerByKey, jsonBody, following, type App, type AppDeps } from "../http";
import { applyPoolQuotaHeaders, type PoolQuotaResult } from "../pools/pool-quota";
import { questionRateLimit, setBuyerRateLimitHeaders } from "../rate-limit";
import { routeQuestion, type RoutedQuestion } from "../jobs/route-question";
import { openaiRefusal } from "./openai-refusal";
import { retell, type Listening } from "./chunks";
import type { NeuronpoolStore } from "../storage/store";
import { isReseller, type Account, type ApiKey, type Bindings, type ChatMessage, type ChatRequest } from "../types";

const PASSED_ON = ["top_p", "stop", "seed", "presence_penalty", "frequency_penalty", "n"] as const;

export type CompletionsRequest = {
  model?: string;
  prompt?: unknown;
  max_tokens?: number;
  temperature?: number;
  stream?: boolean;
  stream_options?: ChatRequest["stream_options"];
  logprobs?: unknown;
  logit_bias?: unknown;
} & Partial<Pick<ChatRequest, (typeof PASSED_ON)[number]>>;

type ChatCompletionBody = {
  id?: string;
  created?: number;
  model?: string;
  choices?: Array<{ message?: { content?: string | null }; finish_reason?: string | null }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
  error?: { message?: string };
};

export function promptToMessages(prompt: unknown): ChatMessage[] | null {
  if (typeof prompt === "string") {
    return prompt.length > 0 ? [{ role: "user", content: prompt }] : null;
  }
  if (Array.isArray(prompt) && prompt.length > 0 && prompt.every((p) => typeof p === "string")) {
    const joined = (prompt as string[]).join("");
    return joined.length > 0 ? [{ role: "user", content: joined }] : null;
  }
  return null;
}

export function completionsToChat(body: CompletionsRequest): ChatRequest | null {
  const messages = promptToMessages(body.prompt);
  if (!messages) return null;
  return {
    model: body.model,
    messages,
    stream: Boolean(body.stream),
    max_tokens: body.max_tokens,
    temperature: body.temperature,
    ...(body.logprobs != null ? { logprobs: body.logprobs } : {}),
    ...(body.logit_bias != null ? { logit_bias: body.logit_bias } : {}),
    ...Object.fromEntries(PASSED_ON.flatMap((name) => (body[name] == null ? [] : [[name, body[name]]]))),
  };
}

export function chatToLegacyCompletion(openai: ChatCompletionBody, fallbackModel: string): Record<string, unknown> {
  const choice = openai.choices?.[0];
  const promptTokens = openai.usage?.prompt_tokens ?? 0;
  const completionTokens = openai.usage?.completion_tokens ?? 0;
  return {
    id: openai.id ?? "",
    object: "text_completion",
    created: openai.created ?? Math.floor(Date.now() / 1000),
    model: openai.model ?? fallbackModel,
    choices: [
      {
        text: choice?.message?.content ?? "",
        index: 0,
        logprobs: null,
        finish_reason: choice?.finish_reason ?? "stop",
      },
    ],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: openai.usage?.total_tokens ?? promptTokens + completionTokens,
    },
  };
}

async function translateNonStream(upstream: Response, model: string): Promise<Response> {
  const openai = (await upstream.json().catch(() => ({}))) as ChatCompletionBody;
  if (!upstream.ok) {
    return Response.json(openai.error ? { error: openai.error } : { error: { message: "upstream_error", type: "server_error" } }, {
      status: upstream.status,
    });
  }
  return Response.json(chatToLegacyCompletion(openai, model));
}

async function* completionEvents(heard: Listening, jobId: string, model: string): AsyncGenerator<string, void, undefined> {
  const shape = { id: jobId, object: "text_completion", created: Math.floor(Date.now() / 1000), model };
  for await (const next of heard) {
    if (next.kind === "waiting") yield ": ping\n\n";
    if (next.kind !== "chunk") continue;
    const { error, choices, usage } = next.chunk;
    if (error) {
      yield `data: ${JSON.stringify({ error })}\n\n`;
      continue;
    }
    const choice = choices?.[0];
    const said = choice ? [{ text: choice.delta?.content ?? "", index: 0, logprobs: null, finish_reason: choice.finish_reason ?? null }] : [];
    if (choice || usage) yield `data: ${JSON.stringify({ ...shape, choices: said, ...(usage ? { usage } : {}) })}\n\n`;
  }
  yield "data: [DONE]\n\n";
}

export type EmbeddingsRequest = {
  model?: string;
  input?: unknown;
  dimensions?: unknown;
  encoding_format?: unknown;
};

export const EMBEDDING_DIMENSIONS_MAX = 16_384;

export type EmbeddingShape = { dimensions: number | null; base64: boolean };

export function embeddingShape(body: EmbeddingsRequest): EmbeddingShape | { error: string } {
  const { dimensions, encoding_format: format } = body;
  if (dimensions !== undefined && dimensions !== null && (!Number.isInteger(dimensions) || (dimensions as number) < 1 || (dimensions as number) > EMBEDDING_DIMENSIONS_MAX)) {
    return { error: "invalid_dimensions" };
  }
  if (format !== undefined && format !== null && format !== "float" && format !== "base64") return { error: "invalid_encoding_format" };
  return { dimensions: (dimensions as number | null | undefined) ?? null, base64: format === "base64" };
}

function shortened(vector: number[], dimensions: number): number[] {
  const cut = vector.slice(0, dimensions);
  const length = Math.sqrt(cut.reduce((sum, value) => sum + value * value, 0));
  return length > 0 ? cut.map((value) => value / length) : cut;
}

function floatsAsBase64(vector: number[]): string {
  const bytes = new Uint8Array(new Float32Array(vector).buffer);
  let text = "";
  for (let at = 0; at < bytes.length; at += 0x8000) text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(text);
}

export function shapeEmbeddings(answer: Record<string, unknown>, shape: EmbeddingShape): { ok: true; answer: Record<string, unknown> } | { ok: false; makes: number } {
  const rows = answer.data as EmbeddingRow[];
  const makes = Math.min(...rows.map((row) => row.embedding.length));
  if (shape.dimensions !== null && rows.length > 0 && shape.dimensions > makes) return { ok: false, makes };
  const data = rows.map((row) => {
    const vector = shape.dimensions !== null && shape.dimensions < row.embedding.length ? shortened(row.embedding, shape.dimensions) : row.embedding;
    return { ...row, embedding: shape.base64 ? floatsAsBase64(vector) : vector };
  });
  return { ok: true, answer: { ...answer, data } };
}

export function embeddingInputs(input: unknown): string[] | null {
  if (typeof input === "string" && input.trim() !== "") return [input];
  if (Array.isArray(input) && input.length > 0 && input.every((item) => typeof item === "string")) {
    return input as string[];
  }
  return null;
}

export function embeddingTrouble(input: unknown): { param: string; message: string } | null {
  if (!Array.isArray(input)) return null;
  if (input.some((item) => typeof item === "number" || Array.isArray(item))) {
    return { param: "input", message: "Send input as text, not token numbers. In LangChain, set check_embedding_ctx_length to False." };
  }
  const empty = input.findIndex((item) => typeof item === "string" && item.trim() === "");
  return empty < 0 ? null : { param: "input", message: `input[${empty}] is empty. Every text needs at least one character.` };
}

export function embeddingsToChat(body: EmbeddingsRequest): ChatRequest | null {
  const inputs = embeddingInputs(body.input);
  if (!inputs) return null;
  return {
    model: body.model,
    messages: [{ role: "user", content: inputs.join("\n") }],
    stream: false,
    max_tokens: 1,
    embedding: true,
    input: inputs.length === 1 ? inputs[0] : inputs,
  };
}

type EmbeddingRow = { object: "embedding"; embedding: number[]; index: number };

function asEmbeddingRows(raw: unknown): EmbeddingRow[] | null {
  if (!Array.isArray(raw)) return null;
  const rows: EmbeddingRow[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (!item || typeof item !== "object") continue;
    const rec = item as { embedding?: unknown; index?: unknown };
    if (!Array.isArray(rec.embedding) || !rec.embedding.every((n) => typeof n === "number")) continue;
    rows.push({
      object: "embedding",
      embedding: rec.embedding as number[],
      index: typeof rec.index === "number" ? rec.index : i,
    });
  }
  return rows.length > 0 ? rows : null;
}

function packedRows(packed: unknown): EmbeddingRow[] | null {
  return unpackEmbeddings(packed)?.map((embedding, index) => ({ object: "embedding", embedding, index })) ?? null;
}

export function toEmbeddingsResponse(body: unknown, model: string): Record<string, unknown> {
  const rec = body && typeof body === "object" ? (body as Record<string, unknown>) : {};
  let rows = asEmbeddingRows(rec.data) ?? packedRows(rec.packed);
  if (!rows && typeof rec.choices === "object") {
    const choices = rec.choices as Array<{ message?: { content?: string | null } }>;
    const content = choices?.[0]?.message?.content;
    if (typeof content === "string" && content.length > 0) {
      try {
        const parsed = JSON.parse(content) as { data?: unknown; packed?: unknown };
        rows = asEmbeddingRows(parsed.data) ?? packedRows(parsed.packed);
      } catch {
        rows = null;
      }
    }
  }
  const usageRec = rec.usage && typeof rec.usage === "object" ? (rec.usage as { prompt_tokens?: number; total_tokens?: number }) : {};
  const promptTokens = usageRec.prompt_tokens ?? 0;
  return {
    object: "list",
    data: (rows ?? []).sort((a, b) => a.index - b.index),
    model: typeof rec.model === "string" ? rec.model : model,
    usage: { prompt_tokens: promptTokens, total_tokens: usageRec.total_tokens ?? promptTokens },
  };
}

export function withLegacyHeaders(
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

export async function prepareRoutedLegacyJob(
  c: { env: Pick<Bindings, "APP_URL" | "POOL_LIMITS">; header: (name: string, value: string) => void; req: { header: (name: string) => string | undefined } },
  opts: {
    store: NeuronpoolStore;
    account: Account;
    keyRow: ApiKey;
    chatRequest: ChatRequest;
    model: CatalogModel;
    now: number;
    deps: AppDeps;
    endpoint?: "chat" | "embeddings";
    estimateMicrousd?: number;
    mediaUnits?: number;
  },
): Promise<RoutedQuestion | { ok: false; response: Response }> {
  const routed = await routeQuestion({
    store: opts.store,
    env: c.env,
    account: opts.account,
    key: opts.keyRow,
    request: opts.chatRequest,
    model: opts.model,
    route: c.req.header("X-NeuronPool-Route"),
    minTrust: c.req.header("X-NeuronPool-Min-Trust"),
    now: opts.now,
    dlp: opts.deps.dlp,
    outsideFetch: opts.deps.outsideFetch,
    counter: opts.deps.quotaCounter,
    endpoint: opts.endpoint,
    estimateMicrousd: opts.estimateMicrousd,
    mediaUnits: opts.mediaUnits,
  });
  setBuyerRateLimitHeaders(c, routed.limits);
  if (routed.ok) c.header("Inference-Id", routed.jobId);
  return routed.ok ? routed : { ok: false, response: openaiRefusal(routed.refusal, c.env.APP_URL, isReseller(opts.keyRow)) };
}

export function registerLegacyRoutes(app: App, deps: AppDeps) {
  app.post("/v1/completions", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const asker = await askerByKey(store, c.req.header("Authorization"));
    if (!asker) return c.json({ error: { message: "invalid_api_key", type: "invalid_request_error" } }, 401);
    const { key: keyRow, account } = asker;

    const rl = await questionRateLimit(deps, c.env, keyRow);
    if (!rl.allowed) {
      c.header("Retry-After", String(rl.retryAfterSec));
      return c.json({ error: { message: "rate_limit_exceeded", type: "rate_limit_exceeded" } }, 429);
    }

    const body = (await jsonBody(c)) as CompletionsRequest;
    const chatRequest = completionsToChat(body);
    if (!chatRequest) return c.json({ error: { message: "prompt_required", type: "invalid_request_error" } }, 400);

    const model = await getModel(store, body.model ?? "", keyRow.org_id, keyRow.account_id);
    if (!model) return openaiRefusal({ kind: "job", error: "model_not_found", tried: "own" }, c.env.APP_URL);

    const prepared = await prepareRoutedLegacyJob(c, {
      store,
      account,
      keyRow,
      chatRequest,
      model,
      now,
      deps,
    });
    if (!prepared.ok) return prepared.response;

    const upstream = await waitWithFailover({
      ...following(c),
      store,
      jobs: c.get("jobs"),
      jobId: prepared.jobId,
      stream: prepared.stream,
      timeoutMs: JOB_WAIT_MS,
      ttftMs: deps.firstTokenDeadlineMs,
      locationHint: prepared.locationHint,
      includeUsage: Boolean(body.stream_options?.include_usage),
      model: body.model,
      now: () => deps.now?.() ?? Date.now(),
    });
    const translated = prepared.stream && upstream.ok
      ? retell(upstream, (heard) => completionEvents(heard, prepared.jobId, body.model ?? model.id))
      : await translateNonStream(upstream, body.model ?? model.id);
    return withLegacyHeaders(translated, prepared.poolId, prepared.poolQuota);
  });

  app.post("/v1/embeddings", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const asker = await askerByKey(store, c.req.header("Authorization"));
    if (!asker) return c.json({ error: { message: "invalid_api_key", type: "invalid_request_error" } }, 401);
    const { key: keyRow, account } = asker;

    const rl = await questionRateLimit(deps, c.env, keyRow);
    if (!rl.allowed) {
      c.header("Retry-After", String(rl.retryAfterSec));
      return c.json({ error: { message: "rate_limit_exceeded", type: "rate_limit_exceeded" } }, 429);
    }

    const body = ((await jsonBody(c).catch(() => null)) ?? {}) as EmbeddingsRequest;
    const trouble = embeddingTrouble(body.input);
    if (trouble) return c.json({ error: { message: trouble.message, type: "invalid_request_error", param: trouble.param } }, 400);
    const chatRequest = embeddingsToChat(body);
    if (!chatRequest) return c.json({ error: { message: "input_required", type: "invalid_request_error" } }, 400);
    const shape = embeddingShape(body);
    if ("error" in shape) return c.json({ error: { message: shape.error, type: "invalid_request_error", param: shape.error === "invalid_dimensions" ? "dimensions" : "encoding_format" } }, 400);

    const model = await getModel(store, body.model ?? "", keyRow.org_id, keyRow.account_id);
    if (!model) return c.json({ error: { message: "model_not_found", type: "invalid_request_error" } }, 404);
    if (!hasModality(model, "embedding")) {
      return c.json({ error: { message: "model_not_embedding", type: "invalid_request_error" } }, 400);
    }

    const prepared = await prepareRoutedLegacyJob(c, {
      store,
      account,
      keyRow,
      chatRequest,
      model,
      now,
      deps,
      endpoint: "embeddings",
    });
    if (!prepared.ok) return prepared.response;

    const upstream = await waitWithFailover({
      ...following(c),
      store,
      jobs: c.get("jobs"),
      jobId: prepared.jobId,
      stream: false,
      timeoutMs: JOB_WAIT_MS,
      ttftMs: deps.firstTokenDeadlineMs,
      locationHint: prepared.locationHint,
      now: () => deps.now?.() ?? Date.now(),
    });
    const raw = (await upstream.json().catch(() => ({}))) as Record<string, unknown>;
    if (!upstream.ok) {
      return withLegacyHeaders(
        Response.json(raw.error ? { error: raw.error } : { error: { message: "upstream_error", type: "server_error" } }, {
          status: upstream.status,
        }),
        prepared.poolId,
        prepared.poolQuota,
      );
    }
    const shaped = shapeEmbeddings(toEmbeddingsResponse(raw, model.id), shape);
    if (!shaped.ok) {
      const message = `This model makes ${shaped.makes} numbers for each text. Ask for ${shaped.makes} or fewer in dimensions.`;
      return withLegacyHeaders(Response.json({ error: { message, type: "invalid_request_error", param: "dimensions", code: "dimensions_too_large" } }, { status: 400 }), prepared.poolId, prepared.poolQuota);
    }
    return withLegacyHeaders(Response.json(shaped.answer), prepared.poolId, prepared.poolQuota);
  });
}
