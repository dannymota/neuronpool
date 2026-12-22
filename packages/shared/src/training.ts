import type { ModelFile } from "./models";

export const TRAINING_METHODS = ["pretrain", "sft", "dpo", "orpo", "simpo", "kto", "grpo", "distill"] as const;
export type TrainingMethod = (typeof TRAINING_METHODS)[number];

const JUDGED_STRICTLY: readonly TrainingMethod[] = ["pretrain", "sft", "dpo", "orpo", "simpo", "kto"];

export function mustImprove(method: TrainingMethod): boolean {
  return JUDGED_STRICTLY.includes(method);
}

export function isTrainingMethod(value: unknown): value is TrainingMethod {
  return typeof value === "string" && (TRAINING_METHODS as readonly string[]).includes(value);
}

export const TRAINING_ERRORS = ["no_memory", "no_space", "download_failed", "damaged", "engine_failed", "unsupported", "bad_numbers", "failed"] as const;
export type TrainingError = (typeof TRAINING_ERRORS)[number];

export type FreshShape = { hidden: number; inner: number; layers: number; heads: number; groups: number; context: number };

export type TrainingText = { files: Array<{ url: string; size: number }>; column: string };

export type TrainingPlan = {
  method: TrainingMethod;
  scope: "lora" | "full";
  seed: number;
  rank: number;
  length: number;
  batch: number;
  rate: number;
  settings: Record<string, number>;
  params: number;
  trained: number;
  base: string;
  model: ModelFile[];
  tokenizer: ModelFile[];
  teacher: ModelFile[];
  engine: ModelFile;
  fresh: FreshShape | null;
  text: TrainingText | null;
  examples: ModelFile | null;
};

export type TrainingGoal = { kind: "time"; seconds: number } | { kind: "examples"; count: number };

export type StoredFile = { id: string; size: number; sha256: string };

export type TrainingMode = { device: string; precision: string; rows: number; share: number; torch: string; pace: number };

export type ChunkReport = {
  round: number;
  start: string;
  weight: number;
  steps: number;
  loss: number;
  check: number;
  norm: number;
  pace: number;
  blocks: number[];
  notes: Record<string, number>;
  file: StoredFile | null;
  signature: string | null;
};

export type TrainerHere = {
  say: "here";
  holds: number | null;
  print: string | null;
  replayed: boolean;
  pending: number | null;
  saving: number | null;
  moving: number;
  mode: TrainingMode | null;
};

export type TrainerMessage =
  | TrainerHere
  | { say: "busy" }
  | { say: "chunk"; chunk: ChunkReport }
  | { say: "checked"; round: number; host: string; before: number; after: number }
  | { say: "saved"; round: number; print: string; files: StoredFile[] }
  | { say: "result"; files: Array<StoredFile & { name: string; part?: string }> }
  | { say: "failed"; error: TrainingError; mode: TrainingMode | null; held?: boolean };

export type TurnChunk = { host: string; weight: number; scale: number; file: StoredFile };
export type Turn = { round: number; chunks: TurnChunk[]; refused: string[] };

export type TrainerOrder =
  | { do: "wait"; ms: number }
  | { do: "load"; round: number; files: StoredFile[]; turns: Turn[] }
  | { do: "apply"; turns: Turn[] }
  | { do: "keep"; round: number }
  | { do: "train"; round: number; seconds: number; blocks: number[]; progress: [number, number]; sending: number; alone: boolean }
  | { do: "check"; round: number; host: string; file: StoredFile; blocks: number[]; seed: number }
  | { do: "save"; round: number }
  | { do: "finish"; round: number }
  | { do: "restart"; avoid: string[] }
  | { do: "stop" };

export const EXAMPLES_PER_BLOCK = 16;

export function chunkMessage(training: string, host: string, chunk: Omit<ChunkReport, "signature" | "notes">): string {
  return ["neuronpool-chunk", training, host, chunk.round, chunk.start, chunk.weight, chunk.blocks.join("."), chunk.file?.sha256 ?? "alone"].join("|");
}

export type MethodFacts = { rate: number; batch: number; length: number; passes: number; settings: Record<string, number> };

export const METHOD_FACTS: Record<TrainingMethod, MethodFacts> = {
  pretrain: { rate: 6e-4, batch: 16, length: 512, passes: 1, settings: {} },
  sft: { rate: 2e-4, batch: 8, length: 1024, passes: 3, settings: {} },
  dpo: { rate: 5e-5, batch: 4, length: 1024, passes: 2, settings: { beta: 0.1 } },
  orpo: { rate: 1e-4, batch: 4, length: 1024, passes: 3, settings: { beta: 0.1 } },
  simpo: { rate: 5e-5, batch: 4, length: 1024, passes: 2, settings: { beta: 2.5, margin: 0.2 } },
  kto: { rate: 5e-5, batch: 8, length: 1024, passes: 2, settings: { beta: 0.1 } },
  grpo: { rate: 1e-4, batch: 2, length: 768, passes: 2, settings: { tries: 6, answer_tokens: 128 } },
  distill: { rate: 1e-4, batch: 4, length: 1024, passes: 2, settings: { answer_tokens: 128 } },
};

export const FULL_RATE_SHARE = 0.1;
export const TRAINING_RANK = 16;
export const MAX_FULL_PARAMS = 800_000_000;
export const MAX_TRAINING_SECONDS = 14 * 24 * 3600;
export const MAX_PASSES = 50;

export const FRESH_SIZES = ["small", "medium", "large"] as const;
export type FreshSize = (typeof FRESH_SIZES)[number];
export const FRESH_WORDS = 49_152;

export const FRESH_SHAPES: Record<FreshSize, FreshShape> = {
  small: { hidden: 256, inner: 768, layers: 6, heads: 4, groups: 2, context: 1024 },
  medium: { hidden: 512, inner: 1536, layers: 10, heads: 8, groups: 4, context: 2048 },
  large: { hidden: 768, inner: 2048, layers: 14, heads: 12, groups: 4, context: 2048 },
};

export function freshParams(shape: FreshShape, vocabulary = FRESH_WORDS): number {
  const { hidden, inner, layers, heads, groups } = shape;
  const head = hidden / heads;
  return vocabulary * hidden + layers * (2 * hidden * hidden + 2 * hidden * head * groups + 3 * hidden * inner + 2 * hidden + 2 * head) + hidden;
}

export function isFreshSize(value: unknown): value is FreshSize {
  return typeof value === "string" && (FRESH_SIZES as readonly string[]).includes(value);
}

const ROOM_TO_WORK = 1.5 * 1024 ** 3;

export function trainingMemory(params: number, scope: TrainingPlan["scope"], teacherParams = 0): number {
  const each = scope === "lora" ? 2.6 : 5;
  return Math.round(params * each + teacherParams * 2.2 + ROOM_TO_WORK);
}

export const FILE_ID = /^[0-9a-f-]{36}\.[0-9a-f]{16,40}$/;
const HEX = /^[0-9a-f]{64}$/;
const MAX_FILES_SAID = 400;

type Loose = Record<string, unknown>;
const numberIn = (value: unknown, low: number, high: number): value is number => typeof value === "number" && Number.isFinite(value) && value >= low && value <= high;
const wholeIn = (value: unknown, high = 2 ** 40): value is number => numberIn(value, 0, high) && Number.isInteger(value);
const wordIn = (value: unknown, size: number): value is string => typeof value === "string" && value.length <= size;

function fileIn(value: unknown, host: string): StoredFile | null {
  const row = value as Partial<StoredFile> | null;
  if (!row || typeof row.id !== "string" || !FILE_ID.test(row.id) || !row.id.startsWith(`${host}.`) || !wholeIn(row.size) || typeof row.sha256 !== "string" || !HEX.test(row.sha256)) return null;
  return { id: row.id, size: row.size, sha256: row.sha256 };
}

function filesIn(value: unknown, host: string): StoredFile[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_FILES_SAID) return null;
  const files = value.map((item) => fileIn(item, host));
  return files.some((file) => file === null) ? null : (files as StoredFile[]);
}

function modeIn(value: unknown): TrainingMode | null {
  const row = value as Partial<TrainingMode> | null;
  if (!row || !wordIn(row.device, 16) || !wordIn(row.precision, 16) || !wholeIn(row.rows, 4096) || !numberIn(row.share, 0, 1) || !wordIn(row.torch, 40) || !numberIn(row.pace, 0, 1e6)) return null;
  return { device: row.device, precision: row.precision, rows: row.rows, share: row.share, torch: row.torch, pace: row.pace };
}

function chunkIn(value: unknown, host: string): ChunkReport | null {
  const row = value as Partial<ChunkReport> | null;
  if (!row || !wholeIn(row.round) || !wordIn(row.start, 64) || !Array.isArray(row.blocks) || row.blocks.length > 128 || !row.blocks.every((block) => wholeIn(block))) return null;
  const { weight, steps, loss, check, norm, pace } = row;
  if (!numberIn(weight, 0, 1e12) || !wholeIn(steps) || !numberIn(loss, -1e9, 1e9) || !numberIn(check, -1e9, 1e9) || !numberIn(norm, 0, 1e12) || !numberIn(pace, 0, 1e6)) return null;
  const file = row.file == null ? null : fileIn(row.file, host);
  if (row.file != null && !file) return null;
  const notes = Object.fromEntries(Object.entries((row.notes ?? {}) as Loose).filter((item): item is [string, number] => item[0].length <= 24 && numberIn(item[1], -1e9, 1e9)).slice(0, 8));
  return { round: row.round, start: row.start, weight, steps, loss, check, norm, pace, blocks: row.blocks, notes, file, signature: wordIn(row.signature, 200) ? row.signature : null };
}

export function parseTrainerMessage(value: unknown, host: string): TrainerMessage | null {
  const row = value as Loose | null;
  if (!row || typeof row !== "object") return null;
  const maybe = (item: unknown) => (item == null ? null : wholeIn(item) ? item : undefined);
  switch (row.say) {
    case "busy":
      return { say: "busy" };
    case "here": {
      const [holds, pending, saving] = [maybe(row.holds), maybe(row.pending), maybe(row.saving)];
      if (holds === undefined || pending === undefined || saving === undefined || !numberIn(row.moving, 0, 1e9)) return null;
      return { say: "here", holds, print: wordIn(row.print, 64) ? row.print : null, replayed: row.replayed === true, pending, saving, moving: row.moving, mode: modeIn(row.mode) };
    }
    case "chunk": {
      const chunk = chunkIn(row.chunk, host);
      return chunk && { say: "chunk", chunk };
    }
    case "checked":
      if (!wholeIn(row.round) || !wordIn(row.host, 64) || typeof row.before !== "number" || typeof row.after !== "number") return null;
      return { say: "checked", round: row.round, host: row.host, before: row.before, after: row.after };
    case "saved": {
      const files = filesIn(row.files, host);
      return files && wholeIn(row.round) && wordIn(row.print, 64) ? { say: "saved", round: row.round, print: row.print, files } : null;
    }
    case "result": {
      const files = filesIn(row.files, host);
      if (!files) return null;
      const named = files.map((file, at) => {
        const said = (row.files as Loose[])[at]!;
        return wordIn(said.name, 80) && /^[\w.-]+$/.test(said.name) ? { ...file, name: said.name, ...(said.part === "lora" || said.part === "model" ? { part: said.part } : {}) } : null;
      });
      return named.some((file) => file === null) ? null : { say: "result", files: named as Array<StoredFile & { name: string; part?: string }> };
    }
    case "failed": {
      const error = TRAINING_ERRORS.find((item) => item === row.error) ?? "failed";
      return { say: "failed", error, mode: modeIn(row.mode), ...(row.held === true ? { held: true } : {}) };
    }
    default:
      return null;
  }
}
