import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { recordAudit } from "../accounts/audit";
import { CATALOG_SEED, updateCatalogPrices } from "../catalog";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import { seeded } from "../test-helpers";
import {
  medianPricePerCatalogModel,
  parseOpenRouterModelList,
  type OpenRouterListing,
} from "../integrations/openrouter-pricing";
import {
  DEFAULT_PRICING_POLICY,
  PRICING_INTERVAL_MS,
  applyPricingGuards,
  electricityFloor,
  runPricingPolicyTick,
  setPricingOverride,
  stepToward,
  targetPrice,
} from "./pricing-policy";

const T0 = 1_800_000_000_000;
const fixture = JSON.parse(
  readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "test-fixtures", "openrouter-models.json"), "utf8"),
) as unknown;
const fixtureListings = parseOpenRouterModelList(fixture);

function listingsFor(catalogId: string, promptMicrousd: number, completionMicrousd: number): OpenRouterListing[] {
  return [
    {
      openrouterId: `test/${catalogId}`,
      slug: catalogId,
      promptMicrousd,
      completionMicrousd,
    },
  ];
}

describe("pricing guards", () => {
  it("targets max(min, median × ratio) then clamps to max", () => {
    expect(targetPrice(80_000, 0.5, 100, 10_000_000)).toBe(40_000);
    expect(targetPrice(80_000, 0.5, 50_000, 10_000_000)).toBe(50_000);
    expect(targetPrice(80_000, 0.5, 100, 30_000)).toBe(30_000);
  });

  it("caps a single run to max_change_bps so prices cannot swing wildly", () => {
    expect(stepToward(20_000, 40_000, 1_000)).toBe(22_000);
    expect(stepToward(20_000, 21_000, 1_000)).toBe(21_000);
    expect(stepToward(30_000, 25_000, 1_000)).toBe(27_000);
    expect(stepToward(20_000, 40_000, 0)).toBe(20_000);
  });

  it("applies min/max then the per-run cap independently for prompt and completion", () => {
    const next = applyPricingGuards(
      { promptMicrousd: 20_000, completionMicrousd: 30_000 },
      { promptMicrousd: 80_000, completionMicrousd: 10_000 },
      { ...DEFAULT_PRICING_POLICY, target_ratio: 0.5, max_change_bps: 1_000, min_prompt_microusd: 100, max_prompt_microusd: 10_000_000, min_completion_microusd: 100, max_completion_microusd: 10_000_000 },
    );
    expect(next).toEqual({ promptMicrousd: 22_000, completionMicrousd: 27_000 });
  });
});

describe("pricing policy tick", () => {
  it("auto-positions catalog prices from the OpenRouter median within guardrails", async () => {
    const store = new MemoryNeuronpoolStore();
    const catalogIds = CATALOG_SEED.map((m) => m.id);
    const medians = medianPricePerCatalogModel(fixtureListings, catalogIds);
    const llamaMedian = medians.find((m) => m.catalogId === "llama-3.1-8b-instruct")!;
    expect(llamaMedian).toMatchObject({ promptMicrousd: 40_000, completionMicrousd: 50_000 });

    const changes = await runPricingPolicyTick({ store, now: T0, listings: fixtureListings });
    const llama = changes.find((c) => c.modelId === "llama-3.1-8b-instruct");
    expect(llama).toMatchObject({
      modelId: "llama-3.1-8b-instruct",
      oldPromptMicrousd: 20_000,
      newPromptMicrousd: 20_000,
      oldCompletionMicrousd: 30_000,
      newCompletionMicrousd: 33_000,
      reason: "auto",
    });
    expect(await store.getModel("llama-3.1-8b-instruct")).toMatchObject({
      input_microusd_per_token: 20_000,
      output_microusd_per_token: 33_000,
    });
  });

  it("writes an audit-log row and a price-change history row for each change", async () => {
    const store = new MemoryNeuronpoolStore();
    await runPricingPolicyTick({ store, now: T0, listings: fixtureListings });
    const history = await store.listPricingChanges();
    expect(history.length).toBeGreaterThan(0);
    expect(history.every((row) => row.reason === "auto")).toBe(true);
    expect(history.some((row) => row.model_id === "llama-3.1-8b-instruct")).toBe(true);

    const events = await store.listAuditLog({ action: "pricing.update" });
    expect(events.length).toBe(history.length);
    expect(events.every((e) => e.actor_type === "system" && e.actor_id === "cron:pricing")).toBe(true);
    expect(events.every((e) => e.target_type === "model")).toBe(true);
    const meta = events.map((e) => e.meta_json).join(" ");
    expect(meta).not.toMatch(/prompt[^_]|response|messages|content/i);
  });

  it("does not run again until the nightly interval has elapsed", async () => {
    const store = new MemoryNeuronpoolStore();
    const first = await runPricingPolicyTick({ store, now: T0, listings: fixtureListings });
    expect(first.length).toBeGreaterThan(0);
    const second = await runPricingPolicyTick({ store, now: T0 + 60_000, listings: fixtureListings });
    expect(second).toEqual([]);
    const third = await runPricingPolicyTick({
      store,
      now: T0 + PRICING_INTERVAL_MS,
      listings: listingsFor("llama-3.1-8b-instruct", 40_000, 50_000),
    });
    expect(third.length).toBeGreaterThan(0);
  });

  it("skips a frozen override and leaves its prices untouched", async () => {
    const store = new MemoryNeuronpoolStore();
    await setPricingOverride(
      store,
      {
        model_id: "gpt-oss-20b",
        prompt_microusd: 12_345,
        completion_microusd: 67_890,
        frozen: 1,
        updated_at: T0,
      },
      T0,
    );
    expect(await store.getModel("gpt-oss-20b")).toMatchObject({
      input_microusd_per_token: 12_345,
      output_microusd_per_token: 67_890,
    });
    const changes = await runPricingPolicyTick({ store, now: T0, listings: fixtureListings });
    expect(changes.some((c) => c.modelId === "gpt-oss-20b")).toBe(false);
    expect(await store.getModel("gpt-oss-20b")).toMatchObject({
      input_microusd_per_token: 12_345,
      output_microusd_per_token: 67_890,
    });
  });

  it("applies a manual override immediately, writes audit, and still respects min/max", async () => {
    const store = new MemoryNeuronpoolStore();
    const applied = await setPricingOverride(
      store,
      {
        model_id: "neuronpool-tiny-chat",
        prompt_microusd: 50,
        completion_microusd: 50_000_000,
        frozen: 1,
        updated_at: T0,
      },
      T0,
    );
    expect(applied).toMatchObject({
      modelId: "neuronpool-tiny-chat",
      newPromptMicrousd: DEFAULT_PRICING_POLICY.min_prompt_microusd,
      newCompletionMicrousd: DEFAULT_PRICING_POLICY.max_completion_microusd,
      reason: "override",
    });
    expect(await store.getModel("neuronpool-tiny-chat")).toMatchObject({
      input_microusd_per_token: 100,
      output_microusd_per_token: 20_000_000,
    });
    const events = await store.listAuditLog({ action: "pricing.update" });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ target_id: "neuronpool-tiny-chat", actor_id: "override" });
    expect(JSON.parse(events[0]!.meta_json)).toMatchObject({ reason: "override" });
  });

  it("no-ops when the policy is disabled", async () => {
    const store = new MemoryNeuronpoolStore();
    await store.putPricingPolicy({ ...DEFAULT_PRICING_POLICY, enabled: 0, updated_at: T0 });
    expect(await runPricingPolicyTick({ store, now: T0, listings: fixtureListings })).toEqual([]);
    expect(await store.getModel("llama-3.1-8b-instruct")).toMatchObject({
      input_microusd_per_token: 20_000,
      output_microusd_per_token: 30_000,
    });
  });

  it("updateCatalogPrices is the additive catalog helper used by the policy", async () => {
    const store = new MemoryNeuronpoolStore();
    const updated = await updateCatalogPrices(store, "gpt-oss-20b", 11_000, 66_000);
    expect(updated).toMatchObject({
      id: "gpt-oss-20b",
      input_microusd_per_token: 11_000,
      output_microusd_per_token: 66_000,
    });
    expect(await updateCatalogPrices(store, "no-such-model", 1, 1)).toBeNull();
  });
});

describe("pricing audit never stores prompt/response content", () => {
  it("recordAudit still strips forbidden keys if a caller slips", async () => {
    const store = new MemoryNeuronpoolStore();
    const row = await recordAudit(store, {
      actor_type: "system",
      actor_id: "cron:pricing",
      action: "pricing.update",
      target_type: "model",
      target_id: "gpt-oss-20b",
      meta: {
        reason: "auto",
        prompt: "secret user text",
        response: "model reply",
        old_prompt_microusd: 1,
        new_prompt_microusd: 2,
      },
      ts: T0,
    });
    const meta = JSON.parse(row.meta_json) as Record<string, unknown>;
    expect(meta.prompt).toBeUndefined();
    expect(meta.response).toBeUndefined();
    expect(meta.reason).toBe("auto");
    expect(meta.old_prompt_microusd).toBe(1);
  });
});

describe("prices in a falling market, simulated", () => {
  it.each(Array.from({ length: 20 }, (_, at) => 4_201 + at))("never settle under what the electricity costs (seed %i)", (seed) => {
    const random = seeded(seed);
    for (const model of CATALOG_SEED.filter((one) => one.output_microusd_per_token > 0 && one.input_microusd_per_token > 0)) {
      const floor = electricityFloor(model);
      expect(floor.completionMicrousd).toBeGreaterThan(0);
      let price = { promptMicrousd: model.input_microusd_per_token, completionMicrousd: model.output_microusd_per_token };
      let market = { promptMicrousd: price.promptMicrousd * 2, completionMicrousd: price.completionMicrousd * 2 };
      for (let day = 0; day < 120; day += 1) {
        const drop = 0.85 + random() * 0.1;
        market = { promptMicrousd: market.promptMicrousd * drop, completionMicrousd: market.completionMicrousd * drop };
        const next = applyPricingGuards(price, market, DEFAULT_PRICING_POLICY, floor);
        expect(next.completionMicrousd).toBeGreaterThanOrEqual(Math.min(price.completionMicrousd, floor.completionMicrousd));
        expect(next.promptMicrousd).toBeGreaterThanOrEqual(Math.min(price.promptMicrousd, floor.promptMicrousd));
        price = next;
      }
      expect(price).toEqual({ promptMicrousd: Math.max(100, floor.promptMicrousd), completionMicrousd: Math.max(100, floor.completionMicrousd) });
    }
    expect(electricityFloor({ id: "qwen3-30b-a3b", params_b: 30 }).completionMicrousd).toBeLessThan(electricityFloor({ id: "gemma-3-12b-it", params_b: 12 }).completionMicrousd);
  });
});
