import { execFile, spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { LONGEST_CONTEXT, type FilePart, type LibraryError, type ModelKind } from "@neuronpool/shared";
import { engineEnv, serverEnv, threadsFor, type Engine } from "./engine";
import { computeLimits } from "./hardware";
import { noteEngine } from "./leftovers";

export type LocalFile = { part: FilePart; path: string };
export type ServerPlan = { id: string; kind: ModelKind; files: LocalFile[]; hasGpu: boolean; slots: number };

export class StartError extends Error {
  constructor(
    readonly reason: LibraryError,
    readonly refused: string[] = [],
    readonly said: string | null = null,
  ) {
    super(reason);
  }
}

const OPTIONAL_FLAGS = ["--diffusion-fa", "--kv-unified"];
const UNKNOWN_FLAG = /(?:unknown|invalid|unrecogni[sz]ed) (?:argument|option)s?:?\s*['"`]?-{1,2}[a-z]/i;

export function refusedFlags(log: string, args: readonly string[]): string[] {
  if (!UNKNOWN_FLAG.test(log)) return [];
  return OPTIONAL_FLAGS.filter((flag) => args.includes(flag) && new RegExp(`${flag}(?![\\w-])`).test(log));
}

export type ModelServer = {
  url: string;
  closed: Promise<void>;
  stop(): Promise<void>;
};

const START_LEAST_MS = 10 * 60_000;
const SLOWEST_READ_BYTES_A_MS = 30_000;

export const startLimitMs = (bytes: number): number => Math.max(START_LEAST_MS, Math.ceil(bytes / SLOWEST_READ_BYTES_A_MS));

function bytesOf(files: LocalFile[]): number {
  return files.reduce((sum, file) => {
    const folder = path.dirname(file.path);
    const split = /^(.*)-\d{5}-of-\d{5}\.gguf$/.exec(path.basename(file.path))?.[1];
    try {
      const names = split === undefined ? [path.basename(file.path)] : fs.readdirSync(folder).filter((name) => name.startsWith(`${split}-`) && name.endsWith(".gguf"));
      return sum + names.reduce((size, name) => size + fs.statSync(path.join(folder, name)).size, 0);
    } catch {
      return sum;
    }
  }, 0);
}

const EMBED_BATCH = 8_192;
const LOG_LIMIT = 16_000;

const PICTURE_FLAGS: Partial<Record<FilePart, string>> = {
  model: "--diffusion-model",
  vae: "--vae",
  llm: "--llm",
  clip_l: "--clip_l",
  clip_g: "--clip_g",
  t5xxl: "--t5xxl",
  audio_vae: "--audio-vae",
  high_noise: "--high-noise-diffusion-model",
};

const SHORT_CONTEXT = 8_192;
const LEAST_CONTEXT = 4_096;
const FIT_LIMIT_MS = 60_000;
const USUAL_SPARE_MIB = 1_024;

const slotsOf = (plan: ServerPlan) => (plan.kind === "chat" ? plan.slots : 1);
const wantsLongContext = (plan: Pick<ServerPlan, "kind" | "hasGpu">) => plan.hasGpu && (plan.kind === "chat" || plan.kind === "speech");

export function contextSizes(plan: Pick<ServerPlan, "kind" | "hasGpu">, fitted: number | null = null): number[] {
  if (!wantsLongContext(plan)) return [SHORT_CONTEXT, LEAST_CONTEXT];
  const most = Math.min(LONGEST_CONTEXT, fitted ?? LONGEST_CONTEXT);
  return [most, ...[SHORT_CONTEXT, LEAST_CONTEXT].filter((context) => context < most)];
}

export function readFitted(said: string): number | null {
  const found = /(?:^|\s)-c (\d+)(?: -ngl (-?\d+))?/.exec(said);
  if (!found || Number(found[1]) === 0) return null;
  const whole = found[2] === undefined || Number(found[2]) < 0;
  return whole ? Number(found[1]) : Math.min(SHORT_CONTEXT, Number(found[1]));
}

function fittedContext(engine: Engine, plan: ServerPlan, signal: AbortSignal): Promise<number | null> {
  const tool = path.join(path.dirname(engine.bin), process.platform === "win32" ? "llama-fit-params.exe" : "llama-fit-params");
  const model = plan.files.find((file) => file.part === "model")?.path;
  if (!wantsLongContext(plan) || !model || !fs.existsSync(tool)) return Promise.resolve(null);
  const eyes = Math.ceil(bytesOf(plan.files.filter((file) => file.part === "mmproj")) / 2 ** 20);
  const spare = eyes > 0 ? ["--fit-target", String(USUAL_SPARE_MIB + eyes)] : [];
  return new Promise((resolve) => {
    const child = execFile(tool, ["-m", model, "--fit-ctx", String(SHORT_CONTEXT), "--parallel", String(slotsOf(plan)), ...spare], { env: engineEnv(tool), timeout: FIT_LIMIT_MS, signal }, (error, said) => resolve(error ? null : readFitted(said)));
    child.on("error", () => resolve(null));
  });
}

export function lastWords(log: string): string | null {
  const lines = log.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  return (lines.filter((line) => /\b(error|failed|cannot|unable|invalid|unsupported)\b/i.test(line))[0] ?? lines.at(-1) ?? "").replace(/^[\d.]+ [A-Z] /, "").slice(0, 300) || null;
}

export function serverArgs(plan: ServerPlan, port: number, context: number, without: ReadonlySet<string> = new Set(), threads: number | null = threadsFor(computeLimits())): string[] {
  return everyArg(plan, port, context, threads).filter((arg) => !without.has(arg));
}

function everyArg(plan: ServerPlan, port: number, context: number, threads: number | null): string[] {
  const at = (part: FilePart) => plan.files.find((file) => file.part === part)?.path;
  if (plan.kind === "image" || plan.kind === "video") {
    const whole = plan.files.length === 1;
    return [
      "--listen-ip",
      "127.0.0.1",
      "--listen-port",
      String(port),
      ...plan.files.flatMap((file) => {
        const flag = whole ? "--model" : PICTURE_FLAGS[file.part];
        return flag ? [flag, file.path] : [];
      }),
      "--diffusion-fa",
      ...(threads === null ? [] : ["--threads", String(threads)]),
    ];
  }
  const mmproj = at("mmproj");
  const lora = at("lora");
  return [
    "-m",
    at("model") ?? "",
    "--host",
    "127.0.0.1",
    "--port",
    String(port),
    "--alias",
    plan.id,
    "--ctx-size",
    plan.kind === "embed" ? "0" : String(context),
    ...(plan.kind === "embed" ? ["--embeddings", "--batch-size", String(EMBED_BATCH), "--ubatch-size", String(EMBED_BATCH)] : []),
    "--parallel",
    String(slotsOf(plan)),
    ...(plan.kind === "chat" && plan.slots > 1 ? ["--kv-unified"] : []),
    "--no-webui",
    ...(mmproj ? ["--mmproj", mmproj] : []),
    ...(lora ? ["--lora", lora] : []),
  ];
}

export function startFailure(log: string): LibraryError {
  if (/unknown (model )?architecture|unsupported model|unknown pre-tokenizer|unknown projector|unsupported (file|gguf)|not supported/i.test(log)) return "unsupported";
  if (UNKNOWN_FLAG.test(log)) return "unsupported";
  if (/out of memory|failed to allocate|insufficient memory|cannot allocate|unable to allocate|bad_alloc|ErrorOutOfDeviceMemory/i.test(log)) return "no_memory";
  return "start_failed";
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => (address && typeof address === "object" ? resolve(address.port) : reject(new Error("no port"))));
    });
  });
}

const running = new Set<ChildProcess>();
process.once("exit", () => {
  for (const child of running) child.kill("SIGKILL");
});

const LOOKS = { every: 15_000, limit: 10_000 };
const MISSED_LOOKS = 4;

function watchOver(url: string, kind: ModelKind, child: ChildProcess, closed: Promise<void>, looks: typeof LOOKS): void {
  let missed = 0;
  let looking = false;
  const timer = setInterval(async () => {
    if (looking) return;
    looking = true;
    missed = (await healthy(url, kind, looks.limit)) ? 0 : missed + 1;
    looking = false;
    if (missed >= MISSED_LOOKS) child.kill("SIGKILL");
  }, looks.every);
  timer.unref();
  void closed.then(() => clearInterval(timer));
}

async function healthy(url: string, kind: ModelKind, limit = 2_000): Promise<boolean> {
  try {
    const res = await fetch(`${url}${kind === "image" || kind === "video" ? "/v1/models" : "/health"}`, { signal: AbortSignal.timeout(limit) });
    return res.ok;
  } catch {
    return false;
  }
}

async function startOnce(engine: Engine, plan: ServerPlan, context: number, signal: AbortSignal, without: ReadonlySet<string>, looks: typeof LOOKS): Promise<ModelServer> {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const args = serverArgs(plan, port, context, without);
  const child = spawn(engine.bin, args, { env: serverEnv(engine.bin), stdio: ["ignore", "ignore", "pipe"], detached: process.platform !== "win32" });
  running.add(child);
  const forget = noteEngine(child.pid, engine.bin);
  let log = "";
  let open = true;
  child.stderr?.on("data", (chunk: Buffer) => {
    if (log.length < LOG_LIMIT * 2) log += chunk.toString("utf8");
    if (log.length >= LOG_LIMIT * 2) log = log.slice(-LOG_LIMIT);
  });
  const closed = new Promise<void>((resolve) => {
    const finish = () => {
      open = false;
      running.delete(child);
      forget();
      resolve();
    };
    child.once("error", finish);
    child.once("close", finish);
  });
  const stop = async () => {
    if (!open) return;
    child.kill();
    const force = setTimeout(() => child.kill("SIGKILL"), 5_000);
    await closed;
    clearTimeout(force);
  };
  const deadline = Date.now() + startLimitMs(bytesOf(plan.files));
  while (open && Date.now() < deadline) {
    if (signal.aborted) {
      await stop();
      signal.throwIfAborted();
    }
    if (await healthy(url, plan.kind)) {
      if (plan.kind !== "image" && plan.kind !== "video") watchOver(url, plan.kind, child, closed, looks);
      return { url, closed, stop };
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  await stop();
  throw new StartError(startFailure(log), refusedFlags(log, args), lastWords(log));
}

export async function startModelServer(engine: Engine, plan: ServerPlan, signal: AbortSignal, looks = LOOKS): Promise<ModelServer> {
  let last: unknown = null;
  const without = new Set<string>();
  for (const context of contextSizes(plan, await fittedContext(engine, plan, signal))) {
    for (;;) {
      try {
        return await startOnce(engine, plan, context, signal, without, looks);
      } catch (error) {
        last = error;
        if (error instanceof StartError && error.refused.length > 0) {
          for (const flag of error.refused) without.add(flag);
          continue;
        }
        if (!(error instanceof StartError) || error.reason === "unsupported") throw error;
        break;
      }
    }
  }
  throw last;
}
