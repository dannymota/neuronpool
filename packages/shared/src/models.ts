export const MODEL_KINDS = ["chat", "embed", "transcribe", "speech", "image", "video"] as const;
export type ModelKind = (typeof MODEL_KINDS)[number];

export const FILE_PARTS = ["model", "more", "mmproj", "lora", "vae", "llm", "clip_l", "clip_g", "t5xxl", "audio_vae", "high_noise"] as const;
export type FilePart = (typeof FILE_PARTS)[number];

export type ModelFile = { part: FilePart; name: string; size: number; sha256: string; urls: string[] };

export type MakeVersion = { quant: string; size: number };
export type LibraryModel = { id: string; name?: string; alias: string | null; kind: ModelKind; attempt: number; files: ModelFile[]; make?: MakeVersion | null };

export type Library = { rev: number; models: LibraryModel[]; training: string | null };

export const LIBRARY_STATES = ["waiting", "downloading", "making", "starting", "ready", "failed"] as const;
export type LibraryState = (typeof LIBRARY_STATES)[number];

export const LIBRARY_ERRORS = ["no_space", "no_memory", "download_failed", "file_gone", "file_too_big", "keeps_stopping", "folder_locked", "damaged", "engine_failed", "unsupported", "start_failed", "make_failed", "needs_software"] as const;
export type LibraryError = (typeof LIBRARY_ERRORS)[number];

export type LibraryReport = { id: string; state: LibraryState; done: number; error: LibraryError | null; size?: number };

export function isModelKind(value: unknown): value is ModelKind {
  return typeof value === "string" && (MODEL_KINDS as readonly string[]).includes(value);
}

export function isLibraryState(value: unknown): value is LibraryState {
  return typeof value === "string" && (LIBRARY_STATES as readonly string[]).includes(value);
}

export function isLibraryError(value: unknown): value is LibraryError {
  return typeof value === "string" && (LIBRARY_ERRORS as readonly string[]).includes(value);
}

const OPEN_MODEL = /^[a-z0-9][a-z0-9._-]{0,95}\/[a-z0-9][a-z0-9._-]{0,95}$/;

export function isOpenModelId(id: string): boolean {
  return OPEN_MODEL.test(id);
}

export function parseLibraryReports(value: unknown): LibraryReport[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, LIBRARY_LIMIT).flatMap((item) => {
    const row = item as Partial<LibraryReport> | null;
    if (!row || typeof row.id !== "string" || !isLibraryState(row.state)) return [];
    const size = Number.isSafeInteger(row.size) && row.size! > 0 && row.size! <= MADE_MOST_BYTES ? { size: row.size! } : {};
    return [{ id: row.id, state: row.state, done: Math.max(0, Math.floor(Number(row.done) || 0)), error: isLibraryError(row.error) ? row.error : null, ...size }];
  });
}

export const LIBRARY_LIMIT = 40;
const MADE_MOST_BYTES = 2 * 1024 ** 4;

export const MADE_VERSIONS = ["Q8_0", "Q6_K", "Q5_K_M", "Q4_K_M", "Q3_K_M"] as const;
export const MAKE_SOURCES = ["F32", "BF16", "F16", "Q8_0"] as const;
export const REFUSED = "request_refused:";
export const REFUSALS = {
  context_length_exceeded: "This request is longer than the model can read at once. Shorten it or lower max_tokens.",
  unsupported_input: "This model cannot read that kind of input.",
  invalid_tools: "The model could not accept these tools. Check tools and tool_choice.",
  tools_unsupported: "This model can't use these tools. Choose another model, or leave tools out.",
  invalid_request: "The model could not accept this request.",
  unknown_voice: "This model has no voice by that name. Leave voice out for its usual one.",
  english_only: "This model reads English aloud. Choose another model for other languages.",
  one_speed: "This model speaks at one speed. Leave speed out.",
} as const;

export const ANSWER_TROUBLES: Record<string, string> = {
  host_failed: "The computer stopped before it finished. Try again.",
  no_failover_host: "The computer stopped and no other one is free. Try again shortly.",
  host_lost: "The computer went offline before it finished. Try again.",
  host_paused: "The computer with this model is paused.",
  host_barred: "The computer left before it answered. Try again.",
  ttft_timeout: "The computer took too long to start. Try again.",
  job_timeout: "The answer took too long. Try again.",
  out_of_memory: "The computer ran out of memory. Ask for less, or use a smaller model.",
  audio_format_unsupported: "This recording could not be read. Send it as WAV, MP3 or FLAC.",
  seal_open_failed: "The answer could not be read. Try again.",
  job_failed: "The answer was not finished. Try again.",
};

export const OUT_OF_MEMORY = "out_of_memory";

export function lacksMemory(text: string): boolean {
  return /out of memory|\boom\b|failed to allocate|insufficient memory|not enough memory/i.test(text);
}
export function farAddress(messages: unknown): boolean {
  if (!Array.isArray(messages)) return false;
  return messages.some((message: { content?: unknown } | null) => {
    if (!Array.isArray(message?.content)) return false;
    return message.content.some((part: Record<string, unknown> | null) => {
      const held = typeof part?.type === "string" ? part[part.type] : undefined;
      const address = typeof held === "string" ? held : (held as { url?: unknown } | null | undefined)?.url;
      return part?.type !== "text" && typeof address === "string" && !/^data:/i.test(address);
    });
  });
}

export type Refusal = keyof typeof REFUSALS;

export function refusalOf(error: string | null | undefined): Refusal | null {
  if (!error?.startsWith(REFUSED)) return null;
  const code = error.slice(REFUSED.length);
  return Object.hasOwn(REFUSALS, code) ? (code as Refusal) : null;
}

export function refusalFor(status: number, text: string): Refusal | null {
  const cannotRead = /(image|audio|video) input is not supported|mmproj|not (a )?multimodal|not support (image|audio|video|vision|multimodal)|at most 0 (image|audio|video)/i.test(text);
  if (status === 500 && cannotRead) return "unsupported_input";
  if (status === 500 && /is too large to process/i.test(text)) return "context_length_exceeded";
  if (status !== 400 && status !== 413 && status !== 415 && status !== 422) return null;
  if (/not support (?:tools|function|tool)/i.test(text)) return "tools_unsupported";
  if (/tool_choice|\btools?\b/i.test(text)) return "invalid_tools";
  if (status === 413 || /context (size|length|window)|exceed_context|n_ctx|too (long|large|many tokens)/i.test(text)) return "context_length_exceeded";
  if (status === 415 || cannotRead) return "unsupported_input";
  return "invalid_request";
}

const BITS: Record<string, number> = { F32: 32, BF16: 16, F16: 16, Q8_0: 8.5, Q6_K: 6.56, Q5_K_M: 5.69, Q5_K_S: 5.54, Q4_K_M: 4.85, Q4_K_S: 4.58, Q4_0: 4.55, Q3_K_L: 4.27, Q3_K_M: 3.91, Q3_K_S: 3.5, Q2_K: 3 };
const MADE_SPARE = 1.03;

export function isMadeVersion(quant: string): boolean {
  return (MADE_VERSIONS as readonly string[]).includes(quant);
}

export function madeSize(published: readonly { quant: string | null; size: number }[], source: string, target: string): number | null {
  const to = BITS[target];
  if (!BITS[source] || !to || to >= BITS[source]) return null;
  const known = published.flatMap((version) => (version.quant && BITS[version.quant] ? [{ bits: BITS[version.quant]!, size: version.size }] : [])).sort((a, b) => a.bits - b.bits || a.size - b.size);
  const below = known.filter((version) => version.bits < to).at(-1);
  const above = known.find((version) => version.bits > to);
  if (!above) return null;
  if (!below || below.size >= above.size) return Math.ceil(((above.size * to) / above.bits) * MADE_SPARE);
  return Math.ceil(below.size + ((to - below.bits) / (above.bits - below.bits)) * (above.size - below.size));
}

const GB = 1024 ** 3;
const FILE_SPARE = 1.05;
const WORK_BYTES = 0.4 * GB;
const CONTEXT_PER_BYTE = 1.3;
const CONTEXT_MOST_BYTES = 0.8 * GB;

export function modelMemory(fileBytes: number): number {
  return Math.round(fileBytes * FILE_SPARE + WORK_BYTES + Math.min(CONTEXT_MOST_BYTES, fileBytes * CONTEXT_PER_BYTE));
}

export function largestModel(memory: number): number {
  const small = (memory - WORK_BYTES) / (FILE_SPARE + CONTEXT_PER_BYTE);
  const large = (memory - WORK_BYTES - CONTEXT_MOST_BYTES) / FILE_SPARE;
  return Math.max(0, Math.floor(small * CONTEXT_PER_BYTE <= CONTEXT_MOST_BYTES ? small : large));
}

export type EngineProduct = "text" | "pictures";
export type EngineAsset = { name: string; browser_download_url: string; size: number; digest?: string | null };
export type EngineRelease = { tag_name: string; draft?: boolean; assets: EngineAsset[] };

export const ENGINE_REPOS: Record<EngineProduct, string> = { text: "ggml-org/llama.cpp", pictures: "leejet/stable-diffusion.cpp" };

export function engineDownloadAllowed(product: EngineProduct, url: string): boolean {
  return url.startsWith(`https://github.com/${ENGINE_REPOS[product]}/releases/download/`);
}

export const HARDWARE_MAX_GPUS = 16;
export const HARDWARE_MAX_RAM_GB = 4096;
export const HARDWARE_MAX_VRAM_GB = 512;
export const MODEL_NAME_MAX = 128;

export type ComputerHardware = { arch: string | null; cpu: string | null; ram_gb: number; gpus: Array<{ vendor: string | null; model: string | null; vram_gb: number }> };

function hardwareWord(value: unknown, max: number, also = ""): string | null {
  if (typeof value !== "string") return null;
  const word = [...value].map((char) => (/[A-Za-z0-9 ()+_-]/.test(char) || also.includes(char) ? char : " ")).join("").replace(/ +/g, " ").trim().slice(0, max);
  return word === "" ? null : word;
}

function hardwareAmount(value: unknown, max: number): number {
  const amount = Number(value);
  return Number.isFinite(amount) ? Math.round(Math.min(max, Math.max(0, amount)) * 10) / 10 : 0;
}

export function boundedHardware(raw: unknown): ComputerHardware | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return null;
  const report = raw as Record<string, unknown>;
  const gpus = (Array.isArray(report.gpus) ? report.gpus : [])
    .filter((gpu): gpu is Record<string, unknown> => gpu !== null && typeof gpu === "object" && !Array.isArray(gpu))
    .slice(0, HARDWARE_MAX_GPUS)
    .map((gpu) => ({ vendor: hardwareWord(gpu.vendor, 16)?.toLowerCase() ?? null, model: hardwareWord(gpu.model, 64), vram_gb: hardwareAmount(gpu.vram_gb, HARDWARE_MAX_VRAM_GB) }));
  return { arch: hardwareWord(report.arch, 16), cpu: hardwareWord(report.cpu, 64, "@./"), ram_gb: hardwareAmount(report.ram_gb, HARDWARE_MAX_RAM_GB), gpus };
}

export function boundedModelList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((name): name is string => typeof name === "string" && name.length > 0 && name.length <= MODEL_NAME_MAX).slice(0, LIBRARY_LIMIT);
}

export type ComputerMemory = { ram_gb?: number; gpus?: Array<{ vendor?: string; vram_gb?: number }> };

export function memoryForModels(hardware: ComputerMemory | null | undefined): number {
  const ram = Math.max(0, Number(hardware?.ram_gb) || 0);
  const gpus = (Array.isArray(hardware?.gpus) ? hardware.gpus : []).filter((gpu) => gpu !== null && typeof gpu === "object");
  const own = gpus.filter((gpu) => gpu.vendor !== "apple").reduce((sum, gpu) => sum + Math.max(0, Number(gpu.vram_gb) || 0), 0);
  if (own > 0) return Math.round(own * 0.92 * GB);
  return Math.round(ram * (gpus.length > 0 ? 0.7 : 0.6) * GB);
}

export function memoryBesideCards(hardware: ComputerMemory | null | undefined): number {
  const gpus = (Array.isArray(hardware?.gpus) ? hardware.gpus : []).filter((gpu) => gpu !== null && typeof gpu === "object");
  if (!gpus.some((gpu) => gpu.vendor !== "apple" && Number(gpu.vram_gb) > 0)) return 0;
  return Math.round(Math.max(0, Number(hardware?.ram_gb) || 0) * 0.6 * GB);
}
