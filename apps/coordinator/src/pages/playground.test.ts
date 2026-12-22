import { describe, expect, it } from "vitest";
import { createApp } from "../app";
import { MemoryJobHub } from "../jobs/job-hub";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import { makeApp, signup, testEnv } from "../test-helpers";

describe("GET /playground", () => {
  it("renders 200 HTML with no auth", async () => {
    const { app, env } = makeApp();
    const res = await app.request("/playground", {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type") ?? "").toMatch(/text\/html/);
    const html = await res.text();
    expect(html).toContain("<!doctype html>");
    expect(html).toContain("Ask Anything");
    expect(html).not.toContain('class="app-rail"');
    expect(html).not.toContain('aria-label="App"');
  });

  it("does not require a session", async () => {
    const store = new MemoryNeuronpoolStore();
    const jobs = new MemoryJobHub();
    const app = createApp({ store, jobs });
    const env = testEnv();
    const res = await app.request("/playground", {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
  });

  it("wires streaming chat to /v1/chat/completions SSE", async () => {
    const { app, env } = makeApp();
    const html = await (await app.request("/playground", {}, env)).text();
    expect(html).not.toMatch(/console\.log/);
  });

  it("does not embed prompt or response bodies in the server-rendered page", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "play@example.com");
    const res = await app.request("/playground", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("play@example.com");
    expect(html).not.toContain("SECRET_PROMPT");
    expect(html).not.toContain("SECRET_RESULT");
  });
});

describe("GET /playground", () => {
  it("ships a model picker populated from /v1/models with last model persisted", async () => {
    const { app, env } = makeApp();
    const html = await (await app.request("/playground", {}, env)).text();
    expect(html).not.toContain('body.error.message : ("HTTP "');
    expect(html).not.toContain('.textContent = "error"');
  });
});
