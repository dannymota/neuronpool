import { recordAudit } from "../accounts/audit";
import { PRICE_TOKEN_SCALE, updateCatalogPrices, type CatalogModel } from "../catalog";
import { randomId } from "../crypto";
import { isEgressAllowed, type AirGapEnv } from "../env";
import {
  OPENROUTER_MODELS_URL,
  fetchOpenRouterModelList,
  medianPricePerCatalogModel,
  parseOpenRouterModelList,
  providerListings,
  type OpenRouterListing,
} from "../integrations/openrouter-pricing";
import type { NeuronpoolStore } from "../storage/store";
import type { PricingOverride, PricingPolicy } from "../types";

export const PRICING_INTERVAL_MS = 24 * 60 * 60 * 1000;

export const DEFAULT_PRICING_POLICY: PricingPolicy = {
  id: "default",
  target_ratio: 0.5,
  max_change_bps: 1_000,
  min_prompt_microusd: 100,
  max_prompt_microusd: 10_000_000,
  min_completion_microusd: 100,
  max_completion_microusd: 20_000_000,
  enabled: 1,
  last_run_at: 0,
  updated_at: 0,
};

export type PricePair = {
  promptMicrousd: number;
  completionMicrousd: number;
};

export type PricingChangeResult = {
  modelId: string;
  oldPromptMicrousd: number;
  newPromptMicrousd: number;
  oldCompletionMicrousd: number;
  newCompletionMicrousd: number;
  medianPromptMicrousd: number | null;
  medianCompletionMicrousd: number | null;
  reason: "auto" | "override";
};

export type PricingTickDeps = {
  store: NeuronpoolStore;
  now: number;
  env?: AirGapEnv;
  fetch?: typeof fetch;
  listings?: OpenRouterListing[];
};

function clampInt(value: number, min: number, max: number): number {
  const lo = Math.min(min, max);
  const hi = Math.max(min, max);
  return Math.min(hi, Math.max(lo, Math.round(value)));
}

export function targetPrice(median: number, ratio: number, min: number, max: number): number {
  const scaled = Math.round(Math.max(0, median) * Math.max(0, ratio));
  return clampInt(Math.max(min, scaled), min, max);
}

export function stepToward(current: number, desired: number, maxChangeBps: number): number {
  const from = Math.round(current);
  const to = Math.round(desired);
  if (from === to) return from;
  const bps = Math.max(0, Math.round(maxChangeBps));
  if (bps <= 0) return from;
  const maxDelta = Math.max(1, Math.round((Math.abs(from) * bps) / 10_000));
  const delta = to - from;
  if (Math.abs(delta) <= maxDelta) return to;
  return from + Math.sign(delta) * maxDelta;
}

const MICROUSD_PER_KWH = 180_000;
const JOULES_PER_KWH = 3_600_000;
const ANSWER_JOULES_PER_BILLION = 0.1;
const QUESTION_SHARE = 0.1;
const LEAST_WORKING_SHARE = 0.2;
const WORKING_BILLIONS: Record<string, number> = { "gpt-oss-20b": 3.6 };
const NO_FLOOR: PricePair = { promptMicrousd: 0, completionMicrousd: 0 };

function workingBillions(model: Pick<CatalogModel, "id" | "params_b">): number {
  const total = model.params_b ?? 0;
  const named = WORKING_BILLIONS[model.id] ?? Number(/-a(\d+(?:\.\d+)?)b\b/.exec(model.id)?.[1] ?? total);
  return Math.min(total, Math.max(named, total * LEAST_WORKING_SHARE));
}

export function electricityFloor(model: Pick<CatalogModel, "id" | "params_b">): PricePair {
  const answer = (workingBillions(model) * ANSWER_JOULES_PER_BILLION * PRICE_TOKEN_SCALE * MICROUSD_PER_KWH) / JOULES_PER_KWH;
  return { promptMicrousd: Math.ceil(answer * QUESTION_SHARE), completionMicrousd: Math.ceil(answer) };
}

export function applyPricingGuards(current: PricePair, median: PricePair, policy: PricingPolicy, floor: PricePair = NO_FLOOR): PricePair {
  const desiredPrompt = targetPrice(
    median.promptMicrousd,
    policy.target_ratio,
    Math.max(policy.min_prompt_microusd, floor.promptMicrousd),
    policy.max_prompt_microusd,
  );
  const desiredCompletion = targetPrice(
    median.completionMicrousd,
    policy.target_ratio,
    Math.max(policy.min_completion_microusd, floor.completionMicrousd),
    policy.max_completion_microusd,
  );
  return {
    promptMicrousd: stepToward(current.promptMicrousd, desiredPrompt, policy.max_change_bps),
    completionMicrousd: stepToward(current.completionMicrousd, desiredCompletion, policy.max_change_bps),
  };
}

function clampPair(pair: PricePair, policy: PricingPolicy): PricePair {
  return {
    promptMicrousd: clampInt(pair.promptMicrousd, policy.min_prompt_microusd, policy.max_prompt_microusd),
    completionMicrousd: clampInt(pair.completionMicrousd, policy.min_completion_microusd, policy.max_completion_microusd),
  };
}

async function persistChange(
  store: NeuronpoolStore,
  change: PricingChangeResult,
  now: number,
  actorId: string,
): Promise<PricingChangeResult> {
  const updated = await updateCatalogPrices(
    store,
    change.modelId,
    change.newPromptMicrousd,
    change.newCompletionMicrousd,
  );
  if (!updated) return change;
  await store.insertPricingChange({
    id: randomId(),
    model_id: change.modelId,
    old_prompt_microusd: change.oldPromptMicrousd,
    new_prompt_microusd: change.newPromptMicrousd,
    old_completion_microusd: change.oldCompletionMicrousd,
    new_completion_microusd: change.newCompletionMicrousd,
    median_prompt_microusd: change.medianPromptMicrousd,
    median_completion_microusd: change.medianCompletionMicrousd,
    reason: change.reason,
    created_at: now,
  });
  await recordAudit(store, {
    org_id: null,
    actor_type: "system",
    actor_id: actorId,
    action: "pricing.update",
    target_type: "model",
    target_id: change.modelId,
    meta: {
      reason: change.reason,
      old_prompt_microusd: change.oldPromptMicrousd,
      new_prompt_microusd: change.newPromptMicrousd,
      old_completion_microusd: change.oldCompletionMicrousd,
      new_completion_microusd: change.newCompletionMicrousd,
      median_prompt_microusd: change.medianPromptMicrousd,
      median_completion_microusd: change.medianCompletionMicrousd,
    },
    ts: now,
  });
  return change;
}

export async function setPricingOverride(
  store: NeuronpoolStore,
  row: PricingOverride,
  now: number,
): Promise<PricingChangeResult | null> {
  const model = await store.getModel(row.model_id);
  if (!model) return null;
  const policy = await store.getPricingPolicy();
  const saved = await store.putPricingOverride({ ...row, updated_at: now });
  if (saved.prompt_microusd == null && saved.completion_microusd == null) return null;
  const next = clampPair(
    {
      promptMicrousd: saved.prompt_microusd ?? model.input_microusd_per_token,
      completionMicrousd: saved.completion_microusd ?? model.output_microusd_per_token,
    },
    policy,
  );
  if (
    next.promptMicrousd === model.input_microusd_per_token &&
    next.completionMicrousd === model.output_microusd_per_token
  ) {
    return null;
  }
  return persistChange(
    store,
    {
      modelId: model.id,
      oldPromptMicrousd: model.input_microusd_per_token,
      newPromptMicrousd: next.promptMicrousd,
      oldCompletionMicrousd: model.output_microusd_per_token,
      newCompletionMicrousd: next.completionMicrousd,
      medianPromptMicrousd: null,
      medianCompletionMicrousd: null,
      reason: "override",
    },
    now,
    "override",
  );
}

export async function runPricingPolicyTick(deps: PricingTickDeps): Promise<PricingChangeResult[]> {
  const policy = await deps.store.getPricingPolicy();
  if (policy.enabled !== 1) return [];
  if (policy.last_run_at > 0 && deps.now - policy.last_run_at < PRICING_INTERVAL_MS) return [];

  let listings = deps.listings;
  if (!listings) {
    if (!isEgressAllowed(deps.env ?? {}, OPENROUTER_MODELS_URL)) return [];
    const payload = await fetchOpenRouterModelList({ fetch: deps.fetch, env: deps.env });
    listings = parseOpenRouterModelList(payload);
  }

  if (!(await deps.store.claimPricingRun(policy, deps.now))) return [];
  const catalog = await deps.store.listEnabledModels();
  const sold = catalog.map((m) => m.id);
  const medians = medianPricePerCatalogModel(deps.listings ? listings : await providerListings(listings, sold, { fetch: deps.fetch, env: deps.env }), sold);
  const overrides = await deps.store.listPricingOverrides();
  const frozen = new Set(overrides.filter((o) => o.frozen === 1).map((o) => o.model_id));

  const applied: PricingChangeResult[] = [];
  for (const median of medians) {
    if (frozen.has(median.catalogId)) continue;
    const model = catalog.find((m) => m.id === median.catalogId);
    if (!model) continue;
    const next = applyPricingGuards(
      { promptMicrousd: model.input_microusd_per_token, completionMicrousd: model.output_microusd_per_token },
      { promptMicrousd: median.promptMicrousd, completionMicrousd: median.completionMicrousd },
      policy,
      electricityFloor(model),
    );
    if (
      next.promptMicrousd === model.input_microusd_per_token &&
      next.completionMicrousd === model.output_microusd_per_token
    ) {
      continue;
    }
    applied.push(
      await persistChange(
        deps.store,
        {
          modelId: model.id,
          oldPromptMicrousd: model.input_microusd_per_token,
          newPromptMicrousd: next.promptMicrousd,
          oldCompletionMicrousd: model.output_microusd_per_token,
          newCompletionMicrousd: next.completionMicrousd,
          medianPromptMicrousd: median.promptMicrousd,
          medianCompletionMicrousd: median.completionMicrousd,
          reason: "auto",
        },
        deps.now,
        "cron:pricing",
      ),
    );
  }

  return applied;
}
