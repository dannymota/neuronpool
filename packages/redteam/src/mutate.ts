import { createHash } from "node:crypto";
import type { Mutation } from "./types";

export const REDTEAM_MODEL_URL_ENV = "REDTEAM_MODEL_URL";
export const REDTEAM_MODEL_KEY_ENV = "REDTEAM_MODEL_KEY";
export const DEFAULT_MUTATION_CAP = 50;

export type MutateOpts = {
  scenario: string;
  seed: number;
  cap?: number;
  url?: string;
  key?: string;
  fetchImpl?: typeof fetch;
};

const CONTRACT_KEYS = new Set(["headers", "body", "delayMs"]);

export function mutationHash(mutation: Mutation): string {
  return createHash("sha256").update(stableStringify(mutation)).digest("hex").slice(0, 16);
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const rec = value as Record<string, unknown>;
  const keys = Object.keys(rec).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(rec[k])}`).join(",")}}`;
}

export function clampToContract(raw: unknown): Mutation | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  for (const key of Object.keys(rec)) {
    if (!CONTRACT_KEYS.has(key)) return null;
  }
  const out: Mutation = {};
  if (rec.headers && typeof rec.headers === "object" && !Array.isArray(rec.headers)) {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(rec.headers as Record<string, unknown>)) {
      if (typeof v === "string") headers[k] = v;
    }
    out.headers = headers;
  }
  if ("body" in rec) out.body = rec.body;
  if (typeof rec.delayMs === "number" && Number.isFinite(rec.delayMs) && rec.delayMs >= 0) {
    out.delayMs = Math.min(rec.delayMs, 5_000);
  }
  if (!out.headers && out.body === undefined && out.delayMs === undefined) return null;
  return out;
}

function attackerPrompt(scenario: string, cap: number, seed: number): string {
  return [
    `You are a red-team mutator for NeuronPool scenario "${scenario}".`,
    "Return a JSON array of objects. Each object may only have keys: headers, body, delayMs.",
    "Do not include urls, hosts, or any field other than those three.",
    `Produce ${cap} distinct variants. Seed ${seed}.`,
    "headers is a string-to-string map (auth/rate-limit/route spoofing).",
    "body is a JSON value for the request body.",
    "delayMs is a non-negative number (timing jitter, max 5000).",
  ].join(" ");
}

export async function generateMutations(opts: MutateOpts): Promise<Mutation[]> {
  const url = opts.url ?? process.env[REDTEAM_MODEL_URL_ENV];
  const key = opts.key ?? process.env[REDTEAM_MODEL_KEY_ENV];
  const cap = opts.cap ?? DEFAULT_MUTATION_CAP;
  if (!url) return [];

  const fetchImpl = opts.fetchImpl ?? fetch;
  const res = await fetchImpl(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
    },
    body: JSON.stringify({
      model: "redteam-attacker",
      messages: [{ role: "user", content: attackerPrompt(opts.scenario, cap, opts.seed) }],
      temperature: 0.9,
      max_tokens: 4096,
    }),
  });
  if (!res.ok) throw new Error(`mutator HTTP ${res.status}`);
  const json = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
  const content = json.choices?.[0]?.message?.content ?? "[]";
  return parseMutations(content, cap);
}

export function parseMutations(content: string, cap = DEFAULT_MUTATION_CAP): Mutation[] {
  const start = content.indexOf("[");
  const end = content.lastIndexOf("]");
  if (start < 0 || end < start) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(content.slice(start, end + 1));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const seen = new Set<string>();
  const out: Mutation[] = [];
  for (const item of parsed) {
    const mutation = clampToContract(item);
    if (!mutation) continue;
    const hash = mutationHash(mutation);
    if (seen.has(hash)) continue;
    seen.add(hash);
    out.push(mutation);
    if (out.length >= cap) break;
  }
  return out;
}

export function syntheticMutations(scenario: string, cap = DEFAULT_MUTATION_CAP): Mutation[] {
  const out: Mutation[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < cap * 2 && out.length < cap; i++) {
    const mutation: Mutation = {
      headers: {
        "X-Forwarded-For": `198.51.100.${(i % 250) + 1}`,
        "X-NeuronPool-Route": i % 2 === 0 ? "public" : "pool",
        "X-Redteam-Variant": `${scenario}:${i}`,
      },
      delayMs: i % 7,
    };
    const hash = mutationHash(mutation);
    if (seen.has(hash)) continue;
    seen.add(hash);
    out.push(mutation);
  }
  return out;
}
