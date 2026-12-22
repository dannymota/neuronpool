import { readableName, withoutFormat } from "./names";
import { isOpenModelId, MADE_VERSIONS, MAKE_SOURCES, madeSize, type ModelFile, type ModelKind } from "@neuronpool/shared";
import { CATALOG_SEED } from "../catalog";
import { type AirGapEnv, isAirGapped } from "../env";
import { BUNDLES, type Bundle } from "./bundles";

export type FoundModel = {
  id: string;
  repo: string;
  name: string;
  maker: string;
  kind: ModelKind;
  params: number | null;
  size: number | null;
  downloads: number;
  about: string | null;
  license: string | null;
};

export type ModelVersion = { quant: string | null; size: number; files: ModelFile[]; made?: boolean };
export type ModelDetails = FoundModel & { alias: string | null; aliasQuant: string | null; versions: ModelVersion[] };
export type HubFetch = (input: string, init?: RequestInit) => Promise<Response>;

export class HubError extends Error {
  constructor(readonly code: "unreachable" | "unknown_model" | "needs_permission" | "no_files" | "offline") {
    super(code);
  }
}

const HUB = "https://huggingface.co";
const DEFAULT_SOURCE = "lmstudio-community";
const TRUSTED = [DEFAULT_SOURCE, "ggml-org", "unsloth", "bartowski", "thinkingmachines", "qwen", "google", "openai", "mistralai", "microsoft", "ibm-granite", "nvidia", "meta-llama", "liquidai", "huggingfacetb"];
const NOT_CHAT = new Set(["feature-extraction", "sentence-similarity", "text-ranking", "automatic-speech-recognition", "text-to-speech", "text-to-image", "text-to-video", "image-to-video", "image-to-image", "text-to-audio", "fill-mask", "text-classification"]);
const QUANT = /[-._]((?:UD-)?(?:I?Q\d\w*|TQ\d\w*|BF16|F16|F32|MXFP4\w*))(?:-(\d{5})-of-(\d{5}))?\.gguf$/i;
const QUANT_ORDER = ["Q4_K_M", "MXFP4", "Q4_K_S", "Q4_0", "Q5_K_M", "Q6_K", "Q8_0", "IQ4_XS", "Q3_K_L", "Q3_K_M", "Q2_K"];
const CACHE_SECONDS = 900;
const HUB_WAIT_MS = 10_000;
const MOST_FOUND = 60;

type HubListing = {
  id: string;
  downloads?: number;
  gated?: boolean | string;
  pipeline_tag?: string;
  tags?: string[];
  gguf?: { total?: number; architecture?: string };
  baseModels?: { relation?: string | null; models?: Array<{ id: string }> };
};

export type HubRepo = {
  id: string;
  sha: string;
  gated?: boolean | string;
  downloads?: number;
  pipeline_tag?: string;
  tags?: string[];
  gguf?: { total?: number };
  cardData?: { base_model?: string | string[] };
  config?: { architectures?: string[]; model_type?: string; quantization_config?: unknown };
  safetensors?: { total?: number };
  siblings?: Array<{ rfilename: string; size?: number; lfs?: { sha256?: string; size?: number } }>;
};

export async function askHub<T>(fetcher: HubFetch, path: string): Promise<T> {
  const stop = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      stop.abort();
      reject(new HubError("unreachable"));
    }, HUB_WAIT_MS);
  });
  const answer = async (): Promise<T> => {
    const res = await fetcher(`${HUB}${path}`, {
      headers: { accept: "application/json", "user-agent": "model-directory" },
      signal: stop.signal,
      cf: { cacheTtl: CACHE_SECONDS, cacheEverything: true },
    } as RequestInit);
    if (res.status === 401 || res.status === 404) throw new HubError("unknown_model");
    if (res.status === 403) throw new HubError("needs_permission");
    if (!res.ok) throw new HubError("unreachable");
    return (await res.json()) as T;
  };
  try {
    return await Promise.race([answer(), late]);
  } catch (error) {
    throw error instanceof HubError ? error : new HubError("unreachable");
  } finally {
    clearTimeout(timer);
  }
}

const publisherOf = (repo: string) => repo.split("/")[0]!.toLowerCase();
export const trustRank = (repo: string) => {
  const at = TRUSTED.indexOf(publisherOf(repo));
  return at < 0 ? TRUSTED.length : at;
};

function identify(repo: string, base: string | undefined): { id: string; name: string; maker: string } {
  const trusted = base && trustRank(repo) < TRUSTED.length;
  const source = !trusted ? withoutFormat(repo) : /unquantized$/i.test(base) ? `${base.split("/")[0]}/${withoutFormat(repo.split("/")[1]!)}` : base;
  const id = source.toLowerCase();
  return isOpenModelId(id) ? { id, name: readableName(source), maker: publisherOf(source) } : { id: withoutFormat(repo).toLowerCase(), name: readableName(repo), maker: publisherOf(repo) };
}

export function catalogAlias(id: string): { alias: string; quant: string | null } | null {
  const short = id.split("/")[1];
  const match = CATALOG_SEED.find((model) => model.id === short);
  return match ? { alias: match.id, quant: match.quant } : null;
}

const LICENSES: Record<string, string> = {
  mit: "MIT",
  gemma: "Gemma",
  openrail: "OpenRAIL",
  other: "the maker’s own",
};

export function licenseOf(tags: readonly string[] | undefined): string | null {
  const tag = tags?.find((item) => item.startsWith("license:"))?.slice("license:".length);
  if (!tag) return null;
  if (LICENSES[tag]) return LICENSES[tag];
  if (/^cc-/.test(tag)) return tag.toUpperCase().replace("-", " ").replace(/-(\d)/, " $1");
  return tag.replace(/^(apache|bsd|llama)-?(?=\d)/, (_, word: string) => (word === "bsd" ? "BSD " : `${word[0]!.toUpperCase()}${word.slice(1)} `));
}

const NAMED = /^(?:(?:https?:\/\/)?(?:www\.)?(?:huggingface\.co|hf\.co)\/)?([\w.-]{1,96}\/[\w.-]{1,96})(?:[/?#].*)?$/i;

function repoNamed(words: string): string | null {
  return NAMED.exec(words)?.[1] ?? null;
}

const bundleModel = (bundle: Bundle): FoundModel => ({
  id: bundle.id,
  repo: bundle.files[0]!.repo,
  name: bundle.name,
  maker: bundle.maker,
  kind: bundle.kind,
  params: null,
  size: null,
  downloads: 0,
  about: bundle.about,
  license: null,
});

const SMALL_MODEL = 1.2e9;
const likelySize = (params: number): number => Math.round(params * (params < SMALL_MODEL ? 1.07 : 0.62));

const MEASURE_WAIT_MS = 3_000;

async function measured(fetcher: HubFetch, bundle: Bundle): Promise<FoundModel> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), MEASURE_WAIT_MS);
  });
  const read = modelDetails(fetcher, { repo: bundle.files[0]!.repo, id: bundle.id }).catch(() => null);
  const details = await Promise.race([read, late]).finally(() => clearTimeout(timer));
  return { ...bundleModel(bundle), size: details?.size ?? null, license: details?.license ?? null };
}

export async function searchModels(fetcher: HubFetch, kind: ModelKind, query: string): Promise<FoundModel[]> {
  const words = query.trim().slice(0, 300);
  if (kind !== "chat") {
    const wanted = words.toLowerCase();
    return Promise.all(BUNDLES.filter((bundle) => bundle.kind === kind && (!wanted || `${bundle.name} ${bundle.id}`.toLowerCase().includes(wanted))).map((bundle) => measured(fetcher, bundle)));
  }
  const fields = ["gguf", "downloads", "gated", "baseModels", "pipeline_tag", "tags"].map((field) => `expand[]=${field}`).join("&");
  const list = (filter: string, limit: number) => askHub<HubListing[]>(fetcher, `/api/models?filter=gguf${filter}&sort=downloads&direction=-1&limit=${limit}&${fields}`);
  const repo = repoNamed(words);
  const search = encodeURIComponent(repo ?? words);
  const found = words
    ? (await Promise.all([list(`&search=${search}`, 100), list(`&author=${DEFAULT_SOURCE}&search=${search}`, 20), repo ? list(`,base_model:quantized:${search}`, 40) : []])).flat()
    : await list(`&author=${DEFAULT_SOURCE}`, 40);
  const best = new Map<string, { row: HubListing; model: FoundModel }>();
  for (const row of found) {
    if (row.gated || NOT_CHAT.has(row.pipeline_tag ?? "") || row.tags?.includes("feature-extraction") || row.tags?.includes("lora") || /embed|rerank|mmproj|draft|whisper|[-_]tts|[-_]asr|[-_.]lora(?:[-_.]|$)/i.test(row.id)) continue;
    const base = row.baseModels?.relation === "quantized" ? row.baseModels.models?.[0]?.id : undefined;
    const { id, name, maker } = identify(row.id, base);
    if (!isOpenModelId(id)) continue;
    const params = row.gguf?.total ?? null;
    const model: FoundModel = { id, repo: row.id, name, maker, kind: "chat", params, size: params ? likelySize(params) : null, downloads: row.downloads ?? 0, about: null, license: licenseOf(row.tags) };
    const held = best.get(id);
    if (!held) best.set(id, { row, model });
    else if (trustRank(row.id) < trustRank(held.row.id)) best.set(id, { row, model: { ...model, downloads: Math.max(model.downloads, held.model.downloads) } });
    else held.model.downloads = Math.max(model.downloads, held.model.downloads);
  }
  const known = (repo: string) => (trustRank(repo) < TRUSTED.length ? 0 : 1);
  return [...best.values()].map((item) => item.model).sort((a, b) => known(a.repo) - known(b.repo) || b.downloads - a.downloads).slice(0, MOST_FOUND);
}

export function fileAddresses(repo: string, revision: string, file: string): string[] {
  const path = file.split("/").map(encodeURIComponent).join("/");
  return [`${HUB}/${repo}/resolve/${revision}/${path}`, `https://modelscope.cn/models/${repo}/resolve/master/${path}`];
}

export function hubFile(repo: HubRepo, part: ModelFile["part"], name: string): ModelFile | null {
  const found = repo.siblings?.find((item) => item.rfilename === name);
  const size = found?.lfs?.size ?? found?.size;
  const sha256 = found?.lfs?.sha256;
  if (!found || !size || !sha256) return null;
  return { part, name: name.split("/").pop()!, size, sha256, urls: fileAddresses(repo.id, repo.sha, name) };
}

export async function readRepo(fetcher: HubFetch, repo: string): Promise<HubRepo> {
  if (!/^[\w.-]{1,96}\/[\w.-]{1,96}$/.test(repo)) throw new HubError("unknown_model");
  const found = await askHub<HubRepo>(fetcher, `/api/models/${repo}?blobs=true`);
  if (found.gated) throw new HubError("needs_permission");
  return found;
}

export function versionsOf(repo: HubRepo): ModelVersion[] {
  const groups = new Map<string, { names: Map<number, string>; total: number }>();
  for (const { rfilename } of repo.siblings ?? []) {
    if (!/\.gguf$/i.test(rfilename) || /mmproj|imatrix|draft|mtp/i.test(rfilename)) continue;
    const match = QUANT.exec(rfilename);
    const quant = (match?.[1] ?? "").toUpperCase();
    const key = match?.[3] ? `${quant}|${rfilename.replace(/-\d{5}-of-\d{5}\.gguf$/i, "")}` : `${quant}|${rfilename}`;
    const group = groups.get(key) ?? { names: new Map<number, string>(), total: Number(match?.[3] ?? 1) };
    group.names.set(Number(match?.[2] ?? 1), rfilename);
    groups.set(key, group);
  }
  const versions: ModelVersion[] = [];
  const seen = new Set<string>();
  for (const [key, group] of groups) {
    const quant = key.split("|")[0] || null;
    if (seen.has(quant ?? "") || group.names.size !== group.total) continue;
    const files = [...group.names.entries()].sort(([a], [b]) => a - b).map(([number, name]) => hubFile(repo, number === 1 ? "model" : "more", name));
    if (files.some((file) => file === null)) continue;
    seen.add(quant ?? "");
    const complete = files as ModelFile[];
    versions.push({ quant, size: complete.reduce((sum, file) => sum + file.size, 0), files: complete });
  }
  return versions.sort((a, b) => a.size - b.size);
}

const EYES = ["Q8_0", "F16", "BF16", "F32"];

export function eyesOf(repo: HubRepo): ModelFile | null {
  if (repo.pipeline_tag === "audio-text-to-text") return null;
  const found = (repo.siblings ?? []).map((item) => item.rfilename).filter((name) => /mmproj/i.test(name) && /\.gguf$/i.test(name));
  const rank = (name: string) => {
    const at = EYES.findIndex((quant) => new RegExp(`[-._]${quant}\\.gguf$`, "i").test(name));
    return at < 0 ? EYES.length : at;
  };
  const best = found.sort((a, b) => rank(a) - rank(b) || a.length - b.length || (a < b ? -1 : 1))[0];
  return best ? hubFile(repo, "mmproj", best) : null;
}

function withEyes(versions: ModelVersion[], eyes: ModelFile | null): ModelVersion[] {
  return eyes ? versions.map((version) => (version.made ? version : { ...version, size: version.size + eyes.size, files: [...version.files, eyes] })) : versions;
}

async function runnable(fetcher: HubFetch, name: string): Promise<{ repo: HubRepo; versions: ModelVersion[] }> {
  const repo = await readRepo(fetcher, name);
  const versions = withEyes(withMade(versionsOf(repo)), eyesOf(repo));
  if (versions.length === 0) throw new HubError("no_files");
  return { repo, versions };
}

async function readyToRunCopy(fetcher: HubFetch, repo: string): Promise<string | null> {
  const id = repo.toLowerCase();
  const copy = (await searchModels(fetcher, "chat", repo)).find((model) => model.id === id && model.repo.toLowerCase() !== id);
  return copy?.repo ?? null;
}

export async function modelDetails(fetcher: HubFetch, ref: { repo: string; id?: string }): Promise<ModelDetails> {
  const bundle = BUNDLES.find((item) => item.id === ref.id);
  if (bundle) {
    const names = [...new Set(bundle.files.map((file) => file.repo))];
    const repos = new Map(await Promise.all(names.map(async (name) => [name, await readRepo(fetcher, name)] as const)));
    const files = bundle.files.map((file) => hubFile(repos.get(file.repo)!, file.part, file.file));
    if (files.some((file) => file === null)) throw new HubError("no_files");
    const complete = files as ModelFile[];
    const size = complete.reduce((sum, file) => sum + file.size, 0);
    return { ...bundleModel(bundle), license: licenseOf(repos.get(names[0]!)!.tags), size, alias: null, aliasQuant: null, versions: [{ quant: null, size, files: complete }] };
  }
  const { repo, versions } = await runnable(fetcher, ref.repo).catch(async (error: unknown) => {
    const other = error instanceof HubError && (error.code === "needs_permission" || error.code === "no_files");
    const copy = other ? await readyToRunCopy(fetcher, ref.repo) : null;
    if (!copy) throw error;
    return runnable(fetcher, copy);
  });
  const base = repo.cardData?.base_model;
  const { id, name, maker } = identify(repo.id, typeof base === "string" ? base : base?.length === 1 ? base[0] : undefined);
  const alias = catalogAlias(id);
  return {
    id,
    repo: repo.id,
    name,
    maker,
    kind: "chat",
    params: repo.gguf?.total ?? null,
    size: pickVersion(versions, Number.POSITIVE_INFINITY)?.size ?? null,
    downloads: repo.downloads ?? 0,
    about: null,
    license: licenseOf(repo.tags),
    alias: alias?.alias ?? null,
    aliasQuant: alias?.quant ?? null,
    versions,
  };
}

export function withMade(versions: ModelVersion[]): ModelVersion[] {
  const published = versions.filter((version) => !version.made);
  const source = MAKE_SOURCES.flatMap((quant) => published.find((version) => version.quant === quant && version.files.every((file) => file.part === "model" || file.part === "more")) ?? [])[0];
  if (!source?.quant) return published;
  const made = MADE_VERSIONS.flatMap((quant) => {
    const size = madeSize(published, source.quant!, quant);
    return size === null || published.some((version) => version.quant === quant) ? [] : [{ quant, size, files: source.files, made: true }];
  });
  return [...published, ...made].sort((a, b) => a.size - b.size);
}

function pickFrom(versions: readonly ModelVersion[], room: number): ModelVersion | null {
  const fits = versions.filter((version) => version.size <= room);
  const small = versions.every((version) => version.size < 2.5e9);
  const order = small ? ["Q8_0", ...QUANT_ORDER] : QUANT_ORDER;
  for (const quant of order) {
    const match = fits.find((version) => version.quant === quant);
    if (match) return match;
  }
  return fits.at(-1) ?? null;
}

export function pickVersion(versions: readonly ModelVersion[], room: number, wanted?: string | null): ModelVersion | null {
  if (wanted) return versions.find((version) => version.quant === wanted.toUpperCase()) ?? null;
  return pickFrom(versions.filter((version) => !version.made), room) ?? pickFrom(versions.filter((version) => version.made), room);
}

export const hubFor = (reach: HubFetch, env: AirGapEnv): HubFetch =>
  isAirGapped(env)
    ? () => {
        throw new HubError("offline");
      }
    : reach;
