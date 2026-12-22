import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { examplesFor, MAX_EXAMPLES, readExampleFile, readExamples, type Example, type ExampleShape } from "@neuronpool/shared";
import { seeded } from "../test-helpers";
import { draftOf, readyDraft } from "./plan";

type Case = { system: string | null; question: string; answer: string; worse: string; good: boolean };
type Format = { name: string; shape: ExampleShape; file: (cases: Case[], random: () => number) => string; expect: (item: Case) => Example };

const BITS = ["pool", "heats", "water", "{", "}", "[", "]", ",", '"quoted"', "it's", "naïve", "数", "a\\b", ":", "42", "]}", "\ttab", "end."];

function phrase(random: () => number, tag: string): string {
  const count = 1 + Math.floor(random() * 7);
  const parts = Array.from({ length: count }, () => BITS[Math.floor(random() * BITS.length)]!);
  if (random() < 0.2) parts.splice(1, 0, "line\nbreak");
  return `${tag} ${parts.join(" ")}`.trim();
}

const makeCases = (random: () => number, count: number): Case[] =>
  Array.from({ length: count }, (_, index) => ({
    system: random() < 0.5 ? phrase(random, `s${index}`) : null,
    question: phrase(random, `q${index}`),
    answer: phrase(random, `a${index}`),
    worse: phrase(random, `w${index}`),
    good: random() < 0.5,
  }));

const lines = (rows: unknown[]) => rows.map((row) => JSON.stringify(row)).join("\n");
const before = (item: Case, role = "system") => [...(item.system ? [{ role, content: item.system }] : []), { role: "user", content: item.question }];
const chat = (item: Case): Example => ({ messages: [...(item.system ? [{ role: "system" as const, content: item.system }] : []), { role: "user", content: item.question }, { role: "assistant", content: item.answer }] });
const choice = (item: Case): Example => ({ ...(item.system ? { system: item.system } : {}), prompt: item.question, chosen: item.answer, rejected: item.worse });
const cell = (text: string) => `"${text.replaceAll('"', '""')}"`;
const halves = (text: string, random: () => number) => {
  const at = Math.floor(random() * (text.length + 1));
  return [{ type: "text", text: text.slice(0, at) }, { type: "text", text: text.slice(at) }];
};

const FORMATS: Format[] = [
  { name: "TRL conversational preference", shape: "choices", file: (cases) => lines(cases.map((item) => ({ prompt: before(item), chosen: [{ role: "assistant", content: item.answer }], rejected: [{ role: "assistant", content: item.worse }] }))), expect: choice },
  { name: "TRL implicit-prompt preference", shape: "choices", file: (cases) => lines(cases.map((item) => ({ chosen: item.answer, rejected: item.worse }))), expect: (item) => ({ prompt: "", chosen: item.answer, rejected: item.worse }) },
  { name: "TRL conversational prompt and completion", shape: "answers", file: (cases) => lines(cases.map((item) => ({ prompt: before(item), completion: [{ role: "assistant", content: item.answer }] }))), expect: chat },
  { name: "TRL conversational ratings", shape: "ratings", file: (cases) => lines(cases.map((item) => ({ prompt: before(item), completion: [{ role: "assistant", content: item.answer }], label: item.good }))), expect: (item) => ({ ...(item.system ? { system: item.system } : {}), prompt: item.question, answer: item.answer, good: item.good }) },
  { name: "OpenAI preference", shape: "choices", file: (cases) => lines(cases.map((item) => ({ input: { messages: before(item, "developer") }, preferred_output: [{ role: "assistant", content: item.answer }], non_preferred_output: [{ role: "assistant", content: item.worse }] }))), expect: choice },
  { name: "chat with an empty system turn", shape: "answers", file: (cases) => lines(cases.map((item) => ({ messages: [{ role: "system", content: "" }, ...before(item), { role: "assistant", content: item.answer }] }))), expect: chat },
  { name: "chat with a developer turn and content parts", shape: "answers", file: (cases, random) => lines(cases.map((item) => ({ messages: [...(item.system ? [{ role: "developer", content: halves(item.system, random) }] : []), { role: "user", content: halves(item.question, random) }, { role: "assistant", content: [{ type: "text", text: item.answer }] }] }))), expect: chat },
  { name: "capitalized prompt and completion", shape: "answers", file: (cases, random) => lines(cases.map((item) => (random() < 0.5 ? { Prompt: item.question, Completion: item.answer } : { Question: item.question, Answer: item.answer }))), expect: (item) => ({ prompt: item.question, answer: item.answer }) },
  { name: "ShareGPT", shape: "answers", file: (cases) => lines(cases.map((item) => ({ conversations: [...(item.system ? [{ from: "system", value: item.system }] : []), { from: "human", value: item.question }, { from: "gpt", value: item.answer }] }))), expect: chat },
  { name: "CSV", shape: "answers", file: (cases, random) => [random() < 0.5 ? "Prompt,Answer" : "question,response", ...cases.map((item) => `${cell(item.question)},${cell(item.answer)}`)].join(random() < 0.5 ? "\n" : "\r\n"), expect: (item) => ({ prompt: item.question, answer: item.answer }) },
  { name: "TSV", shape: "choices", file: (cases) => ["prompt\tchosen\trejected", ...cases.map((item) => [item.question, item.answer, item.worse].map(cell).join("\t"))].join("\n"), expect: (item) => ({ prompt: item.question, chosen: item.answer, rejected: item.worse }) },
  { name: "a JSON list", shape: "answers", file: (cases) => JSON.stringify(cases.map((item) => ({ prompt: item.question, answer: item.answer })), null, 2), expect: (item) => ({ prompt: item.question, answer: item.answer }) },
  { name: "a JSON list inside an object", shape: "answers", file: (cases, random) => JSON.stringify({ name: "set [1]", rows: cases.map((item) => ({ instruction: item.question, output: item.answer })) }, null, random() < 0.5 ? 2 : 0), expect: (item) => ({ prompt: item.question, answer: item.answer }) },
];

describe("reading uploaded examples", () => {
  it.each(Array.from({ length: 78 }, (_, index) => 401 + index))("recovers every row from each common format (seed %i)", (seed) => {
    const random = seeded(seed);
    const format = FORMATS[seed % FORMATS.length]!;
    const cases = makeCases(random, 8 + Math.floor(random() * 30));
    const found = readExamples(`${random() < 0.3 ? "\uFEFF" : ""}${format.file(cases, random)}${random() < 0.5 ? "\n" : ""}`);
    if (!found.ok) throw new Error(`${format.name}: ${found.error}`);
    expect(found.shape, format.name).toBe(format.shape);
    expect(found.skipped).toBe(0);
    expect(found.examples, format.name).toEqual(cases.map(format.expect));

    const draft = draftOf(found);
    for (const method of ["sft", "grpo", "distill", "dpo", "kto"] as const) {
      const fits = (format.shape === "answers" && ["sft", "grpo", "distill"].includes(method)) || (format.shape === "choices" && method === "dpo") || (format.shape === "ratings" && method === "kto");
      if (!fits) {
        expect(() => readyDraft(method, draft)).toThrow();
        continue;
      }
      const ready = readyDraft(method, draft);
      expect(ready.count).toBe(cases.length);
      const back = new TextDecoder().decode(ready.text).split("\n").map((line) => JSON.parse(line));
      expect(back).toEqual(examplesFor(method, found.examples));
    }
    expect(readyDraft("sft", new TextEncoder().encode(lines(cases.map((item) => ({ prompt: item.question, answer: item.answer }))))).count).toBe(cases.length);
  });

  it.each([481, 482, 483, 484, 485, 486, 487, 488])("names the row that calls a tool (seed %i)", (seed) => {
    const random = seeded(seed);
    const cases = makeCases(random, 10 + Math.floor(random() * 20));
    const at = Math.floor(random() * cases.length);
    const tool = [
      { messages: [{ role: "user", content: "weather?" }, { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "weather", arguments: "{}" } }] }, { role: "tool", tool_call_id: "c1", content: "sunny" }, { role: "assistant", content: "Sunny." }] },
      { messages: [{ role: "user", content: "weather?" }, { role: "assistant", content: "", function_call: { name: "weather", arguments: "{}" } }, { role: "function", name: "weather", content: "sunny" }] },
      { prompt: [{ role: "user", content: "weather?" }], completion: [{ role: "assistant", tool_calls: [{ id: "c1" }] }] },
      { input: { messages: [{ role: "user", content: "x" }, { role: "tool", content: "y" }] }, preferred_output: [{ role: "assistant", content: "a" }], non_preferred_output: [{ role: "assistant", content: "b" }] },
    ][seed % 4]!;
    const rows: unknown[] = cases.map((item) => ({ messages: [...before(item), { role: "assistant", content: item.answer, tool_calls: [] }] }));
    rows.splice(at, 0, tool);
    const file = seed % 2 === 0 ? lines(rows) : JSON.stringify(rows);
    expect(readExamples(file)).toEqual({ ok: false, error: "unsupported", row: at + 1, reason: "tool_calls" });
    rows.splice(at, 1);
    expect(readExamples(lines(rows))).toMatchObject({ ok: true, shape: "answers", skipped: 0 });
  });

  it("keeps rows with a turn it cannot read out, and says how many", () => {
    const random = seeded(491);
    const cases = makeCases(random, 12);
    const rows: unknown[] = cases.map((item) => ({ messages: [...before(item), { role: "assistant", content: item.answer }] }));
    rows[3] = { messages: [{ role: "narrator", content: "x" }, { role: "assistant", content: "y" }] };
    rows[7] = { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "https://example.com/a.png" } }] }, { role: "assistant", content: "y" }] };
    expect(readExamples(lines(rows))).toMatchObject({ ok: true, shape: "answers", skipped: 2 });
  });
});

describe("large uploads", () => {
  const over = MAX_EXAMPLES + 1;
  const row = (index: number) => ({ prompt: `q${index}`, answer: `a${index}` });
  const many = (count: number) => Array.from({ length: count }, (_, index) => row(index));
  const files: Record<string, (count: number) => string> = {
    CSV: (count) => `prompt,answer\n${many(count).map((item) => `${item.prompt},${item.answer}`).join("\n")}`,
    TSV: (count) => `prompt\tanswer\n${many(count).map((item) => `${item.prompt}\t${item.answer}`).join("\n")}`,
    "JSON Lines": (count) => lines(many(count)),
    "a JSON list": (count) => JSON.stringify(many(count)),
    "a JSON list inside an object": (count) => JSON.stringify({ rows: many(count) }),
  };

  it.each(Object.keys(files))("refuses %s one row past the limit and reads it at the limit", (name) => {
    expect(readExamples(files[name]!(over))).toEqual({ ok: false, error: "too_many" });
    const full = readExamples(files[name]!(MAX_EXAMPLES));
    if (!full.ok) throw new Error(full.error);
    expect(full.examples.length).toBe(MAX_EXAMPLES);
    expect(full.examples[MAX_EXAMPLES - 1]).toEqual(row(MAX_EXAMPLES - 1));
  });

  it.each([501, 502, 503])("groups plain text into at most the limit without losing a word (seed %i)", (seed) => {
    const random = seeded(seed);
    const count = MAX_EXAMPLES + 1 + Math.floor(random() * 2 * MAX_EXAMPLES);
    const parts = Array.from({ length: count }, (_, index) => `p${index} ${random() < 0.1 ? "two\nlines" : "one"}`);
    const found = readExamples(parts.join(random() < 0.5 ? "\n\n" : "\n \n\n"));
    if (!found.ok) throw new Error(found.error);
    expect(found.shape).toBe("text");
    expect(found.examples.length).toBeLessThanOrEqual(MAX_EXAMPLES);
    expect(found.examples.length).toBeGreaterThan(MAX_EXAMPLES / 3);
    expect(found.examples.map((example) => (example as { text: string }).text).join("\n\n")).toBe(parts.join("\n\n"));
  });

  it.each([511, 512, 513, 514])("cuts long text without blank lines at line ends, keeping every word (seed %i)", (seed) => {
    const random = seeded(seed);
    const between = [" ", "\n", ""][seed % 3]!;
    const words = Array.from({ length: 3_000 + Math.floor(random() * 3_000) }, (_, at) => `w${at}${random() < 0.2 ? "🦊" : ""}${between === " " && random() < 0.1 ? "\n" : between}`);
    const source = words.join("").trim();
    const found = readExamples(source);
    if (!found.ok) throw new Error(found.error);
    const parts = found.examples.map((example) => (example as { text: string }).text);
    expect(parts.length).toBeGreaterThan(3);
    expect(parts.every((part) => part.length <= 2_000 && !part.includes("\uFFFD") && new TextDecoder().decode(new TextEncoder().encode(part)) === part)).toBe(true);
    expect(parts.join("").replace(/\s/g, "")).toBe(source.replace(/\s/g, ""));
    if (between) expect(parts.join(" ").split(/\s+/)).toEqual(source.split(/\s+/));
    expect(readExamples("A short poem.\nTwo lines.")).toMatchObject({ examples: [{ text: "A short poem.\nTwo lines." }] });
  });

  it("stays inside a 128 MB heap for a million rows and a million paragraphs", { timeout: 120_000 }, () => {
    const reader = fileURLToPath(new URL("../../../../packages/shared/src/examples.ts", import.meta.url));
    const root = fileURLToPath(new URL("../../../../", import.meta.url));
    const script = `
      const { readExamples, writeExamples } = await import(${JSON.stringify(reader)});
      const heap = (await import("node:v8")).getHeapStatistics().heap_size_limit / 1048576;
      const csv = readExamples("prompt,answer\\n" + "what is this,it is that\\n".repeat(700000));
      const jsonl = readExamples('{"prompt":"what is this","answer":"it is that"}\\n'.repeat(400000));
      const text = readExamples("some words here\\n\\n".repeat(1000000));
      const bytes = new TextEncoder().encode(writeExamples(text.examples)).byteLength;
      console.log(JSON.stringify({ heap, csv: csv.error, jsonl: jsonl.error, text: text.examples.length, bytes }));
    `;
    const out = execFileSync(process.execPath, ["--max-old-space-size=128", "--import", "tsx", "--input-type=module", "-e", script], { cwd: root, encoding: "utf8", timeout: 100_000 });
    const result = JSON.parse(out.trim().split("\n").at(-1)!);
    expect(result.heap).toBeLessThan(256);
    expect(result.csv).toBe("too_many");
    expect(result.jsonl).toBe("too_many");
    expect(result.text).toBe(MAX_EXAMPLES);
    expect(result.bytes).toBeGreaterThan(17_000_000);
  });
});

describe("files that are not what they seem", () => {
  const utf8 = (text: string) => new TextEncoder().encode(text);
  const wide = (text: string, big: boolean) => {
    const bytes = new Uint8Array(2 + text.length * 2);
    const view = new DataView(bytes.buffer);
    view.setUint16(0, 0xfeff, !big);
    for (let at = 0; at < text.length; at += 1) view.setUint16(2 + at * 2, text.charCodeAt(at), !big);
    return bytes;
  };
  const latin = (text: string) => Uint8Array.from(text, (letter) => letter.charCodeAt(0));
  const rows = (count: number, from = 0) => Array.from({ length: count }, (_, at) => ({ prompt: `Où est ${at + from}`, answer: `café ${at + from}` }));
  const csv = (count: number, mark = ",") => [`prompt${mark}answer`, ...rows(count).map((row) => `${row.prompt}${mark}${row.answer}`)].join("\n");

  it("names the kind of a file that holds no text", () => {
    const starts: Array<[number[], string]> = [[[0x50, 0x4b, 3, 4], "zip"], [[0x50, 0x41, 0x52, 0x31], "parquet"], [[0x1f, 0x8b, 8], "gzip"], [[0x25, 0x50, 0x44, 0x46, 0x2d], "pdf"], [[0x89, 0x50, 0x4e, 0x47], "image"], [[0xff, 0xd8, 0xff], "image"], [[7, 1, 0, 0], "binary"]];
    for (const [start, reason] of starts) {
      const random = seeded(start[0]!);
      const bytes = Uint8Array.from([...start, ...Array.from({ length: 5_000 }, () => Math.floor(random() * 256))]);
      expect(readExampleFile(bytes)).toEqual({ ok: false, error: "not_text", reason });
    }
    const unmarked = wide(csv(12), false).slice(2);
    expect(readExampleFile(unmarked)).toEqual({ ok: false, error: "not_text", reason: "binary" });
  });

  it("reads the same words from every way of saving them, and says when it had to convert", () => {
    for (const mark of [",", ";", "\t"]) for (const lead of mark === "\t" ? [""] : ["", `sep=${mark}\r\n`]) {
      const text = lead + csv(12, mark);
      for (const bytes of [utf8(text), utf8(`\uFEFF${text}`), wide(text, true), wide(text, false)]) expect(readExampleFile(bytes)).toEqual({ ok: true, shape: "answers", examples: rows(12), skipped: 0 });
      expect(readExampleFile(latin(text))).toEqual({ ok: true, shape: "answers", examples: rows(12), skipped: 0, converted: "windows-1252" });
    }
  });

  it.each(Array.from({ length: 20 }, (_, at) => 701 + at))("names the row where a quote or the JSON breaks (seed %i)", (seed) => {
    const random = seeded(seed);
    const count = 12 + Math.floor(random() * 90);
    const at = Math.floor(random() * count);
    const table = csv(count).split("\n");
    table[at + 1] = `Où est ${at},"oops`;
    expect(readExamples(table.join("\n"))).toEqual({ ok: false, error: "unclosed_quote", row: at + 1 });
    if (at + 3 < count) {
      table[at + 3] = `Où est ${at + 2},"fine"`;
      expect(readExamples(table.join("\n"))).toEqual({ ok: false, error: "unclosed_quote", row: at + 1 });
    }
    const list = rows(count).map((row) => JSON.stringify(row));
    const cut = `[${list.slice(0, at + 1).join(",")}`.slice(0, -4);
    expect(readExamples(cut)).toEqual({ ok: false, error: "broken", row: at + 1 });
    list[at] = list[at]!.replace("}", ",}");
    expect(readExamples(`[${list.join(",\n")}]`)).toEqual({ ok: false, error: "broken", row: at + 1 });
    const found = readExamples(list.join("\n"));
    expect(found).toMatchObject({ ok: true, skipped: 1, skippedRows: [at + 1] });
  });

  it("never lets half a character through", () => {
    const found = readExamples(lines(rows(12)).replace("café 3", "caf\\ud800 3"));
    if (!found.ok) throw new Error(found.error);
    expect(JSON.stringify(found.examples)).not.toContain("ud800");
    expect(found.examples[3]).toEqual({ prompt: "Où est 3", answer: "caf\uFFFD 3" });
  });

  it("keeps the passage and the label", () => {
    const dolly = Array.from({ length: 9 }, (_, at) => ({ instruction: `Summarize ${at}`, context: `PASSAGE ${at}`, response: "short" }));
    expect(readExamples(lines(dolly))).toMatchObject({ ok: true, examples: dolly.map((row) => ({ prompt: `${row.instruction}\n\n${row.context}`, answer: "short" })) });
    expect(readExamples(`text,label\n${"lovely day,happy\n".repeat(9)}`)).toMatchObject({ ok: true, shape: "answers", examples: Array(9).fill({ prompt: "lovely day", answer: "happy" }) });
  });

  it.each([true, false])("refuses two kinds of rows in one file, in either order (%s)", (answersFirst) => {
    const answers = rows(10);
    const choices = rows(10).map(({ prompt, answer }) => ({ prompt, chosen: answer, rejected: "no" }));
    expect(readExamples(lines(answersFirst ? [...answers, ...choices] : [...choices, ...answers]))).toEqual({ ok: false, error: "mixed", kinds: { answers: 10, choices: 10 } });
    expect(readExamples(lines([...rows(20), ...choices.slice(0, 2)]))).toMatchObject({ ok: true, shape: "answers", skipped: 2, skippedRows: [21, 22] });
  });

  it("asks for known column names and lists, and still takes prose", () => {
    expect(readExamples(`frage,antwort\n${"was,das\n".repeat(12)}`)).toEqual({ ok: false, error: "unknown_columns" });
    expect(readExamples("- prompt: hi\n  completion: there\n".repeat(12))).toEqual({ ok: false, error: "unreadable" });
    for (const prose of ["[Chapter One]\nIt was late, and the rain fell.\n\nNobody came.", "[[Pool]] is a page, and a place.\n\nMore.", "One, two.\nThree, four.\nFive, six.\n".repeat(5), '"Hello," they said, and left.\n\nNobody answered.']) expect(readExamples(prose), prose).toMatchObject({ ok: true, shape: "text" });
  });
});
