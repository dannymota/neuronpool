import type { ChatMessage, ChatRequest } from "../types";

const NOT_TEXT = new Set(["type", "role", "model", "kind", "id", "tool_call_id", "audio_id", "audio_b64", "audio_url", "image_url", "input_audio", "voice", "size", "seed", "output_format"]);
const LONG_NUMBER = 9;

type Swap = (text: string) => string;

function parsedObject(text: string): object | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed !== null && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function swapped(value: unknown, swap: Swap, key = ""): unknown {
  if (NOT_TEXT.has(key)) return value;
  if (typeof value === "string") {
    const parsed = key === "arguments" ? parsedObject(value) : null;
    if (!parsed) return value ? swap(value) : value;
    const next = swapped(parsed, swap);
    return next === parsed ? value : JSON.stringify(next);
  }
  if (typeof value === "number") {
    const text = String(value);
    if (text.length < LONG_NUMBER) return value;
    const next = swap(text);
    return next === text ? value : next;
  }
  if (Array.isArray(value)) {
    const next = value.map((item) => swapped(item, swap));
    return next.some((item, index) => item !== value[index]) ? next : value;
  }
  if (value === null || typeof value !== "object") return value;
  const entries = Object.entries(value);
  const next = entries.map(([name, inner]) => [name, swapped(inner, swap, name)] as const);
  return next.some(([, inner], index) => inner !== entries[index]![1]) ? Object.fromEntries(next) : value;
}

function everyText(request: ChatRequest, swap: Swap): ChatRequest {
  const { messages, ...rest } = request;
  return {
    ...(swapped(rest, swap) as Omit<ChatRequest, "messages">),
    messages: messages.map((message) => {
      if (message === null || typeof message !== "object") return message;
      const { content, ...around } = message;
      const next = swapped(around, swap);
      return next === around ? message : ({ ...(next as Omit<ChatMessage, "content">), content } as ChatMessage);
    }),
  };
}

export function textsAround(request: ChatRequest): string[] {
  const texts: string[] = [];
  everyText(request, (text) => {
    texts.push(text);
    return text;
  });
  return texts;
}

export function withTexts(request: ChatRequest, texts: readonly string[]): ChatRequest {
  let at = 0;
  return everyText(request, (text) => texts[at++] ?? text);
}
