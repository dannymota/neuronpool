import { recordAudit } from "../accounts/audit";
import type { App, AppDeps } from "../http";
import { bearerMatches } from "../ops-auth";
import { poeCostLabel } from "../integrations/poe";
import type { NeuronpoolStore } from "../storage/store";
import type { PoeBot } from "../types";

const BOT_HANDLE = /^[A-Za-z0-9_-]{1,64}$/;

export type PoeBotView = PoeBot & { cost_label: string | null };

function parseEnabled(value: unknown): number | undefined {
  if (value === true || value === 1) return 1;
  if (value === false || value === 0) return 0;
  return undefined;
}

async function viewOf(store: NeuronpoolStore, row: PoeBot): Promise<PoeBotView> {
  const model = await store.getModel(row.model);
  return { ...row, cost_label: model ? poeCostLabel(model) : null };
}

export function registerPoeOpsRoutes(app: App, deps: AppDeps) {
  app.get("/ops/poe/bots", async (c) => {
    const opsKey = c.env.OPS_KEY;
    if (!opsKey) return c.json({ error: "ops_unconfigured" }, 503);
    if (!bearerMatches(c.req.header("Authorization"), opsKey)) return c.json({ error: "unauthorized" }, 401);

    const store = c.get("store");
    const rows = await store.listPoeBots();
    return c.json({ bots: await Promise.all(rows.map((row) => viewOf(store, row))) });
  });

  app.put("/ops/poe/bots/:bot", async (c) => {
    const opsKey = c.env.OPS_KEY;
    if (!opsKey) return c.json({ error: "ops_unconfigured" }, 503);
    if (!bearerMatches(c.req.header("Authorization"), opsKey)) return c.json({ error: "unauthorized" }, 401);

    const store = c.get("store");
    const handle = c.req.param("bot");
    if (!BOT_HANDLE.test(handle)) return c.json({ error: "invalid_bot", field: "bot" }, 400);

    const raw: unknown = await c.req.json().catch(() => null);
    const body = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    const modelId = typeof body.model === "string" ? body.model.trim() : "";
    if (!modelId) return c.json({ error: "invalid_bot", field: "model" }, 400);
    const accountId = typeof body.account_id === "string" ? body.account_id.trim() : "";
    if (!accountId) return c.json({ error: "invalid_bot", field: "account_id" }, 400);
    const enabled = body.enabled === undefined ? 1 : parseEnabled(body.enabled);
    if (enabled === undefined) return c.json({ error: "invalid_bot", field: "enabled" }, 400);

    const model = await store.getModel(modelId);
    if (!model) return c.json({ error: "model_not_found" }, 404);
    if (!(await store.getAccountById(accountId))) return c.json({ error: "account_not_found" }, 404);

    const now = deps.now?.() ?? Date.now();
    const existing = await store.getPoeBot(handle);
    const row = await store.upsertPoeBot({
      bot: handle,
      model: model.id,
      account_id: accountId,
      enabled,
      created_at: existing?.created_at ?? now,
      updated_at: now,
    });
    await recordAudit(store, {
      org_id: null,
      actor_type: "ops",
      actor_id: "ops",
      action: "poe_bot.update",
      target_type: "poe_bot",
      target_id: handle,
      meta: { model: row.model, account_id: row.account_id, enabled: row.enabled, created: !existing },
      ts: now,
    });
    return c.json({ bot: { ...row, cost_label: poeCostLabel(model) } });
  });

  app.delete("/ops/poe/bots/:bot", async (c) => {
    const opsKey = c.env.OPS_KEY;
    if (!opsKey) return c.json({ error: "ops_unconfigured" }, 503);
    if (!bearerMatches(c.req.header("Authorization"), opsKey)) return c.json({ error: "unauthorized" }, 401);

    const store = c.get("store");
    const handle = c.req.param("bot");
    const existing = await store.getPoeBot(handle);
    if (!existing) return c.json({ error: "bot_not_found" }, 404);

    const now = deps.now?.() ?? Date.now();
    const row = existing.enabled === 0 ? existing : await store.upsertPoeBot({ ...existing, enabled: 0, updated_at: now });
    if (existing.enabled !== 0) {
      await recordAudit(store, {
        org_id: null,
        actor_type: "ops",
        actor_id: "ops",
        action: "poe_bot.disable",
        target_type: "poe_bot",
        target_id: handle,
        meta: { model: row.model, account_id: row.account_id, enabled: 0 },
        ts: now,
      });
    }
    return c.json({ bot: await viewOf(store, row) });
  });
}
