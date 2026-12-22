import { describe, expect, it } from "vitest";
import { CATALOG_SEED } from "../catalog";
import { poeCostLabel } from "./poe";
import type { PoeBotView } from "../routes/poe-ops";
import { json, makeApp, signup } from "../test-helpers";

const NOW = 1_800_000_000_000;
const OPS = { Authorization: "Bearer ops-secret", "Content-Type": "application/json" };
const POE_ACCESS_KEY = "poe-secret-key";

type BotResponse = { bot: PoeBotView };
type ListResponse = { bots: PoeBotView[] };

const catalogById = new Map(CATALOG_SEED.map((m) => [m.id, m]));
const GPT_OSS_LABEL = poeCostLabel(catalogById.get("gpt-oss-20b")!);

function put(path: string, body: unknown, headers: Record<string, string> = OPS) {
  return { method: "PUT", headers, body: JSON.stringify(body) };
}

function del(headers: Record<string, string> = OPS) {
  return { method: "DELETE", headers };
}

async function makeOpsApp() {
  const made = makeApp({ now: () => NOW });
  made.env.OPS_KEY = "ops-secret";
  const { body } = await signup(made.app, made.env, "poe.creator@example.com");
  return { ...made, creatorId: body.account.id };
}

describe("ops Poe bots (follow-up)", () => {
  it("503s when OPS_KEY is unconfigured", async () => {
    const { app, env } = makeApp({ now: () => NOW });
    for (const req of [
      app.request("/ops/poe/bots", {}, env),
      app.request("/ops/poe/bots/b1", put("", { model: "gpt-oss-20b", account_id: "acct" }), env),
      app.request("/ops/poe/bots/b1", del(), env),
    ]) {
      const res = await req;
      expect(res.status).toBe(503);
      expect(await json(res)).toEqual({ error: "ops_unconfigured" });
    }
  });

  it("401s without the ops bearer key", async () => {
    const { app, env } = makeApp({ now: () => NOW });
    env.OPS_KEY = "ops-secret";
    const missing = await app.request("/ops/poe/bots", {}, env);
    expect(missing.status).toBe(401);
    const wrong = { Authorization: "Bearer nope", "Content-Type": "application/json" };
    for (const req of [
      app.request("/ops/poe/bots", { headers: wrong }, env),
      app.request("/ops/poe/bots/b1", put("", { model: "gpt-oss-20b", account_id: "acct" }, wrong), env),
      app.request("/ops/poe/bots/b1", del(wrong), env),
    ]) {
      const res = await req;
      expect(res.status).toBe(401);
      expect(await json(res)).toEqual({ error: "unauthorized" });
    }
  });

  it("400s a malformed handle or body and 404s an unknown model or account", async () => {
    const { app, env, store, creatorId } = await makeOpsApp();
    const valid = { model: "gpt-oss-20b", account_id: creatorId };

    for (const handle of ["has space", "slash%2Fy", "a".repeat(65), "dots.are.out"]) {
      const res = await app.request(`/ops/poe/bots/${encodeURIComponent(handle)}`, put("", valid), env);
      expect(res.status, handle).toBe(400);
      expect(await json(res)).toEqual({ error: "invalid_bot", field: "bot" });
    }

    const cases: Array<[unknown, string]> = [
      [{}, "model"],
      [{ model: "" }, "model"],
      [{ model: 7, account_id: creatorId }, "model"],
      [{ model: "gpt-oss-20b" }, "account_id"],
      [{ model: "gpt-oss-20b", account_id: "   " }, "account_id"],
      [{ ...valid, enabled: "yes" }, "enabled"],
      [{ ...valid, enabled: 2 }, "enabled"],
      [[1, 2], "model"],
    ];
    for (const [body, field] of cases) {
      const res = await app.request("/ops/poe/bots/b1", put("", body), env);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await json(res)).toEqual({ error: "invalid_bot", field });
    }

    const noModel = await app.request("/ops/poe/bots/b1", put("", { ...valid, model: "no-such-model" }), env);
    expect(noModel.status).toBe(404);
    expect(await json(noModel)).toEqual({ error: "model_not_found" });
    const noAccount = await app.request("/ops/poe/bots/b1", put("", { ...valid, account_id: "acct_missing" }), env);
    expect(noAccount.status).toBe(404);
    expect(await json(noAccount)).toEqual({ error: "account_not_found" });

    expect(await store.listPoeBots()).toEqual([]);
    expect(await store.listAuditLog({ action: "poe_bot.update" })).toEqual([]);
  });

  it("creates a bot live by default, with the catalog-derived cost label and an audit event", async () => {
    const { app, env, store, creatorId } = await makeOpsApp();
    const res = await app.request("/ops/poe/bots/neuronpool-gpt-oss-20b", put("", { model: "gpt-oss-20b", account_id: creatorId }), env);
    expect(res.status).toBe(200);
    const { bot } = await json<BotResponse>(res);
    expect(bot).toEqual({
      bot: "neuronpool-gpt-oss-20b",
      model: "gpt-oss-20b",
      account_id: creatorId,
      enabled: 1,
      created_at: NOW,
      updated_at: NOW,
      cost_label: GPT_OSS_LABEL,
    });
    expect(bot.cost_label).toMatch(/^\d+\+ points\/message$/);
    expect(await store.getPoeBot("neuronpool-gpt-oss-20b")).toMatchObject({ model: "gpt-oss-20b", enabled: 1 });

    const events = await store.listAuditLog({ action: "poe_bot.update" });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ actor_type: "ops", actor_id: "ops", target_type: "poe_bot", target_id: "neuronpool-gpt-oss-20b" });
    expect(JSON.parse(events[0]!.meta_json)).toEqual({ model: "gpt-oss-20b", account_id: creatorId, enabled: 1, created: true });

    env.POE_ACCESS_KEY = POE_ACCESS_KEY;
    const settings = await app.request(
      "/poe/bots/neuronpool-gpt-oss-20b",
      { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${POE_ACCESS_KEY}` }, body: JSON.stringify({ type: "settings" }) },
      env,
    );
    expect(settings.status).toBe(200);
    expect(await json<{ cost_label: string }>(settings)).toMatchObject({ cost_label: GPT_OSS_LABEL });
  });

  it("replaces an existing bot in place: keeps created_at, bumps updated_at, honours enabled", async () => {
    const { app, env, store, creatorId } = await makeOpsApp();
    await store.upsertPoeBot({
      bot: "b1",
      model: "gpt-oss-20b",
      account_id: creatorId,
      enabled: 1,
      created_at: NOW - 1_000,
      updated_at: NOW - 1_000,
    });
    const { body: other } = await signup(app, env, "poe.other@example.com");

    const res = await app.request(
      "/ops/poe/bots/b1",
      put("", { model: "llama-3.1-8b-instruct", account_id: other.account.id, enabled: false }),
      env,
    );
    expect(res.status).toBe(200);
    const { bot } = await json<BotResponse>(res);
    expect(bot).toEqual({
      bot: "b1",
      model: "llama-3.1-8b-instruct",
      account_id: other.account.id,
      enabled: 0,
      created_at: NOW - 1_000,
      updated_at: NOW,
      cost_label: poeCostLabel(catalogById.get("llama-3.1-8b-instruct")!),
    });
    expect(await store.listPoeBots()).toHaveLength(1);
    const events = await store.listAuditLog({ action: "poe_bot.update" });
    expect(events).toHaveLength(1);
    expect(JSON.parse(events[0]!.meta_json)).toMatchObject({ enabled: 0, created: false });
  });

  it("disables a bot: the row stays, the public Poe route 404s it, and a repeat is a no-op", async () => {
    const { app, env, store, creatorId } = await makeOpsApp();
    await app.request("/ops/poe/bots/b1", put("", { model: "gpt-oss-20b", account_id: creatorId }), env);

    const res = await app.request("/ops/poe/bots/b1", del(), env);
    expect(res.status).toBe(200);
    const { bot } = await json<BotResponse>(res);
    expect(bot).toEqual({
      bot: "b1",
      model: "gpt-oss-20b",
      account_id: creatorId,
      enabled: 0,
      created_at: NOW,
      updated_at: NOW,
      cost_label: GPT_OSS_LABEL,
    });
    expect(await store.getPoeBot("b1")).toMatchObject({ enabled: 0, account_id: creatorId });

    env.POE_ACCESS_KEY = POE_ACCESS_KEY;
    const probe = await app.request(
      "/poe/bots/b1",
      { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${POE_ACCESS_KEY}` }, body: JSON.stringify({ type: "settings" }) },
      env,
    );
    expect(probe.status).toBe(404);
    expect(await json(probe)).toEqual({ error: "bot_not_found" });

    const again = await app.request("/ops/poe/bots/b1", del(), env);
    expect(again.status).toBe(200);
    expect((await json<BotResponse>(again)).bot).toMatchObject({ enabled: 0 });
    expect(await store.listAuditLog({ action: "poe_bot.disable" })).toHaveLength(1);
    expect((await store.listAuditLog({ action: "poe_bot.disable" }))[0]).toMatchObject({
      actor_type: "ops",
      target_type: "poe_bot",
      target_id: "b1",
    });

    const back = await app.request("/ops/poe/bots/b1", put("", { model: "gpt-oss-20b", account_id: creatorId }), env);
    expect((await json<BotResponse>(back)).bot).toMatchObject({ enabled: 1, created_at: NOW });
  });

  it("404s disabling an unknown bot", async () => {
    const { app, env } = await makeOpsApp();
    const res = await app.request("/ops/poe/bots/nope", del(), env);
    expect(res.status).toBe(404);
    expect(await json(res)).toEqual({ error: "bot_not_found" });
  });

  it("lists every bot (disabled too) by handle with its cost label; null when the model left the catalog", async () => {
    const { app, env, store, creatorId } = await makeOpsApp();
    await app.request("/ops/poe/bots/zeta", put("", { model: "gpt-oss-20b", account_id: creatorId }), env);
    await app.request("/ops/poe/bots/alpha", put("", { model: "llama-3.1-8b-instruct", account_id: creatorId, enabled: false }), env);
    await store.upsertPoeBot({
      bot: "orphan",
      model: "retired-model",
      account_id: creatorId,
      enabled: 1,
      created_at: NOW,
      updated_at: NOW,
    });

    const res = await app.request("/ops/poe/bots", { headers: OPS }, env);
    expect(res.status).toBe(200);
    const { bots } = await json<ListResponse>(res);
    expect(bots.map((b) => [b.bot, b.model, b.enabled, b.cost_label])).toEqual([
      ["alpha", "llama-3.1-8b-instruct", 0, poeCostLabel(catalogById.get("llama-3.1-8b-instruct")!)],
      ["orphan", "retired-model", 1, null],
      ["zeta", "gpt-oss-20b", 1, GPT_OSS_LABEL],
    ]);
    expect(bots.every((b) => b.account_id === creatorId)).toBe(true);
    expect(JSON.stringify(bots)).not.toMatch(/prompt|response|messages|content/i);
  });
});
