import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isMadeVersion, modelMemory, modelsMatch, type Library, type LibraryError, type LibraryModel, type LibraryReport, type ModelFile, type ModelKind } from "@neuronpool/shared";
import { configDir, modelsDir } from "./config";
import { DownloadError, dropDamaged, fetchFile, freeBytes, hasRoomFor, sameFileAt, spareFor, storedPath } from "./download";
import { formatBytes } from "./models";
import { EngineError, engineEnv, EngineStore, type EngineProduct } from "./engine";
import type { HardwareSummary } from "./hardware";
import { StartError, startModelServer, type LocalFile, type ModelServer } from "./model-server";
import { makeImages, makeVideo, transcribeSound, type MediaFile, type MediaWatch } from "./media";
import { makeSpeech } from "./speech";
import { JobGoneError } from "./abort";
import {
  EngineRefusedError,
  LlamaCppRunner,
  type ChatRequest,
  type EmbedResult,
  type ImageResult,
  type OnToken,
  type InferenceRunner,
  type JobKind,
  type PositionCheck,
  type RunnerResult,
  type SttRequest,
  type SttResult,
  type TokenLogprob,
} from "./runner";

export type LibraryNews = "state" | "progress";

type Phase =
  | { state: "waiting" }
  | { state: "downloading"; done: number }
  | { state: "making"; done: number }
  | { state: "starting"; engine?: number }
  | { state: "ready"; server: ModelServer; chat: LlamaCppRunner }
  | { state: "failed"; error: LibraryError };

type Slot = { model: LibraryModel; phase: Phase; stop: AbortController; files: LocalFile[] | null; queued: boolean; stops: number[]; rechecked: boolean; told: number; retries: number; fails: number; answering: Set<Promise<unknown>>; made?: number };

export type MakeTool = (source: string, target: string, quant: string, signal: AbortSignal, onProgress: (share: number) => void) => Promise<void>;

export type LibraryOptions = {
  apiUrl: string;
  token?: string;
  hardware: HardwareSummary;
  slots?: number;
  dir?: string;
  engines?: Record<EngineProduct, Pick<EngineStore, "get" | "newest">>;
  startServer?: typeof startModelServer;
  makeTool?: MakeTool;
  fetch?: typeof fetch;
  log?: (line: string) => void;
  tidyWaitMs?: number;
  finishMs?: number;
  retryMs?: number;
  now?: () => number;
  home?: string;
  cards?: HardwareSummary["gpus"];
};

const USED_BY = ".used-by-";
const STOPS_MOST = 3;
const STOPS_WITHIN_MS = 10 * 60_000;
const WORTH_ANOTHER_TRY: readonly LibraryError[] = ["no_memory", "start_failed", "keeps_stopping", "download_failed", "engine_failed", "no_space", "folder_locked"];
const FORGET_TRIES = 6;
const FORGET_WAIT_MS = 5_000;
const MAKE_GUESS_SHORT = 1.4;
const DISK_FULL_BYTES = 128 * 1024 * 1024;
const FAILS_BEFORE_RESTART = 3;
const MADE_FOLDER = "made";

export class MakeError extends Error {}

function toolBeside(bin: string): string | null {
  const name = process.platform === "win32" ? "llama-quantize.exe" : "llama-quantize";
  const spots = [path.join(path.dirname(bin), name), ...(process.env.PATH ?? "").split(path.delimiter).map((dir) => path.join(dir, name))];
  return spots.find((spot) => spot !== name && fs.existsSync(spot)) ?? null;
}

export function quantizeWith(bin: string): MakeTool {
  return (source, target, quant, signal, onProgress) =>
    new Promise<void>((resolve, reject) => {
      const tool = toolBeside(bin);
      if (!tool) return reject(new MakeError("this engine has no tool for making versions"));
      const child = spawn(tool, ["--allow-requantize", source, target, quant], { env: engineEnv(tool), stdio: ["ignore", "pipe", "pipe"] });
      const stopNow = () => child.kill();
      signal.addEventListener("abort", stopNow, { once: true });
      let last = "";
      const read = (text: Buffer) => {
        last = (last + text.toString("utf8")).slice(-2_000);
        const step = [...last.matchAll(/\[\s*(\d+)\/\s*(\d+)\]/g)].at(-1);
        if (step && Number(step[2]) > 0) onProgress(Math.min(1, Number(step[1]) / Number(step[2])));
      };
      child.stdout.on("data", read);
      child.stderr.on("data", read);
      child.on("error", (error) => reject(new MakeError(error.message)));
      child.on("close", (code) => {
        signal.removeEventListener("abort", stopNow);
        if (code === 0) resolve();
        else reject(new MakeError(last.trim().split("\n").at(-1) ?? `stopped with ${code}`));
      });
    });
}

const called = (model: Pick<LibraryModel, "id" | "name">) => model.name || model.id;

function wholePercent(done: number, model: LibraryModel): number {
  const size = model.make?.size ?? model.files.reduce((sum, file) => sum + file.size, 0);
  return done >= size ? size : Math.floor((Math.floor((done / size) * 100) * size) / 100);
}

function engineAtFault(error: unknown): boolean {
  return !(error instanceof EngineRefusedError) && !(error instanceof JobGoneError) && (error as Error | null)?.name !== "AbortError";
}

function productFor(kind: ModelKind): EngineProduct {
  return kind === "image" || kind === "video" ? "pictures" : "text";
}

const RETRY_FIRST_MS = 5 * 60_000;
const ENGINE_RETRIES_MOST = 4;
const FINISH_LIMIT_MS = 2 * 60_000;
const RETRY_MOST_MS = 60 * 60_000;

export function awayDrive(dir: string, platform: string = process.platform, exists: (at: string) => boolean = fs.existsSync): boolean {
  const drive = platform === "darwin" ? /^\/Volumes\/[^/]+/.exec(dir)?.[0] : undefined;
  return drive !== undefined && !exists(drive);
}

function failureOf(error: unknown): LibraryError {
  if (error instanceof DownloadError || error instanceof StartError) return error.reason;
  if (error instanceof EngineError) return error.needs ? "needs_software" : "engine_failed";
  if (error instanceof MakeError) return "make_failed";
  const code = (error as NodeJS.ErrnoException)?.code ?? "";
  if (code === "ENOSPC") return "no_space";
  if (["EACCES", "EPERM", "EROFS", "ENOENT", "ENOTDIR"].includes(code)) return "folder_locked";
  return "start_failed";
}

export function failureCopy(error: LibraryError): string {
  switch (error) {
    case "no_space":
      return "This computer doesn't have enough free disk space.";
    case "no_memory":
      return "This computer doesn't have enough memory for it.";
    case "download_failed":
      return "The download stopped. Check the internet connection and try again.";
    case "file_gone":
      return "The file is no longer offered, or its owner must grant access. Pick another version.";
    case "file_too_big":
      return "This drive cannot hold a file this large. Format it as exFAT, NTFS, APFS or ext4.";
    case "damaged":
      return "The download was damaged. Try again.";
    case "engine_failed":
      return "The engine that runs models couldn't be installed.";
    case "unsupported":
      return "The engine can't run this kind of model.";
    case "start_failed":
      return "It didn't start.";
    case "keeps_stopping":
      return "It keeps stopping. Close other programs, or pick a smaller version.";
    case "folder_locked":
      return "NeuronPool can't write to its models folder. Allow it, or set NEURONPOOL_MODELS_DIR to another folder.";
    case "make_failed":
      return "This computer couldn't make that version.";
    case "needs_software":
      return "This computer is missing software the engine needs.";
  }
}

export class ModelLibrary implements InferenceRunner {
  readonly id = "llamacpp" as const;
  readonly kinds: JobKind[] = ["chat", "image", "stt", "speech", "video"];
  rev = -1;
  training: string | null = null;
  readonly slots: number;
  private readonly held = new Map<string, Slot>();
  private readonly dir: string;
  private readonly mark: string;
  private readonly engines: Record<EngineProduct, Pick<EngineStore, "get" | "newest">>;
  private listener: (news: LibraryNews) => void = () => {};
  private turn: Promise<void> = Promise.resolve();
  private starting: Promise<void> = Promise.resolve();
  private awake = new AbortController();
  private readonly closing = new Set<Promise<void>>();
  private asleep = false;

  constructor(private readonly opts: LibraryOptions) {
    this.slots = opts.slots ?? 1;
    this.dir = opts.dir ?? modelsDir();
    this.mark = createHash("sha256").update(`${os.hostname()} ${opts.home ?? configDir()}`).digest("hex").slice(0, 16);
    try {
      fs.mkdirSync(this.dir, { recursive: true });
    } catch (error) {
      opts.log?.(awayDrive(this.dir) ? `The drive with the models folder isn't connected: ${this.dir}. Connect it, then start NeuronPool again.` : `${failureCopy(failureOf(error))} ${this.dir}`);
    }
    const gpus = opts.cards ?? opts.hardware.gpus;
    this.engines = opts.engines ?? {
      text: new EngineStore({ product: "text", gpus, log: opts.log, apiUrl: opts.apiUrl, onProgress: (percent) => this.engineComing("text", percent) }),
      pictures: new EngineStore({ product: "pictures", gpus, log: opts.log, apiUrl: opts.apiUrl, onProgress: (percent) => this.engineComing("pictures", percent) }),
    };
  }

  onChange(listener: (news: LibraryNews) => void): void {
    this.listener = listener;
  }

  inform(): void {
    this.listener("state");
  }

  async getEngine(): Promise<void> {
    await this.engines.text.get().catch((error: unknown) => {
      if (this.held.size === 0) this.opts.log?.(`${failureCopy(failureOf(error))} ${error instanceof Error ? `(${error.message}) ` : ""}Trying again with your first model.`);
    });
  }

  private engineComing(product: EngineProduct, percent: number): void {
    for (const slot of this.held.values()) if (slot.phase.state === "starting" && productFor(slot.model.kind) === product && slot.phase.engine !== percent) this.set(slot, { state: "starting", engine: percent });
  }

  busy(): boolean {
    return [...this.held.values()].some((slot) => slot.phase.state !== "ready" && slot.phase.state !== "failed");
  }

  report(): LibraryReport[] {
    return [...this.held.values()].map(({ model, phase, made }) => ({
      id: model.id,
      state: phase.state,
      done: phase.state === "downloading" || phase.state === "making" ? wholePercent(phase.done, model) : phase.state === "starting" ? (phase.engine ?? 0) : 0,
      error: phase.state === "failed" ? phase.error : null,
      ...(made ? { size: made } : {}),
    }));
  }

  apply(library: Library): void {
    if (library.rev < this.rev) return;
    const wanted = new Map(library.models.map((model) => [model.id, model]));
    for (const [id, slot] of this.held) {
      const next = wanted.get(id);
      if (next && next.attempt === slot.model.attempt && sameFiles(next, slot.model)) {
        slot.model = next;
        continue;
      }
      slot.stop.abort();
      this.held.delete(id);
      const { phase } = slot;
      if (phase.state === "ready") this.close(slot, phase.server);
      if (!next) this.opts.log?.(`Removed ${called(slot.model)}.`);
    }
    for (const model of library.models) {
      if (this.held.has(model.id)) continue;
      const slot: Slot = { model, phase: { state: "waiting" }, stop: new AbortController(), files: null, queued: false, stops: [], rechecked: false, told: -1, retries: 0, fails: 0, answering: new Set() };
      this.held.set(model.id, slot);
      this.queue(slot);
    }
    this.rev = library.rev;
    this.training = library.training ?? null;
    this.after(() => this.tidy());
    this.listener("state");
  }

  private async answered(slot: Slot): Promise<void> {
    if (slot.answering.size === 0 || this.asleep) return;
    const { signal } = this.awake;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const over = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.opts.finishMs ?? FINISH_LIMIT_MS);
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
    await Promise.race([Promise.allSettled([...slot.answering]), over]);
    clearTimeout(timer);
  }

  private close(slot: Slot, server: ModelServer): void {
    const done: Promise<void> = this.answered(slot)
      .then(() => server.stop())
      .catch(() => undefined)
      .finally(() => this.closing.delete(done));
    this.closing.add(done);
  }

  private async tidy(tries = 0): Promise<void> {
    while (this.closing.size > 0) await Promise.all([...this.closing]);
    if (this.forgetUnused() && tries < FORGET_TRIES) setTimeout(() => this.after(() => this.tidy(tries + 1)), this.opts.tidyWaitMs ?? FORGET_WAIT_MS).unref();
  }

  private lineUp(line: "turn" | "starting", work: () => void | Promise<void>): void {
    this[line] = this[line].then(work).catch((error: unknown) => this.opts.log?.(`Something went wrong while tidying up models (${error instanceof Error ? error.message : String(error)}).`));
  }

  private after(work: () => void | Promise<void>): void {
    this.lineUp("turn", work);
  }

  private queue(slot: Slot): void {
    if (slot.queued) return;
    slot.queued = true;
    if (slot.files) this.lineUp("starting", () => this.raise(slot));
    else this.after(() => this.prepare(slot));
  }

  private set(slot: Slot, phase: Phase): void {
    if (this.held.get(slot.model.id) !== slot) return;
    const news = slot.phase.state === phase.state ? "progress" : "state";
    slot.phase = phase;
    this.listener(news);
  }

  private rest(slot: Slot): void {
    slot.queued = false;
    if (slot.stop.signal.aborted) return;
    this.set(slot, { state: "waiting" });
    if (!this.asleep) this.queue(slot);
  }

  private async prepare(slot: Slot): Promise<void> {
    if (slot.stop.signal.aborted || this.asleep) return this.rest(slot);
    try {
      this.use(this.foldersOf(slot.model));
      slot.files = (await this.alreadyMade(slot)) ?? (await this.make(slot, await this.download(slot)));
      if (slot.model.make) slot.made = fs.statSync(slot.files[0]!.path).size;
    } catch (error) {
      return this.fail(slot, error);
    }
    if (this.asleep) return this.rest(slot);
    this.set(slot, { state: "starting" });
    this.lineUp("starting", () => this.raise(slot));
  }

  private async raise(slot: Slot): Promise<void> {
    const { model, stop, files } = slot;
    if (stop.signal.aborted || this.asleep || !files) return this.rest(slot);
    const awake = this.awake.signal;
    this.set(slot, { state: "starting" });
    try {
      const server = await this.launch(model, files, AbortSignal.any([stop.signal, awake]));
      if (stop.signal.aborted || awake.aborted) {
        await server.stop();
        return this.rest(slot);
      }
      slot.queued = false;
      slot.retries = 0;
      slot.fails = 0;
      this.set(slot, { state: "ready", server, chat: new LlamaCppRunner(server.url) });
      this.opts.log?.(`${called(model)} is ready.`);
      void server.closed.then(() => this.fell(slot, server));
    } catch (error) {
      if (stop.signal.aborted || awake.aborted) return this.rest(slot);
      if (error instanceof StartError && error.reason !== "no_memory" && (await this.damaged(slot))) return this.rest(slot);
      this.fail(slot, error);
    }
  }

  private fail(slot: Slot, error: unknown): void {
    slot.queued = false;
    if (slot.stop.signal.aborted) return;
    const reason = failureOf(error);
    this.set(slot, { state: "failed", error: reason });
    const away = reason === "folder_locked" && awayDrive(this.dir);
    this.opts.log?.(`${called(slot.model)}: ${away ? `The drive with the models folder isn't connected: ${this.dir}. Connect it, then choose Retry on the Models page.` : failureCopy(reason)}`);
    if (error instanceof EngineError && !error.needs) this.opts.log?.(`${error.message[0]!.toUpperCase()}${error.message.slice(1)}.`);
    if (error instanceof StartError && error.said) this.opts.log?.(`The engine said: ${error.said}`);
    if (reason === "download_failed" || (reason === "engine_failed" && slot.retries < ENGINE_RETRIES_MOST)) this.tryLater(slot);
  }

  private tryLater(slot: Slot): void {
    const waitMs = Math.min(RETRY_MOST_MS, (this.opts.retryMs ?? RETRY_FIRST_MS) * 2 ** slot.retries);
    slot.retries += 1;
    const timer = setTimeout(() => {
      if (slot.phase.state !== "failed") return;
      this.set(slot, { state: "waiting" });
      this.queue(slot);
    }, waitMs);
    timer.unref();
    slot.stop.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
  }

  private async damaged(slot: Slot): Promise<boolean> {
    if (slot.rechecked || slot.model.make) return false;
    slot.rechecked = true;
    const dropped = await dropDamaged(slot.model.files, this.dir, slot.stop.signal).catch(() => false);
    if (dropped) slot.files = null;
    if (dropped) this.opts.log?.(`The file for ${called(slot.model)} was damaged. Downloading it again.`);
    return dropped;
  }

  private fell(slot: Slot, server: ModelServer): void {
    if (slot.phase.state !== "ready" || slot.phase.server !== server || slot.stop.signal.aborted || this.asleep) return;
    const now = (this.opts.now ?? Date.now)();
    slot.stops = [...slot.stops.filter((at) => now - at < STOPS_WITHIN_MS), now];
    if (slot.stops.length > STOPS_MOST) {
      this.fail(slot, new StartError("keeps_stopping"));
      this.after(async () => {
        if (await this.damaged(slot)) this.queue(slot);
      });
      return;
    }
    this.opts.log?.(`${called(slot.model)} stopped by itself. Starting it again.`);
    this.set(slot, { state: "starting" });
    this.queue(slot);
  }

  private async download(slot: Slot): Promise<LocalFile[]> {
    const { model, stop } = slot;
    const files: LocalFile[] = [];
    let before = 0;
    fs.mkdirSync(this.dir, { recursive: true });
    if (!hasRoomFor(model.files, { dir: this.dir, apiUrl: this.opts.apiUrl })) throw new DownloadError("no_space", "not enough disk space");
    this.set(slot, { state: "downloading", done: 0 });
    for (const file of model.files) {
      const at = await fetchFile(file, {
        dir: this.dir,
        apiUrl: this.opts.apiUrl,
        token: this.opts.token,
        signal: stop.signal,
        fetch: this.opts.fetch,
        onProgress: (bytes) => {
          this.set(slot, { state: "downloading", done: before + bytes });
          if (bytes < file.size) this.tell(slot, before + bytes);
        },
      });
      before += file.size;
      files.push({ part: file.part, path: at });
    }
    return this.together(files, model);
  }

  private tell(slot: Slot, done: number): void {
    const size = slot.model.files.reduce((sum, file) => sum + file.size, 0);
    const tenth = Math.floor((done / size) * 10);
    if (done >= size || tenth <= slot.told) return;
    this.opts.log?.(slot.told < 0 ? `Downloading ${called(slot.model)} (${formatBytes(size)}).` : `${called(slot.model)}: ${tenth * 10}% of ${formatBytes(size)}.`);
    slot.told = tenth;
  }

  private together(files: LocalFile[], model: LibraryModel): LocalFile[] {
    const first = model.files.find((file) => file.part === "model");
    if (!first || !files.some((file) => file.part === "more")) return files;
    const folder = path.dirname(storedPath(this.dir, first));
    model.files.forEach((file, index) => {
      if (file.part !== "model" && file.part !== "more") return;
      const spot = path.join(folder, path.basename(storedPath(this.dir, file)));
      if (!fs.existsSync(spot)) sameFileAt(fs.realpathSync(files[index]!.path), spot, true);
    });
    return files.flatMap((file) => (file.part === "more" ? [] : file.part === "model" ? [{ ...file, path: path.join(folder, path.basename(storedPath(this.dir, first))) }] : [file]));
  }

  private madePath(model: LibraryModel): string {
    const first = model.files.find((file) => file.part === "model") ?? model.files[0];
    const key = createHash("sha256").update(`${first?.sha256}|${model.make?.quant}`).digest("hex").slice(0, 16);
    const name = path.basename(first?.name ?? "model.gguf").replace(/\.gguf$/i, "").replace(/[^a-zA-Z0-9._-]+/g, "-");
    return path.join(this.dir, MADE_FOLDER, key, `${name}.${model.make?.quant}.gguf`);
  }

  private async alreadyMade(slot: Slot): Promise<LocalFile[] | null> {
    if (!slot.model.make) return null;
    const made = this.madePath(slot.model);
    if (!fs.existsSync(`${made}.ok`) || !fs.existsSync(made)) return null;
    return [{ part: "model", path: made }];
  }

  private async make(slot: Slot, files: LocalFile[]): Promise<LocalFile[]> {
    const { model, stop } = slot;
    if (!model.make) return files;
    const source = files.find((file) => file.part === "model");
    if (!source || !isMadeVersion(model.make.quant)) throw new MakeError("nothing to make it from");
    const made = this.madePath(model);
    const part = `${made}.part`;
    fs.mkdirSync(path.dirname(made), { recursive: true });
    fs.rmSync(part, { force: true });
    if (freeBytes(this.dir) < model.make.size * MAKE_GUESS_SHORT + spareFor(model.make.size)) throw new DownloadError("no_space", "not enough disk space");
    this.set(slot, { state: "making", done: 0 });
    this.opts.log?.(`Making the ${model.make.quant} version of ${called(model)}.`);
    const tool = this.opts.makeTool ?? quantizeWith((await this.engines.text.get()).bin);
    try {
      await tool(source.path, part, model.make.quant, stop.signal, (share) => this.set(slot, { state: "making", done: Math.floor(share * model.make!.size) }));
    } catch (error) {
      const full = freeBytes(this.dir) < DISK_FULL_BYTES;
      fs.rmSync(part, { force: true });
      if (full && !stop.signal.aborted) throw new DownloadError("no_space", "not enough disk space");
      throw error;
    }
    fs.renameSync(part, made);
    fs.writeFileSync(`${made}.ok`, "");
    const shared = new Set([...this.held.values()].filter((other) => other !== slot && !other.model.make).flatMap((other) => other.model.files.map((file) => file.sha256)));
    for (const file of model.files) {
      const folder = path.dirname(storedPath(this.dir, file));
      if (!shared.has(file.sha256) && this.letGo(folder)) fs.rmSync(folder, { recursive: true, force: true });
    }
    return [{ part: "model", path: made }];
  }

  private async launch(model: LibraryModel, files: LocalFile[], signal: AbortSignal): Promise<ModelServer> {
    const engines = this.engines[productFor(model.kind)];
    const start = this.opts.startServer ?? startModelServer;
    const plan = { id: model.id, kind: model.kind, files, hasGpu: this.opts.hardware.gpus.length > 0, slots: this.slots };
    try {
      return await start(await engines.get(), plan, signal);
    } catch (error) {
      if (!(error instanceof StartError) || error.reason !== "unsupported") throw error;
      const newer = await engines.newest();
      if (!newer) throw error;
      return start(newer, plan, signal);
    }
  }

  private foldersOf(model: LibraryModel): string[] {
    return [...model.files.map((file) => path.dirname(storedPath(this.dir, file))), ...(model.make ? [path.dirname(this.madePath(model))] : [])];
  }

  private use(folders: string[]): void {
    for (const folder of folders) {
      try {
        fs.mkdirSync(folder, { recursive: true });
        fs.writeFileSync(path.join(folder, `${USED_BY}${this.mark}`), "");
      } catch {}
    }
  }

  private letGo(folder: string): boolean {
    const marks = fs.readdirSync(folder).filter((name) => name.startsWith(USED_BY));
    const mine = `${USED_BY}${this.mark}`;
    if (!marks.includes(mine)) return false;
    if (marks.length > 1) fs.rmSync(path.join(folder, mine), { force: true });
    return marks.length === 1;
  }

  private forgetUnused(): boolean {
    let left = false;
    const remove = (target: string) => {
      try {
        if (this.letGo(target)) fs.rmSync(target, { recursive: true, force: true });
      } catch {
        this.use([target]);
        left = true;
      }
    };
    if (!fs.existsSync(this.dir)) return false;
    const keep = new Set([...this.held.values()].flatMap((slot) => slot.model.files.map((file) => path.dirname(storedPath(this.dir, file)))));
    for (const entry of fs.readdirSync(this.dir, { withFileTypes: true })) {
      const full = path.join(this.dir, entry.name);
      if (entry.isDirectory() && /^[0-9a-f]{16}$/.test(entry.name) && !keep.has(full)) remove(full);
    }
    const made = path.join(this.dir, MADE_FOLDER);
    const wanted = new Set([...this.held.values()].filter((slot) => slot.model.make).map((slot) => path.dirname(this.madePath(slot.model))));
    for (const entry of fs.existsSync(made) ? fs.readdirSync(made) : []) if (!wanted.has(path.join(made, entry))) remove(path.join(made, entry));
    return left;
  }

  memoryInUse(): number {
    return [...this.held.values()]
      .filter((slot) => slot.phase.state === "ready" || slot.phase.state === "starting")
      .reduce((sum, slot) => sum + modelMemory(slot.model.make?.size ?? slot.model.files.reduce((size, file) => size + file.size, 0)), 0);
  }

  async start(): Promise<void> {
    if (!this.asleep) return;
    this.asleep = false;
    this.awake = new AbortController();
    for (const slot of this.held.values()) {
      if (slot.phase.state === "failed" && !WORTH_ANOTHER_TRY.includes(slot.phase.error)) continue;
      slot.stops = [];
      this.queue(slot);
    }
  }

  async stop(): Promise<void> {
    this.asleep = true;
    this.awake.abort();
    const servers = [...this.held.values()].flatMap((slot) => {
      if (slot.phase.state !== "ready") return [];
      const { server } = slot.phase;
      this.set(slot, { state: "waiting" });
      return [server.stop()];
    });
    await Promise.all([...servers, ...this.closing, this.starting]);
  }

  nameOf(id: string): string {
    const slot = this.held.get(id) ?? [...this.held.values()].find((item) => item.model.alias === id);
    return slot ? called(slot.model) : id;
  }

  async models(): Promise<string[]> {
    return [...this.held.values()].flatMap(({ model, phase }) => (phase.state === "ready" ? [model.id, ...(model.alias ? [model.alias] : [])] : []));
  }

  private async during<T>(id: string | undefined, work: (held: { model: LibraryModel; url: string; chat: LlamaCppRunner }) => Promise<T>): Promise<T> {
    const held = this.ready(id);
    const { answering } = this.held.get(held.model.id)!;
    const answer = work(held);
    answering.add(answer);
    try {
      return await answer;
    } finally {
      answering.delete(answer);
    }
  }

  private ready(id: string | undefined): { model: LibraryModel; url: string; chat: LlamaCppRunner } {
    const slot = id ? (this.held.get(id) ?? [...this.held.values()].find((item) => item.model.alias === id)) : undefined;
    if (!slot || slot.phase.state !== "ready") throw new Error("model_not_ready");
    return { model: slot.model, url: slot.phase.server.url, chat: slot.phase.chat };
  }

  async complete(req: ChatRequest, onToken?: OnToken, stop?: AbortSignal): Promise<RunnerResult> {
    const { model, chat } = this.ready(req.model);
    const slot = this.held.get(model.id)!;
    const server = slot.phase.state === "ready" ? slot.phase.server : null;
    try {
      const answer = await this.during(model.id, () => chat.complete(req, onToken, stop));
      slot.fails = 0;
      return answer;
    } catch (error) {
      if (server && engineAtFault(error)) this.failed(slot, server);
      throw error;
    }
  }

  private failed(slot: Slot, server: ModelServer): void {
    if (slot.phase.state !== "ready" || slot.phase.server !== server) return;
    slot.fails += 1;
    if (slot.fails < FAILS_BEFORE_RESTART) return;
    slot.fails = 0;
    this.opts.log?.(`${called(slot.model)} failed ${FAILS_BEFORE_RESTART} questions in a row.`);
    void server.stop().catch(() => undefined);
  }

  async scorePositions(check: PositionCheck): Promise<TokenLogprob[]> {
    const slot = [...this.held.values()].find((held) => held.phase.state === "ready" && held.model.kind === "chat" && modelsMatch([held.model.id], check.model));
    return slot?.phase.state === "ready" ? slot.phase.chat.scorePositions(check) : [];
  }

  embed(input: string | string[], model?: string): Promise<EmbedResult> {
    return this.during(model, ({ chat }) => chat.embed(input, model));
  }

  makeMedia(req: ChatRequest, watch?: MediaWatch): Promise<MediaFile[]> {
    return this.during(req.model, (held) => this.made(held, req, watch));
  }

  private async made({ model, url }: { model: LibraryModel; url: string }, req: ChatRequest, watch?: MediaWatch): Promise<MediaFile[]> {
    const prompt = req.prompt ?? req.messages.at(-1)?.content ?? "";
    switch (model.kind) {
      case "image":
        return makeImages(url, { ...req, prompt }, watch);
      case "video":
        return makeVideo(url, { ...req, prompt }, watch);
      case "speech":
        return makeSpeech(url, { input: prompt, voice: req.voice, speed: req.speed }, watch);
      case "chat":
      case "embed":
      case "transcribe":
        throw new Error("model_makes_no_media");
    }
  }

  async generateImage(): Promise<ImageResult> {
    throw new Error("model_makes_no_media");
  }

  async transcribe(req: SttRequest): Promise<SttResult> {
    const audio = new Uint8Array(Buffer.from(req.audio_b64, "base64"));
    const heard = await this.during(req.model, ({ url }) => transcribeSound(url, { audio, language: req.language }));
    return { text: heard.text, duration_seconds: heard.seconds ?? req.duration_seconds ?? 0 };
  }
}

function sameFiles(a: LibraryModel, b: LibraryModel): boolean {
  return a.make?.quant === b.make?.quant && a.files.length === b.files.length && a.files.every((file, index) => file.sha256 === b.files[index]!.sha256);
}
