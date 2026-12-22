const ENDING_TOKENS = 24;
const TOKENS_PER_CALL = 32;
const TEMPLATE_TOKENS = 200;
const TOKENS_PER_MESSAGE = 16;
const TOKENS_PER_TOOL = 48;
const CHARACTERS_PER_TOKEN = 4;
const LONGEST_PLAIN_WORD = 14;
const LEAST_REPORTED = 3;
const PIECES = /([A-Z]?[a-z]+)|([A-Za-z]+)|([^\S ]+|  +)|([\x21-\x7e])|([^\x00-\x7f])/gu;

export function mostTokens(text: string): number {
  let most = 0;
  for (const [piece, word, letters, space, mark] of text.matchAll(PIECES)) {
    if (word) most += word.length <= LONGEST_PLAIN_WORD && /[aeiouy]/i.test(word) ? Math.ceil(word.length / 2) : Math.ceil(word.length * 0.8);
    else if (letters) most += letters.length;
    else if (space) most += Math.min(piece.length, 1 + Math.ceil(piece.length / 4));
    else if (mark) most += 1;
    else most += new TextEncoder().encode(piece).length;
  }
  return most;
}

export function usualTokens(text: string): number {
  let bytes = 0;
  for (const character of text) bytes += character.codePointAt(0)! > 0x7f ? CHARACTERS_PER_TOKEN : 1;
  return Math.ceil(bytes / CHARACTERS_PER_TOKEN);
}

export type Counts = { prompt: number; completion: number };

type Asked = { messages?: unknown; tools?: unknown; response_format?: unknown; max_tokens?: unknown; embedding?: unknown; kind?: unknown };
type Message = { content?: unknown; reasoning_content?: unknown; tool_calls?: unknown };

function wordsIn(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(wordsIn);
  if (value && typeof value === "object") return Object.entries(value).flatMap(([key, inner]) => [key, ...wordsIn(inner)]);
  return value == null ? [] : [String(value)];
}

const isWritten = (messages: unknown): messages is unknown[] =>
  Array.isArray(messages) &&
  messages.every((message) => {
    const content = (message as Message | null)?.content;
    return !Array.isArray(content) || content.every((part) => typeof part === "string" || (part as { type?: unknown } | null)?.type === "text");
  });

const amount = (value: unknown) => (Array.isArray(value) ? value.length : 0);

function believable(told: number, text: string, extra: number): number {
  if (told <= text.length / CHARACTERS_PER_TOKEN + extra || told <= mostTokens(text) + extra) return told;
  return Math.max(1, usualTokens(text));
}

function questionIn(asked: Asked): { text: string; extra: number } | null {
  if (!isWritten(asked.messages)) return null;
  return {
    text: wordsIn([asked.messages, asked.tools, asked.response_format]).join(" "),
    extra: TEMPLATE_TOKENS + asked.messages.length * TOKENS_PER_MESSAGE + amount(asked.tools) * TOKENS_PER_TOOL,
  };
}

function promptOf(asked: Asked, told: number): number {
  const question = questionIn(asked);
  return question ? believable(told, question.text, question.extra) : told;
}

export function mostCounts(asked: Asked, heard: string): { prompt: number | null; completion: number } {
  const question = questionIn(asked);
  return { prompt: question && mostTokens(question.text) + question.extra, completion: mostTokens(heard) + ENDING_TOKENS };
}

export function withinMost(told: Counts, most: { most_prompt_tokens?: number | null; most_completion_tokens?: number | null }): Counts {
  return { prompt: Math.min(told.prompt, most.most_prompt_tokens ?? Infinity), completion: Math.min(told.completion, most.most_completion_tokens ?? Infinity) };
}

export function messageOf(result: unknown): Message | null {
  return (result as { choices?: { message?: Message }[] } | null)?.choices?.[0]?.message ?? null;
}

export function wordsRead(message: Message | null, said: string | null): string {
  const written = said ?? (typeof message?.content === "string" ? message.content : "");
  return [written, ...wordsIn([message?.reasoning_content, message?.tool_calls])].join(" ");
}

export function fairCounts(asked: Asked, result: unknown, said: string | null, told: Counts): Counts {
  const message = messageOf(result);
  if (!message || (asked.kind ?? "chat") !== "chat") return told;
  if (asked.embedding) return { prompt: promptOf(asked, told.prompt), completion: 0 };
  const text = wordsRead(message, said);
  const most = typeof asked.max_tokens === "number" ? asked.max_tokens : Infinity;
  return {
    prompt: promptOf(asked, told.prompt),
    completion: Math.min(most, believable(told.completion, text, ENDING_TOKENS + amount(message.tool_calls) * TOKENS_PER_CALL)),
  };
}

export function usedCounts(asked: Asked, result: unknown, said: string | null, counts: Counts): Counts {
  if (asked.embedding || (asked.kind ?? "chat") !== "chat") return counts;
  const usual = Math.min(typeof asked.max_tokens === "number" ? asked.max_tokens : Infinity, usualTokens(wordsRead(messageOf(result), said)));
  return counts.completion * LEAST_REPORTED < usual ? { ...counts, completion: usual } : counts;
}

export function withCounts(result: unknown, counts: Counts): unknown {
  const usage = (result as { usage?: unknown } | null)?.usage;
  if (!usage || typeof usage !== "object") return result;
  return { ...(result as object), usage: { ...usage, prompt_tokens: counts.prompt, completion_tokens: counts.completion, total_tokens: counts.prompt + counts.completion } };
}
