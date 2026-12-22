import { describe, expect, it } from "vitest";
import type { OpenRouterListing } from "../integrations/openrouter-pricing";
import { DEFAULT_PRICING_POLICY, runPricingPolicyTick } from "./pricing-policy";
import { json, makeApp } from "../test-helpers";
import type { PricingChange, PricingOverride, PricingPolicy } from "../types";

const NOW = 1_800_000_000_000;
const OPS = { Authorization: "Bearer ops-secret", "Content-Type": "application/json" };

type PutResponse = {
  override: PricingOverride;
  model: { id: string; input_microusd_per_token: number; output_microusd_per_token: number } | null;
  change: PricingChange | null;
};
type ListResponse = { policy: PricingPolicy; overrides: PricingOverride[]; changes: PricingChange[] };

function put(path: string, body: unknown, headers: Record<string, string> = OPS) {
  return { method: "PUT", headers, body: JSON.stringify(body) };
}

function listingsFor(catalogId: string, promptMicrousd: number, completionMicrousd: number): OpenRouterListing[] {
  return [{ openrouterId: `test/${catalogId}`, slug: catalogId, promptMicrousd, completionMicrousd }];
}

describe("ops pricing overrides", () => {
  it("503s when OPS_KEY is unconfigured", async () => {
    const { app, env } = makeApp({ now: () => NOW });
    const list = await app.request("/ops/pricing/overrides", {}, env);
    expect(list.status).toBe(503);
    expect(await json(list)).toEqual({ error: "ops_unconfigured" });
    const pin = await app.request("/ops/pricing/overrides/gpt-oss-20b", put("", { frozen: true }, OPS), env);
    expect(pin.status).toBe(503);
    expect(await json(pin)).toEqual({ error: "ops_unconfigured" });
  });

  it("401s without the ops bearer key", async () => {
    const { app, env } = makeApp({ now: () => NOW });
    env.OPS_KEY = "ops-secret";
    const missing = await app.request("/ops/pricing/overrides", {}, env);
    expect(missing.status).toBe(401);
    const wrong = await app.request("/ops/pricing/overrides", { headers: { Authorization: "Bearer nope" } }, env);
    expect(wrong.status).toBe(401);
    expect(await json(wrong)).toEqual({ error: "unauthorized" });
    const pin = await app.request(
      "/ops/pricing/overrides/gpt-oss-20b",
      put("", { frozen: true }, { Authorization: "Bearer nope", "Content-Type": "application/json" }),
      env,
    );
    expect(pin.status).toBe(401);
    expect(await json(pin)).toEqual({ error: "unauthorized" });
  });

  it("404s an unknown model and 400s a malformed body", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    env.OPS_KEY = "ops-secret";
    const unknown = await app.request("/ops/pricing/overrides/no-such-model", put("", { frozen: true }), env);
    expect(unknown.status).toBe(404);
    expect(await json(unknown)).toEqual({ error: "model_not_found" });

    const cases: Array<[unknown, string]> = [
      [{}, "frozen"],
      [{ frozen: "yes" }, "frozen"],
      [{ frozen: true, prompt_microusd: -1 }, "prompt_microusd"],
      [{ frozen: true, prompt_microusd: 1.5 }, "prompt_microusd"],
      [{ frozen: true, prompt_microusd: "12000" }, "prompt_microusd"],
      [{ frozen: true, completion_microusd: -5 }, "completion_microusd"],
      [[1, 2], "frozen"],
    ];
    for (const [body, field] of cases) {
      const res = await app.request("/ops/pricing/overrides/gpt-oss-20b", put("", body), env);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await json(res)).toEqual({ error: "invalid_override", field });
    }
    expect(await store.listPricingOverrides()).toEqual([]);
    expect(await store.getModel("gpt-oss-20b")).toMatchObject({
      input_microusd_per_token: 15_000,
      output_microusd_per_token: 70_000,
    });
  });

  it("pins a model: clamps to policy, writes history + audit, and the nightly tick skips it", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    env.OPS_KEY = "ops-secret";
    const res = await app.request(
      "/ops/pricing/overrides/gpt-oss-20b",
      put("", { prompt_microusd: 50, completion_microusd: 50_000_000, frozen: true }),
      env,
    );
    expect(res.status).toBe(200);
    const body = await json<PutResponse>(res);
    expect(body.override).toEqual({
      model_id: "gpt-oss-20b",
      prompt_microusd: 50,
      completion_microusd: 50_000_000,
      frozen: 1,
      updated_at: NOW,
    });
    expect(body.model).toEqual({
      id: "gpt-oss-20b",
      input_microusd_per_token: DEFAULT_PRICING_POLICY.min_prompt_microusd,
      output_microusd_per_token: DEFAULT_PRICING_POLICY.max_completion_microusd,
    });
    expect(body.change).toMatchObject({
      model_id: "gpt-oss-20b",
      old_prompt_microusd: 15_000,
      new_prompt_microusd: DEFAULT_PRICING_POLICY.min_prompt_microusd,
      old_completion_microusd: 70_000,
      new_completion_microusd: DEFAULT_PRICING_POLICY.max_completion_microusd,
      median_prompt_microusd: null,
      median_completion_microusd: null,
      reason: "override",
      created_at: NOW,
    });
    expect(await store.listPricingChanges("gpt-oss-20b")).toHaveLength(1);

    const events = await store.listAuditLog({ action: "pricing.update" });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ target_type: "model", target_id: "gpt-oss-20b", actor_type: "system" });
    expect(JSON.parse(events[0]!.meta_json)).toMatchObject({ reason: "override" });

    const moved = await runPricingPolicyTick({
      store,
      now: NOW + 1,
      listings: listingsFor("gpt-oss-20b", 400_000, 400_000),
    });
    expect(moved.some((c) => c.modelId === "gpt-oss-20b")).toBe(false);
    expect(await store.getModel("gpt-oss-20b")).toMatchObject({
      input_microusd_per_token: DEFAULT_PRICING_POLICY.min_prompt_microusd,
      output_microusd_per_token: DEFAULT_PRICING_POLICY.max_completion_microusd,
    });
  });

  it("freezes at the current price when no prices are given", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    env.OPS_KEY = "ops-secret";
    const res = await app.request("/ops/pricing/overrides/llama-3.1-8b-instruct", put("", { frozen: true }), env);
    expect(res.status).toBe(200);
    const body = await json<PutResponse>(res);
    expect(body.override).toMatchObject({ prompt_microusd: null, completion_microusd: null, frozen: 1 });
    expect(body.model).toMatchObject({ input_microusd_per_token: 20_000, output_microusd_per_token: 30_000 });
    expect(body.change).toBeNull();
    expect(await store.listPricingChanges()).toEqual([]);
    expect(await store.listAuditLog({ action: "pricing.update" })).toEqual([]);

    const moved = await runPricingPolicyTick({
      store,
      now: NOW + 1,
      listings: listingsFor("llama-3.1-8b-instruct", 400_000, 400_000),
    });
    expect(moved.some((c) => c.modelId === "llama-3.1-8b-instruct")).toBe(false);
    expect(await store.getModel("llama-3.1-8b-instruct")).toMatchObject({
      input_microusd_per_token: 20_000,
      output_microusd_per_token: 30_000,
    });
  });

  it("clearing the pin lets the nightly tick move the price again", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    env.OPS_KEY = "ops-secret";
    await app.request("/ops/pricing/overrides/llama-3.1-8b-instruct", put("", { frozen: true }), env);
    const cleared = await app.request("/ops/pricing/overrides/llama-3.1-8b-instruct", put("", { frozen: false }), env);
    expect(cleared.status).toBe(200);
    const body = await json<PutResponse>(cleared);
    expect(body.override).toMatchObject({ prompt_microusd: null, completion_microusd: null, frozen: 0 });
    expect(body.change).toBeNull();

    const moved = await runPricingPolicyTick({
      store,
      now: NOW + 1,
      listings: listingsFor("llama-3.1-8b-instruct", 400_000, 400_000),
    });
    expect(moved.some((c) => c.modelId === "llama-3.1-8b-instruct")).toBe(true);
    expect(await store.getModel("llama-3.1-8b-instruct")).toMatchObject({
      input_microusd_per_token: 22_000,
      output_microusd_per_token: 33_000,
    });
  });

  it("lists overrides, history and the policy; filters by model_id", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    env.OPS_KEY = "ops-secret";
    await app.request(
      "/ops/pricing/overrides/gpt-oss-20b",
      put("", { prompt_microusd: 12_000, completion_microusd: 18_000, frozen: true }),
      env,
    );
    await app.request("/ops/pricing/overrides/neuronpool-tiny-chat", put("", { frozen: true }), env);
    await runPricingPolicyTick({ store, now: NOW + 1, listings: listingsFor("llama-3.1-8b-instruct", 400_000, 400_000) });

    const all = await app.request("/ops/pricing/overrides", { headers: OPS }, env);
    expect(all.status).toBe(200);
    const body = await json<ListResponse>(all);
    expect(body.policy).toMatchObject({ id: "default", enabled: 1, last_run_at: NOW + 1 });
    expect(body.overrides.map((o) => [o.model_id, o.frozen])).toEqual([
      ["gpt-oss-20b", 1],
      ["neuronpool-tiny-chat", 1],
    ]);
    expect(body.changes.map((c) => [c.model_id, c.reason])).toEqual([
      ["llama-3.1-8b-instruct", "auto"],
      ["gpt-oss-20b", "override"],
    ]);
    expect(JSON.stringify(body)).not.toMatch(/prompt[^_]|response|messages|content/i);

    const filtered = await app.request("/ops/pricing/overrides?model_id=gpt-oss-20b&limit=10", { headers: OPS }, env);
    const scoped = await json<ListResponse>(filtered);
    expect(scoped.overrides.map((o) => o.model_id)).toEqual(["gpt-oss-20b"]);
    expect(scoped.changes.map((c) => c.model_id)).toEqual(["gpt-oss-20b"]);
  });
});
