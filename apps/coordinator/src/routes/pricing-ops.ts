import type { App, AppDeps } from "../http";
import { bearerMatches } from "../ops-auth";
import { setPricingOverride } from "../billing/pricing-policy";
import type { PricingChange } from "../types";

function intParam(raw: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function parseMicrousd(value: unknown): number | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return undefined;
  return value;
}

function parseFrozen(value: unknown): number | undefined {
  if (value === true || value === 1) return 1;
  if (value === false || value === 0) return 0;
  return undefined;
}

export function registerPricingOpsRoutes(app: App, deps: AppDeps) {
  app.get("/ops/pricing/overrides", async (c) => {
    const opsKey = c.env.OPS_KEY;
    if (!opsKey) return c.json({ error: "ops_unconfigured" }, 503);
    if (!bearerMatches(c.req.header("Authorization"), opsKey)) return c.json({ error: "unauthorized" }, 401);

    const store = c.get("store");
    const modelId = c.req.query("model_id")?.trim() || undefined;
    const limit = intParam(c.req.query("limit"), 100);
    const [policy, overrides, changes] = await Promise.all([
      store.getPricingPolicy(),
      store.listPricingOverrides(),
      store.listPricingChanges(modelId, limit),
    ]);
    return c.json({
      policy,
      overrides: modelId ? overrides.filter((o) => o.model_id === modelId) : overrides,
      changes,
    });
  });

  app.put("/ops/pricing/overrides/:modelId", async (c) => {
    const opsKey = c.env.OPS_KEY;
    if (!opsKey) return c.json({ error: "ops_unconfigured" }, 503);
    if (!bearerMatches(c.req.header("Authorization"), opsKey)) return c.json({ error: "unauthorized" }, 401);

    const store = c.get("store");
    const modelId = c.req.param("modelId");
    if (!(await store.getModel(modelId))) return c.json({ error: "model_not_found" }, 404);

    const raw: unknown = await c.req.json().catch(() => null);
    const body = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    const prompt = parseMicrousd(body.prompt_microusd);
    if (prompt === undefined) return c.json({ error: "invalid_override", field: "prompt_microusd" }, 400);
    const completion = parseMicrousd(body.completion_microusd);
    if (completion === undefined) return c.json({ error: "invalid_override", field: "completion_microusd" }, 400);
    const frozen = parseFrozen(body.frozen);
    if (frozen === undefined) return c.json({ error: "invalid_override", field: "frozen" }, 400);

    const now = deps.now?.() ?? Date.now();
    const applied = await setPricingOverride(
      store,
      { model_id: modelId, prompt_microusd: prompt, completion_microusd: completion, frozen, updated_at: now },
      now,
    );
    const [override, model, change] = await Promise.all([
      store.getPricingOverride(modelId),
      store.getModel(modelId),
      applied ? store.listPricingChanges(modelId, 1).then((rows) => rows[0] ?? null) : (null as PricingChange | null),
    ]);
    return c.json({
      override,
      model: model
        ? {
            id: model.id,
            input_microusd_per_token: model.input_microusd_per_token,
            output_microusd_per_token: model.output_microusd_per_token,
          }
        : null,
      change,
    });
  });
}
