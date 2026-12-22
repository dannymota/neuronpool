import type { NeuronpoolStore } from "./storage/store";
import { isOpenModelId, LONGEST_CONTEXT, MIN_JOB_MICROUSD, MODEL_KINDS, type ModelKind } from "@neuronpool/shared";
import { engineModelFor } from "./models/engine-models";
import { mayAsk } from "./training/private";
import { isOrgModelVisibility, type HostModel, type OrgModel, type OrgModelVisibility } from "./types";

export type CatalogModel = {
  id: string;
  family: string;
  params_b: number | null;
  quant: string | null;
  context_len: number;
  min_ram_gb: number | null;
  input_microusd_per_token: number;
  output_microusd_per_token: number;
  modalities_json: string;
  enabled: number;
  created_at: number;
  visibility?: OrgModelVisibility | "open";
  org_id?: string | null;
  image_microusd?: number | null;
  audio_microusd_per_second?: number | null;
};

export type ModelArtifact = {
  url: string;
  sha256: string;
  size: number;
  source?: "r2" | "s3" | "hub";
};

export type OrgModelArtifacts = {
  gguf?: ModelArtifact;
  mlx?: ModelArtifact;
};

export type ArtifactGrant = {
  url: string;
  sha256: string;
  size: number;
  source: "r2" | "s3" | "hub";
  expires_at: number;
};

export const ARTIFACT_TTL_MS = 60 * 60 * 1000;

export type CatalogModality = "text" | "embedding" | "image" | "stt" | "speech" | "video";

export const KIND_MODALITY: Record<ModelKind, CatalogModality> = { chat: "text", embed: "embedding", transcribe: "stt", speech: "speech", image: "image", video: "video" };

export const EMBEDDING_MODEL_ID = "nomic-embed-text";

export const IMAGE_MODEL_ID = "flux-schnell";

export const STT_MODEL_ID = "whisper-small";

export function parseModalities(modalitiesJson: string): string[] {
  try {
    const parsed: unknown = JSON.parse(modalitiesJson);
    if (!Array.isArray(parsed)) return ["text"];
    const tags = parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
    return tags.length > 0 ? tags : ["text"];
  } catch {
    return ["text"];
  }
}

export function kindOf(model: Pick<CatalogModel, "modalities_json">): ModelKind {
  const held = parseModalities(model.modalities_json);
  return MODEL_KINDS.find((kind) => held.includes(KIND_MODALITY[kind])) ?? "chat";
}

export function hasModality(model: CatalogModel, modality: CatalogModality): boolean {
  return parseModalities(model.modalities_json).includes(modality);
}

export function servedContext(model: CatalogModel): number {
  return model.org_id ? model.context_len : Math.min(model.context_len, LONGEST_CONTEXT);
}

export function isOrgPrivateModel(model: CatalogModel): boolean {
  return Boolean(model.org_id) && (model.visibility ?? "private") === "private";
}

export function isOpenModel(model: CatalogModel): boolean {
  return model.visibility === "open";
}

export function isFreeModel(model: CatalogModel): boolean {
  return isOpenModel(model) || isOrgPrivateModel(model);
}

export function openModelToCatalog(row: Pick<HostModel, "model_id" | "kind" | "quant" | "created_at">): CatalogModel {
  return {
    id: row.model_id,
    family: row.model_id.split("/")[0]!,
    params_b: null,
    quant: row.quant,
    context_len: 8192,
    min_ram_gb: null,
    input_microusd_per_token: 0,
    output_microusd_per_token: 0,
    modalities_json: JSON.stringify([KIND_MODALITY[row.kind]]),
    enabled: 1,
    created_at: row.created_at,
    visibility: "open",
    org_id: null,
  };
}

export function orgModelToCatalog(row: OrgModel): CatalogModel {
  return {
    id: row.model_id,
    family: "org",
    params_b: null,
    quant: null,
    context_len: row.context_length,
    min_ram_gb: null,
    input_microusd_per_token: 0,
    output_microusd_per_token: 0,
    modalities_json: '["text"]',
    enabled: 1,
    created_at: 0,
    visibility: isOrgModelVisibility(row.visibility) ? row.visibility : "private",
    org_id: row.org_id,
  };
}

export function parseOrgArtifacts(artifactsJson: string): OrgModelArtifacts {
  if (!artifactsJson || !artifactsJson.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(artifactsJson);
    if (!parsed || typeof parsed !== "object") return {};
    const obj = parsed as Record<string, unknown>;
    return {
      gguf: coerceArtifact(obj.gguf),
      mlx: coerceArtifact(obj.mlx),
    };
  } catch {
    return {};
  }
}

function coerceArtifact(value: unknown): ModelArtifact | undefined {
  if (!value || typeof value !== "object") return undefined;
  const obj = value as Record<string, unknown>;
  if (typeof obj.url !== "string" || !obj.url.trim()) return undefined;
  const sha256 = typeof obj.sha256 === "string" ? obj.sha256 : "";
  const size = typeof obj.size === "number" && Number.isFinite(obj.size) ? obj.size : 0;
  const source = obj.source === "r2" || obj.source === "s3" || obj.source === "hub" ? obj.source : undefined;
  return { url: obj.url, sha256, size, source };
}

export function isPresignedObjectUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return (
      parsed.searchParams.has("X-Amz-Signature") ||
      parsed.searchParams.has("X-Amz-Algorithm") ||
      parsed.searchParams.has("X-Amz-Credential") ||
      parsed.searchParams.has("X-Amz-Expires")
    );
  } catch {
    return false;
  }
}

export function pickArtifact(artifacts: OrgModelArtifacts, platform: string): ModelArtifact | null {
  if (platform === "mlx") return artifacts.mlx ?? artifacts.gguf ?? null;
  return artifacts.gguf ?? artifacts.mlx ?? null;
}

export function linkEndsAt(url: string): number | null {
  const params = new URL(url).searchParams;
  const made = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/.exec(params.get("X-Amz-Date") ?? "");
  const lasts = Number(params.get("X-Amz-Expires"));
  if (!made || !params.get("X-Amz-Expires") || !Number.isFinite(lasts)) return null;
  const [year, month, day, hour, minute, second] = made.slice(1).map(Number) as [number, number, number, number, number, number];
  return Date.UTC(year, month - 1, day, hour, minute, second) + lasts * 1000;
}

export function mintArtifactGrant(artifact: ModelArtifact, now: number): ArtifactGrant | { unavailable: "unsupported_address" | "link_expired" } {
  if (!URL.canParse(artifact.url) || !/^https?:\/\//.test(artifact.url)) return { unavailable: "unsupported_address" };
  const ends = linkEndsAt(artifact.url);
  if (ends !== null && ends <= now) return { unavailable: "link_expired" };
  const source: ArtifactGrant["source"] =
    artifact.source ?? (isPresignedObjectUrl(artifact.url) ? "s3" : "r2");
  return {
    url: artifact.url,
    sha256: artifact.sha256,
    size: artifact.size,
    source,
    expires_at: Math.min(ends ?? Infinity, now + ARTIFACT_TTL_MS),
  };
}

export const PRICE_TOKEN_SCALE = 1_000_000;

export const CATALOG_SEED: readonly CatalogModel[] = [
  seed("llama-3.2-1b-instruct", "llama", 1, "Q4_K_M", 131072, 4, 5000, 10000),
  seed("llama-3.1-8b-instruct", "llama", 8, "Q4_K_M", 131072, 8, 20000, 30000),
  seed("qwen2.5-7b-instruct", "qwen", 7, "Q4_K_M", 32768, 8, 20000, 30000),
  seed("gemma-3-12b-it", "gemma", 12, "Q4_K_M", 131072, 12, 40000, 60000),
  seed("qwen3-30b-a3b", "qwen", 30, "Q4_K_M", 32768, 24, 60000, 90000),
  seed("gpt-oss-20b", "gpt-oss", 20, "MXFP4", 131072, 16, 15000, 70000),
  seed("neuronpool-tiny-chat", "neuronpool", 0.5, "Q4_0", 4096, 2, 1000, 2000),
  seed("nomic-embed-text", "nomic", 0.137, "Q4_K_M", 8192, 2, 5000, 0, ["embedding"]),
  seed("flux-schnell", "flux", 12, "fp16", 256, 12, 0, 0, ["image"], 10_000, null),
  seed("whisper-small", "whisper", 0.244, "ggml", 0, 2, 0, 0, ["stt"], null, 100),
];

function seed(
  id: string,
  family: string,
  params_b: number,
  quant: string,
  context_len: number,
  min_ram_gb: number,
  input_microusd_per_token: number,
  output_microusd_per_token: number,
  modalities: readonly string[] = ["text"],
  image_microusd: number | null = null,
  audio_microusd_per_second: number | null = null,
): CatalogModel {
  return {
    id,
    family,
    params_b,
    quant,
    context_len,
    min_ram_gb,
    input_microusd_per_token,
    output_microusd_per_token,
    image_microusd,
    audio_microusd_per_second,
    modalities_json: JSON.stringify(modalities),
    enabled: 1,
    created_at: 1_756_800_000_000,
  };
}

export async function getModel(
  store: NeuronpoolStore,
  id: unknown,
  orgId?: string | null,
  askerId?: string,
): Promise<CatalogModel | null> {
  if (typeof id !== "string") return null;
  const exact = id.trim();
  const open = exact.toLowerCase();
  const publicModel = (await store.getModel(exact)) ?? (open === exact ? null : await store.getModel(open));
  if (publicModel) return publicModel;
  const overlay = orgId ? await store.getOrgModel(orgId, exact) : null;
  if (overlay) return orgModelToCatalog(overlay);
  const row = isOpenModelId(open) ? await store.findHostModel(open) : null;
  if (row) return askerId === undefined || (await mayAsk(store, open, askerId)) ? openModelToCatalog(row) : null;
  const engine = askerId === undefined ? null : await engineModelFor(store, exact, askerId);
  return engine && openModelToCatalog(engine);
}

export async function listEnabledModels(
  store: NeuronpoolStore,
  orgId?: string | null,
): Promise<CatalogModel[]> {
  const publicModels = await store.listEnabledModels();
  if (!orgId) return publicModels;
  const overlay = await store.listOrgModels(orgId);
  const byId = new Map<string, CatalogModel>();
  for (const model of publicModels) byId.set(model.id, model);
  for (const row of overlay) byId.set(row.model_id, orgModelToCatalog(row));
  return [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export function priceForModel(model: CatalogModel, promptTokens: number, completionTokens: number): number {
  if (isFreeModel(model)) return 0;
  const gross =
    Math.max(0, promptTokens) * model.input_microusd_per_token +
    Math.max(0, completionTokens) * model.output_microusd_per_token;
  return Math.max(MIN_JOB_MICROUSD, Math.round(gross / PRICE_TOKEN_SCALE));
}

const ASKED_PRICE_FIELDS = ["input_microusd_per_token", "output_microusd_per_token", "image_microusd", "audio_microusd_per_second"] as const;

export function askPrice(model: CatalogModel): string {
  return JSON.stringify(Object.fromEntries(ASKED_PRICE_FIELDS.map((field) => [field, model[field] ?? null])));
}

export function pricedAsAsked(model: CatalogModel, asked: string | null | undefined): CatalogModel {
  if (!asked) return model;
  let prices: Record<string, unknown>;
  try {
    prices = JSON.parse(asked) as Record<string, unknown>;
  } catch {
    return model;
  }
  const kept = ASKED_PRICE_FIELDS.filter((field) => typeof prices[field] === "number" && Number.isFinite(prices[field]) && (prices[field] as number) >= 0);
  return { ...model, ...Object.fromEntries(kept.map((field) => [field, prices[field]])) };
}

export function priceForImages(model: CatalogModel, n: number): number {
  if (isFreeModel(model)) return 0;
  const units = Math.max(0, n);
  const gross = units * (model.image_microusd ?? 0);
  return Math.max(MIN_JOB_MICROUSD, Math.round(gross));
}

export function priceForAudioSeconds(model: CatalogModel, seconds: number): number {
  if (isFreeModel(model)) return 0;
  const units = Math.max(0, seconds);
  const gross = units * (model.audio_microusd_per_second ?? 0);
  return Math.max(MIN_JOB_MICROUSD, Math.round(gross));
}

export function usdPerMillionTokens(microusdPerMillionTokens: number): number {
  return microusdPerMillionTokens / PRICE_TOKEN_SCALE;
}

export function listingPricing(model: CatalogModel): {
  input_microusd_per_token: number;
  output_microusd_per_token: number;
  input_microusd_per_million_tokens: number;
  output_microusd_per_million_tokens: number;
  input: number;
  output: number;
  image_microusd?: number;
  image?: number;
  audio_microusd_per_second?: number;
  audio_second?: number;
} {
  return {
    input_microusd_per_token: model.input_microusd_per_token,
    output_microusd_per_token: model.output_microusd_per_token,
    input_microusd_per_million_tokens: model.input_microusd_per_token,
    output_microusd_per_million_tokens: model.output_microusd_per_token,
    input: usdPerMillionTokens(model.input_microusd_per_token),
    output: usdPerMillionTokens(model.output_microusd_per_token),
    ...(model.image_microusd != null
      ? { image_microusd: model.image_microusd, image: model.image_microusd / PRICE_TOKEN_SCALE }
      : {}),
    ...(model.audio_microusd_per_second != null
      ? {
          audio_microusd_per_second: model.audio_microusd_per_second,
          audio_second: model.audio_microusd_per_second / PRICE_TOKEN_SCALE,
        }
      : {}),
  };
}

export async function updateCatalogPrices(
  store: NeuronpoolStore,
  id: string,
  inputMicrousd: number,
  outputMicrousd: number,
): Promise<CatalogModel | null> {
  return store.updateModelPrices(id, inputMicrousd, outputMicrousd);
}
