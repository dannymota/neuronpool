import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LONGEST_ANSWER_TOKENS, PACK_EMBEDDINGS_ABOVE, PHASE0_MODEL_ID, packEmbeddings, REFUSED, farAddress, type TokenLogprob } from "@neuronpool/shared";
import { OllamaRunner } from "./runners/ollama";
import { VllmRunner } from "./runners/vllm";
import { engineOutput } from "./engine-log";
import { JobGoneError } from "./abort";
import type { MediaFile, MediaWatch } from "./media";

export { OllamaRunner, ollamaTagFor, pullOllamaModel } from "./runners/ollama";
export { VllmRunner, vllmServeArgs, detectCudaGpuCount, resolveVllmBin } from "./runners/vllm";
import { engineError, EngineRefusedError, MODEL_NOT_FOUND, RUNNER_UNAVAILABLE } from "./runners/openai";
import { engineNames, servedName, untilReady } from "./runners/names";

export { RUNNER_UNAVAILABLE, MODEL_NOT_FOUND, EngineRefusedError } from "./runners/openai";

export type ChatMessage = { role: string; content: string };
export type JobKind = "chat" | "image" | "stt" | "speech" | "video";

export function isJobKind(value: string | null | undefined): value is JobKind {
  return value === "chat" || value === "image" || value === "stt" || value === "speech" || value === "video";
}

export function resolveJobKind(value: string | null | undefined): JobKind {
  return isJobKind(value) ? value : "chat";
}

export type ChatRequest = {
  model?: string;
  messages: ChatMessage[];
  stream?: boolean;
  max_tokens?: number;
  reasoning_effort?: string;
  tools?: unknown[];
  tool_choice?: unknown;
  response_format?: unknown;
  stream_options?: { include_usage?: boolean };
  embedding?: boolean;
  input?: string | string[];
  kind?: JobKind;
  prompt?: string;
  n?: number;
  size?: string;
  audio_b64?: string;
  audio_id?: string;
  filename?: string;
  language?: string;
  duration_seconds?: number;
  voice?: string;
  speed?: number;
  steps?: number;
  guidance?: number;
  seconds?: number;
  seed?: number;
  negative_prompt?: string;
  output_format?: string;
};

export const REQUEST_FIELD_ALLOWLIST = [
  "model",
  "messages",
  "max_tokens",
  "temperature",
  "top_p",
  "top_k",
  "stop",
  "stream",
  "tools",
  "tool_choice",
  "parallel_tool_calls",
  "response_format",
  "seed",
  "presence_penalty",
  "frequency_penalty",
] as const;

export type SanitizedChatRequest = {
  [K in (typeof REQUEST_FIELD_ALLOWLIST)[number]]?: unknown;
};

export const HOST_MAX_TOKENS = LONGEST_ANSWER_TOKENS;

export function sanitizeRequest(input: unknown): SanitizedChatRequest {
  if (!input || typeof input !== "object") throw new Error("invalid_request");
  const src = input as Record<string, unknown>;
  if (!Array.isArray(src.messages) || src.messages.length === 0) {
    throw new Error("invalid_request");
  }
  const out: SanitizedChatRequest = {};
  for (const key of REQUEST_FIELD_ALLOWLIST) {
    if (src[key] === undefined) continue;
    if (key === "max_tokens") {
      const clamped = clampHostMaxTokens(src[key]);
      if (clamped !== undefined) out.max_tokens = clamped;
      continue;
    }
    out[key] = src[key];
  }
  return out;
}

type Turn = { role?: unknown; content?: unknown } | null | undefined;

const lastTurn = (messages: unknown): Turn => (Array.isArray(messages) ? (messages.at(-1) as Turn) : undefined);

export function templateWishes(req: { messages?: unknown; reasoning_effort?: unknown }): Record<string, unknown> {
  const effort = req.reasoning_effort;
  if (lastTurn(req.messages)?.role === "assistant" || effort === "none") return { chat_template_kwargs: { enable_thinking: false } };
  return typeof effort === "string" ? { chat_template_kwargs: { reasoning_effort: effort } } : {};
}

export function withoutOpening(messages: unknown, answer: string): string {
  const last = lastTurn(messages);
  return last?.role === "assistant" && typeof last.content === "string" && last.content !== "" && answer.startsWith(last.content) ? answer.slice(last.content.length) : answer;
}

function clampHostMaxTokens(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  return Math.max(1, Math.min(Math.floor(value), HOST_MAX_TOKENS));
}

export function allowsEmptyToolsRetry(choice: unknown): boolean {
  if (choice == null || choice === "auto" || choice === "none") return true;
  return false;
}

export type ImageRequest = {
  kind?: "image";
  model?: string;
  prompt: string;
  n?: number;
  size?: string;
  response_format?: "url" | "b64_json";
};

export type SttRequest = {
  kind?: "stt";
  model?: string;
  audio_b64: string;
  filename?: string;
  language?: string;
  duration_seconds?: number;
};

export type ImageResult = {
  images: Array<{ b64_json?: string; url?: string }>;
  n: number;
};

export type SttResult = {
  text: string;
  duration_seconds: number;
};
export type OnToken = (token: string, thought?: string) => Promise<void>;

export type RunnerResult = {
  content: string;
  prompt_tokens: number;
  completion_tokens: number;
  tool_calls?: unknown[];
  finish_reason?: string;
  reasoning_content?: string;
  logprobs?: TokenLogprob[] | null;
};

export type { TokenLogprob };

export type EmbedResult = {
  data: Array<{ embedding: number[]; index: number }>;
  prompt_tokens: number;
};

export type InferenceRunner = {
  id: "llamacpp" | "mlx" | "mock" | "image" | "stt" | "vllm" | "ollama";
  kinds: JobKind[];
  start(): Promise<void>;
  stop(): Promise<void>;
  models(): Promise<string[]>;
  complete(req: ChatRequest, onToken?: OnToken, stop?: AbortSignal): Promise<RunnerResult>;
  scorePositions(check: PositionCheck): Promise<TokenLogprob[]>;
  embed(input: string | string[], model?: string): Promise<EmbedResult>;
  generateImage(req: ImageRequest): Promise<ImageResult>;
  transcribe(req: SttRequest): Promise<SttResult>;
  makeMedia?(req: ChatRequest, watch?: MediaWatch): Promise<MediaFile[]>;
};

export const UNSUPPORTED_HOST_MESSAGE = "NeuronPool runs on Linux, macOS and Windows. This system is none of them.";

export function defaultRunnerFor(platform: string): "llamacpp" | "mlx" {
  return platform === "darwin" ? "mlx" : "llamacpp";
}

export function hostOsFor(platform: string): "linux" | "macos" | "windows" {
  if (platform === "darwin") return "macos";
  if (platform === "win32") return "windows";
  return "linux";
}

export type BackendRunnerId = "llamacpp" | "mlx" | "image" | "stt" | "vllm" | "ollama";

export const IMAGE_MODEL_ID = "flux-schnell";
export const STT_MODEL_ID = "whisper-small";

export function resolveRunnerId(platform: string, requested?: string | null): BackendRunnerId {
  const raw = (requested ?? "").trim().toLowerCase() || defaultRunnerFor(platform);
  if (raw === "mlx") {
    if (platform !== "darwin") {
      throw new Error("NEURONPOOL_RUNNER is set to mlx, which runs only on Macs. Unset it, then start again.");
    }
    return "mlx";
  }
  if (raw === "llamacpp") return "llamacpp";
  if (raw === "image") return "image";
  if (raw === "stt") return "stt";
  if (raw === "vllm") return "vllm";
  if (raw === "ollama") return "ollama";
  throw new Error(
    `NEURONPOOL_RUNNER is set to "${raw}", which isn't an engine NeuronPool knows. Unset it, or use llamacpp, mlx, vllm, ollama, image or stt.`,
  );
}

export function assertSupportedHost(platform: string = process.platform): void {
  if (platform === "linux" || platform === "darwin" || platform === "win32") return;
  throw new Error(UNSUPPORTED_HOST_MESSAGE);
}

export function configuredModelIds(env: NodeJS.ProcessEnv = process.env): string[] {
  const ids = (env.NEURONPOOL_MODELS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return ids.length ? ids : [PHASE0_MODEL_ID];
}

export function residentModelIds(advertised: string[], pin?: string[] | null): string[] {
  if (pin == null) return [...advertised];
  const allow = new Set(advertised);
  return pin.filter((id) => allow.has(id));
}

export class MockRunner implements InferenceRunner {
  id = "mock" as const;
  kinds: JobKind[] = ["chat", "image", "stt"];
  async start(): Promise<void> {}
  async stop(): Promise<void> {}
  async models(): Promise<string[]> {
    return configuredModelIds();
  }
  async generateImage(req: ImageRequest): Promise<ImageResult> {
    const n = Math.max(1, Math.min(req.n ?? 1, 4));
    return {
      n,
      images: Array.from({ length: n }, () => ({ b64_json: Buffer.from(`mock:${req.prompt.slice(0, 24)}`).toString("base64") })),
    };
  }
  async transcribe(req: SttRequest): Promise<SttResult> {
    const seconds = Number.isFinite(req.duration_seconds) ? Math.max(0, req.duration_seconds ?? 0) : 0;
    return { text: "mock transcript", duration_seconds: seconds };
  }
  async complete(req: ChatRequest, onToken?: OnToken): Promise<RunnerResult> {
    if (req.embedding) return embedToRunnerResult(await this.embed(embeddingInput(req), req.model));
    const last = req.messages.at(-1)?.content ?? "";
    const tokens = ["NeuronPool", " mock", " reply", " to: ", last.slice(0, 40)];
    let content = "";
    for (const t of tokens) {
      content += t;
      if (onToken) await onToken(t);
    }
    const logprobs = tokens.map((t, i) => mockLogprob(t, i + 1));
    return { content, prompt_tokens: Math.max(1, last.length), completion_tokens: tokens.length, logprobs };
  }

  async scorePositions(check: PositionCheck): Promise<TokenLogprob[]> {
    return check.positions.map((i) => mockLogprob(String(check.token_ids[i]), i + 1));
  }

  async embed(input: string | string[], _model?: string): Promise<EmbedResult> {
    const inputs = Array.isArray(input) ? input : [input];
    return {
      data: inputs.map((text, index) => ({ embedding: mockEmbedding(text), index })),
      prompt_tokens: Math.max(1, inputs.join("").length),
    };
  }
}

type OpenAiCompatOpts = {
  id: "llamacpp" | "mlx";
  baseUrl: string;
  trySpawn: (url: URL) => ChildProcess | null;
  spawnHint: string;
  startedModel?: () => string | null;
};

function mockEmbedding(text: string): number[] {
  const n = 8;
  const vec = Array.from({ length: n }, (_, i) => ((text.charCodeAt(i % Math.max(1, text.length)) || 1) % 17) / 17);
  const mag = Math.sqrt(vec.reduce((s, x) => s + x * x, 0)) || 1;
  return vec.map((x) => x / mag);
}

function embeddingInput(req: ChatRequest): string | string[] {
  if (req.input !== undefined) return req.input;
  return req.messages.map((m) => m.content);
}

export function wholeEmbeddings(rows: Array<{ embedding: number[]; index: number }>, wanted: number): boolean {
  const width = rows[0]?.embedding.length ?? 0;
  return rows.length === wanted && width > 0 && rows.every((row, at) => row.index === at && row.embedding.length === width && row.embedding.every(Number.isFinite));
}

export function embedToRunnerResult(result: EmbedResult): RunnerResult {
  const numbers = result.data.reduce((sum, row) => sum + row.embedding.length, 0);
  const packed = numbers > PACK_EMBEDDINGS_ABOVE ? packEmbeddings(result.data) : null;
  return {
    content: JSON.stringify({
      object: "list",
      ...(packed ? { packed } : { data: result.data.map((row) => ({ object: "embedding", embedding: row.embedding, index: row.index })) }),
      usage: { prompt_tokens: result.prompt_tokens, total_tokens: result.prompt_tokens },
    }),
    prompt_tokens: result.prompt_tokens,
    completion_tokens: 0,
    finish_reason: "stop",
  };
}

export type PositionCheck = { model: string; messages: unknown[]; token_ids: number[]; positions: number[] };
const CHECK_TOP = 5;

function mockLogprob(token: string, tokenId: number): TokenLogprob {
  return { token, token_id: tokenId, logprob: -0.1, top: [{ token, token_id: tokenId, logprob: -0.1 }] };
}

export function parseOpenAiLogprobs(json: unknown): TokenLogprob[] | null {
  if (!json || typeof json !== "object") return null;
  const rec = json as Record<string, unknown>;
  const choice = Array.isArray(rec.choices) ? (rec.choices[0] as Record<string, unknown> | undefined) : undefined;
  const lp = (choice?.logprobs ?? rec.logprobs) as Record<string, unknown> | undefined;
  if (Array.isArray(lp?.content)) {
    const rows: TokenLogprob[] = [];
    for (const item of lp.content) {
      if (!item || typeof item !== "object") continue;
      const it = item as Record<string, unknown>;
      const token = typeof it.token === "string" ? it.token : "";
      const logprob = typeof it.logprob === "number" ? it.logprob : Number(it.logprob);
      if (!Number.isFinite(logprob)) continue;
      const topRaw = Array.isArray(it.top_logprobs) ? it.top_logprobs : [];
      const top: TokenLogprob["top"] = [];
      for (const t of topRaw) {
        if (!t || typeof t !== "object") continue;
        const tr = t as Record<string, unknown>;
        const tLp = typeof tr.logprob === "number" ? tr.logprob : Number(tr.logprob);
        if (!Number.isFinite(tLp)) continue;
        top.push({ token: typeof tr.token === "string" ? tr.token : "", token_id: typeof tr.id === "number" ? tr.id : undefined, logprob: tLp });
      }
      rows.push({ token, token_id: typeof it.id === "number" ? it.id : undefined, logprob, top });
    }
    return rows.length > 0 ? rows : null;
  }
  const native = rec.completion_probabilities ?? rec.probs;
  if (Array.isArray(native)) {
    const rows: TokenLogprob[] = [];
    for (const item of native) {
      if (!item || typeof item !== "object") continue;
      const it = item as Record<string, unknown>;
      const token = typeof it.content === "string" ? it.content : typeof it.token === "string" ? it.token : "";
      const logprob = typeof it.logprob === "number" ? it.logprob : Number(it.logprob);
      if (!Number.isFinite(logprob)) continue;
      const topRaw = Array.isArray(it.top_logprobs) ? it.top_logprobs : [];
      const top: TokenLogprob["top"] = [];
      for (const t of topRaw) {
        if (!t || typeof t !== "object") continue;
        const tr = t as Record<string, unknown>;
        const tLp = typeof tr.logprob === "number" ? tr.logprob : Number(tr.logprob);
        if (!Number.isFinite(tLp)) continue;
        top.push({
          token: typeof tr.token === "string" ? tr.token : typeof tr.content === "string" ? tr.content : "",
          token_id: typeof tr.id === "number" ? tr.id : undefined,
          logprob: tLp,
        });
      }
      rows.push({ token, token_id: typeof it.id === "number" ? it.id : undefined, logprob, top });
    }
    return rows.length > 0 ? rows : null;
  }
  return null;
}

export type EngineAsk = {
  baseUrl: string;
  id: string;
  req: ChatRequest;
  model: string;
  onToken?: OnToken;
  stop?: AbortSignal;
  scoring?: Record<string, unknown>;
  more?: Record<string, unknown>;
  namesMissingModel?: boolean;
};

export async function askEngine(ask: EngineAsk): Promise<RunnerResult> {
  const url = `${ask.baseUrl.replace(/\/$/, "")}/v1/chat/completions`;
  if (farAddress(ask.req.messages)) throw new EngineRefusedError(`${REFUSED}unsupported_input`);
  const sanitized = sanitizeRequest(ask.req);
  const scoring = ask.scoring ?? { logprobs: true, top_logprobs: 5 };
  const payload: Record<string, unknown> = {
    ...sanitized,
    ...templateWishes(ask.req),
    ...ask.more,
    model: ask.model,
    stream: Boolean(ask.onToken),
    ...(ask.onToken ? { stream_options: { include_usage: true } } : {}),
    ...scoring,
  };
  const hadTools = Array.isArray(payload.tools) && payload.tools.length > 0;
  if (hadTools && payload.stream === true) for (const key of Object.keys(scoring)) delete payload[key];
  const run = async (body: Record<string, unknown>): Promise<RunnerResult> => {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: ask.stop,
    }).catch((cause: unknown) => {
      ask.stop?.throwIfAborted();
      throw new Error(RUNNER_UNAVAILABLE, { cause });
    });
    if (!res.ok) {
      const text = await res.text();
      if (ask.namesMissingModel && (res.status === 404 || /model[_ ]not[_ ]found/i.test(text))) throw new Error(MODEL_NOT_FOUND);
      throw engineError(ask.id, res.status, text);
    }
    if (ask.onToken && res.body) return readSse(res.body, ask.onToken, ask.req.max_tokens);
    const json = (await res.json()) as {
      choices: Array<{ message: { content: string | null; tool_calls?: unknown[]; reasoning_content?: string; reasoning?: string }; finish_reason?: string; logprobs?: unknown }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    const choice = json.choices[0];
    const content = withoutOpening(sanitized.messages, choice?.message.content ?? "");
    const toolCalls = choice?.message.tool_calls;
    return {
      content,
      prompt_tokens: json.usage?.prompt_tokens ?? 0,
      completion_tokens: json.usage?.completion_tokens ?? content.split(/\s+/).length,
      tool_calls: Array.isArray(toolCalls) && toolCalls.length > 0 ? toolCalls : undefined,
      finish_reason: choice?.finish_reason,
      reasoning_content: thoughtOf(choice?.message),
      logprobs: parseOpenAiLogprobs(json),
    };
  };
  const first = await run(payload).catch((error: unknown) => {
    const overlong = error instanceof EngineRefusedError && error.message === `${REFUSED}context_length_exceeded`;
    if (!overlong || payload.max_tokens === undefined) throw error;
    const { max_tokens: _, ...open } = payload;
    return run(open);
  });
  if (hadTools && allowsEmptyToolsRetry(payload.tool_choice) && !String(first.content ?? "").trim() && !first.tool_calls) {
    const retry = { ...payload, ...scoring };
    delete retry.tools;
    delete retry.tool_choice;
    return await run(retry);
  }
  if (hadTools && !allowsEmptyToolsRetry(payload.tool_choice) && !first.tool_calls && first.finish_reason !== "length") throw new EngineRefusedError(`${REFUSED}tools_unsupported`);
  return first;
}

class OpenAiCompatRunner implements InferenceRunner {
  readonly id: "llamacpp" | "mlx";
  readonly kinds: JobKind[] = ["chat"];
  private child?: ChildProcess;
  private readonly baseUrl: string;
  private readonly trySpawn: (url: URL) => ChildProcess | null;
  private readonly spawnHint: string;
  private readonly startedModel: () => string | null;
  private served?: string[];
  private readonly mappingWarned = new Set<string>();

  constructor(opts: OpenAiCompatOpts) {
    this.id = opts.id;
    this.baseUrl = opts.baseUrl;
    this.trySpawn = opts.trySpawn;
    this.spawnHint = opts.spawnHint;
    this.startedModel = opts.startedModel ?? (() => null);
  }

  async generateImage(_req: ImageRequest): Promise<ImageResult> {
    throw new Error(`${this.id} does not serve image jobs`);
  }

  async transcribe(_req: SttRequest): Promise<SttResult> {
    throw new Error(`${this.id} does not serve stt jobs`);
  }

  async start(): Promise<void> {
    if (await openaiAvailable(this.baseUrl)) return;
    const url = new URL(this.baseUrl);
    const child = this.trySpawn(url);
    if (!child) throw new Error(this.spawnHint);
    this.child = child;
    if (await untilReady(child, () => openaiAvailable(this.baseUrl))) return;
    await this.stop();
    throw new Error(`The engine started but never answered at ${this.baseUrl}. Check its model, then start NeuronPool again.`);
  }

  async stop(): Promise<void> {
    this.child?.kill();
    this.child = undefined;
  }

  async models(): Promise<string[]> {
    const configured = configuredModelIds();
    const ids = await fetchOpenAiModelIds(this.baseUrl);
    for (const extra of configured) {
      if (!ids.includes(extra)) ids.push(extra);
    }
    return ids.length ? ids : [...configured];
  }

  private async backendModelId(requested: string): Promise<string> {
    const started = this.startedModel();
    if (started) return started;
    const named = engineNames().get(requested);
    if (named) return named;
    if (!this.served?.includes(requested)) this.served = await fetchOpenAiModelIds(this.baseUrl);
    if (this.served.includes(requested)) return requested;
    const alike = servedName(requested, this.served);
    if (alike) return alike;
    if (this.served.length !== 1) return requested;
    const mapped = this.served[0] ?? requested;
    if (configuredModelIds().length > 1 && !this.mappingWarned.has(requested)) {
      this.mappingWarned.add(requested);
      console.warn(`${this.id}: serving catalog id ${requested} with the backend's only model ${mapped}`);
    }
    return mapped;
  }

  async complete(req: ChatRequest, onToken?: OnToken, stop?: AbortSignal): Promise<RunnerResult> {
    if (req.embedding) return embedToRunnerResult(await this.embed(embeddingInput(req), req.model && (await this.backendModelId(req.model))));
    return askEngine({
      baseUrl: this.baseUrl,
      id: this.id,
      req,
      model: await this.backendModelId(req.model || PHASE0_MODEL_ID),
      onToken,
      stop,
      scoring: { logprobs: true, top_logprobs: 5, n_probs: 5 },
    });
  }

  async scorePositions(check: PositionCheck): Promise<TokenLogprob[]> {
    const base = this.baseUrl.replace(/\/$/, "");
    const post = async (path: string, body: unknown): Promise<Record<string, unknown> | null> => {
      const res = await fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      return res.ok ? ((await res.json()) as Record<string, unknown>) : null;
    };
    try {
      const template = await post("/apply-template", { messages: check.messages });
      const prompt = typeof template?.prompt === "string" ? template.prompt : null;
      if (prompt === null) return [];
      const rows: TokenLogprob[] = [];
      for (const position of [...check.positions].sort((a, b) => a - b)) {
        const scored = await post("/completion", {
          prompt: [prompt, ...check.token_ids.slice(0, position)],
          n_predict: 1,
          n_probs: CHECK_TOP,
          cache_prompt: true,
          temperature: 0,
        });
        const row = scored ? parseOpenAiLogprobs(scored)?.[0] : null;
        if (!row) return [];
        rows.push(row);
      }
      return rows;
    } catch {
      return [];
    }
  }

  async embed(input: string | string[], model?: string): Promise<EmbedResult> {
    const base = this.baseUrl.replace(/\/$/, "");
    const inputs = Array.isArray(input) ? input : [input];
    const res = await fetch(`${base}/v1/embeddings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: model || PHASE0_MODEL_ID, input }),
    }).catch(() => null);
    if (res && !res.ok) {
      const refused = engineError(this.id, res.status, await res.text());
      if (refused instanceof EngineRefusedError) throw refused;
    } else if (res) {
      const json = (await res.json().catch(() => ({}))) as {
        data?: Array<{ embedding?: number[]; index?: number }>;
        usage?: { prompt_tokens?: number };
      };
      const data = (json.data ?? []).map((row, i) => ({ embedding: Array.isArray(row.embedding) ? row.embedding : [], index: typeof row.index === "number" ? row.index : i })).sort((a, b) => a.index - b.index);
      if (wholeEmbeddings(data, inputs.length)) {
        return { data, prompt_tokens: json.usage?.prompt_tokens ?? inputs.reduce((sum, text) => sum + Math.max(1, Math.ceil(text.length / 4)), 0) };
      }
    }
    const data: EmbedResult["data"] = [];
    let tokens = 0;
    for (let i = 0; i < inputs.length; i++) {
      const text = inputs[i] ?? "";
      const res = await fetch(`${base}/embedding`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ content: text }),
      });
      if (!res.ok) throw engineError(this.id, res.status, await res.text());
      const json = (await res.json()) as unknown;
      const raw = ((Array.isArray(json) ? json[0] : json) as { embedding?: unknown } | null)?.embedding;
      const vec: unknown = Array.isArray(raw) && Array.isArray(raw[0]) ? raw[0] : raw;
      data.push({ embedding: Array.isArray(vec) ? (vec as number[]) : [], index: i });
      tokens += Math.max(1, Math.ceil(text.length / 4));
    }
    if (!wholeEmbeddings(data, inputs.length)) throw new Error(`${this.id} embedding came back incomplete`);
    return { data, prompt_tokens: tokens };
  }
}

export class LlamaCppRunner extends OpenAiCompatRunner {
  constructor(baseUrl: string) {
    super({
      id: "llamacpp",
      baseUrl,
      trySpawn: spawnLlamaServer,
      spawnHint: `No llama.cpp server answers at ${baseUrl}. Start it there, or unset NEURONPOOL_LLAMA_URL and NEURONPOOL_MODEL_PATH to let NeuronPool run its own engine.`,
    });
  }
}

export class MlxRunner extends OpenAiCompatRunner {
  constructor(baseUrl: string) {
    super({
      id: "mlx",
      baseUrl,
      trySpawn: spawnMlxServer,
      startedModel: () => process.env.NEURONPOOL_MLX_MODEL?.trim() || process.env.NEURONPOOL_MODEL_PATH?.trim() || null,
      spawnHint: `No MLX server answers at ${baseUrl}. Install it with pip install mlx-lm and set NEURONPOOL_MLX_MODEL to a model, or set NEURONPOOL_MLX_URL to a server that already runs.`,
    });
  }
}

async function fetchOpenAiModelIds(baseUrl: string): Promise<string[]> {
  try {
    const res = await fetch(`${baseUrl.replace(/\/$/, "")}/v1/models`);
    if (!res.ok) return [];
    const body = (await res.json()) as { data?: Array<{ id: string }> };
    return (body.data ?? []).map((m) => m.id);
  } catch {
    return [];
  }
}

export const ENGINE_STOPPED = "engine_stopped";
export const ENGINE_STUCK = "engine_stuck";
const FIRST_WORDS_MS = 10 * 60_000;
const BETWEEN_WORDS_MS = 2 * 60_000;

async function withinLimit(reader: ReadableStreamDefaultReader<Uint8Array>, limit: number): Promise<{ done: boolean; value?: Uint8Array }> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(ENGINE_STUCK)), limit);
  });
  try {
    return await Promise.race([reader.read(), late]);
  } catch (error) {
    void reader.cancel().catch(() => undefined);
    throw error instanceof Error && error.message === ENGINE_STUCK ? error : new Error(ENGINE_STOPPED);
  } finally {
    clearTimeout(timer);
  }
}

function thoughtOf(from: { reasoning_content?: string; reasoning?: string } | undefined): string | undefined {
  return from?.reasoning_content || from?.reasoning || undefined;
}

const PIECES_OVER = 4;
const EVENT_END = /\r\n\r\n|\n\n|\r\r/;

async function readSse(
  body: ReadableStream<Uint8Array>,
  onToken: OnToken,
  most = Infinity,
): Promise<RunnerResult> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  let content = "";
  let prompt = 0;
  let completion = 0;
  let finishReason: string | undefined;
  let over = false;
  const toolCalls: ToolCallAcc[] = [];
  const logprobsAcc: TokenLogprob[] = [];
  let heard = false;
  let thought = "";
  let written = 0;
  const stopAfter = most + PIECES_OVER;
  while (written <= stopAfter) {
    const { done, value } = await withinLimit(reader, heard ? BETWEEN_WORDS_MS : FIRST_WORDS_MS);
    heard = true;
    buf += done ? decoder.decode() : decoder.decode(value, { stream: true });
    const parts = buf.split(EVENT_END);
    buf = done ? "" : (parts.pop() ?? "");
    for (const part of parts) {
      const lines = part.split(/\r\n|\r|\n/).filter((line) => line.startsWith("data:"));
      if (lines.length === 0) continue;
      const data = lines.map((line) => line.slice(5)).join("\n").trim();
      if (data === "[DONE]") {
        over = true;
        continue;
      }
      try {
        const json = JSON.parse(data) as {
          choices?: Array<{
            delta?: { content?: string; tool_calls?: ToolCallDelta[]; logprobs?: unknown; reasoning_content?: string; reasoning?: string };
            finish_reason?: string | null;
            logprobs?: unknown;
          }>;
          usage?: { prompt_tokens?: number; completion_tokens?: number };
        };
        const delta = json.choices?.[0]?.delta;
        const token = delta?.content;
        const thinking = thoughtOf(delta);
        if (token || thinking) written += 1;
        if (written > stopAfter) {
          finishReason = "length";
          break;
        }
        const working = !token && (Array.isArray(delta?.tool_calls) || Boolean(thinking));
        if (thinking) thought += thinking;
        if (token) content += token;
        if (token || working) {
          try {
            if (thinking) await onToken("", thinking);
            if (token || !thinking) await onToken(token ?? "");
          } catch (err) {
            if (err instanceof JobGoneError) {
              await reader.cancel().catch(() => undefined);
              throw err;
            }
          }
        }
        const streamedLp = parseOpenAiLogprobs({ choices: [{ logprobs: json.choices?.[0]?.delta?.logprobs ?? json.choices?.[0]?.logprobs }] });
        if (streamedLp) logprobsAcc.push(...streamedLp);
        const deltaTools = json.choices?.[0]?.delta?.tool_calls;
        if (Array.isArray(deltaTools)) mergeToolCallDeltas(toolCalls, deltaTools);
        const reason = json.choices?.[0]?.finish_reason;
        if (reason) finishReason = reason;
        if (json.usage) {
          prompt = json.usage.prompt_tokens ?? prompt;
          completion = json.usage.completion_tokens ?? completion;
        }
      } catch (err) {
        if (err instanceof JobGoneError) throw err;
      }
    }
    if (done) break;
  }
  if (written > stopAfter) await reader.cancel().catch(() => undefined);
  if (!over && !finishReason) throw new Error(ENGINE_STOPPED);
  const merged = toolCalls.filter(Boolean);
  return {
    content,
    prompt_tokens: prompt,
    completion_tokens: written > stopAfter ? most : completion || content.split(/\s+/).filter(Boolean).length,
    tool_calls: merged.length > 0 ? merged : undefined,
    finish_reason: finishReason,
    reasoning_content: thought || undefined,
    logprobs: logprobsAcc.length > 0 ? logprobsAcc : null,
  };
}

type ToolCallAcc = { id?: string; type?: string; function?: { name?: string; arguments?: string } };
type ToolCallDelta = { index?: number; id?: string; type?: string; function?: { name?: string; arguments?: string } };

function mergeToolCallDeltas(acc: ToolCallAcc[], deltas: ToolCallDelta[]): void {
  for (const d of deltas) {
    const idx = typeof d.index === "number" ? d.index : acc.length;
    const entry = (acc[idx] ??= {});
    if (d.id) entry.id = d.id;
    if (d.type) entry.type = d.type;
    if (d.function) {
      entry.function ??= {};
      const known = entry.function.name ?? "";
      if (d.function.name) entry.function.name = d.function.name.startsWith(known) ? d.function.name : known + d.function.name;
      if (typeof d.function.arguments === "string") {
        entry.function.arguments = (entry.function.arguments ?? "") + d.function.arguments;
      }
    }
  }
}

export async function openaiAvailable(baseUrl: string): Promise<boolean> {
  try {
    const res = await fetch(`${baseUrl.replace(/\/$/, "")}/v1/models`, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}

export function llamaServerBinName(platform: string = process.platform): string {
  return platform === "win32" ? "llama-server.exe" : "llama-server";
}

export function pathLookupCommand(platform: string = process.platform): string {
  return platform === "win32" ? "where" : "which";
}

export function resolveLlamaBin(platform: string = process.platform): string | null {
  const envBin = process.env.NEURONPOOL_LLAMA_SERVER_BIN;
  if (envBin && fs.existsSync(envBin)) return envBin;
  const here = path.dirname(fileURLToPath(import.meta.url));
  const binName = llamaServerBinName(platform);
  const bundled = path.resolve(here, `../bin/${binName}`);
  if (fs.existsSync(bundled)) return bundled;
  const lookup = spawnSync(pathLookupCommand(platform), [binName], { encoding: "utf8" });
  if (lookup.status === 0) {
    const first = lookup.stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
    if (first) return first;
  }
  return null;
}

export function resolveMlxLaunch(): { cmd: string; prefixArgs: string[] } | null {
  const envBin = process.env.NEURONPOOL_MLX_SERVER_BIN;
  if (envBin && fs.existsSync(envBin)) return { cmd: envBin, prefixArgs: [] };
  const which = spawnSync("which", ["mlx_lm.server"], { encoding: "utf8" });
  if (which.status === 0) return { cmd: which.stdout.trim(), prefixArgs: [] };
  const py = process.env.NEURONPOOL_PYTHON ?? "python3";
  const whichPy = spawnSync("which", [py], { encoding: "utf8" });
  if (whichPy.status === 0) {
    const command = spawnSync(whichPy.stdout.trim(), ["-c", "import importlib.util as u; print(u.find_spec('mlx_lm.__main__') is not None)"], { encoding: "utf8", timeout: 20_000 });
    const grouped = command.status === 0 && command.stdout.trim() === "True";
    return { cmd: whichPy.stdout.trim(), prefixArgs: grouped ? ["-m", "mlx_lm", "server"] : ["-m", "mlx_lm.server"] };
  }
  return null;
}

export function resolveGpuLayers(
  env: NodeJS.ProcessEnv = process.env,
  gpuBuild = false,
): number {
  const raw = env.NEURONPOOL_GPU_LAYERS;
  if (raw != null && raw !== "") {
    const n = Number.parseInt(raw, 10);
    if (Number.isFinite(n)) return n;
  }
  return gpuBuild ? -1 : 0;
}

export function layersFor(backend: string | undefined, env: NodeJS.ProcessEnv = process.env): number | null {
  return backend || env.NEURONPOOL_GPU_LAYERS ? resolveGpuLayers(env, isGpuLlamaBackend(backend)) : null;
}

export function formatGpuLayers(n: number | null): string {
  if (n === null) return "chosen by the engine";
  return n < 0 ? "all" : String(n);
}

export type LlamaBackendInfo = {
  backend: string;
  asset?: string;
  tag?: string;
};

export function llamaBackendPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  return path.resolve(here, "../bin/llama-backend.json");
}

export function readLlamaBackend(file = llamaBackendPath()): LlamaBackendInfo | null {
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8")) as LlamaBackendInfo;
    if (!raw || typeof raw.backend !== "string" || !raw.backend) return null;
    return raw;
  } catch {
    return null;
  }
}

export function isGpuLlamaBackend(backend: string | null | undefined): boolean {
  return Boolean(backend && backend !== "cpu");
}

export function llamaServerArgs(opts: {
  model: string;
  port: string;
  alias: string;
  embedding?: boolean;
  gpuLayers?: number;
}): string[] {
  const args = ["-m", opts.model, "--port", opts.port, "--host", "127.0.0.1", "--no-webui", "-a", opts.alias];
  if (opts.embedding) args.push("--embedding");
  const layers = opts.gpuLayers ?? layersFor(readLlamaBackend()?.backend);
  if (layers !== null) args.push("--n-gpu-layers", String(layers));
  return args;
}

function spawnLlamaServer(url: URL): ChildProcess | null {
  const bin = resolveLlamaBin();
  const model = process.env.NEURONPOOL_MODEL_PATH;
  if (!bin || !model || !fs.existsSync(model)) return null;
  const alias = configuredModelIds()[0] ?? PHASE0_MODEL_ID;
  const args = llamaServerArgs({
    model,
    port: url.port || "8080",
    alias,
    embedding: process.env.NEURONPOOL_EMBEDDING === "1",
  });
  return spawn(bin, args, { stdio: engineOutput() });
}

function spawnMlxServer(url: URL): ChildProcess | null {
  const launch = resolveMlxLaunch();
  const model = process.env.NEURONPOOL_MLX_MODEL ?? process.env.NEURONPOOL_MODEL_PATH;
  if (!launch || !model) return null;
  return spawn(
    launch.cmd,
    [
      ...launch.prefixArgs,
      "--model",
      model,
      "--host",
      "127.0.0.1",
      "--port",
      url.port || "8080",
    ],
    { stdio: engineOutput() },
  );
}

export class ImageRunner implements InferenceRunner {
  readonly id = "image" as const;
  readonly kinds: JobKind[] = ["image"];
  constructor(private readonly baseUrl = process.env.NEURONPOOL_IMAGE_URL ?? "http://127.0.0.1:7860") {}

  async start(): Promise<void> {}
  async stop(): Promise<void> {}

  async models(): Promise<string[]> {
    const ids = configuredModelIds();
    if (ids.length === 1 && ids[0] === PHASE0_MODEL_ID) return [IMAGE_MODEL_ID];
    return ids;
  }

  async complete(): Promise<RunnerResult> {
    throw new Error("image runner does not serve chat jobs");
  }

  async scorePositions(): Promise<TokenLogprob[]> {
    return [];
  }

  async embed(): Promise<EmbedResult> {
    throw new Error("image runner does not serve embedding jobs");
  }

  async transcribe(): Promise<SttResult> {
    throw new Error("image runner does not serve stt jobs");
  }

  async generateImage(req: ImageRequest): Promise<ImageResult> {
    const n = Math.max(1, Math.min(req.n ?? 1, 4));
    const prompt = req.prompt;
    const model = req.model || IMAGE_MODEL_ID;
    const size = req.size;
    const base = this.baseUrl.replace(/\/$/, "");
    const openai = await postJson(base + "/v1/images/generations", {
      model,
      prompt,
      n,
      ...(size ? { size } : {}),
      response_format: "b64_json",
    });
    if (openai.ok) {
      const images = parseImagePayload(openai.json, n);
      if (images.length > 0) return { n: images.length, images };
    }
    const generate = await postJson(base + "/generate", { prompt, n, model, ...(size ? { size } : {}) });
    if (generate.ok) {
      const images = parseImagePayload(generate.json, n);
      if (images.length > 0) return { n: images.length, images };
    }
    const a1111 = await postJson(base + "/sdapi/v1/txt2img", {
      prompt,
      batch_size: n,
      ...(size ? { size } : {}),
    });
    if (!a1111.ok) {
      throw new Error(`image backend ${a1111.status}: ${a1111.text}`);
    }
    const images = parseImagePayload(a1111.json, n);
    if (images.length === 0) throw new Error("image backend returned no images");
    return { n: images.length, images };
  }
}

export class SttRunner implements InferenceRunner {
  readonly id = "stt" as const;
  readonly kinds: JobKind[] = ["stt"];
  constructor(private readonly baseUrl = process.env.NEURONPOOL_STT_URL ?? "http://127.0.0.1:8081") {}

  async start(): Promise<void> {}
  async stop(): Promise<void> {}

  async models(): Promise<string[]> {
    const ids = configuredModelIds();
    if (ids.length === 1 && ids[0] === PHASE0_MODEL_ID) return [STT_MODEL_ID];
    return ids;
  }

  async complete(): Promise<RunnerResult> {
    throw new Error("stt runner does not serve chat jobs");
  }

  async scorePositions(): Promise<TokenLogprob[]> {
    return [];
  }

  async embed(): Promise<EmbedResult> {
    throw new Error("stt runner does not serve embedding jobs");
  }

  async generateImage(): Promise<ImageResult> {
    throw new Error("stt runner does not serve image jobs");
  }

  async transcribe(req: SttRequest): Promise<SttResult> {
    const filename = req.filename && req.filename.trim() ? req.filename.trim() : "audio.wav";
    const bytes = Buffer.from(req.audio_b64, "base64");
    const base = this.baseUrl.replace(/\/$/, "");
    const openai = await postMultipart(base + "/v1/audio/transcriptions", {
      file: { bytes, filename, type: "application/octet-stream" },
      model: req.model || STT_MODEL_ID,
      ...(req.language ? { language: req.language } : {}),
    });
    if (openai.ok) {
      return parseSttPayload(openai.json, req.duration_seconds);
    }
    const whisper = await postMultipart(base + "/inference", {
      file: { bytes, filename, type: "application/octet-stream" },
      response_format: "json",
      ...(req.language ? { language: req.language } : {}),
    });
    if (!whisper.ok) {
      throw new Error(`stt backend ${whisper.status}: ${whisper.text}`);
    }
    return parseSttPayload(whisper.json, req.duration_seconds);
  }
}

function parseImagePayload(json: unknown, fallbackN: number): ImageResult["images"] {
  if (!json || typeof json !== "object") return [];
  const rec = json as Record<string, unknown>;
  const rows: ImageResult["images"] = [];
  const data = Array.isArray(rec.data) ? rec.data : Array.isArray(rec.images) ? rec.images : [];
  for (const item of data) {
    if (typeof item === "string" && item.length > 0) {
      rows.push({ b64_json: item });
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const row = item as { b64_json?: unknown; url?: unknown };
    if (typeof row.b64_json === "string") rows.push({ b64_json: row.b64_json });
    else if (typeof row.url === "string") rows.push({ url: row.url });
  }
  if (rows.length === 0 && typeof rec.b64_json === "string") rows.push({ b64_json: rec.b64_json });
  return rows.slice(0, Math.max(1, fallbackN));
}

function parseSttPayload(json: unknown, fallbackSeconds: number | undefined): SttResult {
  const rec = json && typeof json === "object" ? (json as Record<string, unknown>) : {};
  const text = typeof rec.text === "string" ? rec.text : "";
  const reported =
    typeof rec.duration === "number"
      ? rec.duration
      : typeof rec.duration_seconds === "number"
        ? rec.duration_seconds
        : fallbackSeconds;
  const seconds = Number.isFinite(reported) ? Math.max(0, reported ?? 0) : 0;
  return { text, duration_seconds: seconds };
}

async function postJson(
  url: string,
  body: unknown,
): Promise<{ ok: boolean; status: number; json: unknown; text: string }> {
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { ok: res.ok, status: res.status, json, text };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, status: 0, json: null, text: message };
  }
}

async function postMultipart(
  url: string,
  fields: Record<string, string | { bytes: Buffer; filename: string; type: string }>,
): Promise<{ ok: boolean; status: number; json: unknown; text: string }> {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value === "string") form.append(key, value);
    else form.append(key, new Blob([new Uint8Array(value.bytes)], { type: value.type }), value.filename);
  }
  try {
    const res = await fetch(url, { method: "POST", body: form });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { ok: res.ok, status: res.status, json, text };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, status: 0, json: null, text: message };
  }
}

export function createRunner(id: BackendRunnerId): InferenceRunner {
  if (id === "mlx") {
    return new MlxRunner(process.env.NEURONPOOL_MLX_URL ?? "http://127.0.0.1:8080");
  }
  if (id === "image") {
    return new ImageRunner(process.env.NEURONPOOL_IMAGE_URL ?? "http://127.0.0.1:7860");
  }
  if (id === "stt") {
    return new SttRunner(process.env.NEURONPOOL_STT_URL ?? "http://127.0.0.1:8081");
  }
  if (id === "vllm") {
    return new VllmRunner(process.env.NEURONPOOL_VLLM_URL ?? "http://127.0.0.1:8000");
  }
  if (id === "ollama") {
    return new OllamaRunner(process.env.NEURONPOOL_OLLAMA_URL ?? "http://127.0.0.1:11434");
  }
  return new LlamaCppRunner(process.env.NEURONPOOL_LLAMA_URL ?? "http://127.0.0.1:8080");
}

export async function selectRunner(platform = process.platform): Promise<InferenceRunner> {
  const id = resolveRunnerId(platform, process.env.NEURONPOOL_RUNNER);
  const runner = createRunner(id);
  try {
    await runner.start();
    return runner;
  } catch (err) {
    if (process.env.NEURONPOOL_MOCK_INFERENCE === "1") return new MockRunner();
    throw err;
  }
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}
