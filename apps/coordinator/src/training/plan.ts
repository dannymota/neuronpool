import {
  EXAMPLE_SHAPES,
  examplesFor,
  EXAMPLES_PER_BLOCK,
  FRESH_SHAPES,
  FULL_RATE_SHARE,
  freshParams,
  isFreshSize,
  isTrainingMethod,
  MAX_FULL_PARAMS,
  MAX_PASSES,
  MAX_TRAINING_SECONDS,
  METHOD_FACTS,
  METHODS_FOR,
  readExamples,
  trainingMemory,
  TRAINING_RANK,
  writeExamples,
  type Example,
  type ExampleSet,
  type ExampleShape,
  type FreshSize,
  type ModelFile,
  type TrainingGoal,
  type TrainingMethod,
  type TrainingPlan,
  type TrainingText,
} from "@neuronpool/shared";
import { askHub, fileAddresses, hubFile, HubError, modelDetails, pickVersion, readRepo, trustRank, type HubFetch, type HubRepo } from "../models/hub";
import { readableName } from "../models/names";
import { sha256Bytes } from "../files";

export type TextSource = { id: string; name: string; about: string; repo: string; revision: string; folder: string; names: RegExp };

export const TEXT_SOURCES: readonly TextSource[] = [
  { id: "stories", name: "TinyStories", about: "Two million short stories in simple English.", repo: "roneneldan/TinyStories", revision: "f54c09fd23315a6f9c86f9dc80f725de7d8f9c64", folder: "data", names: /^data\/train-.*\.parquet$/ },
  { id: "web", name: "FineWeb-Edu", about: "Educational pages from across the web.", repo: "HuggingFaceFW/fineweb-edu", revision: "87f09149ef4734204d70ed1d046ddc9ca3f2b8f9", folder: "sample/10BT", names: /\.parquet$/ },
  { id: "wikipedia", name: "Wikipedia", about: "Articles from the English Wikipedia.", repo: "wikimedia/wikipedia", revision: "b04c8d1ceb2f5cd4588862100d08de323dccfbaa", folder: "20231101.en", names: /\.parquet$/ },
];

export type TeachableModel = { repo: string; name: string; maker: string; params: number; downloads: number };

export const TEACHABLE: readonly TeachableModel[] = [
  { repo: "HuggingFaceTB/SmolLM2-135M-Instruct", name: "SmolLM2 135M Instruct", maker: "huggingfacetb", params: 134_515_008, downloads: 0 },
  { repo: "HuggingFaceTB/SmolLM2-360M-Instruct", name: "SmolLM2 360M Instruct", maker: "huggingfacetb", params: 361_821_120, downloads: 0 },
  { repo: "Qwen/Qwen3-0.6B", name: "Qwen3 0.6B", maker: "qwen", params: 751_632_384, downloads: 0 },
  { repo: "HuggingFaceTB/SmolLM2-1.7B-Instruct", name: "SmolLM2 1.7B Instruct", maker: "huggingfacetb", params: 1_711_376_384, downloads: 0 },
  { repo: "Qwen/Qwen3-1.7B", name: "Qwen3 1.7B", maker: "qwen", params: 2_031_739_904, downloads: 0 },
  { repo: "Qwen/Qwen3-4B", name: "Qwen3 4B", maker: "qwen", params: 4_022_468_096, downloads: 0 },
  { repo: "Qwen/Qwen3-8B", name: "Qwen3 8B", maker: "qwen", params: 8_190_735_360, downloads: 0 },
];

const ARCHITECTURES = new Set(["LlamaForCausalLM", "Qwen2ForCausalLM", "Qwen3ForCausalLM", "MistralForCausalLM"]);
const WORDS_FROM = "HuggingFaceTB/SmolLM2-135M-Instruct";
const TOKENIZER_FILES = ["tokenizer.json", "tokenizer_config.json", "special_tokens_map.json", "added_tokens.json", "chat_template.jinja", "tokenizer.model"];
const SETUP_FILES = ["config.json", "generation_config.json", "model.safetensors.index.json"];
const MAX_SMALL_FILE = 40 * 1024 * 1024;
const MAX_TEACHABLE_PARAMS = 15e9;

export type PlanProblem =
  | "name_required"
  | "unknown_method"
  | "base_required"
  | "teacher_required"
  | "unsupported_model"
  | "no_engine"
  | "too_large_to_retrain"
  | "different_words"
  | "examples_required"
  | "wrong_examples"
  | "text_required"
  | "goal_required";

export class PlanError extends Error {
  constructor(readonly code: PlanProblem) {
    super(code);
  }
}

export type TrainingAsk = {
  name: string;
  method: TrainingMethod;
  base: string | null;
  fresh: FreshSize | null;
  scope: TrainingPlan["scope"];
  teacher: string | null;
  source: string | null;
  examples: string | null;
  seconds: number | null;
  passes: number | null;
};

export function readAsk(body: Record<string, unknown>): TrainingAsk {
  const word = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);
  const name = word(body.name)?.slice(0, 60);
  if (!name) throw new PlanError("name_required");
  if (!isTrainingMethod(body.method)) throw new PlanError("unknown_method");
  const fresh = isFreshSize(body.fresh) ? body.fresh : null;
  const amount = (value: unknown, most: number) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.min(value, most) : null);
  return {
    name,
    method: body.method,
    base: fresh ? null : word(body.base),
    fresh,
    scope: fresh || body.scope === "full" ? "full" : "lora",
    teacher: word(body.teacher),
    source: word(body.source),
    examples: word(body.examples),
    seconds: amount(body.seconds, MAX_TRAINING_SECONDS),
    passes: amount(body.passes, MAX_PASSES),
  };
}

export async function searchTeachable(fetcher: HubFetch, query: string): Promise<TeachableModel[]> {
  const words = query.trim().slice(0, 100);
  if (!words) return [...TEACHABLE];
  const fields = ["safetensors", "config", "gated", "downloads"].map((field) => `expand[]=${field}`).join("&");
  const search = encodeURIComponent(words.replace(/^https?:\/\/huggingface\.co\//i, ""));
  const rows = await askHub<HubRepo[]>(fetcher, `/api/models?filter=safetensors,text-generation&search=${search}&sort=downloads&direction=-1&limit=60&${fields}`);
  return rows
    .filter((row) => teachable(row))
    .map((row) => ({ repo: row.id, name: readableName(row.id), maker: row.id.split("/")[0]!.toLowerCase(), params: row.safetensors!.total!, downloads: row.downloads ?? 0 }))
    .slice(0, 20);
}

function teachable(repo: HubRepo): boolean {
  const params = repo.safetensors?.total ?? 0;
  return !repo.gated && !repo.config?.quantization_config && params > 0 && params <= MAX_TEACHABLE_PARAMS && ARCHITECTURES.has(repo.config?.architectures?.[0] ?? "");
}

async function smallFile(fetcher: HubFetch, repo: HubRepo, name: string): Promise<{ file: ModelFile; bytes: Uint8Array | null }> {
  const listed = hubFile(repo, "model", name);
  if (listed) return { file: listed, bytes: null };
  const res = await fetcher(fileAddresses(repo.id, repo.sha, name)[0]!).catch(() => null);
  if (!res?.ok) throw new HubError("unreachable");
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.byteLength === 0 || bytes.byteLength > MAX_SMALL_FILE) throw new HubError("no_files");
  return { file: { part: "model", name, size: bytes.byteLength, sha256: await sha256Bytes(bytes), urls: fileAddresses(repo.id, repo.sha, name) }, bytes };
}

type Source = { repo: HubRepo; files: ModelFile[]; tokenizer: ModelFile[]; params: number; width: number };

function tunedSize(config: Record<string, unknown>): number {
  const number = (name: string, otherwise: number) => (typeof config[name] === "number" ? (config[name] as number) : otherwise);
  const hidden = number("hidden_size", 1024);
  const heads = number("num_attention_heads", 16);
  const inner = number("intermediate_size", hidden * 4);
  const head = number("head_dim", hidden / heads);
  const asked = head * heads;
  const kept = head * number("num_key_value_heads", heads);
  return TRAINING_RANK * number("num_hidden_layers", 24) * (2 * (hidden + asked) + 2 * (hidden + kept) + 3 * (hidden + inner));
}

async function readSource(fetcher: HubFetch, name: string): Promise<Source> {
  const repo = await readRepo(fetcher, name);
  if (!teachable(repo)) throw new PlanError("unsupported_model");
  const names = (repo.siblings ?? []).map((item) => item.rfilename);
  const small = await Promise.all([...SETUP_FILES, ...TOKENIZER_FILES].filter((file) => names.includes(file)).map((file) => smallFile(fetcher, repo, file)));
  const weights = names.filter((file) => /^model(?:[-.]\S*)?\.safetensors$/.test(file)).map((file) => hubFile(repo, "model", file));
  const setup = small.find((item) => item.file.name === "config.json");
  if (!setup?.bytes || weights.length === 0 || weights.some((file) => file === null) || !names.includes("tokenizer.json")) throw new PlanError("unsupported_model");
  const files = small.map((item) => item.file);
  return {
    repo,
    files: [...files, ...(weights as ModelFile[])],
    tokenizer: files.filter((file) => TOKENIZER_FILES.includes(file.name) || file.name === "config.json"),
    params: repo.safetensors!.total!,
    width: tunedSize(JSON.parse(new TextDecoder().decode(setup.bytes)) as Record<string, unknown>),
  };
}

export async function engineFor(fetcher: HubFetch, base: string): Promise<ModelFile> {
  const rows = await askHub<HubRepo[]>(fetcher, `/api/models?filter=gguf,base_model:quantized:${base}&sort=downloads&direction=-1&limit=12&expand[]=gated&expand[]=downloads`);
  const order = rows.filter((row) => !row.gated).sort((a, b) => trustRank(a.id) - trustRank(b.id));
  for (const row of order.slice(0, 3)) {
    const details = await modelDetails(fetcher, { repo: row.id }).catch(() => null);
    const wordsOnly = (files: ModelFile[]) => files.filter((file) => file.part !== "mmproj");
    const version = details && pickVersion(details.versions.filter((item) => wordsOnly(item.files).length === 1), Number.POSITIVE_INFINITY);
    if (version) return wordsOnly(version.files)[0]!;
  }
  throw new PlanError("no_engine");
}

async function textFor(fetcher: HubFetch, id: string | null): Promise<TrainingText> {
  const source = TEXT_SOURCES.find((item) => item.id === id);
  if (!source) throw new PlanError("text_required");
  const rows = await askHub<Array<{ path: string; size: number }>>(fetcher, `/api/datasets/${source.repo}/tree/${source.revision}/${source.folder}`);
  const files = rows.filter((row) => source.names.test(row.path) && row.size > 0).map((row) => ({ url: `https://huggingface.co/datasets/${source.repo}/resolve/${source.revision}/${row.path}`, size: row.size }));
  if (files.length === 0) throw new HubError("no_files");
  return { files: files.slice(0, 64), column: "text" };
}

export type MadeExamples = { text: string; count: number };
export type MadePlan = { plan: TrainingPlan; goal: TrainingGoal; baseName: string; weightBytes: number; memory: number };

export function readyExamples(method: TrainingMethod, file: string): MadeExamples {
  const found = readExamples(file);
  if (!found.ok || !METHODS_FOR[found.shape].includes(method)) throw new PlanError("wrong_examples");
  return { text: writeExamples(examplesFor(method, found.examples)), count: found.examples.length };
}

const DRAFT_MARK = "neuronpool_examples";

export function draftOf(found: ExampleSet): Uint8Array {
  return new TextEncoder().encode(`${JSON.stringify({ [DRAFT_MARK]: 1, shape: found.shape, count: found.examples.length })}\n${writeExamples(found.examples)}`);
}

export function readyDraft(method: TrainingMethod, draft: Uint8Array): { text: Uint8Array; count: number } {
  const cut = draft.indexOf(10);
  const head = cut > 0 && cut < 200 ? (safeParse(new TextDecoder().decode(draft.subarray(0, cut))) as { shape?: ExampleShape; count?: number } & Record<string, unknown>) : null;
  if (!head || head[DRAFT_MARK] !== 1) {
    const made = readyExamples(method, new TextDecoder().decode(draft));
    return { text: new TextEncoder().encode(made.text), count: made.count };
  }
  const shape = EXAMPLE_SHAPES.find((name) => name === head.shape);
  if (!shape || typeof head.count !== "number" || !METHODS_FOR[shape].includes(method)) throw new PlanError("wrong_examples");
  const body = draft.subarray(cut + 1);
  if (shape !== "answers" || (method !== "grpo" && method !== "distill")) return { text: body, count: head.count };
  const source = new TextDecoder().decode(body);
  const lines: string[] = [];
  let at = 0;
  while (at < source.length) {
    let end = source.indexOf("\n", at);
    if (end === -1) end = source.length;
    const line = source.slice(at, end);
    at = end + 1;
    if (line) lines.push(JSON.stringify(examplesFor(method, [JSON.parse(line) as Example])[0]));
  }
  return { text: new TextEncoder().encode(lines.join("\n")), count: lines.length };
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export async function makePlan(fetcher: HubFetch, ask: TrainingAsk, examples: { file: ModelFile; count: number } | null, seed: number): Promise<MadePlan> {
  const facts = METHOD_FACTS[ask.method];
  if (!ask.fresh && !ask.base) throw new PlanError("base_required");
  if (ask.method !== "pretrain" && !examples) throw new PlanError("examples_required");
  if (ask.method === "distill" && !ask.teacher) throw new PlanError("teacher_required");
  const readsText = ask.method === "pretrain" && !examples;
  const [source, text, engine, teacher] = await Promise.all([
    readSource(fetcher, ask.base ?? WORDS_FROM),
    readsText ? textFor(fetcher, ask.source) : null,
    engineFor(fetcher, ask.base ?? WORDS_FROM),
    ask.method === "distill" && ask.teacher ? readSource(fetcher, ask.teacher) : null,
  ]);
  const words = (item: Source) => item.tokenizer.find((file) => file.name === "tokenizer.json")!.sha256;
  if (teacher && words(teacher) !== words(source)) throw new PlanError("different_words");
  const shape = ask.fresh ? FRESH_SHAPES[ask.fresh] : null;
  const params = shape ? freshParams(shape) : source.params;
  if (ask.scope === "full" && params > MAX_FULL_PARAMS) throw new PlanError("too_large_to_retrain");
  const trained = ask.scope === "lora" ? source.width : params;
  const learning = examples ? Math.max(1, examples.count - Math.min(32, Math.floor(examples.count / 10))) : 0;
  const goal: TrainingGoal | null = examples && ask.method !== "pretrain" ? { kind: "examples", count: Math.max(EXAMPLES_PER_BLOCK, Math.round(learning * (ask.passes ?? facts.passes))) } : ask.seconds ? { kind: "time", seconds: Math.round(ask.seconds) } : null;
  if (!goal) throw new PlanError("goal_required");
  const plan: TrainingPlan = {
    method: ask.method,
    scope: ask.scope,
    seed,
    rank: TRAINING_RANK,
    length: shape ? Math.min(facts.length, shape.context) : facts.length,
    batch: facts.batch,
    rate: ask.scope === "full" && !shape ? facts.rate * FULL_RATE_SHARE : facts.rate,
    settings: facts.settings,
    params,
    trained,
    base: ask.base ?? "",
    model: shape ? [] : source.files,
    tokenizer: source.tokenizer,
    teacher: teacher?.files ?? [],
    engine,
    fresh: shape,
    text,
    examples: examples?.file ?? null,
  };
  return { plan, goal, baseName: shape ? "" : readableName(source.repo.id), weightBytes: trained * 4, memory: trainingMemory(params, ask.scope, teacher?.params ?? 0) };
}
