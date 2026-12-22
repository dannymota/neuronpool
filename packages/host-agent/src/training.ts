import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  chunkMessage,
  type ChunkReport,
  type ModelFile,
  type StoredFile,
  type TrainerMessage,
  type TrainerOrder,
  type TrainingError,
  type TrainingMode,
  type TrainingPlan,
  type Turn,
} from "@neuronpool/shared";
import { DownloadError, fetchFile, fileHash, sameFileAt, storedPath } from "./download";
import { quietEnv, trainerScript, trainingPython } from "./training-setup";
import { startTrainer, TrainerDied, TrainerError, type Trainer } from "./trainer-process";

export type TrainingJob = { id: string; name: string; plan: TrainingPlan };

export type TrainingClient = {
  trainingJob(id: string, host: string): Promise<TrainingJob | null>;
  sayToTraining(id: string, host: string, message: TrainerMessage): Promise<TrainerOrder>;
  sendTrainingFile(id: string, host: string, file: string, source: string, size: number, sha256: string): Promise<void>;
  getTrainingFile(id: string, host: string, file: StoredFile, target: string, signal: AbortSignal): Promise<void>;
};

export type TrainingOptions = {
  client: TrainingClient;
  apiUrl: string;
  token?: string;
  training: string;
  host: string;
  memory: number;
  dir: string;
  modelsDir: string;
  signal: AbortSignal;
  log: (line: string) => void;
  sign: (message: string) => string | null;
  start?: (avoid: string[]) => Promise<Trainer>;
};

const BEAT_MS = 8_000;
const PIECE_BYTES = 90 * 1024 * 1024;
const FIRST_UPLOAD_SPEED = 1_500_000;
const MAX_DEATHS = 3;
const DOWNLOADS = 4;

type Prepared = TrainingMode & { fingerprint: string };
type Trained = Omit<ChunkReport, "round" | "start" | "file" | "signature"> & { update?: { path: string; size: number; sha256: string } };
type Sent = { round: number; path: string; id: string };

export function failureReason(error: unknown): TrainingError {
  if (error instanceof TrainerError) return error.reason;
  if (error instanceof DownloadError) {
    if (error.reason === "file_gone") return "download_failed";
    if (error.reason === "file_too_big") return "no_space";
    return error.reason === "start_failed" || error.reason === "keeps_stopping" || error.reason === "folder_locked" || error.reason === "make_failed" || error.reason === "needs_software" ? "engine_failed" : error.reason;
  }
  if ((error as NodeJS.ErrnoException)?.code === "ENOSPC") return "no_space";
  return "failed";
}

export function trainingFailureCopy(reason: TrainingError): string {
  const copy: Record<TrainingError, string> = {
    no_memory: "This computer doesn't have enough free memory for this training.",
    no_space: "This computer doesn't have enough free disk space for this training.",
    download_failed: "A download stopped. Check the internet connection.",
    damaged: "A download was damaged.",
    engine_failed: "Training couldn't be set up on this computer.",
    unsupported: "This computer can't train this kind of model.",
    bad_numbers: "This computer's results didn't match the others.",
    failed: "Training stopped on this computer.",
  };
  return copy[reason];
}

export function reuseTrainingFiles(dir: string, modelsDir: string, wanted: ModelFile[], over: boolean): void {
  for (const file of wanted) {
    const here = storedPath(path.join(dir, "files"), file);
    const there = storedPath(modelsDir, file);
    if (fs.existsSync(there) || !fs.existsSync(here) || fs.statSync(here).size !== file.size) continue;
    fs.mkdirSync(path.dirname(there), { recursive: true });
    try {
      fs.linkSync(here, there);
    } catch {
      if (!over) continue;
      try {
        fs.renameSync(here, there);
      } catch {}
    }
  }
}

export function forgetTrainingFiles(dir: string): boolean {
  let gone = true;
  for (const folder of ["files", "work"]) {
    try {
      fs.rmSync(path.join(dir, folder), { recursive: true, force: true });
    } catch {
      gone = false;
    }
  }
  return gone;
}

export class TrainingHand {
  private readonly work: string;
  private readonly files: string;
  private trainer: Trainer | null = null;
  private plan: TrainingPlan | null = null;
  private name = "";
  private ready: Record<string, unknown> = {};
  private engine = "";
  private mode: TrainingMode | null = null;
  private holds: number | null = null;
  private print: string | null = null;
  private replayed = false;
  private pending: number | null = null;
  private saving: number | null = null;
  private moving = 0;
  private upload = FIRST_UPLOAD_SPEED;
  private sent: Sent | null = null;
  private lastSaid = 0;
  private deaths = 0;
  private background: Promise<void> = Promise.resolve();

  constructor(private readonly opts: TrainingOptions) {
    this.work = path.join(opts.dir, "work", opts.training);
    this.files = path.join(opts.dir, "files");
  }

  async run(): Promise<"over" | "failed"> {
    const { client, training, host, signal, log } = this.opts;
    const job = await client.trainingJob(training, host);
    if (!job) return "over";
    this.plan = job.plan;
    this.name = job.name;
    log(`Training ${job.name}.`);
    const beat = setInterval(() => {
      if (Date.now() - this.lastSaid >= BEAT_MS) void this.say({ say: "busy" }).catch(() => {});
    }, BEAT_MS / 2);
    const quit = () => void this.trainer?.stop();
    signal.addEventListener("abort", quit, { once: true });
    try {
      await this.say({ say: "busy" });
      let avoid: string[] = [];
      for (;;) {
        signal.throwIfAborted();
        try {
          if (this.holds === null) await this.prepare(avoid);
          const order = await this.say({ say: "here", holds: this.holds, print: this.print, replayed: this.replayed, pending: this.pending, saving: this.saving, moving: this.moving, mode: this.mode });
          if (order.do === "stop") {
            await this.background;
            return "over";
          }
          if (order.do === "restart") {
            avoid = order.avoid;
            await this.reset();
            continue;
          }
          await this.follow(order);
        } catch (error) {
          if (signal.aborted) throw error;
          if (error instanceof TrainerDied && (this.deaths += 1) <= MAX_DEATHS) {
            log(`The trainer stopped (${error.message}). Starting it again.`);
            await this.reset();
            continue;
          }
          const reason = failureReason(error);
          log(`${trainingFailureCopy(reason)}${error instanceof Error && error.message ? ` (${error.message})` : ""}`);
          const held = this.trainer !== null && this.holds !== null && !(error instanceof TrainerDied);
          const order = await this.say({ say: "failed", error: reason, mode: this.mode, held });
          if (order.do === "restart") {
            avoid = order.avoid;
            await this.reset();
            continue;
          }
          if (order.do === "stop" || !held) return "failed";
          log("Trying again.");
        }
      }
    } finally {
      clearInterval(beat);
      signal.removeEventListener("abort", quit);
      await this.trainer?.stop();
      fs.rmSync(this.work, { recursive: true, force: true });
    }
  }

  private async say(message: TrainerMessage): Promise<TrainerOrder> {
    this.lastSaid = Date.now();
    return this.opts.client.sayToTraining(this.opts.training, this.opts.host, message);
  }

  private async ask<T>(request: Record<string, unknown>): Promise<T> {
    if (!this.trainer) throw new TrainerDied("the trainer is not running");
    return this.trainer.ask<T>(request);
  }

  private async reset(): Promise<void> {
    await this.trainer?.stop();
    Object.assign(this, { trainer: null, holds: null, print: null, replayed: false, pending: null, saving: null, sent: null });
  }

  private async fetched(files: ModelFile[], folder: string): Promise<string> {
    const { apiUrl, token, signal } = this.opts;
    for (const file of files) {
      const at = await fetchFile(file, { dir: this.files, apiUrl, token, signal, onProgress: () => {} });
      sameFileAt(at, path.join(folder, file.name), true);
    }
    return folder;
  }

  private async prepare(avoid: string[]): Promise<void> {
    const plan = this.plan!;
    const { opts } = this;
    fs.mkdirSync(this.files, { recursive: true });
    fs.mkdirSync(path.join(this.work, "chunks"), { recursive: true });
    if (!this.engine) {
      const needed = new Set([...plan.model, ...plan.tokenizer, ...plan.teacher, plan.engine, ...(plan.examples ? [plan.examples] : [])].map((file) => path.dirname(storedPath(this.files, file))));
      for (const entry of fs.readdirSync(this.files)) if (!needed.has(path.join(this.files, entry))) fs.rmSync(path.join(this.files, entry), { recursive: true, force: true });
      const start = opts.start ? null : trainingPython({ dir: opts.dir, signal: opts.signal, log: opts.log });
      start?.catch(() => {});
      const tokenizer = await this.fetched(plan.tokenizer, path.join(this.work, "tokenizer"));
      const model = plan.model.length > 0 ? await this.fetched(plan.model, path.join(this.work, "model")) : null;
      const teacher = plan.teacher.length > 0 ? await this.fetched(plan.teacher, path.join(this.work, "teacher")) : null;
      const examples = plan.examples ? path.join(await this.fetched([plan.examples], path.join(this.work, "examples")), plan.examples.name) : null;
      const data = plan.method !== "pretrain" ? { path: examples } : plan.text ? plan.text : { files: [{ path: examples }], column: "text" };
      this.ready = { tokenizer, model, teacher, data };
      this.engine = path.join(await this.fetched([plan.engine], path.join(this.work, "engine")), plan.engine.name);
      await start;
    }
    this.trainer = opts.start ? await opts.start(avoid) : startTrainer(await trainingPython({ dir: opts.dir, signal: opts.signal, log: opts.log }), trainerScript(opts.dir), quietEnv(opts.dir));
    const { method, scope, seed, rank, length, batch, rate, settings, fresh } = plan;
    const salt = Number.parseInt(opts.host.replace(/[^0-9a-f]/g, "").slice(0, 7) || "0", 16);
    const made = await this.ask<Prepared>({ do: "prepare", plan: { method, scope, seed, rank, length, batch, rate, settings, fresh, ...this.ready, memory: opts.memory, salt, avoid } });
    this.mode = { device: made.device, precision: made.precision, rows: made.rows, share: made.share, torch: made.torch, pace: made.pace };
    opts.log(`Ready to train on ${made.device === "cpu" ? "the processor" : "the graphics chip"}.`);
    Object.assign(this, { holds: 0, print: made.fingerprint, replayed: true, pending: null, sent: null });
  }

  private async follow(order: Exclude<TrainerOrder, { do: "stop" } | { do: "restart" }>): Promise<void> {
    switch (order.do) {
      case "wait":
        await new Promise((resolve) => setTimeout(resolve, Math.min(order.ms, 10_000)));
        return;
      case "keep": {
        const { fingerprint } = await this.ask<{ fingerprint: string }>({ do: "alone" });
        Object.assign(this, { holds: order.round, print: fingerprint, replayed: false, pending: null });
        return;
      }
      case "load": {
        const paths = await this.collect(order.files);
        let { fingerprint } = await this.ask<{ fingerprint: string }>({ do: "load", paths });
        this.sent = null;
        if (order.turns.length > 0) fingerprint = await this.turn(order.turns, {});
        for (const file of paths) fs.rmSync(file, { force: true });
        Object.assign(this, { holds: order.round + order.turns.length, print: fingerprint, replayed: true, pending: null });
        return;
      }
      case "apply": {
        const first = order.turns[0];
        const { sent, opts } = this;
        const mine = sent && first?.round === sent.round ? sent : null;
        const counted = mine !== null && first!.chunks.some((chunk) => chunk.file.id === mine.id);
        const fingerprint = await this.turn(order.turns, { ...(counted ? { sent: mine.path } : {}), refused: mine !== null && first!.refused.includes(opts.host) });
        Object.assign(this, { holds: this.holds! + order.turns.length, print: fingerprint, replayed: false, pending: null, sent: null });
        return;
      }
      case "train":
        return this.train(order);
      case "check": {
        let result = { before: 0, after: 1 };
        const [file] = await this.collect([order.file]);
        try {
          result = await this.ask<{ before: number; after: number }>({ do: "check", path: file, blocks: order.blocks, seed: order.seed });
        } catch (error) {
          if (!(error instanceof TrainerError) || error.reason === "no_memory") throw error;
        }
        await this.say({ say: "checked", round: order.round, host: order.host, before: result.before, after: Number.isFinite(result.after) ? result.after : result.before + 1 });
        return;
      }
      case "save": {
        const folder = path.join(this.work, `saved-${order.round}`);
        fs.mkdirSync(folder, { recursive: true });
        const print = this.print!;
        const { pieces } = await this.ask<{ pieces: Array<{ name: string; size: number; sha256: string }> }>({ do: "save", folder, piece: PIECE_BYTES });
        this.saving = order.round;
        this.background = this.hand(pieces, folder)
          .then((files) => this.say({ say: "saved", round: order.round, print, files }))
          .catch(() => {})
          .then(() => {
            this.saving = null;
            fs.rmSync(folder, { recursive: true, force: true });
          });
        return;
      }
      case "finish":
        return this.finish();
    }
  }

  private async train(order: Extract<TrainerOrder, { do: "train" }>): Promise<void> {
    const { opts } = this;
    const start = this.print!;
    const target = path.join(this.work, "chunks", `mine-${order.round}`);
    const budget = Math.min(PIECE_BYTES, Math.max(200_000, this.upload * order.sending));
    const made = await this.ask<Trained>({ do: "train", blocks: order.blocks, progress: order.progress, seconds: order.seconds, budget, ...(order.alone ? {} : { path: target }) });
    if (order.alone) this.pending = order.round;
    let file: StoredFile | null = null;
    if (made.update) {
      file = { id: this.fileId(), size: made.update.size, sha256: made.update.sha256 };
      const begun = Date.now();
      await opts.client.sendTrainingFile(opts.training, opts.host, file.id, target, file.size, file.sha256);
      const took = Math.max(1, Date.now() - begun);
      this.upload = (this.upload + (file.size / took) * 1000) / 2;
      this.moving = took;
      if (this.sent) fs.rmSync(this.sent.path, { force: true });
      this.sent = { round: order.round, path: target, id: file.id };
    }
    const { weight, steps, loss, check, norm, pace, blocks, notes } = made;
    const chunk = { round: order.round, start, weight, steps, loss, check, norm, pace, blocks, file };
    await this.say({ say: "chunk", chunk: { ...chunk, notes, signature: opts.sign(chunkMessage(opts.training, opts.host, chunk)) } });
  }

  private async turn(turns: Turn[], mine: { sent?: string; refused?: boolean }): Promise<string> {
    const begun = Date.now();
    const files = turns.flatMap((turn) => turn.chunks.map((chunk) => chunk.file));
    const places = await this.collect(files);
    if (files.length > 0) this.moving = Math.round((this.moving + Date.now() - begun) / 2);
    const at = new Map(files.map((file, index) => [file.id, places[index]!]));
    const { fingerprint } = await this.ask<{ fingerprint: string }>({
      do: "apply",
      ...mine,
      turns: turns.map((turn) => turn.chunks.map((chunk) => ({ path: at.get(chunk.file.id)!, weight: chunk.weight, scale: chunk.scale }))),
    });
    for (const file of places) fs.rmSync(file, { force: true });
    return fingerprint;
  }

  private fileId(): string {
    return `${this.opts.host}.${randomBytes(10).toString("hex")}`;
  }

  private async collect(files: StoredFile[]): Promise<string[]> {
    const { client, training, host, signal } = this.opts;
    const places = files.map((file) => (this.sent?.id === file.id ? this.sent.path : path.join(this.work, "chunks", file.id)));
    const left = files.map((file, index) => ({ file, place: places[index]! })).filter((item) => !fs.existsSync(item.place));
    await Promise.all(
      Array.from({ length: Math.min(DOWNLOADS, left.length) }, async () => {
        for (let item = left.shift(); item; item = left.shift()) await client.getTrainingFile(training, host, item.file, item.place, signal);
      }),
    );
    return places;
  }

  private async hand(pieces: Array<{ name: string; size: number; sha256: string }>, folder: string): Promise<StoredFile[]> {
    const { client, training, host } = this.opts;
    const files: StoredFile[] = [];
    for (const piece of pieces) {
      const file = { id: this.fileId(), size: piece.size, sha256: piece.sha256 };
      await client.sendTrainingFile(training, host, file.id, path.join(folder, piece.name), file.size, file.sha256);
      files.push(file);
    }
    return files;
  }

  private async finish(): Promise<void> {
    const folder = path.join(this.work, "result");
    const plan = this.plan!;
    this.opts.log("Writing the finished model.");
    const { files } = await this.ask<{ files: Array<{ name: string; size: number; sha256: string; part?: string }> }>({ do: "finish", folder, name: this.name, engine_file: this.engine, base: plan.base });
    const handed = await this.hand(files, folder);
    await this.say({ say: "result", files: handed.map((file, index) => ({ ...file, name: files[index]!.name, ...(files[index]!.part ? { part: files[index]!.part } : {}) })) });
    for (const file of files) {
      if (file.part === "lora" || file.part === "model") sameFileAt(path.join(folder, file.name), storedPath(this.opts.modelsDir, { part: file.part, name: file.name, size: file.size, sha256: file.sha256, urls: [] }), false);
      if (file.part === "lora") sameFileAt(fs.realpathSync(this.engine), storedPath(this.opts.modelsDir, plan.engine), false);
    }
  }
}

export async function checkedCopy(target: string, size: number, sha256: string, signal: AbortSignal): Promise<boolean> {
  return fs.statSync(target).size === size && (await fileHash(target, signal)) === sha256;
}
