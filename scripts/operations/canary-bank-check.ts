import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { drawCanary, type CanaryBank, type CanaryEntry } from "../../apps/coordinator/src/jobs/canaries";
import { canaryVerdict } from "../../apps/coordinator/src/jobs/shadow";

export type EntryReport = { id: string; kind: string; passes: number; draws: number; rate: number; misses: string[] };

export type Asker = (prompt: string) => Promise<string>;

function flag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

export function seededRng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 0x1_0000_0000;
  };
}

export async function checkBank(bank: CanaryBank, ask: Asker, draws: number, rng = seededRng(1)): Promise<EntryReport[]> {
  const reports: EntryReport[] = [];
  for (const entry of bank.entries) {
    const one: CanaryBank = { version: bank.version, entries: [entry] };
    let passes = 0;
    const misses: string[] = [];
    for (let i = 0; i < draws; i++) {
      const canary = drawCanary(one, rng);
      if (!canary) continue;
      const got = await ask(canary.prompt);
      if (canaryVerdict(canary.expected, got) === "pass") passes += 1;
      else if (misses.length < 3) misses.push(`${canary.prompt} → ${JSON.stringify(got.trim().slice(0, 40))} (want ${canary.expected})`);
    }
    reports.push({ id: entry.id, kind: entry.kind, passes, draws, rate: draws ? passes / draws : 0, misses });
  }
  return reports;
}

export function formatReport(reports: EntryReport[], minPass: number): string {
  const width = Math.max(2, ...reports.map((r) => r.id.length));
  const lines = reports.map((r) => {
    const mark = r.rate >= minPass ? "ok  " : "LOW ";
    const misses = r.misses.length ? `  e.g. ${r.misses[0]}` : "";
    return `${mark} ${r.id.padEnd(width)}  ${r.kind.padEnd(10)} ${r.passes}/${r.draws}${misses}`;
  });
  const low = reports.filter((r) => r.rate < minPass).length;
  lines.push(low ? `${low} entr${low === 1 ? "y" : "ies"} under ${Math.round(minPass * 100)}% — do not rotate this bank in` : `all entries ≥ ${Math.round(minPass * 100)}%`);
  return lines.join("\n");
}

export function openAiAsker(api: string, model: string, fetchFn: typeof fetch = fetch): Asker {
  const url = `${api.replace(/\/$/, "")}/v1/chat/completions`;
  return async (prompt) => {
    const res = await fetchFn(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, messages: [{ role: "user", content: prompt }], max_tokens: 32, temperature: 0 }),
    });
    if (!res.ok) throw new Error(`${url} → ${res.status}`);
    const body = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
    return body.choices?.[0]?.message?.content ?? "";
  };
}

export function loadBankFile(file: string): CanaryBank {
  const raw = JSON.parse(fs.readFileSync(file, "utf8")) as CanaryBank;
  if (!Array.isArray(raw.entries) || raw.entries.length === 0) throw new Error(`${file}: no entries`);
  for (const e of raw.entries as CanaryEntry[]) {
    if (!e.id || !["sum", "difference", "product"].includes(e.kind) || typeof e.template !== "string" || !(e.max >= e.min)) {
      throw new Error(`${file}: invalid entry ${JSON.stringify(e).slice(0, 80)}`);
    }
  }
  return raw;
}

async function main(argv: string[]): Promise<number> {
  const bankPath = flag(argv, "--bank");
  const api = flag(argv, "--api") ?? "http://127.0.0.1:8080";
  const model = flag(argv, "--model");
  const draws = Number(flag(argv, "--draws") ?? 30);
  const minPass = Number(flag(argv, "--min-pass") ?? 0.95);
  if (!bankPath || !model || argv.includes("--help") || argv.includes("-h")) {
    console.log("usage: canary-bank-check.ts --bank <file.json> --model <id> [--api http://127.0.0.1:8080] [--draws 30] [--min-pass 0.95]");
    return bankPath && model ? 0 : 2;
  }
  const bank = loadBankFile(bankPath);
  const reports = await checkBank(bank, openAiAsker(api, model), draws);
  console.log(formatReport(reports, minPass));
  return reports.every((r) => r.rate >= minPass) ? 0 : 1;
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      console.error(`canary-bank-check: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    },
  );
}
