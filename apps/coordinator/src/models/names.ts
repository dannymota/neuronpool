import { TRAINED } from "../training/private";

export type Named = { id: string; name: string; at: number };

const day = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
const minute = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: "UTC" });

const WAYS: ((row: Named) => string)[] = [
  (row) => row.name,
  (row) => `${row.name}, ${row.id.startsWith(TRAINED) ? day.format(row.at) : row.id.split("/")[0]}`,
  (row) => `${row.name}, ${row.id.startsWith(TRAINED) ? minute.format(row.at) : row.id}`,
  (row) => `${row.name}, ${row.id}`,
];

export function namesApart(rows: readonly Named[]): Map<string, string> {
  const names = new Map<string, string>();
  let left = [...new Map(rows.map((row) => [row.id, row])).values()];
  for (const way of WAYS) {
    const uses = new Map<string, number>();
    for (const row of left) uses.set(way(row), (uses.get(way(row)) ?? 0) + 1);
    for (const row of left) if (uses.get(way(row)) === 1 || way === WAYS.at(-1)) names.set(row.id, way(row));
    left = left.filter((row) => !names.has(row.id));
  }
  return names;
}

export function withoutFormat(name: string): string {
  return name.replace(/[-_.](?:gguf|i1-gguf|mlx)$/i, "");
}

const MAKERS_CASE: Record<string, string> = { smollm: "SmolLM", smolvlm: "SmolVLM", deepseek: "DeepSeek", openai: "OpenAI", tinyllama: "TinyLlama", internvl: "InternVL", minicpm: "MiniCPM", glm: "GLM", gguf: "GGUF" };

function readableWord(word: string): string {
  if (/^\d+(?:\.\d+)?[bm]$/i.test(word) || /^(?:qat|moe|vl|[a-z])$/i.test(word)) return word.toUpperCase();
  const [, letters, rest] = /^([a-z]*)([\d.]*)$/.exec(word) ?? [];
  if (!letters || letters.length < 3 || letters === "oss" || letters === "gpt") return word;
  return (MAKERS_CASE[letters] ?? letters[0]!.toUpperCase() + letters.slice(1)) + rest;
}

export function readableName(repo: string): string {
  const words = withoutFormat(repo.split("/").pop()!).split(/[-_]+/).filter((word) => word && word !== "it");
  return words.map(readableWord).join(" ").replace(/^gpt oss/i, "gpt-oss");
}
