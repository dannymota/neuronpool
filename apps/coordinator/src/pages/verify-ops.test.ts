import { describe, expect, it } from "vitest";
import { json, makeApp, signup } from "../test-helpers";
import { verifyOpsPageHtml } from "./verify-ops";
import type { VerifyHostStats } from "../types";

const NOW = 1_700_000_000_000;

describe("GET /ops/verify", () => {
  it("503s when OPS_KEY is unconfigured", async () => {
    const { app, env } = makeApp({ now: () => NOW });
    const res = await app.request("/ops/verify", {}, env);
    expect(res.status).toBe(503);
    expect(await json(res)).toEqual({ error: "ops_unconfigured" });
  });

  it("401s without the ops bearer key", async () => {
    const { app, env } = makeApp({ now: () => NOW });
    env.OPS_KEY = "ops-secret";
    const missing = await app.request("/ops/verify", {}, env);
    expect(missing.status).toBe(401);
    const wrong = await app.request("/ops/verify", { headers: { Authorization: "Bearer nope" } }, env);
    expect(wrong.status).toBe(401);
    expect(await json(wrong)).toEqual({ error: "unauthorized" });
  });

  it("browser Accept text/html on a gated ops page is HTML, not JSON", async () => {
    const { app, env } = makeApp({ now: () => NOW });
    const unconfigured = await app.request("/ops/verify", { headers: { Accept: "text/html" } }, env);
    expect(unconfigured.status).toBe(503);
    expect(unconfigured.headers.get("content-type")).toContain("text/html");
    const unconfiguredPage = await unconfigured.text();
    expect(unconfiguredPage).not.toContain("ops_unconfigured");
    expect(unconfiguredPage.trimStart().startsWith("{")).toBe(false);

    env.OPS_KEY = "ops-secret";
    const unauthorized = await app.request("/ops/verify", { headers: { Accept: "text/html" } }, env);
    expect(unauthorized.status).toBe(401);
    const unauthorizedPage = await unauthorized.text();
    expect(unauthorizedPage).not.toContain(">unauthorized<");
  });

  it("renders per-host/model counts and never includes prompt/response text", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    env.OPS_KEY = "ops-secret";
    const { body } = await signup(app, env, "verify-ops@example.com");
    await store.upsertHost({
      id: "host_ops",
      account_id: body.account.id,
      os: "linux",
      hostname: "ops-box",
      runner: "llamacpp",
      models_json: '["neuronpool-tiny-chat"]',
      last_heartbeat_at: NOW,
      created_at: NOW,
      updated_at: NOW,
    });
    await store.createJob({
      id: "job_ops",
      buyer_account_id: body.account.id,
      host_id: "host_ops",
      status: "completed",
      model: "neuronpool-tiny-chat",
      stream: 0,
      request_json: JSON.stringify({ messages: [{ role: "user", content: "SECRET_PROMPT" }] }),
      result_json: JSON.stringify({ choices: [{ message: { content: "SECRET_RESULT" } }] }),
      error: null,
      prompt_tokens: 10,
      completion_tokens: 8,
      gross_microusd: 500,
      lease_expires_at: null,
      created_at: NOW,
      updated_at: NOW,
      completed_at: NOW,
      verify_status: "pass",
    });

    const htmlRes = await app.request("/ops/verify", { headers: { Authorization: "Bearer ops-secret" } }, env);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get("content-type") ?? "").toMatch(/text\/html/);
    const html = await htmlRes.text();
    expect(html).toContain("ops-box");
    expect(html).not.toContain("host_ops");
    expect(html).toContain("neuronpool-tiny-chat");
    expect(html).not.toContain("SECRET_PROMPT");
    expect(html).not.toContain("SECRET_RESULT");
    expect(html).not.toContain('class="app-rail"');

    const jsonRes = await app.request("/v1/ops/verify", { headers: { Authorization: "Bearer ops-secret" } }, env);
    expect(jsonRes.status).toBe(200);
    const payload = await json<{ stats: VerifyHostStats[] }>(jsonRes);
    expect(payload.stats).toEqual([
      { host_id: "host_ops", model: "neuronpool-tiny-chat", n: 1, pass: 1, mismatch: 0, unverifiable: 0 },
    ]);
    expect(JSON.stringify(payload)).not.toContain("SECRET_PROMPT");
  });
});

describe("verifyOpsPageHtml", () => {
  it("renders an empty state and a mismatch/unverifiable table", () => {
    const html = verifyOpsPageHtml([
      { host_id: "h1", hostname: "ops-box", model: "llama-3.2-1b-instruct", n: 4, pass: 2, mismatch: 1, unverifiable: 1 },
    ]);
    expect(html).toContain("ops-box");
    expect(html).toContain(">ops-box<");
    expect(html).toContain("llama-3.2-1b-instruct");
    expect(verifyOpsPageHtml([{ host_id: "h1", model: "llama-3.2-1b-instruct", n: 1, pass: 1, mismatch: 0, unverifiable: 0 }])).toContain(
      ">h1<",
    );
  });
});
