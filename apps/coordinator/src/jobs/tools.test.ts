import { describe, expect, it } from "vitest";
import { creditAccount } from "../billing/metering";
import { json, makeApp, signup } from "../test-helpers";

type Env = ReturnType<typeof makeApp>["env"];
type AppT = ReturnType<typeof makeApp>["app"];

async function linuxHost(app: AppT, env: Env, cookie: string, models: string[] = ["neuronpool-tiny-chat"]) {
  const tokenRes = await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
  const token = (await json<{ token: string }>(tokenRes)).token;
  const reg = await app.request(
    "/v1/host/register",
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ sell_idle: true, os: "linux", hostname: "box", runner: "llamacpp", models }),
    },
    env,
  );
  const host = (await json<{ host: { id: string } }>(reg)).host;
  return { token, host, auth: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } };
}

async function apiKey(app: AppT, env: Env, cookie: string) {
  const keyRes = await app.request(
    "/v1/api-keys",
    { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: "{}" },
    env,
  );
  return (await json<{ key: string }>(keyRes)).key;
}

async function leaseOnce(app: AppT, env: Env, auth: Record<string, string>, hostId: string) {
  for (let i = 0; i < 40; i++) {
    const res = await app.request("/v1/host/lease", { method: "POST", headers: auth, body: JSON.stringify({ host_id: hostId }) }, env);
    const leased = await json<{ job: { id: string; request: Record<string, unknown> } | null }>(res);
    if (leased.job?.id) return leased.job;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("no job leased");
}

const WEATHER_TOOL = {
  type: "function",
  function: {
    name: "get_weather",
    description: "Get the current weather for a city",
    parameters: {
      type: "object",
      properties: { city: { type: "string" } },
      required: ["city"],
    },
  },
};

describe("tool calling passthrough", () => {
  it("forwards tools, tool_choice, and response_format to the leased host verbatim", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "tools-fwd@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-tools", Date.now());
    const { host, auth } = await linuxHost(app, env, cookie);
    const key = await apiKey(app, env, cookie);

    const requestBody = {
      model: "neuronpool-tiny-chat",
      messages: [{ role: "user", content: "weather in Paris?" }],
      tools: [WEATHER_TOOL],
      tool_choice: "auto",
      response_format: { type: "json_object" },
    };
    const pending = app.request(
      "/v1/chat/completions",
      { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify(requestBody) },
      env,
    );

    const job = await leaseOnce(app, env, auth, host.id);
    expect(job.request.tools).toEqual([WEATHER_TOOL]);
    expect(job.request.tool_choice).toBe("auto");
    expect(job.request.response_format).toEqual({ type: "json_object" });

    await app.request(
      `/v1/host/jobs/${job.id}/complete`,
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          result: { id: job.id, choices: [{ message: { role: "assistant", content: "ok" } }] },
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
      },
      env,
    );
    expect((await pending).status).toBe(200);
  });

  it("preserves tool_calls and finish_reason=tool_calls in the completion", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "tools-call@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-call", Date.now());
    const { host, auth } = await linuxHost(app, env, cookie);
    const key = await apiKey(app, env, cookie);

    const pending = app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "neuronpool-tiny-chat",
          messages: [{ role: "user", content: "weather in Paris?" }],
          tools: [WEATHER_TOOL],
        }),
      },
      env,
    );

    const job = await leaseOnce(app, env, auth, host.id);
    const toolCall = {
      id: "call_abc123",
      type: "function",
      function: { name: "get_weather", arguments: '{"city":"Paris"}' },
    };
    await app.request(
      `/v1/host/jobs/${job.id}/complete`,
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          result: {
            id: job.id,
            object: "chat.completion",
            model: "neuronpool-tiny-chat",
            choices: [{ index: 0, message: { role: "assistant", content: null, tool_calls: [toolCall] }, finish_reason: "tool_calls" }],
            usage: { prompt_tokens: 8, completion_tokens: 5, total_tokens: 13 },
          },
          usage: { prompt_tokens: 8, completion_tokens: 5 },
        }),
      },
      env,
    );

    const completion = await pending;
    expect(completion.status).toBe(200);
    const payload = await json<{
      choices: Array<{ message: { tool_calls?: unknown[] }; finish_reason: string }>;
    }>(completion);
    expect(payload.choices[0]?.finish_reason).toBe("tool_calls");
    expect(payload.choices[0]?.message.tool_calls).toEqual([toolCall]);
  });
});

describe("JSON mode", () => {
  it("forwards response_format json_object to the host", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "json-mode@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-json", Date.now());
    const { host, auth } = await linuxHost(app, env, cookie);
    const key = await apiKey(app, env, cookie);

    const pending = app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "neuronpool-tiny-chat",
          messages: [{ role: "user", content: "give me json" }],
          response_format: { type: "json_object" },
        }),
      },
      env,
    );

    const job = await leaseOnce(app, env, auth, host.id);
    expect(job.request.response_format).toEqual({ type: "json_object" });

    await app.request(
      `/v1/host/jobs/${job.id}/complete`,
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          result: { id: job.id, choices: [{ message: { role: "assistant", content: '{"ok":true}' } }] },
          usage: { prompt_tokens: 3, completion_tokens: 4 },
        }),
      },
      env,
    );
    const completion = await pending;
    expect(completion.status).toBe(200);
    const payload = await json<{ choices: Array<{ message: { content: string } }> }>(completion);
    expect(payload.choices[0]?.message.content).toBe('{"ok":true}');
  });
});

describe("stream_options.include_usage", () => {
  it("emits a final usage-bearing chunk before [DONE] when include_usage is set", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "usage-on@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-usage", Date.now());
    const { host, auth } = await linuxHost(app, env, cookie);
    const key = await apiKey(app, env, cookie);

    const pending = app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "neuronpool-tiny-chat",
          stream: true,
          stream_options: { include_usage: true },
          messages: [{ role: "user", content: "hi" }],
        }),
      },
      env,
    );

    const job = await leaseOnce(app, env, auth, host.id);
    await app.request(`/v1/host/jobs/${job.id}/push`, { method: "POST", headers: auth, body: JSON.stringify({ content: "hel" }) }, env);
    await app.request(`/v1/host/jobs/${job.id}/push`, { method: "POST", headers: auth, body: JSON.stringify({ content: "lo" }) }, env);
    await app.request(
      `/v1/host/jobs/${job.id}/complete`,
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          result: {
            id: job.id,
            object: "chat.completion",
            model: "neuronpool-tiny-chat",
            choices: [{ index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 },
          },
          usage: { prompt_tokens: 2, completion_tokens: 2 },
        }),
      },
      env,
    );

    const res = await pending;
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const text = await res.text();
    expect(text).toContain("hel");

    const frames = text
      .split("\n\n")
      .map((f) => f.replace(/^data: /, "").trim())
      .filter((f) => f && f !== "[DONE]");
    const usageFrame = frames
      .map((f) => {
        try {
          return JSON.parse(f) as { choices?: unknown[]; usage?: unknown };
        } catch {
          return null;
        }
      })
      .find((f) => f && Array.isArray(f.choices) && f.choices.length === 0 && f.usage);
    expect(usageFrame).toBeTruthy();
    expect(usageFrame?.usage).toMatchObject({ prompt_tokens: 2, completion_tokens: 2, total_tokens: 4 });
    expect(text.indexOf('"usage"')).toBeLessThan(text.indexOf("[DONE]"));
  });

  it("does not emit a usage chunk for a plain stream (byte-identical non-usage path)", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "usage-off@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-usage-off", Date.now());
    const { host, auth } = await linuxHost(app, env, cookie);
    const key = await apiKey(app, env, cookie);

    const pending = app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", stream: true, messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );

    const job = await leaseOnce(app, env, auth, host.id);
    await app.request(`/v1/host/jobs/${job.id}/push`, { method: "POST", headers: auth, body: JSON.stringify({ content: "hello" }) }, env);
    await app.request(
      `/v1/host/jobs/${job.id}/complete`,
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          result: { id: job.id, choices: [{ message: { role: "assistant", content: "hello" } }], usage: { prompt_tokens: 1, completion_tokens: 1 } },
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
      },
      env,
    );

    const res = await pending;
    const text = await res.text();
    expect(text).toContain("hello");
    expect(text).toContain("[DONE]");
    expect(text).not.toContain('"usage"');
  });
});
