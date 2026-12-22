import { modelCopy } from "../pages/view";
import type { HostSpeed } from "../jobs/speed";
import { LONGEST_ANSWER_TOKENS, modelsMatch, SERVICE_ID, USD_MICRO } from "@neuronpool/shared";
import { hasModality, PRICE_TOKEN_SCALE, servedContext, type CatalogModel } from "../catalog";
import { DEFAULT_API_KEY_RPM, DEFAULT_API_KEY_TPM, isUnlimitedLimit } from "../rate-limit";
import { evaluateReadiness, READY_SUCCESS_WINDOW_MS, readinessByModel } from "../network/readiness";
import type { NeuronpoolStore } from "../storage/store";
import { sharesWithStrangers } from "../hosts/sharing";
import type {
  Host,
  OpenRouterDatacenter,
  OpenRouterModel,
  OpenRouterModelDocument,
  OpenRouterParamDescriptor,
  OpenRouterPrice,
  OpenRouterQuantization,
} from "../types";

const OPENROUTER_COST_DIVISOR = PRICE_TOKEN_SCALE * USD_MICRO;
const OPENROUTER_COST_DECIMALS = String(OPENROUTER_COST_DIVISOR).length - 1;

export function perTokenCostUsd(scaledMicroUsdPerToken: number): string {
  const value = Math.max(0, Math.round(Number.isFinite(scaledMicroUsdPerToken) ? scaledMicroUsdPerToken : 0));
  const digits = String(value).padStart(OPENROUTER_COST_DECIMALS + 1, "0");
  const cut = digits.length - OPENROUTER_COST_DECIMALS;
  const intPart = digits.slice(0, cut);
  const frac = digits.slice(cut).replace(/0+$/, "");
  return frac ? `${intPart}.${frac}` : intPart;
}

const OPENROUTER_QUANTS: ReadonlySet<OpenRouterQuantization> = new Set([
  "int4",
  "int8",
  "fp4",
  "mxfp4",
  "nvfp4",
  "fp6",
  "fp8",
  "mxfp8",
  "fp16",
  "bf16",
  "fp32",
]);

export function mapQuantization(quant: string | null | undefined): OpenRouterQuantization | null {
  if (!quant) return null;
  const q = quant.trim().toLowerCase();
  if (!q) return null;
  if (OPENROUTER_QUANTS.has(q as OpenRouterQuantization)) return q as OpenRouterQuantization;
  const gguf = /^q(\d+)/.exec(q);
  if (gguf) {
    const bits = Number(gguf[1]);
    return bits <= 4 ? "int4" : "int8";
  }
  return null;
}

function parseModels(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((m): m is string => typeof m === "string") : [];
  } catch {
    return [];
  }
}

export function listedCatalogModels(models: readonly CatalogModel[]): CatalogModel[] {
  return models.filter((model) => (hasModality(model, "text") || hasModality(model, "embedding")) && !hasModality(model, "image") && !hasModality(model, "stt"));
}

export function onlineCatalogModels(catalog: CatalogModel[], hosts: Host[], now: number): CatalogModel[] {
  const advertised = hosts.filter((h) => sharesWithStrangers(h, now)).map((h) => parseModels(h.models_json));
  return listedCatalogModels(catalog).filter((model) => advertised.some((list) => modelsMatch(list, model.id)));
}

function supportedParameters(maxOutputTokens: number): Record<string, OpenRouterParamDescriptor> {
  return {
    temperature: { type: "range", min: 0, max: 2 },
    top_p: { type: "range", min: 0, max: 1 },
    max_tokens: { type: "integer", min: 1, max: maxOutputTokens, unit: "token" },
    tools: { type: "boolean" },
    structured_outputs: { type: "boolean" },
  };
}

export function liveInventoryCapacity(
  hosts: Host[],
  modelId: string,
  now: number,
  speeds: HostSpeed[],
): { requests: number; tokensPerMinute: number } {
  const measured = new Map(speeds.filter((row) => row.model === modelId).map((row) => [row.host_id, row.tps]));
  let requests = 0;
  let tokensPerMinute = 0;
  for (const host of hosts) {
    if (!sharesWithStrangers(host, now)) continue;
    if (!modelsMatch(parseModels(host.models_json), modelId)) continue;
    const raw = host.max_concurrency;
    requests += raw == null || !Number.isFinite(raw) || raw < 1 ? 1 : Math.floor(raw);
    const tps = measured.get(host.id);
    if (tps != null && Number.isFinite(tps) && tps > 0) tokensPerMinute += tps * 60;
  }
  return { requests, tokensPerMinute: Math.floor(tokensPerMinute) };
}

export type Capacity = { requests: number; tokensPerMinute: number };

export function advertisedCapacity(live: Capacity, wholesaleRpm = DEFAULT_API_KEY_RPM, wholesaleTpm = DEFAULT_API_KEY_TPM): Capacity {
  return {
    requests: Math.min(Math.max(0, live.requests), wholesaleRpm),
    tokensPerMinute: isUnlimitedLimit(wholesaleTpm) ? Math.max(0, live.tokensPerMinute) : Math.min(Math.max(0, live.tokensPerMinute), wholesaleTpm),
  };
}

const ZERO_CAPACITY: Capacity = { requests: 0, tokensPerMinute: 0 };

export const OPENROUTER_DEPLOYMENT_REGION = "global" as const;

const RESERVED_CF_COUNTRIES = new Set(["XX", "T1", "A1", "A2"]);

export function parseCfIpCountry(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const code = raw.trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(code) || RESERVED_CF_COUNTRIES.has(code)) return null;
  return code;
}

const HUGGING_FACE_IDS: Readonly<Record<string, string>> = {
  "llama-3.2-1b-instruct": "meta-llama/Llama-3.2-1B-Instruct",
  "llama-3.1-8b-instruct": "meta-llama/Llama-3.1-8B-Instruct",
  "qwen2.5-7b-instruct": "Qwen/Qwen2.5-7B-Instruct",
  "gemma-3-12b-it": "google/gemma-3-12b-it",
  "qwen3-30b-a3b": "Qwen/Qwen3-30B-A3B",
  "gpt-oss-20b": "openai/gpt-oss-20b",
  "nomic-embed-text": "nomic-ai/nomic-embed-text-v1.5",
};

export function hostDatacenters(hosts: readonly Host[]): OpenRouterDatacenter[] {
  const codes = new Set<string>();
  for (const host of hosts) {
    const code = parseCfIpCountry(host.country_code);
    if (code) codes.add(code);
  }
  return [...codes].sort().map((country_code) => ({ country_code, region: "distributed" }));
}

export function toOpenRouterModel(
  model: CatalogModel,
  maxOutputTokens: number = LONGEST_ANSWER_TOKENS,
  isReady = false,
  capacity: Capacity = ZERO_CAPACITY,
  datacenters: OpenRouterDatacenter[] = [],
): OpenRouterModel {
  const promptPrice: OpenRouterPrice = {
    type: "prompt",
    unit: "token",
    cost_usd: perTokenCostUsd(model.input_microusd_per_token),
  };
  const completionPrice: OpenRouterPrice = {
    type: "completion",
    unit: "token",
    cost_usd: perTokenCostUsd(model.output_microusd_per_token),
  };
  const hugging_face_id = HUGGING_FACE_IDS[model.id];
  const answers = !hasModality(model, "embedding");
  return {
    schema_version: "2.4",
    id: model.id,
    name: modelCopy(model.id),
    ...(hugging_face_id ? { hugging_face_id } : {}),
    created: Math.floor(model.created_at / 1000),
    quantization: mapQuantization(model.quant),
    input_modalities: [
      {
        type: "text",
        supported_inputs: { max_context_length: { value: servedContext(model), unit: "token" } },
        pricing: [promptPrice],
      },
    ],
    output_modalities: [
      answers
        ? {
            type: "text",
            max_length: { value: maxOutputTokens, unit: "token" },
            streaming: true,
            supported_parameters: supportedParameters(maxOutputTokens),
            pricing: [completionPrice],
            ...(capacity.tokensPerMinute > 0 ? { capacity: [{ type: "completion", unit: "token", per: "minute", value: capacity.tokensPerMinute }] } : {}),
          }
        : { type: "embeddings", supported_parameters: {} },
    ],
    is_ready: isReady,
    ...(capacity.requests > 0 ? { capacity: [{ type: "concurrency", unit: "request", value: capacity.requests }] } : {}),
    openrouter: { slug: `${SERVICE_ID}/${model.id}` },
    datacenters,
    deployment_region: OPENROUTER_DEPLOYMENT_REGION,
  };
}

export async function buildOpenRouterModelDocument(
  store: NeuronpoolStore,
  now: number,
): Promise<OpenRouterModelDocument> {
  const since = now - READY_SUCCESS_WINDOW_MS;
  const [catalog, hosts, reliability, speeds] = await Promise.all([
    store.listEnabledModels(),
    store.listHosts(),
    store.reliabilityByModel(since),
    store.hostSpeeds("public"),
  ]);
  const ready = readinessByModel(evaluateReadiness({ catalog, hosts, reliability, now }));
  const online = hosts.filter((h) => sharesWithStrangers(h, now));
  const data = onlineCatalogModels(catalog, hosts, now).map((model) =>
    toOpenRouterModel(
      model,
      Math.min(LONGEST_ANSWER_TOKENS, servedContext(model)),
      ready.get(model.id) ?? false,
      advertisedCapacity(liveInventoryCapacity(hosts, model.id, now, speeds)),
      hostDatacenters(online.filter((h) => modelsMatch(parseModels(h.models_json), model.id))),
    ),
  );
  return { data };
}
