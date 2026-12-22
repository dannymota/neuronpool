import type { ChatMessage, ChatRequest, ChatTool, ChatToolCall } from "../types";
import { namedEvent, type Listening } from "./chunks";

type Block = Record<string, unknown> & { type?: unknown };

export type AnthropicRequest = {
  model?: string;
  system?: unknown;
  messages?: unknown;
  max_tokens?: number;
  stream?: boolean;
  temperature?: number;
  top_p?: number;
  top_k?: number;
  stop_sequences?: unknown;
  tools?: unknown;
  tool_choice?: unknown;
  thinking?: unknown;
  output_config?: unknown;
};

export class AnthropicProblem extends Error {}

type Part = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };

const THOUGHTS = new Set(["thinking", "redacted_thinking"]);
const PICTURE_TYPE = /^image\/[a-z0-9.+-]+$/i;

function blocksOf(content: unknown, where: string): Block[] {
  if (typeof content === "string") return content === "" ? [] : [{ type: "text", text: content }];
  if (content == null) return [];
  if (!Array.isArray(content) || !content.every((block) => block !== null && typeof block === "object")) throw new AnthropicProblem(`${where} must be text or a list of content blocks.`);
  return content as Block[];
}

function pictureOf(block: Block): Part {
  const source = (block.source ?? {}) as { type?: unknown; media_type?: unknown; data?: unknown; url?: unknown };
  if (source.type === "url" && typeof source.url === "string") return { type: "image_url", image_url: { url: source.url } };
  if (source.type === "base64" && typeof source.data === "string" && typeof source.media_type === "string" && PICTURE_TYPE.test(source.media_type)) {
    return { type: "image_url", image_url: { url: `data:${source.media_type};base64,${source.data}` } };
  }
  throw new AnthropicProblem("A picture needs a source of type base64 with its media_type and data, or of type url.");
}

function partsOf(blocks: Block[], where: string): Part[] {
  return blocks.flatMap((block): Part[] => {
    if (THOUGHTS.has(String(block.type))) return [];
    if (block.type === "text" && typeof block.text === "string") return block.text === "" ? [] : [{ type: "text", text: block.text }];
    if (block.type === "image") return [pictureOf(block)];
    const source = block.source as { type?: unknown; data?: unknown } | undefined;
    if (block.type === "document" && source?.type === "text" && typeof source.data === "string") return [{ type: "text", text: source.data }];
    throw new AnthropicProblem(`${where} has a block of type ${String(block.type).slice(0, 40)}, which models here do not read. Send text or pictures.`);
  });
}

function contentOf(parts: Part[]): string {
  if (parts.every((part) => part.type === "text")) return parts.map((part) => part.text).join("");
  return parts as unknown as string;
}

const textIn = (blocks: Block[], where: string): string =>
  partsOf(blocks, where)
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n\n");

function calledIn(blocks: Block[]): ChatToolCall[] {
  return blocks.flatMap((block) => {
    if (block.type !== "tool_use") return [];
    if (typeof block.id !== "string" || typeof block.name !== "string") throw new AnthropicProblem("A tool_use block needs an id and a name.");
    return [{ id: block.id, type: "function", function: { name: block.name, arguments: JSON.stringify(block.input ?? {}) } }];
  });
}

function userTurns(blocks: Block[], where: string): ChatMessage[] {
  const results: ChatMessage[] = [];
  const shown: Part[] = [];
  const rest: Block[] = [];
  for (const block of blocks) {
    if (block.type !== "tool_result") {
      rest.push(block);
      continue;
    }
    if (typeof block.tool_use_id !== "string") throw new AnthropicProblem("A tool_result block needs a tool_use_id.");
    const parts = partsOf(blocksOf(block.content, "A tool_result"), "A tool_result");
    const text = parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
    results.push({ role: "tool", tool_call_id: block.tool_use_id, content: block.is_error === true ? `Error: ${text}` : text });
    shown.push(...parts.filter((part) => part.type === "image_url"));
  }
  const said = [...shown, ...partsOf(rest, where)];
  return said.length > 0 || results.length === 0 ? [...results, { role: "user", content: contentOf(said) }] : results;
}

function turnsOf(message: unknown, at: number): ChatMessage[] {
  const where = `messages.${at}`;
  if (message === null || typeof message !== "object") throw new AnthropicProblem(`${where} must be an object with a role and content.`);
  const { role = "user", content } = message as { role?: unknown; content?: unknown };
  const blocks = blocksOf(content, `${where}.content`);
  if (role === "user") return userTurns(blocks, where);
  if (role === "system") return [{ role, content: textIn(blocks, where) }];
  if (role !== "assistant") throw new AnthropicProblem(`${where} has the role ${String(role).slice(0, 40)}. Use user or assistant.`);
  const calls = calledIn(blocks);
  const words = partsOf(blocks.filter((block) => block.type !== "tool_use"), where);
  return [{ role, content: contentOf(words), ...(calls.length > 0 ? { tool_calls: calls } : {}) }];
}

function toolsOf(tools: unknown): ChatTool[] | undefined {
  if (tools == null) return undefined;
  if (!Array.isArray(tools)) throw new AnthropicProblem("tools must be a list.");
  if (tools.length === 0) return undefined;
  return tools.map((tool: { type?: unknown; name?: unknown; description?: unknown; input_schema?: unknown } | null) => {
    if (typeof tool?.name !== "string" || tool.name === "" || tool.input_schema === null || typeof tool.input_schema !== "object") {
      throw new AnthropicProblem(`The tool ${String(tool?.name ?? tool?.type ?? "").slice(0, 60)} needs a name and an input_schema. Tools that Anthropic runs do not work here.`);
    }
    return { type: "function", function: { name: tool.name, ...(typeof tool.description === "string" ? { description: tool.description } : {}), parameters: tool.input_schema as Record<string, unknown> } };
  });
}

function choiceOf(choice: unknown): Pick<ChatRequest, "tool_choice" | "parallel_tool_calls"> {
  if (choice == null) return {};
  const { type, name, disable_parallel_tool_use: single } = choice as { type?: unknown; name?: unknown; disable_parallel_tool_use?: unknown };
  const alone = single === true ? { parallel_tool_calls: false } : {};
  if (type === "auto" || type === "none") return { tool_choice: type, ...alone };
  if (type === "any") return { tool_choice: "required", ...alone };
  if (type === "tool" && typeof name === "string") return { tool_choice: { type: "function", function: { name } }, ...alone };
  throw new AnthropicProblem("tool_choice must have the type auto, any, none, or tool with a name.");
}

const kindOf = (value: unknown): unknown => (value !== null && typeof value === "object" ? (value as { type?: unknown }).type : undefined);

export function wantsThoughts(body: AnthropicRequest): boolean {
  const kind = kindOf(body.thinking);
  return kind === "enabled" || kind === "adaptive";
}

function formatOf(config: unknown): Pick<ChatRequest, "response_format"> {
  const format = (config as { format?: { type?: unknown; schema?: unknown } } | null | undefined)?.format;
  if (format?.type !== "json_schema" || format.schema === null || typeof format.schema !== "object") return {};
  return { response_format: { type: "json_schema", json_schema: { name: "answer", schema: format.schema as Record<string, unknown> } } };
}

const partsIn = (content: unknown): Part[] => (Array.isArray(content) ? (content as Part[]) : content === "" ? [] : [{ type: "text", text: String(content) }]);

function together(one: ChatMessage, other: ChatMessage): ChatMessage {
  const [before, after] = [partsIn(one.content), partsIn(other.content)];
  const gap: Part[] = before.length > 0 && after.length > 0 ? [{ type: "text", text: "\n\n" }] : [];
  return { role: "user", content: contentOf([...before, ...gap, ...after]) };
}

function inOrder(turns: ChatMessage[]): ChatMessage[] {
  const start = turns.findIndex((turn) => turn.role !== "system");
  const opening = (start === -1 ? turns : turns.slice(0, start)).map((turn) => turn.content).filter((text) => text !== "");
  const ordered: ChatMessage[] = opening.length > 0 ? [{ role: "system", content: opening.join("\n\n") }] : [];
  for (const turn of start === -1 ? [] : turns.slice(start)) {
    const next = turn.role === "system" ? { ...turn, role: "user" } : turn;
    const last = ordered.at(-1);
    if (last?.role === "user" && next.role === "user") ordered[ordered.length - 1] = together(last, next);
    else ordered.push(next);
  }
  return ordered;
}

export function anthropicToChat(body: AnthropicRequest): ChatRequest {
  if (body.messages != null && !Array.isArray(body.messages)) throw new AnthropicProblem("messages must be a list.");
  const system = textIn(blocksOf(body.system, "system"), "system");
  const stops = body.stop_sequences;
  if (stops != null && !(Array.isArray(stops) && stops.every((stop) => typeof stop === "string"))) throw new AnthropicProblem("stop_sequences must be a list of text.");
  const turns = ((body.messages ?? []) as unknown[]).flatMap(turnsOf);
  const tools = toolsOf(body.tools);
  return {
    model: body.model,
    messages: turns.length > 0 ? inOrder([{ role: "system", content: system }, ...turns]) : [],
    stream: Boolean(body.stream),
    max_tokens: body.max_tokens,
    temperature: body.temperature,
    ...(body.top_p != null ? { top_p: body.top_p } : {}),
    ...(body.top_k != null ? { top_k: body.top_k } : {}),
    ...(stops && stops.length > 0 ? { stop: stops as string[] } : {}),
    ...(tools ? { tools, ...choiceOf(body.tool_choice) } : {}),
    ...(kindOf(body.thinking) === "disabled" ? { reasoning_effort: "none" } : {}),
    ...formatOf(body.output_config),
  };
}

function stopReason(finish: unknown, called: boolean): string {
  if (called) return "tool_use";
  return finish === "length" ? "max_tokens" : "end_turn";
}

function inputOf(args: unknown): Record<string, unknown> {
  if (args !== null && typeof args === "object") return args as Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(String(args || "{}"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const callId = (id: unknown, jobId: string, at: number): string => (typeof id === "string" && id !== "" ? id : `toolu_${jobId}_${at}`);

export type Usage = { input_tokens: number; output_tokens: number };
export type Finished = { content?: string | null; reasoning_content?: string | null; tool_calls?: ChatToolCall[] };

export function anthropicMessage(jobId: string, model: string, said: Finished, finish: unknown, usage: Usage, thoughts: boolean) {
  const calls = said.tool_calls ?? [];
  return {
    id: `msg_${jobId}`,
    type: "message" as const,
    role: "assistant" as const,
    model,
    content: [
      ...(thoughts && said.reasoning_content ? [{ type: "thinking" as const, thinking: said.reasoning_content, signature: "" }] : []),
      ...(said.content ? [{ type: "text" as const, text: said.content }] : []),
      ...calls.map((call, at) => ({ type: "tool_use" as const, id: callId(call.id, jobId, at), name: call.function?.name ?? "", input: inputOf(call.function?.arguments) })),
    ],
    stop_reason: stopReason(finish, calls.length > 0),
    stop_sequence: null,
    usage,
  };
}

type OpenBlock = { kind: "text" | "thinking" } | { kind: "tool"; call: number };

const sameBlock = (one: OpenBlock | null, other: OpenBlock): boolean => one?.kind === other.kind && (one.kind !== "tool" || other.kind !== "tool" || one.call === other.call);

export type StreamAsk = { jobId: string; model: string; thoughts: boolean; inputTokens: number; failure: (error: { message?: string; type?: string }) => Record<string, unknown> };

export async function* anthropicEvents(heard: Listening, ask: StreamAsk): AsyncGenerator<string, void, undefined> {
  const { jobId, model } = ask;
  yield namedEvent("message_start", {
    message: { id: `msg_${jobId}`, type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: ask.inputTokens, output_tokens: 0 } },
  });
  let open: OpenBlock | null = null;
  let index = -1;
  let finish: unknown;
  let called = false;
  let characters = 0;
  let usage: Usage | null = null;

  const closed = () => (open?.kind === "thinking" ? namedEvent("content_block_delta", { index, delta: { type: "signature_delta", signature: "" } }) : "") + (open ? namedEvent("content_block_stop", { index }) : "");
  const said = (block: OpenBlock, empty: Record<string, unknown>, delta: Record<string, unknown> | null): string => {
    let events = "";
    if (!sameBlock(open, block)) {
      events = closed();
      index += 1;
      open = block;
      events += namedEvent("content_block_start", { index, content_block: empty });
    }
    return delta ? events + namedEvent("content_block_delta", { index, delta }) : events;
  };

  for await (const next of heard) {
    if (next.kind === "waiting") yield namedEvent("ping", {});
    if (next.kind !== "chunk") continue;
    const { error, choices, usage: told } = next.chunk;
    if (told) usage = { input_tokens: told.prompt_tokens ?? ask.inputTokens, output_tokens: told.completion_tokens ?? 0 };
    if (error) {
      yield `event: error\ndata: ${JSON.stringify(ask.failure(typeof error === "string" ? { message: error } : error))}\n\n`;
      return;
    }
    const delta = choices?.[0]?.delta;
    finish = choices?.[0]?.finish_reason ?? finish;
    const { content, reasoning_content: thought, tool_calls: calls } = delta ?? {};
    if (thought) {
      characters += thought.length;
      yield ask.thoughts ? said({ kind: "thinking" }, { type: "thinking", thinking: "", signature: "" }, { type: "thinking_delta", thinking: thought }) : namedEvent("ping", {});
    }
    if (content) {
      characters += content.length;
      yield said({ kind: "text" }, { type: "text", text: "" }, { type: "text_delta", text: content });
    }
    for (const [at, call] of (calls ?? []).entries()) {
      called = true;
      const number = call.index ?? at;
      const args = call.function?.arguments;
      yield said({ kind: "tool", call: number }, { type: "tool_use", id: callId(call.id, jobId, number), name: call.function?.name ?? "", input: {} }, args ? { type: "input_json_delta", partial_json: typeof args === "string" ? args : JSON.stringify(args) } : null);
    }
  }
  usage ??= { input_tokens: ask.inputTokens, output_tokens: Math.max(1, Math.ceil(characters / 4)) };
  yield closed() + namedEvent("message_delta", { delta: { stop_reason: stopReason(finish, called), stop_sequence: null }, usage }) + namedEvent("message_stop", {});
}
