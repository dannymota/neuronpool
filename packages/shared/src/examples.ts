import type { TrainingMethod } from "./training";

export type ChatTurn = { role: "system" | "user" | "assistant"; content: string };
export type ExampleCheck = "contains" | "exact" | "number" | "json" | "short";

export type Example =
  | { messages: ChatTurn[]; answer?: string }
  | { system?: string; prompt: string; answer?: string; check?: ExampleCheck }
  | { system?: string; prompt: string; chosen: string; rejected: string }
  | { system?: string; prompt: string; answer: string; good: boolean }
  | { text: string };

export const EXAMPLE_SHAPES = ["answers", "choices", "ratings", "questions", "text"] as const;
export type ExampleShape = (typeof EXAMPLE_SHAPES)[number];

export type ExampleSet = { shape: ExampleShape; examples: Example[]; skipped: number; skippedRows?: number[]; converted?: "windows-1252" };
export type ExampleProblem = "empty" | "unreadable" | "mixed" | "too_few" | "too_many" | "too_large" | "unsupported" | "not_text" | "broken" | "unclosed_quote" | "unknown_columns";
export type FileKind = "zip" | "parquet" | "gzip" | "pdf" | "image" | "binary";
export type ExampleRefusal = { ok: false; error: ExampleProblem; row?: number; reason?: "tool_calls" | FileKind; kinds?: Partial<Record<ExampleShape, number>> };
export type ReadExamples = ({ ok: true } & ExampleSet) | ExampleRefusal;

export const MAX_EXAMPLE_BYTES = 20 * 1024 * 1024;
export const MAX_EXAMPLES = 100_000;
export const MIN_EXAMPLES = 8;

export const METHODS_FOR: Record<ExampleShape, readonly TrainingMethod[]> = {
  answers: ["sft", "grpo", "distill"],
  choices: ["dpo", "orpo", "simpo"],
  ratings: ["kto"],
  questions: ["distill"],
  text: ["pretrain"],
};

const ASKING = ["prompt", "question", "instruction", "query", "user", "problem"];
const ANSWERING = ["answer", "completion", "response", "output", "assistant", "reply", "solution"];
const CHOSEN = ["chosen", "preferred_output", "better", "preferred", "good_answer"];
const REJECTED = ["rejected", "non_preferred_output", "worse", "refused", "bad_answer"];
const RATING = ["good", "label", "rating", "liked", "score"];
const LABELS = ["label", "sentiment", "class"];
const TALKS = ["messages", "conversations", "conversation"];
const CHECKS: readonly ExampleCheck[] = ["contains", "exact", "number", "json", "short"];
const ROLES: Record<string, ChatTurn["role"]> = { system: "system", developer: "system", user: "user", human: "user", assistant: "assistant", gpt: "assistant", bot: "assistant", model: "assistant" };
const TOOL_ROLES = new Set(["tool", "function", "ipython", "observation", "function_call", "tool_call"]);
const YES = new Set(["true", "1", "yes", "good", "up", "liked", "positive"]);
const NO = new Set(["false", "0", "-1", "no", "bad", "down", "disliked", "negative"]);
const WHOLE_MAX = 1_000_000;
const MOST_OF_ANOTHER_KIND = 0.2;
const ROWS_NAMED = 5;

type Row = Record<string, unknown>;
type Read = { shape: ExampleShape; example: Example };

const keyOf = (name: string) => name.trim().toLowerCase().replace(/\s+/g, "_");
const isRow = (value: unknown): value is Row => typeof value === "object" && value !== null && !Array.isArray(value);

function plain(row: Row): Row {
  const out: Row = {};
  for (const name in row) {
    const key = keyOf(name);
    if (!(key in out)) out[key] = row[name];
  }
  return out;
}

function partsText(value: unknown[]): string | null {
  let text = "";
  for (const part of value) {
    if (typeof part === "string") text += part;
    else if (isRow(part) && !("role" in part) && !("from" in part) && typeof part.text === "string" && (part.type === undefined || part.type === "text" || part.type === "input_text" || part.type === "output_text")) text += part.text;
    else return null;
  }
  return text.trim() ? text.trim() : null;
}

const LONE_HALF = /\p{Surrogate}/gu;
const wellFormed = <T extends string | null>(text: T) => (text?.replace(LONE_HALF, "\uFFFD") ?? null) as T;

const words = (value: unknown): string | null => {
  if (typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.length > 0 ? wellFormed(partsText(value)) : null;
  return typeof value === "string" && value.trim() ? wellFormed(value.trim()) : null;
};

function first(row: Row, names: readonly string[]): string | null {
  for (const name of names) {
    const found = words(row[name]);
    if (found) return found;
  }
  return null;
}

const called = (value: unknown) => value != null && value !== "" && !(Array.isArray(value) && value.length === 0);

function usesTools(value: unknown): boolean {
  if (!Array.isArray(value)) return false;
  return value.some((item) => {
    if (!isRow(item)) return false;
    const turn = plain(item);
    return TOOL_ROLES.has(String(turn.role ?? turn.from ?? "").toLowerCase()) || called(turn.tool_calls) || called(turn.function_call);
  });
}

function turnsOf(value: unknown): ChatTurn[] | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const turns: ChatTurn[] = [];
  for (const item of value) {
    if (!isRow(item)) return null;
    const turn = plain(item);
    const role = ROLES[String(turn.role ?? turn.from ?? "").toLowerCase()];
    if (!role) return null;
    const content = words(turn.content ?? turn.value ?? turn.text);
    if (content) turns.push({ role, content });
  }
  return turns.length > 0 ? turns : null;
}

function lastAnswer(value: unknown): { before: ChatTurn[]; answer: string } | null {
  const turns = turnsOf(value);
  const last = turns?.at(-1);
  if (!turns || last?.role !== "assistant") return null;
  return { before: turns.slice(0, -1), answer: last.content };
}

function said(row: Row, names: readonly string[]): { answer: string; before: ChatTurn[] } | null {
  for (const name of names) {
    const flat = words(row[name]);
    if (flat) return { answer: flat, before: [] };
    const talk = lastAnswer(row[name]);
    if (talk) return talk;
  }
  return null;
}

function ratingOf(row: Row): boolean | null {
  for (const name of RATING) {
    const value = row[name];
    if (typeof value === "boolean") return value;
    const stated = String(value ?? "").trim().toLowerCase();
    if (YES.has(stated)) return true;
    if (NO.has(stated)) return false;
  }
  return null;
}

function talkOf(row: Row): unknown {
  for (const name of TALKS) if (Array.isArray(row[name])) return row[name];
  if (isRow(row.input)) {
    const inner = plain(row.input);
    if (Array.isArray(inner.messages)) return inner.messages;
  }
  return undefined;
}

function asked(row: Row, before: ChatTurn[] = []): { system?: string; prompt: string } | null {
  const question = first(row, ASKING) ?? before.filter((turn) => turn.role === "user").at(-1)?.content ?? null;
  if (!question) return null;
  const extra = ("instruction" in row ? words(row.input) : null) ?? words(row.context) ?? words(row.passage);
  const system = words(row.system) ?? before.find((turn) => turn.role === "system")?.content ?? null;
  return { ...(system ? { system } : {}), prompt: extra ? `${question}\n\n${extra}` : question };
}

export function rowUsesTools(raw: Row): boolean {
  const row = plain(raw);
  if (usesTools(talkOf(row))) return true;
  return ["prompt", ...ANSWERING, ...CHOSEN, ...REJECTED].some((name) => usesTools(row[name]));
}

export function readExample(raw: Row): Read | null {
  const row = plain(raw);
  const better = said(row, CHOSEN);
  const worse = said(row, REJECTED);
  const leading = turnsOf(row.prompt);
  const talk = turnsOf(talkOf(row));
  if (better && worse) {
    const before = better.before.length > 0 ? better.before : (talk ?? leading ?? []);
    const question = asked(row, before);
    const system = words(row.system) ?? before.find((turn) => turn.role === "system")?.content ?? null;
    return { shape: "choices", example: { ...(question ?? { ...(system ? { system } : {}), prompt: "" }), chosen: better.answer, rejected: worse.answer } };
  }
  const flat = leading ? first(row, ANSWERING) : null;
  const reply = turnsOf(ANSWERING.map((name) => row[name]).find(Array.isArray)) ?? (flat ? [{ role: "assistant" as const, content: flat }] : []);
  const turns = talk ?? (leading ? [...leading, ...reply] : null);
  if (turns) {
    if (turns.at(-1)!.role !== "assistant") return turns.some((turn) => turn.role === "user") ? { shape: "questions", example: { messages: turns } } : null;
    const good = ratingOf(row);
    const prompt = turns.filter((turn) => turn.role === "user").at(-1)?.content;
    const system = turns.find((turn) => turn.role === "system")?.content;
    if (good !== null && prompt) return { shape: "ratings", example: { ...(system ? { system } : {}), prompt, answer: turns.at(-1)!.content, good } };
    return turns.some((turn) => turn.role === "user") ? { shape: "answers", example: { messages: turns } } : null;
  }
  const question = asked(row, leading ?? []);
  const answer = first(row, ANSWERING);
  if (question && answer) {
    const good = ratingOf(row);
    if (good !== null) return { shape: "ratings", example: { ...question, answer, good } };
    const check = CHECKS.find((name) => name === row.check);
    return { shape: "answers", example: { ...question, answer, ...(check ? { check } : {}) } };
  }
  if (question) return { shape: "questions", example: question };
  const given = words(row.input);
  if (given && answer) return { shape: "answers", example: { prompt: given, answer } };
  const text = first(row, ["text", "content", "document"]);
  const label = first(row, LABELS);
  if (text && label) return { shape: "answers", example: { prompt: text, answer: label } };
  return text ? { shape: "text", example: { text } } : null;
}

export function readTable(source: string, separator: string, limit = Number.POSITIVE_INFINITY): Row[] | "many" | { unclosed: number } {
  const rows: Row[] = [];
  let names: string[] | null = null;
  let cells: string[] = [];
  let at = 0;
  const size = source.length;
  const close = (): boolean => {
    if (!names) names = cells.map(keyOf);
    else if (cells.some((value) => value.trim())) {
      const row: Row = {};
      for (let index = 0; index < names.length; index += 1) row[names[index]!] = cells[index] ?? "";
      rows.push(row);
    }
    cells = [];
    return rows.length <= limit;
  };
  while (at <= size) {
    let cell = "";
    if (source[at] === '"') {
      const opened = names ? rows.length + 1 : 0;
      at += 1;
      for (;;) {
        const quote = source.indexOf('"', at);
        if (quote === -1) return { unclosed: opened };
        cell += source.slice(at, quote);
        at = quote + 1;
        if (source[at] !== '"') break;
        cell += '"';
        at += 1;
      }
    }
    if (cell.includes("\n") && at < size && source[at] !== separator && source[at] !== "\n" && source[at] !== "\r") return { unclosed: names ? rows.length + 1 : 0 };
    let end = at;
    while (end < size && source[end] !== separator && source[end] !== "\n") end += 1;
    cell += source.slice(at, end);
    at = end;
    if (at >= size) {
      if (cell || cells.length > 0) {
        cells.push(cell.replace(/\r$/, ""));
        if (!close()) return "many";
      }
      break;
    }
    if (source[at] === separator) cells.push(cell);
    else {
      cells.push(cell.replace(/\r$/, ""));
      if (!close()) return "many";
    }
    at += 1;
  }
  return rows;
}

const KNOWN = [...ASKING, ...ANSWERING, ...CHOSEN, "text", "input"];
const namesKnown = (line: string) => KNOWN.some((name) => new RegExp(`(^|[,;\\t"\\s])${name}([,;\\t"\\s]|$)`, "i").test(line));
const YAML_LIST = new RegExp(`^(?:---\\s*\\n)?\\s*-\\s+["']?(?:${[...KNOWN, ...TALKS].join("|")})["']?\\s*:`, "i");
const SEPARATORS = ["\t", ";", ","];
const cellsIn = (line: string, separator: string) => line.split(separator).length;

function separatorOf(head: string): string | null {
  if (!namesKnown(head)) return null;
  const [best] = SEPARATORS.filter((mark) => head.includes(mark)).sort((a, b) => cellsIn(head, b) - cellsIn(head, a));
  return best ?? null;
}

function looksLikeTable(source: string): boolean {
  const lines = source.slice(0, 20_000).split("\n").filter((line) => line.trim()).slice(0, MIN_EXAMPLES + 1);
  const head = lines[0]!;
  if (lines.length <= MIN_EXAMPLES) return false;
  return SEPARATORS.some((mark) => {
    const names = head.trim().split(mark);
    return names.length > 1 && names.every((name) => /^"?[\p{L}\p{N}_][\p{L}\p{N}_ .-]{0,30}"?$/u.test(name)) && lines.every((line) => cellsIn(line, mark) === names.length);
  });
}

function parsed(source: string): unknown {
  try {
    return JSON.parse(source);
  } catch {
    return undefined;
  }
}

function scan(source: string): { end: number; list: number } | null {
  let depth = 0;
  let list = -1;
  let quoted = false;
  for (let at = 0; at < source.length; at += 1) {
    const code = source.charCodeAt(at);
    if (quoted) {
      if (code === 92) at += 1;
      else if (code === 34) quoted = false;
    } else if (code === 34) quoted = true;
    else if (code === 123 || code === 91) {
      if (code === 91 && depth === 1 && list === -1) list = at;
      depth += 1;
    } else if (code === 125 || code === 93) {
      depth -= 1;
      if (depth === 0) return { end: at + 1, list };
      if (depth < 0) return null;
    }
  }
  return null;
}

function itemsOf(source: string, open: number, limit: number): Array<Row | null> | "many" | { broken: number } {
  const rows: Array<Row | null> = [];
  let depth = 0;
  let quoted = false;
  let start = open + 1;
  for (let at = open; at < source.length; at += 1) {
    const code = source.charCodeAt(at);
    if (quoted) {
      if (code === 92) at += 1;
      else if (code === 34) quoted = false;
      continue;
    }
    if (code === 34) quoted = true;
    else if (code === 123 || code === 91) depth += 1;
    else if (code === 125 || code === 93 || (code === 44 && depth === 1)) {
      if (code !== 44) depth -= 1;
      if (depth > 0 && code !== 44) continue;
      const piece = source.slice(start, at).trim();
      start = at + 1;
      if (piece) {
        const item = parsed(piece);
        if (item === undefined) return { broken: rows.length + 1 };
        rows.push(isRow(item) ? item : null);
        if (rows.length > limit) return "many";
      }
      if (depth === 0) return rows;
    }
  }
  return { broken: rows.length + 1 };
}

function linesOf(source: string, limit: number): Array<Row | null> | "many" {
  const rows: Array<Row | null> = [];
  let at = 0;
  while (at < source.length) {
    let end = source.indexOf("\n", at);
    if (end === -1) end = source.length;
    const line = source.slice(at, end).trim();
    at = end + 1;
    if (!line) continue;
    const row = parsed(line);
    rows.push(isRow(row) ? row : null);
    if (rows.length > limit) return "many";
  }
  return rows.some((row) => row !== null) ? rows : [];
}

type Found = { rows: Array<Row | null> } | { text: string } | { broken: number } | { unclosed: number } | { unknown: true } | "many";

const asRows = (rows: Array<Row | null> | "many" | { broken: number } | { unclosed: number }): Found => (Array.isArray(rows) ? { rows } : rows);

function rowsIn(source: string, limit: number): Found {
  if (source.startsWith("[")) {
    const whole = scan(source);
    const rows = whole && whole.end < source.length ? { broken: 0 } : itemsOf(source, 0, limit);
    if (Array.isArray(rows) || rows === "many" || /^\[\s*\{/.test(source)) return asRows(rows);
  }
  if (source.startsWith("{")) {
    const whole = scan(source);
    if (!whole || whole.end < source.length) return asRows(linesOf(source, limit));
    const one = source.length <= WHOLE_MAX ? parsed(source) : undefined;
    if (isRow(one) && (whole.list === -1 || rowUsesTools(one) || readExample(one))) return { rows: [one] };
    return whole.list === -1 ? { rows: [] } : asRows(itemsOf(source, whole.list, limit));
  }
  if (YAML_LIST.test(source)) return { rows: [] };
  const stated = /^"?sep=([,;\t])"?[ \t]*\r?\n/i.exec(source);
  const table = stated ? source.slice(stated[0].length) : source;
  const separator = stated?.[1] ?? separatorOf(table.split("\n", 1)[0]!);
  if (separator) return asRows(readTable(table, separator, limit));
  return looksLikeTable(source) ? { unknown: true } : { text: source };
}

const LONGEST_PASSAGE = 2_000;

function cutUp(source: string): Example[] {
  const examples: Example[] = [];
  for (let at = 0; at < source.length; ) {
    let end = Math.min(source.length, at + LONGEST_PASSAGE);
    if (end < source.length) {
      const breaks = [source.lastIndexOf("\n", end), source.lastIndexOf(" ", end)].find((found) => found > at + LONGEST_PASSAGE / 2);
      if (breaks) end = breaks;
      else if (/[\uD800-\uDBFF]/.test(source[end - 1]!)) end -= 1;
    }
    const text = source.slice(at, end).trim();
    if (text) examples.push({ text });
    at = end;
  }
  return examples;
}

function passages(source: string, limit: number): Example[] {
  const gap = /\n\s*\n/g;
  const each = (work: (part: string) => void) => {
    let at = 0;
    gap.lastIndex = 0;
    for (;;) {
      const found = gap.exec(source);
      const part = source.slice(at, found ? found.index : source.length).trim();
      if (part) work(part);
      if (!found) return;
      at = found.index + found[0].length;
    }
  };
  let count = 0;
  each(() => {
    count += 1;
  });
  if (count === 1) return cutUp(source);
  const together = Math.max(1, Math.ceil(count / limit));
  const examples: Example[] = [];
  let held: string[] = [];
  each((part) => {
    if (together === 1) examples.push({ text: part });
    else {
      held.push(part);
      if (held.length === together) {
        examples.push({ text: held.join("\n\n") });
        held = [];
      }
    }
  });
  if (held.length > 0) examples.push({ text: held.join("\n\n") });
  return examples;
}

export function readExamples(file: string): ReadExamples {
  const source = file.replace(/^\uFEFF/, "").trim();
  if (!source) return { ok: false, error: "empty" };
  if (source.length > MAX_EXAMPLE_BYTES) return { ok: false, error: "too_large" };
  const found = rowsIn(source, MAX_EXAMPLES);
  if (found === "many") return { ok: false, error: "too_many" };
  if ("unknown" in found) return { ok: false, error: "unknown_columns" };
  if ("broken" in found) return { ok: false, error: "broken", ...(found.broken ? { row: found.broken } : {}) };
  if ("unclosed" in found) return { ok: false, error: "unclosed_quote", ...(found.unclosed ? { row: found.unclosed } : {}) };
  if ("text" in found) return { ok: true, shape: "text", examples: passages(found.text, MAX_EXAMPLES), skipped: 0 };
  const counts = new Map<ExampleShape, number>();
  const read: Array<Read | null> = [];
  for (let index = 0; index < found.rows.length; index += 1) {
    const row = found.rows[index];
    if (row && rowUsesTools(row)) return { ok: false, error: "unsupported", row: index + 1, reason: "tool_calls" };
    const item = row ? readExample(row) : null;
    read.push(item);
    if (item) counts.set(item.shape, (counts.get(item.shape) ?? 0) + 1);
  }
  const [shape, size] = [...counts].sort((a, b) => b[1] - a[1])[0] ?? [null, 0];
  if (!shape) return { ok: false, error: "unreadable" };
  const readable = [...counts.values()].reduce((sum, count) => sum + count, 0);
  if (readable - size > readable * MOST_OF_ANOTHER_KIND) return { ok: false, error: "mixed", kinds: Object.fromEntries(counts) };
  if (readable < read.length / 2) return { ok: false, error: "unreadable" };
  const examples = read.flatMap((item) => (item?.shape === shape ? [item.example] : []));
  if (shape !== "text" && examples.length < MIN_EXAMPLES) return { ok: false, error: "too_few" };
  const skipped = read.length - examples.length;
  return { ok: true, shape, examples, skipped, ...(skipped > 0 ? { skippedRows: read.flatMap((item, index) => (item?.shape === shape ? [] : [index + 1])).slice(0, ROWS_NAMED) } : {}) };
}

const FILE_STARTS: ReadonlyArray<readonly [readonly number[], FileKind]> = [
  [[0x50, 0x4b, 0x03, 0x04], "zip"],
  [[0x50, 0x41, 0x52, 0x31], "parquet"],
  [[0x1f, 0x8b], "gzip"],
  [[0x25, 0x50, 0x44, 0x46], "pdf"],
  [[0x89, 0x50, 0x4e, 0x47], "image"],
  [[0xff, 0xd8, 0xff], "image"],
];
const CONTROL = /[\u0000-\u0008\u000E-\u001A\u001C-\u001F]/;

function decoded(bytes: Uint8Array): { text: string; converted?: "windows-1252" } {
  const wide = bytes[0] === 0xff && bytes[1] === 0xfe ? "utf-16le" : bytes[0] === 0xfe && bytes[1] === 0xff ? "utf-16be" : null;
  if (wide) return { text: new TextDecoder(wide).decode(bytes) };
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(bytes) };
  } catch {
    return { text: new TextDecoder("windows-1252").decode(bytes), converted: "windows-1252" };
  }
}

export function readExampleFile(bytes: Uint8Array): ReadExamples {
  if (bytes.byteLength > MAX_EXAMPLE_BYTES) return { ok: false, error: "too_large" };
  const kind = FILE_STARTS.find(([start]) => start.every((value, at) => bytes[at] === value))?.[1];
  if (kind) return { ok: false, error: "not_text", reason: kind };
  const { text, converted } = decoded(bytes);
  if (CONTROL.test(text)) return { ok: false, error: "not_text", reason: "binary" };
  const found = readExamples(text);
  return found.ok && converted ? { ...found, converted } : found;
}

export function examplesFor(method: TrainingMethod, examples: readonly Example[]): Example[] {
  if (method !== "grpo" && method !== "distill") return [...examples];
  return examples.map((example) => {
    if (!("messages" in example) || example.messages.at(-1)?.role !== "assistant") return example;
    const system = example.messages.find((turn) => turn.role === "system")?.content;
    const before = example.messages.slice(0, -1).filter((turn) => turn.role !== "system");
    if (before.length === 1) return { ...(system ? { system } : {}), prompt: before[0]!.content, answer: example.messages.at(-1)!.content };
    return { messages: example.messages.slice(0, -1), answer: example.messages.at(-1)!.content };
  });
}

export function writeExamples(examples: readonly Example[]): string {
  return examples.map((example) => JSON.stringify(example)).join("\n");
}
