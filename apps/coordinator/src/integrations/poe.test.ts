import { describe, expect, it } from "vitest";
import { CATALOG_SEED } from "../catalog";
import { creditAccount } from "../billing/metering";
import {
  POE_MESSAGE_COMPLETION_TOKENS,
  POE_MESSAGE_PROMPT_TOKENS,
  POE_POINTS_PER_USD,
  poeCostLabel,
  poeEventFrame,
  poePointsPerMessage,
  poeQueryToChat,
  poeSettingsResponse,
  translatePoeStream,
} from "./poe";
import { json, makeApp, signup } from "../test-helpers";
import type { PoeSettingsResponse } from "../types";

const catalogById = new Map(CATALOG_SEED.map((m) => [m.id, m]));

function openAiSseResponse(deltas: string[], ok = true): Response {
  const frames = deltas.map(
    (content) =>
      `data: ${JSON.stringify({
        id: "job",
        object: "chat.completion.chunk",
        choices: [{ index: 0, delta: { content }, finish_reason: null }],
      })}\n\n`,
  );
  frames.push("data: [DONE]\n\n");
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const enc = new TextEncoder();
      for (const f of frames) controller.enqueue(enc.encode(f));
      controller.close();
    },
  });
  return new Response(body, { status: ok ? 200 : 502, headers: { "Content-Type": "text/event-stream" } });
}

async function readSse(res: Response): Promise<string> {
  return res.text();
}

describe("poeQueryToChat (Poe protocol → internal chat request)", () => {
  it("maps Poe roles (system/user/bot) to chat roles and always streams", () => {
    const chat = poeQueryToChat("gpt-oss-20b", {
      type: "query",
      query: [
        { role: "system", content: "be terse" },
        { role: "user", content: "hello" },
        { role: "bot", content: "hi there" },
        { role: "user", content: "again" },
      ],
    });
    expect(chat).toEqual({
      model: "gpt-oss-20b",
      stream: true,
      messages: [
        { role: "system", content: "be terse" },
        { role: "user", content: "hello" },
        { role: "assistant", content: "hi there" },
        { role: "user", content: "again" },
      ],
    });
  });

  it("passes through a temperature when present and skips non-string content", () => {
    const chat = poeQueryToChat("gpt-oss-20b", {
      type: "query",
      temperature: 0.4,
      query: [
        { role: "user", content: "keep me" },
        // @ts-expect-error exercising a malformed protocol message
        { role: "user", content: null },
      ],
    });
    expect(chat.temperature).toBe(0.4);
    expect(chat.messages).toEqual([{ role: "user", content: "keep me" }]);
  });
});

describe("poe monetization (price per message mapped to catalog pricing)", () => {
  it("derives points-per-message straight from the catalog price", () => {
    const model = catalogById.get("gpt-oss-20b")!;
    const microusd =
      POE_MESSAGE_PROMPT_TOKENS * model.input_microusd_per_token +
      POE_MESSAGE_COMPLETION_TOKENS * model.output_microusd_per_token;
    const expected = Math.max(1, Math.ceil((Math.max(100, Math.round(microusd / 1_000_000)) / 1_000_000) * POE_POINTS_PER_USD));
    expect(poePointsPerMessage(model)).toBe(expected);
    expect(poePointsPerMessage(model)).toBeGreaterThan(0);
  });

  it("renders a human cost label", () => {
    const model = catalogById.get("gpt-oss-20b")!;
    expect(poeCostLabel(model)).toBe(`${poePointsPerMessage(model)}+ points/message`);
  });

  it("prices a costlier model at least as high as a cheaper one", () => {
    const cheap = catalogById.get("llama-3.2-1b-instruct")!;
    const dear = catalogById.get("qwen3-30b-a3b")!;
    expect(poePointsPerMessage(dear)).toBeGreaterThanOrEqual(poePointsPerMessage(cheap));
  });
});

describe("poeSettingsResponse", () => {
  it("declares allow_attachments:false and a catalog-derived cost label", () => {
    const model = catalogById.get("gpt-oss-20b")!;
    const settings = poeSettingsResponse(model);
    expect(settings.allow_attachments).toBe(false);
    expect(settings.cost_label).toBe(poeCostLabel(model));
    expect(settings.server_bot_dependencies).toEqual({});
  });
});

describe("poeEventFrame", () => {
  it("serializes a Poe SSE event frame", () => {
    expect(poeEventFrame("text", { text: "hi" })).toBe('event: text\ndata: {"text":"hi"}\n\n');
  });
});

describe("translatePoeStream (OpenAI SSE → Poe SSE)", () => {
  it("emits a leading meta event, text events per delta, and a terminal done", async () => {
    const res = translatePoeStream(openAiSseResponse(["Hel", "lo!"]));
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const text = await readSse(res);

    const metaAt = text.indexOf("event: meta");
    const firstText = text.indexOf("event: text");
    const doneAt = text.indexOf("event: done");
    expect(metaAt).toBeGreaterThanOrEqual(0);
    expect(firstText).toBeGreaterThan(metaAt);
    expect(doneAt).toBeGreaterThan(firstText);

    expect(text).toContain('event: text\ndata: {"text":"Hel"}');
    expect(text).toContain('event: text\ndata: {"text":"lo!"}');
    expect(text).toContain('data: {"content_type":"text/markdown"');
  });

  it("emits a Poe error event when the upstream failed", async () => {
    const res = translatePoeStream(openAiSseResponse([], false));
    const text = await readSse(res);
    expect(text).toContain("event: error");
    expect(text).toContain("event: done");
  });
});

async function linuxHost(app: ReturnType<typeof makeApp>["app"], env: ReturnType<typeof makeApp>["env"], cookie: string, model = "neuronpool-tiny-chat") {
  const tokenRes = await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
  const token = (await json<{ token: string }>(tokenRes)).token;
  const reg = await app.request(
    "/v1/host/register",
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ sell_idle: true, os: "linux", hostname: "box", runner: "llamacpp", models: [model] }),
    },
    env,
  );
  const host = (await json<{ host: { id: string } }>(reg)).host;
  return { token, host };
}

async function leaseJob(app: ReturnType<typeof makeApp>["app"], env: ReturnType<typeof makeApp>["env"], auth: Record<string, string>, hostId: string) {
  for (let i = 0; i < 40; i++) {
    const leased = await json<{ job: { id: string } | null }>(
      await app.request("/v1/host/lease", { method: "POST", headers: auth, body: JSON.stringify({ host_id: hostId }) }, env),
    );
    if (leased.job?.id) return leased.job.id;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("job was never leased");
}

const POE_ACCESS_KEY = "poe-secret-key";
const JSON_HEADERS = { "Content-Type": "application/json" };
const POE_HEADERS = { ...JSON_HEADERS, Authorization: `Bearer ${POE_ACCESS_KEY}` };

function makePoeApp() {
  const made = makeApp();
  return { ...made, env: { ...made.env, POE_ACCESS_KEY } };
}

describe("POST /poe/bots/:bot", () => {
  it("answers a settings probe with allow_attachments:false and a cost label", async () => {
    const { app, env, store } = makePoeApp();
    const { body } = await signup(app, env, "poe.settings@example.com");
    await store.upsertPoeBot({
      bot: "neuronpool-gpt-oss-20b",
      model: "gpt-oss-20b",
      account_id: body.account.id,
      enabled: 1,
      created_at: Date.now(),
      updated_at: Date.now(),
    });

    const res = await app.request(
      "/poe/bots/neuronpool-gpt-oss-20b",
      { method: "POST", headers: POE_HEADERS, body: JSON.stringify({ type: "settings", version: "1.0" }) },
      env,
    );
    expect(res.status).toBe(200);
    const settings = await json<PoeSettingsResponse>(res);
    expect(settings.allow_attachments).toBe(false);
    expect(settings.cost_label).toContain("points/message");
  });

  it("acknowledges report_feedback with an empty object", async () => {
    const { app, env, store } = makePoeApp();
    const { body } = await signup(app, env, "poe.feedback@example.com");
    await store.upsertPoeBot({
      bot: "b1",
      model: "gpt-oss-20b",
      account_id: body.account.id,
      enabled: 1,
      created_at: Date.now(),
      updated_at: Date.now(),
    });
    const res = await app.request(
      "/poe/bots/b1",
      {
        method: "POST",
        headers: POE_HEADERS,
        body: JSON.stringify({ type: "report_feedback", message_id: "m", user_id: "u", conversation_id: "c", feedback_type: "like" }),
      },
      env,
    );
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({});
  });

  it("streams a query completion as Poe text events (round-trip through the job pipeline)", async () => {
    const { app, env, store } = makePoeApp();
    const { cookie, body } = await signup(app, env, "poe.query@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-poe", Date.now());
    await store.upsertPoeBot({
      bot: "neuronpool-tiny",
      model: "neuronpool-tiny-chat",
      account_id: body.account.id,
      enabled: 1,
      created_at: Date.now(),
      updated_at: Date.now(),
    });
    const { token, host } = await linuxHost(app, env, (await signup(app, env, "computers@example.com")).cookie);
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };

    const pending = app.request(
      "/poe/bots/neuronpool-tiny",
      {
        method: "POST",
        headers: POE_HEADERS,
        body: JSON.stringify({ type: "query", query: [{ role: "user", content: "hi from poe" }] }),
      },
      env,
    );

    const jobId = await leaseJob(app, env, auth, host.id);
    await app.request(`/v1/host/jobs/${jobId}/push`, { method: "POST", headers: auth, body: JSON.stringify({ content: "he" }) }, env);
    await app.request(`/v1/host/jobs/${jobId}/push`, { method: "POST", headers: auth, body: JSON.stringify({ content: "llo" }) }, env);
    await app.request(
      `/v1/host/jobs/${jobId}/complete`,
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          result: { id: jobId, choices: [{ message: { role: "assistant", content: "hello" } }] },
          usage: { prompt_tokens: 3, completion_tokens: 2 },
        }),
      },
      env,
    );

    const res = await pending;
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const text = await res.text();
    expect(text).toContain("event: meta");
    expect(text).toContain('event: text\ndata: {"text":"he"}');
    expect(text).toContain('event: text\ndata: {"text":"llo"}');
    expect(text.trimEnd().endsWith("event: done\ndata: {}")).toBe(true);
  });

  it("returns a Poe error event stream when the bot account has no credits", async () => {
    const { app, env, store } = makePoeApp();
    const { body } = await signup(app, env, "poe.broke@example.com");
    await linuxHost(app, env, (await signup(app, env, "poe.seller@example.com")).cookie, "gpt-oss-20b");
    await store.upsertPoeBot({
      bot: "broke",
      model: "gpt-oss-20b",
      account_id: body.account.id,
      enabled: 1,
      created_at: Date.now(),
      updated_at: Date.now(),
    });
    const res = await app.request(
      "/poe/bots/broke",
      {
        method: "POST",
        headers: POE_HEADERS,
        body: JSON.stringify({ type: "query", query: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const text = await res.text();
    expect(text).toContain("event: error");
    expect(text).toContain("insufficient_credits");
    expect(text).toContain("event: done");
  });

  it("404s an unknown or disabled bot", async () => {
    const { app, env, store } = makePoeApp();
    const { body } = await signup(app, env, "poe.disabled@example.com");
    await store.upsertPoeBot({
      bot: "off",
      model: "gpt-oss-20b",
      account_id: body.account.id,
      enabled: 0,
      created_at: Date.now(),
      updated_at: Date.now(),
    });
    const unknown = await app.request(
      "/poe/bots/nope",
      { method: "POST", headers: POE_HEADERS, body: JSON.stringify({ type: "settings" }) },
      env,
    );
    expect(unknown.status).toBe(404);
    const disabled = await app.request(
      "/poe/bots/off",
      { method: "POST", headers: POE_HEADERS, body: JSON.stringify({ type: "settings" }) },
      env,
    );
    expect(disabled.status).toBe(404);
  });

  it("404s a bot whose model is not in the catalog", async () => {
    const { app, env, store } = makePoeApp();
    const { body } = await signup(app, env, "poe.badmodel@example.com");
    await store.upsertPoeBot({
      bot: "badmodel",
      model: "not-a-catalog-model",
      account_id: body.account.id,
      enabled: 1,
      created_at: Date.now(),
      updated_at: Date.now(),
    });
    const res = await app.request(
      "/poe/bots/badmodel",
      { method: "POST", headers: POE_HEADERS, body: JSON.stringify({ type: "settings" }) },
      env,
    );
    expect(res.status).toBe(404);
  });

  it("enforces the Poe access key when POE_ACCESS_KEY is configured", async () => {
    const { app, env, store } = makePoeApp();
    const { body } = await signup(app, env, "poe.auth@example.com");
    await store.upsertPoeBot({
      bot: "secured",
      model: "gpt-oss-20b",
      account_id: body.account.id,
      enabled: 1,
      created_at: Date.now(),
      updated_at: Date.now(),
    });

    const wrong = await app.request(
      "/poe/bots/secured",
      { method: "POST", headers: { ...JSON_HEADERS, Authorization: "Bearer wrong" }, body: JSON.stringify({ type: "settings" }) },
      env,
    );
    expect(wrong.status).toBe(401);
    expect(await json(wrong)).toEqual({ error: "unauthorized" });

    const missing = await app.request(
      "/poe/bots/secured",
      { method: "POST", headers: JSON_HEADERS, body: JSON.stringify({ type: "settings" }) },
      env,
    );
    expect(missing.status).toBe(401);

    const accepted = await app.request(
      "/poe/bots/secured",
      { method: "POST", headers: POE_HEADERS, body: JSON.stringify({ type: "settings" }) },
      env,
    );
    expect(accepted.status).toBe(200);
  });

  it("fails closed with 503 poe_unconfigured when POE_ACCESS_KEY is unset", async () => {
    const { app, env, store } = makeApp();
    const { body } = await signup(app, env, "poe.unconfigured@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-poe-open", Date.now());
    await store.upsertPoeBot({
      bot: "open",
      model: "gpt-oss-20b",
      account_id: body.account.id,
      enabled: 1,
      created_at: Date.now(),
      updated_at: Date.now(),
    });

    for (const headers of [JSON_HEADERS, POE_HEADERS]) {
      const res = await app.request(
        "/poe/bots/open",
        { method: "POST", headers, body: JSON.stringify({ type: "query", query: [{ role: "user", content: "hi" }] }) },
        env,
      );
      expect(res.status).toBe(503);
      expect(await json(res)).toEqual({ error: "poe_unconfigured" });
    }
    expect(store.jobs.size).toBe(0);

    const unknown = await app.request(
      "/poe/bots/nope",
      { method: "POST", headers: POE_HEADERS, body: JSON.stringify({ type: "settings" }) },
      env,
    );
    expect(unknown.status).toBe(503);
  });
});
