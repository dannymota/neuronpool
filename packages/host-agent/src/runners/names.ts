import type { ChildProcess } from "node:child_process";

export const ENGINE_START_LIMIT_MS = 10 * 60_000;

export function engineNames(env: NodeJS.ProcessEnv = process.env): Map<string, string> {
  const names = new Map<string, string>();
  for (const pair of (env.NEURONPOOL_MODEL_NAMES ?? "").split(",")) {
    const cut = pair.indexOf("=");
    if (cut <= 0) continue;
    const id = pair.slice(0, cut).trim();
    const name = pair.slice(cut + 1).trim();
    if (id && name) names.set(id, name);
  }
  return names;
}

export function engineNamesText(names: Record<string, string>): string {
  return Object.entries(names)
    .map(([id, name]) => `${id}=${name}`)
    .join(",");
}

export function chosenModels(override?: readonly string[], env: NodeJS.ProcessEnv = process.env): string[] {
  if (override && override.length > 0) return [...override];
  return (env.NEURONPOOL_MODELS ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean);
}

const NOT_FOR_CHAT = /embed|minilm|rerank|(?:^|[/_-])(?:bge|gte|e5)(?:[-_:]|$)/i;
const RUNS_ELSEWHERE = /[:-]cloud$/i;

function shownName(served: string): string {
  const name = served.trim().toLowerCase().replace(/:latest$|\.gguf$/, "");
  return name.startsWith("/") || name.split("/").length > 2 ? name.replace(/\/+$/, "").split("/").pop()! : name;
}

export function sharedNames(served: readonly string[], names: Map<string, string> = engineNames()): Map<string, string> {
  const shared = new Map<string, string>();
  for (const [id, wanted] of names) {
    const found = servedName(id, served, { names: new Map([[id, wanted]]) });
    if (found) shared.set(id, found);
  }
  const taken = new Set(shared.values());
  for (const name of served) {
    const id = shownName(name);
    if (!id || taken.has(name) || shared.has(id) || NOT_FOR_CHAT.test(name) || RUNS_ELSEWHERE.test(name)) continue;
    shared.set(id, name);
  }
  return shared;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export function servedName(
  id: string,
  served: readonly string[],
  opts: { names?: Map<string, string>; onlyOne?: boolean } = {},
): string | null {
  const fixed = (opts.names ?? engineNames()).get(id);
  const wanted = fixed ?? id;
  const found = served.find((name) => same(name, wanted)) ?? served.find((name) => same(name, `${wanted}:latest`));
  if (found) return found;
  if (fixed) return null;
  return opts.onlyOne && served.length === 1 ? served[0]! : null;
}

export async function untilReady(child: ChildProcess, ready: () => Promise<boolean>, limitMs: number = ENGINE_START_LIMIT_MS): Promise<boolean> {
  let gone = false;
  const left = () => {
    gone = true;
  };
  child.once?.("exit", left);
  child.once?.("error", left);
  const deadline = Date.now() + limitMs;
  const pause = limitMs < 1_000 ? 20 : 250;
  try {
    while (!gone && Date.now() < deadline) {
      if (await ready()) return true;
      await new Promise((resolve) => setTimeout(resolve, pause));
    }
    return false;
  } finally {
    child.off?.("exit", left);
    child.off?.("error", left);
  }
}
