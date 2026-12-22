import { stopLeftovers } from "./leftovers";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, watchFile } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ComputerLink } from "./link";
import { asThought, FIRST_TOKEN_DEADLINE_MS, HEARTBEAT_INTERVAL_MS, LINKED_HEARTBEAT_MS, memoryForModels, OUT_OF_MEMORY, refusalOf, type Library, type LibraryReport, isSealedEnvelope, openString, answerSealer, type SealedEnvelope, commitmentMessage, type Posture } from "@neuronpool/shared";
import { NeuronpoolClient, type LibraryKnown, type PauseNews } from "./client";
import { ReportLine } from "./report-line";
import { ModelLibrary } from "./library";
import type { MediaFile } from "./media";
import { forgetTrainingFiles, reuseTrainingFiles, TrainingHand } from "./training";
import type { HostConfig } from "./config";
import { engineBackends, EngineStore } from "./engine";
import { configDir, configPath, DamagedSettingsError, loadConfig, modelsDir, saveConfig } from "./config";
import { looksLikeNetworkError, unreachableCopy } from "./reach";
import { cameFromElsewhere, machineMark } from "./machine";
import { chosenCards, computeLimits, detectHardware, type HardwareSummary } from "./hardware";
import { idleSeconds, IdleWatch, isIdleEnough } from "./idle";
import { forgetNextKeys, KeysProblem, loadKeys, loadNextKeys, loadOrCreateKeys, persistKeys, sign, type HostKeys } from "./keys";
import { applyAntiDebugGuard } from "./antidebug";
import { collectPosture } from "./posture";
import { dayAndTime, HOURS_EXAMPLE, isInWindow, nextTransition, unreadableWindows } from "./schedule";
import { isServiceInstalled, trimServiceLog } from "./service";
import {
  assertSupportedHost,
  hostOsFor,
  resolveRunnerId,
  selectRunner,
  UNSUPPORTED_HOST_MESSAGE,
  type ChatRequest,
  type InferenceRunner,
  type JobKind,
  type RunnerResult,
  type TokenLogprob,
  resolveJobKind,
  residentModelIds,
  RUNNER_UNAVAILABLE,
} from "./runner";
import { computeBuildHash } from "./build";
import { reportRunnerStats } from "./telemetry";
import { createDaemonIpcHandlers, fetchIpcEarnings, fetchIpcPool, ipcAuthPath, startIpcServer, type IpcRuntimeSnapshot, type IpcServerHandle } from "./ipc";
import { AnswerStoppedError, JobGoneError } from "./abort";
import { OLLAMA_DEFAULT_URL } from "./runners/ollama";

export { assertSupportedHost, UNSUPPORTED_HOST_MESSAGE };

export function hostRegisterCopy(hostname: string | null | undefined, hostId: string): string {
  const name = typeof hostname === "string" ? hostname.trim() : "";
  return name || hostId;
}

export type JobClient = {
  start(jobId: string): Promise<void>;
  push(jobId: string, content: string): Promise<void>;
  working?(jobId: string, progress?: number): Promise<void>;
  complete(
    jobId: string,
    result: unknown,
    usage: {
      prompt_tokens: number;
      completion_tokens: number;
      logprobs?: TokenLogprob[] | null;
      commitment?: string | null;
    },
  ): Promise<void>;
  fail(jobId: string, error: string): Promise<void>;
  sendFile?(jobId: string, number: number, file: MediaFile): Promise<void>;
  jobSound?(jobId: string, sound: string): Promise<Uint8Array<ArrayBuffer>>;
};

export type LeasedJob = {
  id: string;
  model: string;
  kind?: JobKind;
  attempt?: number;
  thoughts?: boolean;
  request: ChatRequest;
};

export type RawLeasedJob = { id: string; model: string; kind?: string; attempt?: number; thoughts?: boolean; request: unknown };

type SealingCapableClient = {
  start(jobId: string): Promise<void>;
  working?(jobId: string, progress?: number): Promise<void>;
  pushSealed(jobId: string, sealed: SealedEnvelope): Promise<void>;
  completeSealed(
    jobId: string,
    sealed: SealedEnvelope,
    usage: {
      prompt_tokens: number;
      completion_tokens: number;
      logprobs?: TokenLogprob[] | null;
      commitment?: string | null;
    },
  ): Promise<void>;
  fail(jobId: string, error: string): Promise<void>;
  sendFile?(jobId: string, number: number, file: MediaFile): Promise<void>;
  jobSound?(jobId: string, sound: string): Promise<Uint8Array<ArrayBuffer>>;
};

export function openLeasedJob(raw: RawLeasedJob): { job: LeasedJob; coordinatorEpk: string | null } {
  const req = raw.request as { sealed?: unknown; coordinator_epk?: unknown } | null;
  if (req && typeof req === "object" && isSealedEnvelope(req.sealed)) {
    const keys = loadOrCreateKeys();
    const request = JSON.parse(openString(keys.sealPriv, req.sealed)) as ChatRequest;
    const coordinatorEpk = typeof req.coordinator_epk === "string" ? req.coordinator_epk : null;
    return { job: { id: raw.id, model: raw.model, kind: resolveJobKind(raw.kind ?? request.kind), thoughts: raw.thoughts === true, request }, coordinatorEpk };
  }
  const plaintext = raw.request as ChatRequest;
  return {
    job: { id: raw.id, model: raw.model, kind: resolveJobKind(raw.kind ?? plaintext?.kind), thoughts: raw.thoughts === true, request: plaintext },
    coordinatorEpk: null,
  };
}

export function sealingJobClient(client: SealingCapableClient, coordinatorEpk: string): JobClient {
  const seal = answerSealer(coordinatorEpk);
  return {
    start: (jobId) => client.start(jobId),
    push: (jobId, content) => client.pushSealed(jobId, seal(content)),
    working: client.working && ((jobId, progress) => client.working!(jobId, progress)),
    complete: (jobId, result, usage) => {
      const rec = result && typeof result === "object" && !Array.isArray(result) ? (result as Record<string, unknown>) : null;
      const commitment = (typeof rec?.commitment === "string" ? rec.commitment : null) ?? usage.commitment ?? null;
      return client.completeSealed(jobId, seal(JSON.stringify(result)), {
        ...usage,
        ...(commitment ? { commitment } : {}),
      });
    },
    fail: (jobId, error) => client.fail(jobId, error),
    sendFile: client.sendFile && ((jobId, number, file) => client.sendFile!(jobId, number, file)),
    jobSound: client.jobSound && ((jobId, sound) => client.jobSound!(jobId, sound)),
  };
}

export type HeartbeatClient = {
  heartbeat(
    hostId: string,
    models?: string[],
    resident?: string[],
    paused?: PauseNews | null,
    known?: LibraryKnown,
    holding?: string[],
  ): Promise<{ online: boolean; challenge?: { id: string; nonce: string } | null; library?: Library }>;
  answerChallenge(
    hostId: string,
    challenge: { id: string; nonce: string },
    posture: Posture,
  ): Promise<{ ok: boolean; trust_level: string }>;
};

export type PausedReason = "schedule" | "owner_active" | "unknown_idle" | "manual";
export type ServeState = "active" | `paused:${PausedReason}`;

function scheduleCopy(windows: string[], now: Date): string {
  const next = nextTransition(now, windows);
  if (next) return `Paused until your sharing hours start: ${dayAndTime(next, now)}.`;
  return `Paused. ${unreadableCopy(windows) ?? "No sharing hours are ahead."}`;
}

export function unreadableCopy(windows: string[]): string | null {
  const unread = unreadableWindows(windows);
  return unread.length === 0 ? null : `These sharing hours can't be read: ${unread.map((spec) => `"${spec}"`).join(", ")}. ${HOURS_EXAMPLE}`;
}

export function servingCopy(state: ServeState, windows: string[] = [], now = new Date()): string {
  switch (state) {
    case "active":
      return "active";
    case "paused:schedule":
      return scheduleCopy(windows, now);
    case "paused:owner_active":
      return "Paused while you use this computer.";
    case "paused:unknown_idle":
      return "Paused. This computer can't tell when you're away, so it doesn't share. To share without waiting, choose No wait in the tray app, or remove \"idle\" from the settings file.";
    case "paused:manual":
      return "Paused. Run neuronpool resume to take questions again.";
  }
}

function coordinatorErrorCode(err: unknown): string | null {
  const msg = err instanceof Error ? err.message : String(err);
  const start = msg.indexOf("{");
  if (start < 0) return null;
  try {
    const parsed = JSON.parse(msg.slice(start)) as { error?: unknown };
    return typeof parsed.error === "string" && parsed.error ? parsed.error : null;
  } catch {
    return null;
  }
}

type Registration = Parameters<NeuronpoolClient["register"]>[0];
type Registered = Awaited<ReturnType<NeuronpoolClient["register"]>>;

export type SignUpIo = {
  register: (body: Registration, keys?: HostKeys) => Promise<Registered>;
  nextKeys?: () => HostKeys | null;
  keepKeys?: (keys: HostKeys) => void;
};

function keepNextKeys(keys: HostKeys): void {
  persistKeys(keys);
  forgetNextKeys();
}

const NOT_THIS_COMPUTER = new Set(["host_revoked", "forbidden", "keys_changed"]);

export async function signUpComputer(cfg: HostConfig, body: Registration, io: SignUpIo): Promise<Registered> {
  try {
    return await io.register({ ...body, host_id: cfg.hostId });
  } catch (error) {
    let refused: unknown = error;
    const next = coordinatorErrorCode(refused) === "keys_changed" ? (io.nextKeys ?? loadNextKeys)() : null;
    if (next) {
      try {
        const registered = await io.register({ ...body, host_id: cfg.hostId }, next);
        (io.keepKeys ?? keepNextKeys)(next);
        return registered;
      } catch (again) {
        refused = again;
      }
    }
    if (!cfg.hostId || !cfg.freshSignIn || !NOT_THIS_COMPUTER.has(coordinatorErrorCode(refused) ?? "")) throw refused;
    return io.register({ ...body, host_id: undefined });
  }
}

const SERVE_LOOP_ERROR_COPY: Record<string, string> = {
  unauthorized: "This computer is signed out. Run neuronpool login, then neuronpool serve.",
  host_revoked: "This computer was removed from your account. Run neuronpool login, then neuronpool serve.",
  unknown_host: "We don't know this computer. Run neuronpool login, then neuronpool serve.",
  rate_limited: "Too many requests. Wait a minute.",
};

const SIGNED_OUT = new Set(["unauthorized", "host_revoked", "unknown_host"]);
const SIGNED_OUT_LOOK_MS = 5 * 60_000;
const FULL_LOOK_MS = 5_000;
const START_AGAIN = 75;

export const TOO_OLD_COPY = "This version of NeuronPool is too old for the site. Run: neuronpool update";

export class DayCount {
  private day = "";
  private count = 0;

  constructor(private readonly now: () => Date = () => new Date()) {}

  add(): void {
    this.count = this.today() + 1;
  }

  today(): number {
    const day = this.now().toDateString();
    if (day !== this.day) {
      this.day = day;
      this.count = 0;
    }
    return this.count;
  }
}

export function serveLoopErrorCopy(err: unknown, fallback: string): string {
  const code = coordinatorErrorCode(err);
  if (code === "upgrade_required") return TOO_OLD_COPY;
  if (code) return SERVE_LOOP_ERROR_COPY[code] ?? fallback;
  if (looksLikeNetworkError(err)) return unreachableCopy(err);
  const msg = err instanceof Error ? err.message : String(err);
  if (msg && /\s/.test(msg) && !/^[a-z]+(?: [a-z]+)? \d+:/i.test(msg)) return msg;
  return fallback;
}

export type ServeGate = {
  state: ServeState;
  pausedReason: PausedReason | null;
  inWindow: boolean;
};

export type ServeGateInput = {
  now: Date;
  windows: string[];
  tz?: string;
  idleSeconds: number | null;
  pauseAfterMinutes?: number;
  assumeIdleWhenUnknown?: boolean;
  manualPause?: boolean;
};

export function evaluateServeGate(input: ServeGateInput): ServeGate {
  const inWindow = isInWindow(input.now, input.windows, input.tz);
  if (input.manualPause) return { state: "paused:manual", pausedReason: "manual", inWindow };
  if (!inWindow) return { state: "paused:schedule", pausedReason: "schedule", inWindow };
  if (input.pauseAfterMinutes != null && input.pauseAfterMinutes > 0) {
    const idle = isIdleEnough(input.idleSeconds, input.pauseAfterMinutes, input.assumeIdleWhenUnknown === true);
    if (!idle && input.idleSeconds === null) return { state: "paused:unknown_idle", pausedReason: "unknown_idle", inWindow };
    if (!idle) return { state: "paused:owner_active", pausedReason: "owner_active", inWindow };
  }
  return { state: "active", pausedReason: null, inWindow };
}

export function gateFromConfig(cfg: HostConfig, now: Date, idleSecs: number | null, tz?: string): ServeGate {
  return evaluateServeGate({
    now,
    windows: cfg.schedule?.windows ?? [],
    tz,
    idleSeconds: idleSecs,
    pauseAfterMinutes: cfg.idle?.pause_after_minutes,
    assumeIdleWhenUnknown: cfg.idle?.assume_idle_when_unknown === true,
    manualPause: cfg.schedule?.paused === true,
  });
}

export function pausePollMs(gate: ServeGate, now: Date, windows: string[], tz?: string): number {
  if (gate.state === "paused:schedule") {
    const next = nextTransition(now, windows, tz);
    if (next) return Math.min(Math.max(next.getTime() - now.getTime(), 250), 60_000);
  }
  return gate.state === "paused:owner_active" || gate.state === "paused:unknown_idle" ? IDLE_LOOK_MS : 1000;
}

const IDLE_LOOK_MS = 5_000;

export function pauseNews(gate: ServeGate, now: Date, windows: string[]): PauseNews | null {
  if (!gate.pausedReason) return null;
  const until = gate.pausedReason === "schedule" ? nextTransition(now, windows)?.getTime() : undefined;
  return { reason: gate.pausedReason, ...(until ? { until } : {}) };
}

export function shouldLease(gate: ServeGate): boolean {
  return gate.state === "active";
}

export async function syncRunnerToGate(
  gate: ServeGate,
  runner: { start(): Promise<void>; stop(): Promise<void> },
  started: { value: boolean },
  stopRunner: boolean,
): Promise<"started" | "stopped" | "unchanged"> {
  if (gate.state === "active") {
    if (!started.value) {
      await runner.start();
      started.value = true;
      return "started";
    }
    return "unchanged";
  }
  if (stopRunner && started.value) {
    await runner.stop();
    started.value = false;
    return "stopped";
  }
  return "unchanged";
}

export async function heartbeatOnce(
  client: HeartbeatClient,
  hostId: string,
  models: string[] | undefined,
  collect: () => Posture,
  resident?: string[],
  paused?: PauseNews | null,
  known?: LibraryKnown,
  holding?: string[],
): Promise<{ online: boolean; answered: { ok: boolean; reason?: string; trust_level: string } | null; library?: Library }> {
  const res = await client.heartbeat(hostId, models, resident, paused, ...((holding ? [known, holding] : known ? [known] : []) as [LibraryKnown?, string[]?]));
  let answered: { ok: boolean; reason?: string; trust_level: string } | null = null;
  if (res.challenge) {
    answered = await client.answerChallenge(hostId, res.challenge, collect());
  }
  return { online: res.online, answered, library: res.library };
}

export function attestationMessage(jobId: string, content: string): Uint8Array {
  const id = new TextEncoder().encode(jobId);
  const hash = createHash("sha256").update(content, "utf8").digest();
  const out = new Uint8Array(id.length + hash.length);
  out.set(id, 0);
  out.set(hash, id.length);
  return out;
}

export function attestCompletion(jobId: string, content: string): string | null {
  const keys = loadKeys();
  if (!keys) return null;
  return Buffer.from(sign(keys.signPriv, attestationMessage(jobId, content))).toString("base64");
}

export function commitCompletion(jobId: string, content: string, logprobs: TokenLogprob[] | null | undefined): string | null {
  const keys = loadKeys();
  if (!keys) return null;
  return Buffer.from(sign(keys.signPriv, commitmentMessage(jobId, content, logprobs))).toString("base64");
}

const STILL_WORKING_MS = 30_000;
const PROGRESS_MS = 5_000;
export const NON_STREAM_KEEPALIVE_MS = Math.floor(FIRST_TOKEN_DEADLINE_MS / 4);

type Watch = { stop: AbortSignal; progress: (percent: number) => void };

async function withKeepalive<T>(client: JobClient, jobId: string, every: number | undefined, work: (watch: Watch) => Promise<T>): Promise<T> {
  const stop = new AbortController();
  let sending: Promise<void> | null = null;
  let timer: NodeJS.Timeout;
  let percent: number | undefined;
  const send = () => {
    const news = percent === undefined ? [] : [percent];
    sending = (client.working ? client.working(jobId, ...news) : client.push(jobId, "")).catch((error: unknown) => {
      if (error instanceof JobGoneError) stop.abort(error);
    });
    timer = setTimeout(send, percent === undefined ? STILL_WORKING_MS : PROGRESS_MS);
  };
  const progress = (made: number) => {
    const first = percent === undefined;
    percent = made;
    if (!first) return;
    clearTimeout(timer);
    send();
  };
  timer = setTimeout(send, every ?? NON_STREAM_KEEPALIVE_MS);
  try {
    return await work({ stop: stop.signal, progress });
  } finally {
    clearTimeout(timer);
    await sending;
  }
}

async function executeMediaJob(client: JobClient, runner: InferenceRunner, job: LeasedJob, kind: Exclude<JobKind, "chat">, watch: Watch): Promise<"completed"> {
  const request = { ...job.request, model: job.request.model ?? job.model };
  if (kind === "stt") {
    const audio = request.audio_id && client.jobSound ? Buffer.from(await client.jobSound(job.id, request.audio_id)).toString("base64") : (request.audio_b64 ?? "");
    const heard = await runner.transcribe({ ...request, kind: "stt", model: request.model, audio_b64: audio });
    const seconds = Math.max(0, Math.ceil(heard.duration_seconds));
    await client.complete(job.id, { text: heard.text, seconds }, { prompt_tokens: seconds, completion_tokens: 0 });
    return "completed";
  }
  if (!runner.makeMedia || !client.sendFile) throw new Error("model_makes_no_media");
  const files = await runner.makeMedia(request, { stop: watch.stop, ...(kind === "video" ? { progress: watch.progress } : {}) });
  watch.stop.throwIfAborted();
  for (const [number, file] of files.entries()) await client.sendFile(job.id, number, file);
  await client.complete(job.id, { files: files.map((file) => ({ type: file.mime, size: file.bytes.byteLength })) }, { prompt_tokens: 0, completion_tokens: files.length });
  return "completed";
}

function stoppedAnswer(request: ChatRequest, said: string[], thoughts: string[]): RunnerResult {
  return {
    content: said.join(""),
    prompt_tokens: Math.ceil(JSON.stringify(request.messages ?? []).length / 4),
    completion_tokens: said.length + thoughts.length,
    reasoning_content: thoughts.join("") || undefined,
    finish_reason: "stop",
    logprobs: null,
  };
}

const LONGEST_STOP_MS = 45_000;
const LAST_NEWS_MS = 5_000;
const LIBRARY_NEWS_MS = { state: 1_000, progress: 10_000 } as const;
const SIGN_UP_WAIT_MS = { first: 2_000, most: 60_000 };

export function oneAtATime(work: () => Promise<void>): () => Promise<void> {
  let running: Promise<void> | null = null;
  let next: Promise<void> | null = null;
  const start = (): Promise<void> => {
    running = work().finally(() => {
      running = null;
    });
    return running;
  };
  return () => {
    if (next) return next;
    if (!running) return start();
    next = running
      .catch(() => {})
      .then(() => {
        next = null;
        return start();
      });
    return next;
  };
}

export function worthAskingAgain(error: unknown): boolean {
  return looksLikeNetworkError(error) || /^[a-z ]+ (?:429|5\d\d)\b/.test(error instanceof Error ? error.message : "");
}

export async function untilHeard<T>(ask: () => Promise<T>, say: (line: string) => void, wait: (ms: number) => Promise<unknown> = sleep): Promise<T> {
  let said: string | null = null;
  for (let ms = SIGN_UP_WAIT_MS.first; ; ms = Math.min(ms * 2, SIGN_UP_WAIT_MS.most)) {
    try {
      return await ask();
    } catch (error) {
      if (!worthAskingAgain(error)) throw error;
      const copy = `${serveLoopErrorCopy(error, "NeuronPool isn't answering.")} Still trying.`;
      if (copy !== said) say(copy);
      said = copy;
      await wait(ms);
    }
  }
}

export async function runsAlready(dir: string = configDir(), doFetch: typeof fetch = fetch): Promise<boolean> {
  try {
    const { port, token } = JSON.parse(readFileSync(ipcAuthPath(dir), "utf8")) as { port?: number; token?: string };
    if (!port || !token) return false;
    const res = await doFetch(`http://127.0.0.1:${port}/state`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(5_000) });
    return res.ok && typeof ((await res.json()) as { jobs_in_flight?: unknown }).jobs_in_flight === "number";
  } catch {
    return false;
  }
}
const SETTINGS_LOOK_MS = 500;
const WORDS_APART_MS = 25;

function steadyStream(push: (text: string) => Promise<void>): { add(text: string, thought?: boolean): void; end(): Promise<void> } {
  const waiting: { text: string; thought: boolean }[] = [];
  let sending: Promise<void> | null = null;
  let problem: { error: unknown } | null = null;
  let hurry: () => void = () => {};
  let over = false;
  const ready = () => {
    const text = waiting[0]?.text ?? "";
    return !over && waiting.length === 1 && /[\uD800-\uDBFF]$/.test(text) ? text.length - 1 : text.length;
  };
  const ending = new Promise<void>((resolve) => {
    hurry = resolve;
  });
  const send = async () => {
    while (ready() > 0 && !problem) {
      const first = waiting[0]!;
      const text = first.text.slice(0, ready());
      first.text = first.text.slice(text.length);
      if (!first.text) waiting.shift();
      try {
        await Promise.all([push(first.thought ? asThought(text) : text), Promise.race([sleep(WORDS_APART_MS), ending])]);
      } catch (error) {
        problem = { error };
      }
    }
    sending = null;
  };
  const check = () => {
    if (problem) throw problem.error;
  };
  return {
    add(text, thought = false) {
      check();
      const last = waiting.at(-1);
      if (last?.thought === thought) last.text += text;
      else waiting.push({ text, thought });
      if (ready() > 0) sending ??= send();
    },
    async end() {
      over = true;
      hurry();
      await sending;
      if (ready() > 0) await send();
      check();
    },
  };
}

export function engineAwayCopy(env: NodeJS.ProcessEnv = process.env, then = "then run neuronpool serve again."): string {
  const runner = env.NEURONPOOL_RUNNER?.trim().toLowerCase();
  if (runner === "ollama") return `Ollama isn't answering at ${env.NEURONPOOL_OLLAMA_URL ?? OLLAMA_DEFAULT_URL}. Start Ollama, ${then}`;
  if (runner === "vllm") return `vLLM isn't answering${env.NEURONPOOL_VLLM_URL ? ` at ${env.NEURONPOOL_VLLM_URL}` : ""}. Start or install vLLM, ${then}`;
  return `The engine on this computer isn't answering. Start it, ${then}`;
}

export function troubleCopy(error: unknown, model: string, env: NodeJS.ProcessEnv = process.env): string | null {
  if (error instanceof JobGoneError) return "That question was canceled or went to another computer.";
  const message = error instanceof Error ? error.message : "";
  const refusal = refusalOf(message);
  if (refusal === "context_length_exceeded") return `Turned down a question longer than ${model} can read. Nothing is wrong with this computer.`;
  if (refusal) return `Turned down a question ${model} can't take. Nothing is wrong with this computer.`;
  if (message === OUT_OF_MEMORY) return `${model} ran out of memory. A smaller model fits this computer better.`;
  if (message !== RUNNER_UNAVAILABLE) return null;
  return managesModels(env) ? `${model} is starting again.` : engineAwayCopy(env, "and questions are answered again.");
}

type Started = { client: JobClient; refused: AbortSignal; settled: Promise<void> };

function startBeside(client: JobClient, jobId: string): Started {
  const refused = new AbortController();
  const started = client.start(jobId);
  const settled = started.catch((error: unknown) => refused.abort(error));
  const once = <T>(send: () => Promise<T>): Promise<T> => started.then(send);
  return {
    refused: refused.signal,
    settled,
    client: {
      start: () => started,
      push: (id, content) => once(() => client.push(id, content)),
      working: client.working && ((id, progress) => once(() => client.working!(id, progress))),
      complete: (id, result, usage) => once(() => client.complete(id, result, usage)),
      fail: (id, error) => settled.then(() => client.fail(id, error)),
      sendFile: client.sendFile && ((id, number, file) => client.sendFile!(id, number, file)),
      jobSound: client.jobSound && ((id, sound) => client.jobSound!(id, sound)),
    },
  };
}

export async function executeJob(
  site: JobClient,
  runner: InferenceRunner,
  job: LeasedJob,
  opts: { keepaliveMs?: number; onTrouble?: (error: unknown) => void } = {},
): Promise<"completed" | "failed"> {
  const kind = resolveJobKind(job.kind ?? job.request.kind);
  const { client, refused, settled } = startBeside(site, job.id);
  try {
    if (kind !== "chat") await client.start(job.id);
    if (kind !== "chat" && runner.makeMedia) return await withKeepalive(client, job.id, opts.keepaliveMs, (watch) => executeMediaJob(client, runner, job, kind, watch));
    if (kind === "image") {
      const prompt = job.request.prompt ?? job.request.messages.at(-1)?.content ?? "";
      const n = Math.max(1, Math.min(job.request.n ?? 1, 4));
      const generated = await runner.generateImage({
        kind: "image",
        model: job.request.model ?? job.model,
        prompt,
        n,
        size: job.request.size,
      });
      await client.complete(
        job.id,
        {
          created: Math.floor(Date.now() / 1000),
          data: generated.images.map((img) =>
            img.b64_json ? { b64_json: img.b64_json } : { url: img.url ?? "" },
          ),
        },
        { prompt_tokens: 0, completion_tokens: generated.n },
      );
      return "completed";
    }
    if (kind === "stt") {
      const transcribed = await runner.transcribe({
        kind: "stt",
        model: job.request.model ?? job.model,
        audio_b64: job.request.audio_b64 ?? "",
        filename: job.request.filename,
        language: job.request.language,
        duration_seconds: job.request.duration_seconds,
      });
      const seconds = Math.max(0, Math.ceil(transcribed.duration_seconds));
      await client.complete(job.id, { text: transcribed.text }, { prompt_tokens: seconds, completion_tokens: 0 });
      return "completed";
    }
    const streaming = job.request.stream === true;
    let result: RunnerResult;
    const said: string[] = [];
    const thoughts: string[] = [];
    try {
      if (streaming) {
        const stream = steadyStream((text) => client.push(job.id, text));
        let workedAt = 0;
        result = await runner.complete(job.request, async (token, thought) => {
          if (thought && job.thoughts) {
            thoughts.push(thought);
            stream.add(thought, true);
            return;
          }
          if (!token) {
            if (Date.now() - workedAt < NON_STREAM_KEEPALIVE_MS) return;
            workedAt = Date.now();
            return client.working?.(job.id);
          }
          said.push(token);
          stream.add(token);
        }, refused);
        await stream.end();
      } else result = await withKeepalive(client, job.id, opts.keepaliveMs, ({ stop }) => runner.complete(job.request, undefined, AbortSignal.any([stop, refused])));
    } catch (err) {
      if (!(err instanceof AnswerStoppedError)) throw err;
      result = stoppedAnswer(job.request, said, thoughts);
    }
    const message: { role: "assistant"; content: string; tool_calls?: unknown[]; reasoning_content?: string } = {
      role: "assistant",
      content: result.content,
    };
    if (result.tool_calls) message.tool_calls = result.tool_calls;
    if (result.reasoning_content) message.reasoning_content = result.reasoning_content;
    const attestation = attestCompletion(job.id, result.content);
    const commitment = commitCompletion(job.id, result.content, result.logprobs ?? null);
    await client.complete(
      job.id,
      {
        id: job.id,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: job.model,
        choices: [{ index: 0, message, finish_reason: result.finish_reason ?? "stop" }],
        usage: {
          prompt_tokens: result.prompt_tokens,
          completion_tokens: result.completion_tokens,
          total_tokens: result.prompt_tokens + result.completion_tokens,
        },
        ...(attestation ? { attestation } : {}),
        ...(commitment ? { commitment } : {}),
      },
      {
        prompt_tokens: result.prompt_tokens,
        completion_tokens: result.completion_tokens,
        logprobs: result.logprobs ?? null,
        ...(commitment ? { commitment } : {}),
      },
    );
    return "completed";
  } catch (caught) {
    await settled;
    const err: unknown = refused.aborted ? refused.reason : caught;
    opts.onTrouble?.(err);
    if (err instanceof AnswerStoppedError) await client.fail(job.id, "reader_left");
    if (err instanceof JobGoneError) return "failed";
    const message = err instanceof Error ? err.message : String(err);
    await client.fail(job.id, message);
    return "failed";
  }
}

export function backendFromHardware(hardware: HardwareSummary, platform = process.platform): string {
  const vendor = hardware.gpus[0]?.vendor;
  if (vendor === "apple" || platform === "darwin") return "metal";
  if (vendor === "nvidia") return "cuda";
  if (vendor === "amd") return "rocm";
  if (hardware.gpus.length > 0) return "vulkan";
  return "cpu";
}

const ENGINE_SETTINGS = ["NEURONPOOL_LLAMA_URL", "NEURONPOOL_MLX_URL", "NEURONPOOL_MODEL_PATH", "NEURONPOOL_MLX_MODEL", "NEURONPOOL_MOCK_INFERENCE"] as const;

export function inContainer(env: NodeJS.ProcessEnv = process.env, exists: (file: string) => boolean = existsSync): boolean {
  return Boolean(env.KUBERNETES_SERVICE_HOST) || exists("/.dockerenv") || exists("/run/.containerenv");
}

export function managesModels(env: NodeJS.ProcessEnv = process.env): boolean {
  const runner = env.NEURONPOOL_RUNNER?.trim().toLowerCase();
  return (!runner || runner === "llamacpp") && ENGINE_SETTINGS.every((name) => !env[name]);
}

export async function introduceComputer(cfg: HostConfig, client: Pick<NeuronpoolClient, "register">, platform: NodeJS.Platform = process.platform): Promise<void> {
  assertSupportedHost(platform);
  const hardware = await detectHardware({ platform });
  const registered = await signUpComputer(cfg, { os: hostOsFor(platform), hostname: cfg.hostname ?? "host", runner: "llamacpp", models: [], resident: [], hardware, library: true, slots: answerSlots(hardware) }, { register: (body, keys) => client.register(body, keys) });
  cfg.hostId = registered.host.id;
  delete cfg.freshSignIn;
  saveConfig(cfg);
}

export function answerSlots(hardware: HardwareSummary, cores = Math.min(os.availableParallelism(), Math.ceil(computeLimits().cores ?? Infinity))): number {
  if (hardware.gpus.length > 0) return 8;
  return cores >= 4 ? 4 : 2;
}

export async function serve(
  cfg: HostConfig,
  runner?: InferenceRunner,
  platform = process.platform,
  opts: { verifier?: boolean } = {},
): Promise<void> {
  applyAntiDebugGuard({ platform });
  assertSupportedHost(platform);
  if (await runsAlready()) throw new Error("NeuronPool already runs on this computer. Stop that one first, or keep it and close this one.");
  const here = inContainer() ? null : machineMark(platform);
  if (cameFromElsewhere(cfg, here) && !cfg.freshSignIn) throw new Error("These settings were copied from another computer. To add this one, run neuronpool login, then neuronpool serve.");
  if (here) cfg.machine = here;
  if (platform === "darwin") trimServiceLog();
  if (stopLeftovers() > 0) console.log("Stopped an engine left running from last time.");
  let settled = cfg;
  let saidDamaged = false;
  const settings = (): HostConfig => {
    try {
      settled = loadConfig();
      saidDamaged = false;
    } catch (error) {
      if (!(error instanceof DamagedSettingsError)) throw error;
      if (!saidDamaged) console.error(`The settings file ${error.file} is damaged. Using the settings from before.`);
      saidDamaged = true;
    }
    return settled;
  };
  let saidWhy: string | null = null;
  const idle = new IdleWatch(() => idleSeconds({ platform }));
  await idle.now(cfg);
  const unread = unreadableCopy(cfg.schedule?.windows ?? []);
  if (unread) console.error(unread);
  const client = new NeuronpoolClient(cfg);
  const detected = await detectHardware({ platform });
  const cards = detected.gpus.length > 0 && detected.gpus.every((gpu) => gpu.vendor === "nvidia") ? chosenCards(process.env) : null;
  if (cards) process.env.GGML_VK_VISIBLE_DEVICES ??= cards.join(",");
  const reaches = runner || !managesModels() || new EngineStore({ product: "text", gpus: detected.gpus }).reachesCards();
  if (!reaches) console.log("The engine can't use this computer's graphics card, so models run on the processor.");
  const hardware = reaches ? detected : { ...detected, gpus: [] };
  const library = !runner && managesModels() ? new ModelLibrary({ apiUrl: cfg.apiUrl, token: cfg.hostToken, hardware, cards: detected.gpus, slots: answerSlots(hardware), log: (line) => console.log(line) }) : null;
  const slots = library?.slots ?? 1;
  const r = library ?? runner ?? (await selectRunner(platform));
  await r.start();
  let models = await r.models();
  const resolved = r.id === "mock" ? resolveRunnerId(platform, process.env.NEURONPOOL_RUNNER) : r.id;
  const runnerId =
    resolved === "image" || resolved === "stt" || resolved === "vllm" || resolved === "ollama"
      ? "llamacpp"
      : resolved;
  const registered = await untilHeard(() => signUpComputer(cfg, {
    os: hostOsFor(platform),
    hostname: cfg.hostname ?? "host",
    runner: runnerId,
    models,
    resident: residentModelIds(models, cfg.pin),
    hardware,
    library: library !== null,
    slots,
  }, { register: (body, keys) => client.register(body, keys) }), (line) => console.error(line));
  if (!cfg.hostId && inContainer()) console.warn(`Keep ${configDir()} on a volume. Without it, every restart of this container adds another computer to your account.`);
  cfg.hostId = registered.host.id;
  delete cfg.freshSignIn;
  saveConfig(cfg);
  const hostName = hostRegisterCopy(registered.host.hostname ?? cfg.hostname, registered.host.id);
  console.log(library || models.length === 0 ? `Sharing ${hostName} (${registered.host.id})` : `Sharing ${models.join(", ")} from ${hostName} (${registered.host.id})`);
  if (!library && models.length === 0) console.warn("The engine on this computer has none of the models it should share, so it gets no questions. Add a model to the engine. With NEURONPOOL_MODELS set, use a name the engine has.");
  if (opts.verifier) {
    const artifact = process.env.NEURONPOOL_MODEL_SHA256?.trim() || computeBuildHash();
    await client.registerVerifier({
      host_id: registered.host.id,
      artifact_sha256: artifact,
      backend: library ? engineBackends(platform, hardware.gpus)[0]! : backendFromHardware(hardware, platform),
      quant: process.env.NEURONPOOL_QUANT ?? null,
    });
    console.log("Also checking other computers' answers.");
  }

  const runnerStarted = { value: true };
  let lastState: ServeState | null = null;
  const nameOf = (id: string) => library?.nameOf(id) ?? id;
  const ipcLive: IpcRuntimeSnapshot = {
    online: false,
    models,
    model: models[0] ?? cfg.models?.[0] ?? null,
    jobsInFlight: 0,
    jobsToday: 0,
    hostId: registered.host.id,
  };
  const answered = new DayCount();
  let ipc: IpcServerHandle | null = null;
  try {
    ipc = await startIpcServer({
      handlers: createDaemonIpcHandlers({
        runtime: () => ({ ...ipcLive, jobsToday: answered.today() }),
        gate: (liveCfg) => gateFromConfig(liveCfg, new Date(), idle.read(liveCfg)),
        earnings: () => fetchIpcEarnings(client),
        pool: () => fetchIpcPool(client, settings()),
      }),
    });
  } catch (err) {
    console.error(serveLoopErrorCopy(err, "We couldn't start the local connection for the menu bar app."));
  }

  const currentGate = (): ServeGate => {
    const live = settings();
    return gateFromConfig(live, new Date(), idle.read(live));
  };

  const line = new ReportLine();
  const skipped: { training: string | null; rev: number } = { training: null, rev: -1 };
  const known = (): LibraryKnown | undefined => (library ? line.next(library.rev, library.report()) : undefined);
  const learn = (sent: LibraryKnown | undefined, news: Library | undefined) => {
    if (!library) return;
    line.heard(sent, news !== undefined);
    if (news) {
      reuseTrainingFiles(trainingDir, modelsDir(platform), news.models.flatMap((model) => model.files), news.training === null && !helping);
      library.apply(news);
    }
    if (library.rev >= 0 && library.training === null && !helping) forgetTrainingFiles(trainingDir);
    if (news && news.rev !== skipped.rev) skipped.training = null;
  };

  const trainingDir = path.join(configDir(platform), "training");
  let helping = false;
  let stopping = false;
  let signedInAgain = false;
  const held = new Map<string, NeuronpoolClient>();
  let connection: "online" | "offline" | "unreachable" | null = null;
  let problem: string | null = null;
  let signedOut = false;
  const trouble = (err: unknown, fallback: string) => {
    const copy = serveLoopErrorCopy(err, fallback);
    if (copy !== problem) console.error(copy);
    problem = copy;
    connection = "unreachable";
    if (ipcLive.online) {
      ipcLive.online = false;
      ipc?.emitState();
    }
    signedOut = SIGNED_OUT.has(coordinatorErrorCode(err) ?? "");
  };
  const beat = oneAtATime(async () => {
    try {
      const gate = currentGate();
      const listed = library || r.id === "ollama" || r.id === "vllm" ? await r.models() : models;
      if (library || listed.length > 0) models = listed;
      const current = models;
      ipcLive.models = [...new Set(current.map(nameOf))];
      const sent = known();
      const { online, answered, library: news } = await heartbeatOnce(
        client,
        registered.host.id,
        current,
        () => collectPosture({ platform }),
        residentModelIds(current, cfg.pin),
        stopping ? { reason: "stopping" } : pauseNews(gate, new Date(), settings().schedule?.windows ?? []),
        sent,
        [...held.keys()],
      );
      learn(sent, news);
      problem = null;
      if (signedOut) {
        signedOut = false;
        wakeUp();
      }
      if (answered && !answered.ok && answered.reason !== "unblessed_build") console.error("NeuronPool could not confirm this computer's identity. Trying again later.");
      ipcLive.online = online;
      ipc?.emitState();
      const next = online ? "online" : "offline";
      if (next !== connection && !gate.pausedReason && !stopping) {
        const empty = library && current.length === 0 && (news?.models.length ?? 0) === 0;
        console.log(!online ? "Not taking questions right now." : empty ? `Connected. Choose a model for this computer at ${cfg.apiUrl}/dashboard/models` : "Connected. Waiting for questions.");
      }
      connection = next;
    } catch (err) {
      trouble(err, "We couldn't check in. Trying again shortly.");
    }
  });
  await beat();
  if (process.stdout.isTTY) console.log(isServiceInstalled() ? "Keep this window open. Closing it stops sharing until you next sign in to this computer." : "Keep this window open. Closing it stops sharing. To share in the background, run neuronpool install-service.");
  if (library && !currentGate().pausedReason) void library.getEngine();
  let beatAt = performance.now();
  const timer = setInterval(() => {
    if (signedOut) return;
    if (link?.open && performance.now() - beatAt < LINKED_HEARTBEAT_MS) return;
    beatAt = performance.now();
    void beat();
  }, HEARTBEAT_INTERVAL_MS);
  let soon: { at: number; timer: NodeJS.Timeout } | null = null;
  library?.onChange((news) => {
    const at = performance.now() + LIBRARY_NEWS_MS[news];
    if (soon && soon.at <= at) return;
    if (soon) clearTimeout(soon.timer);
    const timer = setTimeout(() => {
      soon = null;
      void beat();
    }, LIBRARY_NEWS_MS[news]);
    soon = { at, timer };
  });

  let wake: () => void = () => {};
  const stopRequested = new Promise<void>((resolve) => {
    wake = resolve;
  });
  let rung = false;
  let ringing: () => void = () => {};
  const wakeUp = () => {
    rung = true;
    ringing();
  };
  watchFile(configPath(), { interval: SETTINGS_LOOK_MS }, wakeUp).unref();
  const nap = async (ms: number) => {
    const ring = new Promise<void>((resolve) => {
      ringing = resolve;
    });
    if (!rung) await Promise.race([sleep(ms), stopRequested, ring]);
    rung = false;
  };
  const link = cfg.hostToken
    ? new ComputerLink({
        apiUrl: cfg.apiUrl,
        token: cfg.hostToken,
        host: registered.host.id,
        refused: () => signedOut,
        onBlocked: () => {
          if (connection !== "online") return false;
          console.log(`Live connection blocked. A web server or firewall between here and ${cfg.apiUrl} drops WebSockets. Answers still work, but each starts up to a second later. To fix it, let that server pass the Upgrade and Connection headers.`);
          return true;
        },
        onRing: () => {
          wakeUp();
          if (helping) void beat();
        },
        onChange: (open) => {
          client.linked = open;
          if (open) void beat();
          else wakeUp();
        },
      })
    : null;
  void link?.run();
  const stop = () => {
    if (stopping) process.exit(1);
    stopping = true;
    console.log("Stopping after the current answer. Press Ctrl-C again to stop now.");
    if (held.size > 0) void beat();
    void ipc?.close();
    wake();
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  process.on("SIGHUP", stop);
  process.on("SIGBREAK", stop);

  const helpTrain = async (training: string): Promise<"over" | "failed"> => {
    if (!library) return "over";
    const stopTraining = new AbortController();
    const watch = setInterval(() => {
      if (stopping || library.training !== training || !shouldLease(currentGate())) stopTraining.abort();
    }, 1_000);
    const keys = loadKeys();
    helping = true;
    await library.stop();
    try {
      return await new TrainingHand({
        client,
        apiUrl: cfg.apiUrl,
        token: cfg.hostToken,
        training,
        host: registered.host.id,
        memory: memoryForModels(hardware),
        dir: trainingDir,
        modelsDir: modelsDir(platform),
        signal: stopTraining.signal,
        log: (line) => console.log(line),
        sign: (message) => (keys ? Buffer.from(sign(keys.signPriv, new TextEncoder().encode(message))).toString("base64") : null),
      }).run();
    } catch (error) {
      if (!stopTraining.signal.aborted) throw error;
      return "over";
    } finally {
      clearInterval(watch);
      helping = false;
      if (!stopping) void library.start();
    }
  };

  const active = new Set<Promise<void>>();
  const answer = async (rawJob: LeasedJob) => {
    const mine = client.forAttempt(rawJob.attempt);
    held.set(rawJob.id, mine);
    let opened: { job: LeasedJob; coordinatorEpk: string | null };
    try {
      opened = openLeasedJob(rawJob);
    } catch (error) {
      console.error(error instanceof KeysProblem ? error.message : `Skipped a question this computer could not unlock (${rawJob.id})`);
      await mine.fail(rawJob.id, "seal_open_failed");
      return;
    }
    const { job, coordinatorEpk } = opened;
    const model = nameOf(job.model);
    console.log(`Answering a question with ${model} (${job.id})`);
    ipcLive.model = model;
    ipcLive.jobsInFlight += 1;
    ipc?.emitJob({ id: job.id, model, status: "started" });
    const startedAt = Date.now();
    let status: "completed" | "failed" = "failed";
    let why: string | null = null;
    try {
      status = await executeJob(coordinatorEpk ? sealingJobClient(mine, coordinatorEpk) : mine, r, job, { onTrouble: (error) => (why = troubleCopy(error, job.model)) });
    } finally {
      ipcLive.jobsInFlight -= 1;
      if (status === "completed") answered.add();
      ipc?.emitJob({ id: job.id, model, status });
      ipc?.emitState();
      console.log(status === "completed" ? `Answered (${job.id})` : `Could not answer (${job.id})`);
      if (why && why !== saidWhy) console.log(why);
      saidWhy = why;
    }
    reportRunnerStats(settings(), { runner: r.id, model: job.model, ttft_ms: Math.max(0, Date.now() - startedAt), platform });
  };
  const begin = (rawJob: LeasedJob) => {
    const work = answer(rawJob)
      .catch((err) => console.error(serveLoopErrorCopy(err, "We couldn't send an answer. Trying the next question.")))
      .finally(() => {
        held.delete(rawJob.id);
        active.delete(work);
        wakeUp();
      });
    active.add(work);
  };

  let resting = false;
  while (!stopping) {
    try {
      const live = settings();
      if (signedOut) {
        if (live.hostToken && live.hostToken !== cfg.hostToken) {
          console.log("Signed in again. Start sharing with: neuronpool serve");
          signedInAgain = true;
          break;
        }
        if (!resting && active.size === 0) {
          resting = true;
          await r.stop().catch(() => {});
          runnerStarted.value = false;
        }
        await nap(SIGNED_OUT_LOOK_MS);
        if (stopping) break;
        await beat();
        continue;
      }
      if (resting) {
        resting = false;
        await r.start();
        runnerStarted.value = true;
      }
      const now = new Date();
      const windows = live.schedule?.windows ?? [];
      const gate = gateFromConfig(live, now, await idle.now(live));
      const runnerAction = active.size > 0 ? "unchanged" : await syncRunnerToGate(gate, r, runnerStarted, live.idle?.stop_runner === true);
      if (gate.state !== lastState) {
        if (lastState) void beat();
        if (gate.pausedReason) console.log(servingCopy(gate.state, windows, now));
        else if (lastState) console.log(connection === "online" ? "Taking questions again." : "Sharing again once NeuronPool answers.");
        if (runnerAction === "stopped") console.log("Closed the model to free up memory.");
        lastState = gate.state;
      }
      if (!shouldLease(gate)) {
        await (active.size > 0 ? Promise.race([...active, nap(1000)]) : nap(pausePollMs(gate, now, windows)));
        continue;
      }
      if (library?.training && library.training !== skipped.training) {
        const training = library.training;
        await Promise.all(active);
        skipped.training = (await helpTrain(training)) === "failed" ? training : null;
        if (skipped.training) skipped.rev = library.rev;
        else await beat();
        continue;
      }
      if (active.size >= slots) {
        await Promise.race([...active, nap(FULL_LOOK_MS)]);
        continue;
      }
      const sent = known();
      const { job: rawJob, library: news } = await client.lease(registered.host.id, sent, [...held.keys()]);
      learn(sent, news);
      if (connection === "unreachable") void beat();
      if (!rawJob) {
        if (library?.training && library.training !== skipped.training) continue;
        if (opts.verifier) {
          const { job: vjob } = await client.leaseVerify(registered.host.id);
          if (vjob) {
            await client.completeVerify(vjob.id, await r.scorePositions(vjob));
            console.log(`Checked an answer (${vjob.id})`);
            continue;
          }
        }
        await nap(link?.open ? LINKED_HEARTBEAT_MS : 1000);
        continue;
      }
      begin(rawJob);
    } catch (err) {
      trouble(err, "We couldn't ask for the next question. Trying again shortly.");
      if (!signedOut) await nap(2000);
    }
  }
  await Promise.race([Promise.all(active), sleep(LONGEST_STOP_MS)]);
  await Promise.race([Promise.all([...held].map(([id, mine]) => mine.fail(id, "computer_stopping").catch(() => {}))), sleep(LAST_NEWS_MS)]);
  clearInterval(timer);
  link?.stop();
  if (runnerStarted.value) await r.stop().catch(() => {});
  console.log("Stopped.");
  process.exit(signedInAgain ? START_AGAIN : 0);
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}
