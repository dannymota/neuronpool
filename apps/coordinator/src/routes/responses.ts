import { JOB_WAIT_MS } from "@neuronpool/shared";
import { getModel } from "../catalog";
import { waitWithFailover } from "../jobs/failover";
import { patiently } from "../jobs/patience";
import { askerByKey, jsonBody, following, type App, type AppDeps } from "../http";
import { applyPoolQuotaHeaders, type PoolQuotaResult } from "../pools/pool-quota";
import { questionRateLimit, setBuyerRateLimitHeaders } from "../rate-limit";
import { routeQuestion } from "../jobs/route-question";
import { openaiRefusal } from "./openai-refusal";
import { namedEvent, retell, type Listening } from "./chunks";
import type { NeuronpoolStore } from "../storage/store";
import type { ChatMessage, ChatRequest, ChatTool, ChatToolCall, ChatToolChoice } from "../types";

type ResponsesInputItem = {
  type?: string;
  role?: string;
  content?: unknown;
  text?: string;
  id?: string;
  call_id?: string;
  name?: string;
  arguments?: unknown;
  output?: unknown;
  tool_calls?: unknown;
  tool_call_id?: string;
};

type ResponsesRequest = {
  model?: string;
  input?: unknown;
  instructions?: unknown;
  messages?: unknown;
  max_output_tokens?: number;
  max_tokens?: number;
  stream?: boolean;
  temperature?: number;
  top_p?: number;
  text?: unknown;
  reasoning?: unknown;
  parallel_tool_calls?: boolean;
  previous_response_id?: unknown;
  conversation?: unknown;
  tools?: unknown[];
  tool_choice?: unknown;
};

type ChatCompletionBody = {
  id?: string;
  created?: number;
  model?: string;
  choices?: Array<{ message?: { content?: string | null; tool_calls?: ChatToolCall[] }; finish_reason?: string | null }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
  error?: { message?: string; type?: string };
};

export class ResponsesProblem extends Error {
  constructor(
    readonly param: string,
    message: string,
  ) {
    super(message);
  }
}

type Seen = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string; detail?: string } };

function seenIn(content: unknown): string {
  if (!Array.isArray(content)) return blockText(content);
  const parts = content.flatMap((item): Seen[] => {
    if (item === null || typeof item !== "object") return typeof item === "string" ? [{ type: "text", text: item }] : [];
    const { type, image_url: picture, detail } = item as { type?: string; image_url?: unknown; detail?: unknown };
    if (type === "input_file") throw new ResponsesProblem("input", "Files are not read here. Send their text in input_text.");
    if (type !== "input_image" && type !== "image_url") return blockText([item]) ? [{ type: "text", text: blockText([item]) }] : [];
    const url = typeof picture === "string" ? picture : (picture as { url?: unknown } | null | undefined)?.url;
    if (typeof url !== "string") throw new ResponsesProblem("input", "A picture needs its data in image_url.");
    return [{ type: "image_url", image_url: { url, ...(typeof detail === "string" ? { detail } : {}) } }];
  });
  return parts.some((part) => part.type === "image_url") ? (parts as unknown as string) : blockText(content);
}

function blockText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === "string") {
      parts.push(item);
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const rec = item as { type?: string; text?: string };
    if ((rec.type === "input_text" || rec.type === "output_text" || rec.type === "text") && typeof rec.text === "string") {
      parts.push(rec.text);
    }
  }
  return parts.join("");
}

function stringifyArgs(value: unknown): string {
  if (typeof value === "string") return value;
  if (value == null) return "";
  try {
    return JSON.stringify(value);
  } catch {
    return "";
  }
}

function functionCallToToolCall(rec: ResponsesInputItem): ChatToolCall | null {
  const name = typeof rec.name === "string" && rec.name.length > 0 ? rec.name : undefined;
  const id = typeof rec.call_id === "string" && rec.call_id.length > 0 ? rec.call_id : typeof rec.id === "string" ? rec.id : undefined;
  if (!name && !id) return null;
  return {
    id,
    type: "function",
    function: { name: name ?? "", arguments: stringifyArgs(rec.arguments) },
  };
}

function itemToMessage(item: unknown): ChatMessage | null {
  if (typeof item === "string") {
    return item.length > 0 ? { role: "user", content: item } : null;
  }
  if (!item || typeof item !== "object") return null;
  const rec = item as ResponsesInputItem;
  if (rec.type === "function_call") {
    const toolCall = functionCallToToolCall(rec);
    return toolCall ? { role: "assistant", content: "", tool_calls: [toolCall] } : null;
  }
  if (rec.type === "function_call_output") {
    const callId = typeof rec.call_id === "string" ? rec.call_id : "";
    const output = typeof rec.output === "string" ? rec.output : blockText(rec.output ?? rec.content);
    if (!callId && output.length === 0) return null;
    return { role: "tool", content: output, tool_call_id: callId || undefined };
  }
  if (rec.type === "input_text" && typeof rec.text === "string" && rec.text.length > 0) {
    return { role: "user", content: rec.text };
  }
  const rawRole = typeof rec.role === "string" && rec.role.length > 0 ? rec.role : "user";
  const role = rawRole === "developer" ? "system" : rawRole;
  if (role === "tool") {
    const callId = typeof rec.tool_call_id === "string" ? rec.tool_call_id : typeof rec.call_id === "string" ? rec.call_id : undefined;
    const text = typeof rec.text === "string" && rec.text.length > 0 ? rec.text : blockText(rec.content ?? rec.output);
    return { role: "tool", content: text, tool_call_id: callId };
  }
  if (role !== "system" && role !== "user" && role !== "assistant") return null;
  const text = typeof rec.text === "string" && rec.text.length > 0 ? rec.text : role === "user" ? seenIn(rec.content) : blockText(rec.content);
  const toolCalls = Array.isArray(rec.tool_calls)
    ? rec.tool_calls.filter((tc): tc is ChatToolCall => Boolean(tc) && typeof tc === "object")
    : undefined;
  if (text.length === 0 && (!toolCalls || toolCalls.length === 0)) return null;
  return { role, content: text, ...(toolCalls && toolCalls.length > 0 ? { tool_calls: toolCalls } : {}) };
}

export function responsesToChat(body: ResponsesRequest): ChatRequest | null {
  for (const param of ["previous_response_id", "conversation"] as const) {
    if (body[param] != null) throw new ResponsesProblem(param, "Answers are not kept here. Send the whole conversation in input.");
  }
  const messages: ChatMessage[] = [];
  const instructions = blockText(body.instructions);
  if (instructions.length > 0) messages.push({ role: "system", content: instructions });

  const append = (msg: ChatMessage) => {
    const last = messages[messages.length - 1];
    if (msg.role === "assistant" && msg.tool_calls && last?.role === "assistant" && last.tool_calls) {
      last.tool_calls.push(...msg.tool_calls);
      if (msg.content) last.content = `${last.content}${msg.content}`;
      return;
    }
    messages.push(msg);
  };
  if (typeof body.input === "string") {
    if (body.input.length > 0) append({ role: "user", content: body.input });
  } else if (Array.isArray(body.input)) {
    for (const item of body.input) {
      const msg = itemToMessage(item);
      if (msg) append(msg);
    }
  } else if (Array.isArray(body.messages)) {
    for (const item of body.messages) {
      const msg = itemToMessage(item);
      if (msg) append(msg);
    }
  }

  if (messages.length === 0) return null;
  const maxTokens = body.max_output_tokens ?? body.max_tokens;
  const tools = normalizeResponsesTools(body.tools);
  return {
    model: body.model,
    messages,
    stream: Boolean(body.stream),
    max_tokens: maxTokens,
    temperature: body.temperature,
    ...(body.top_p != null ? { top_p: body.top_p } : {}),
    ...(typeof body.parallel_tool_calls === "boolean" ? { parallel_tool_calls: body.parallel_tool_calls } : {}),
    ...effortOf(body.reasoning),
    ...formatOf(body.text),
    tools,
    tool_choice: normalizeResponsesToolChoice(body.tool_choice, tools),
  };
}

function effortOf(reasoning: unknown): Pick<ChatRequest, "reasoning_effort"> {
  const effort = (reasoning as { effort?: unknown } | null | undefined)?.effort;
  return typeof effort === "string" ? { reasoning_effort: effort } : {};
}

function formatOf(text: unknown): Pick<ChatRequest, "response_format"> {
  const format = (text as { format?: Record<string, unknown> | null } | null | undefined)?.format;
  if (!format || format.type === "text" || typeof format.type !== "string") return {};
  if (format.type !== "json_schema") return { response_format: { type: format.type } };
  const { type, ...schema } = format;
  return { response_format: { type: "json_schema", json_schema: schema } };
}

export function normalizeResponsesTools(tools: unknown): ChatTool[] | undefined {
  if (!Array.isArray(tools)) return undefined;
  const out: ChatTool[] = [];
  for (const tool of tools) {
    if (!tool || typeof tool !== "object") continue;
    const rec = tool as Record<string, unknown>;
    const nested = rec.function;
    if (nested && typeof nested === "object") {
      const fn = nested as Record<string, unknown>;
      if (typeof fn.name !== "string" || fn.name.length === 0) continue;
      out.push({
        type: "function",
        function: {
          name: fn.name,
          ...(typeof fn.description === "string" ? { description: fn.description } : {}),
          ...(fn.parameters && typeof fn.parameters === "object" ? { parameters: fn.parameters as Record<string, unknown> } : {}),
        },
      });
      continue;
    }
    if (rec.type !== "function" && rec.type !== undefined) continue;
    if (typeof rec.name !== "string" || rec.name.length === 0) continue;
    out.push({
      type: "function",
      function: {
        name: rec.name,
        ...(typeof rec.description === "string" ? { description: rec.description } : {}),
        ...(rec.parameters && typeof rec.parameters === "object" ? { parameters: rec.parameters as Record<string, unknown> } : {}),
      },
    });
  }
  return out.length > 0 ? out : undefined;
}

function normalizeResponsesToolChoice(choice: unknown, tools: ChatTool[] | undefined): ChatToolChoice | undefined {
  if (choice === undefined || choice === null) return undefined;
  if (typeof choice === "string") return choice;
  if (!choice || typeof choice !== "object") return undefined;
  const rec = choice as Record<string, unknown>;
  const nested = rec.function;
  if (nested && typeof nested === "object") {
    const name = (nested as { name?: unknown }).name;
    if (typeof name === "string" && name.length > 0) return { type: "function", function: { name } };
  }
  if (typeof rec.name === "string" && rec.name.length > 0) {
    return { type: "function", function: { name: rec.name } };
  }
  if (!tools || tools.length === 0) return undefined;
  return typeof rec.type === "string" ? rec.type : undefined;
}

function functionCallOutput(tc: ChatToolCall, jobId: string, index: number): Record<string, unknown> {
  const callId = tc.id && tc.id.length > 0 ? tc.id : `call_${jobId}_${index}`;
  return {
    type: "function_call",
    id: `fc_${callId}`,
    call_id: callId,
    name: tc.function?.name ?? "",
    arguments: tc.function?.arguments ?? "",
    status: "completed",
  };
}

export function chatToResponses(openai: ChatCompletionBody, jobId: string, fallbackModel: string): Record<string, unknown> {
  const text = openai.choices?.[0]?.message?.content ?? "";
  const toolCalls = openai.choices?.[0]?.message?.tool_calls ?? [];
  const inputTokens = openai.usage?.prompt_tokens ?? 0;
  const outputTokens = openai.usage?.completion_tokens ?? 0;
  const created = openai.created ?? Math.floor(Date.now() / 1000);
  const output: Record<string, unknown>[] = toolCalls.map((tc, i) => functionCallOutput(tc, jobId, i));
  if (text || output.length === 0) {
    output.push({
      type: "message",
      id: `msg_${jobId}`,
      status: "completed",
      role: "assistant",
      content: [{ type: "output_text", text, annotations: [] }],
    });
  }
  return {
    id: openai.id?.startsWith("resp_") ? openai.id : `resp_${jobId}`,
    object: "response",
    created_at: created,
    ...endOf(openai.choices?.[0]?.finish_reason),
    error: null,
    model: openai.model ?? fallbackModel,
    output,
    usage: usageOf({ prompt_tokens: inputTokens, completion_tokens: outputTokens, total_tokens: openai.usage?.total_tokens }),
  };
}

function endOf(finish: unknown): { status: "completed" | "incomplete"; incomplete_details: { reason: string } | null } {
  return finish === "length" ? { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } } : { status: "completed", incomplete_details: null };
}

function usageOf(told: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number }) {
  const { prompt_tokens: input = 0, completion_tokens: output = 0, total_tokens: total = input + output } = told;
  return { input_tokens: input, input_tokens_details: { cached_tokens: 0 }, output_tokens: output, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: total };
}

async function translateNonStream(
  upstream: Response,
  store: NeuronpoolStore,
  jobId: string,
  model: string,
): Promise<Response> {
  const openai = (await upstream.json().catch(() => ({}))) as ChatCompletionBody;
  if (!upstream.ok) {
    return Response.json(openai.error ? { error: openai.error } : { error: { message: "upstream_error", type: "server_error" } }, {
      status: upstream.status,
    });
  }
  if (openai.usage?.prompt_tokens == null || openai.usage?.completion_tokens == null) {
    const job = await store.getJob(jobId);
    openai.usage = {
      prompt_tokens: openai.usage?.prompt_tokens ?? job?.prompt_tokens ?? 0,
      completion_tokens: openai.usage?.completion_tokens ?? job?.completion_tokens ?? 0,
      total_tokens: openai.usage?.total_tokens,
    };
  }
  return Response.json(chatToResponses(openai, jobId, model));
}

type Failure = { message: string; code: string };

function failureOf(error: { message?: string; code?: string } | string | undefined, fallback: string): Failure {
  const { message, code } = typeof error === "string" ? { message: error, code: undefined } : (error ?? {});
  return { message: message ?? fallback, code: code ?? "server_error" };
}

type Call = { id: string; name: string; arguments: string; at: number };

async function* responseEvents(heard: Listening, jobId: string, model: string): AsyncGenerator<string, void, undefined> {
  const itemId = `msg_${jobId}`;
  const skeleton = { id: `resp_${jobId}`, object: "response", created_at: Math.floor(Date.now() / 1000), status: "in_progress", error: null, incomplete_details: null, model, output: [], usage: null };
  let sequence = -1;
  const event = (type: string, data: Record<string, unknown>) => namedEvent(type, { sequence_number: (sequence += 1), ...data });
  yield event("response.created", { response: skeleton });
  yield event("response.in_progress", { response: skeleton });

  let text = "";
  let textAt: number | null = null;
  let items = 0;
  let finish: unknown;
  let usage: ReturnType<typeof usageOf> | null = null;
  const calls = new Map<number, Call>();
  const message = (status: string, said: string | null) => ({ type: "message", id: itemId, status, role: "assistant", content: said === null ? [] : [{ type: "output_text", text: said, annotations: [] }] });
  const called = (call: Call, status: string) => ({ type: "function_call", id: `fc_${call.id}`, call_id: call.id, name: call.name, arguments: status === "completed" ? call.arguments : "", status });

  for await (const next of heard) {
    if (next.kind !== "chunk") continue;
    const { chunk } = next;
    if (chunk.error) {
      const { message: why, code } = failureOf(chunk.error, "job_failed");
      yield event("response.failed", { response: { ...skeleton, status: "failed", error: { code, message: why, type: "server_error" } } });
      return;
    }
    if (chunk.usage) usage = usageOf(chunk.usage);
    const choice = chunk.choices?.[0];
    finish = choice?.finish_reason ?? finish;
    const delta = choice?.delta?.content;
    if (delta) {
      if (textAt === null) {
        textAt = items++;
        yield event("response.output_item.added", { output_index: textAt, item: message("in_progress", null) });
        yield event("response.content_part.added", { item_id: itemId, output_index: textAt, content_index: 0, part: { type: "output_text", text: "", annotations: [] } });
      }
      text += delta;
      yield event("response.output_text.delta", { item_id: itemId, output_index: textAt, content_index: 0, delta });
    }
    for (const part of choice?.delta?.tool_calls ?? []) {
      const number = part.index ?? 0;
      let call = calls.get(number);
      if (!call) {
        call = { id: part.id || `call_${jobId}_${number}`, name: part.function?.name ?? "", arguments: "", at: items++ };
        calls.set(number, call);
        yield event("response.output_item.added", { output_index: call.at, item: called(call, "in_progress") });
      }
      const args = part.function?.arguments;
      if (typeof args === "string" && args !== "") {
        call.arguments += args;
        yield event("response.function_call_arguments.delta", { item_id: `fc_${call.id}`, output_index: call.at, delta: args });
      }
    }
  }

  const output: { at: number; item: Record<string, unknown> }[] = [];
  const end = endOf(finish);
  if (textAt !== null) {
    const item = message(end.status, text);
    yield event("response.output_text.done", { item_id: itemId, output_index: textAt, content_index: 0, text });
    yield event("response.content_part.done", { item_id: itemId, output_index: textAt, content_index: 0, part: item.content[0] });
    yield event("response.output_item.done", { output_index: textAt, item });
    output.push({ at: textAt, item });
  }
  for (const call of calls.values()) {
    const item = called(call, "completed");
    yield event("response.function_call_arguments.done", { item_id: item.id, output_index: call.at, name: call.name, arguments: call.arguments });
    yield event("response.output_item.done", { output_index: call.at, item });
    output.push({ at: call.at, item });
  }
  if (output.length === 0) output.push({ at: 0, item: message(end.status, "") });
  yield event(`response.${end.status}`, { response: { ...skeleton, ...end, output: output.sort((a, b) => a.at - b.at).map(({ item }) => item), usage } });
}

function withResponsesHeaders(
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

export function registerResponsesRoutes(app: App, deps: AppDeps) {
  app.post("/v1/responses", async (c) => {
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

    const body = (await jsonBody(c).catch(() => null)) as ResponsesRequest | null;
    if (!body || typeof body !== "object") {
      return c.json({ error: { message: "invalid_json", type: "invalid_request_error" } }, 400);
    }
    let chatRequest: ChatRequest | null;
    try {
      chatRequest = responsesToChat(body);
    } catch (error) {
      if (error instanceof ResponsesProblem) return c.json({ error: { message: error.message, type: "invalid_request_error", param: error.param } }, 400);
      throw error;
    }
    if (!chatRequest) return c.json({ error: { message: "input_required", type: "invalid_request_error" } }, 400);

    const model = await getModel(store, chatRequest.model ?? "", keyRow.org_id, keyRow.account_id);
    if (!model) return openaiRefusal({ kind: "job", error: "model_not_found", tried: "own" }, c.env.APP_URL);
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
    if (!routed.ok) return openaiRefusal(routed.refusal, c.env.APP_URL);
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
      model: typeof body.model === "string" ? body.model : undefined,
      now: () => deps.now?.() ?? Date.now(),
    }).then(async (upstream) => {
      const translated = routed.stream && upstream.ok
        ? retell(upstream, (heard) => responseEvents(heard, routed.jobId, body.model ?? ""))
        : await translateNonStream(upstream, store, routed.jobId, body.model ?? "");
      return withResponsesHeaders(translated, routed.poolId, routed.poolQuota);
    });
    return routed.stream ? reply : patiently(reply, deps.patience);
  });
}
