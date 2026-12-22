import { describe, expect, it } from "vitest";
import { creditAccount } from "../billing/metering";
import { chatToResponses, responsesToChat } from "./responses";
import { json, makeApp, signup } from "../test-helpers";

async function linuxHost(
  app: ReturnType<typeof makeApp>["app"],
  env: ReturnType<typeof makeApp>["env"],
  cookie: string,
  models: string[] = ["neuronpool-tiny-chat"],
  poolId?: string,
) {
  const tokenRes = await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
  const token = (await json<{ token: string }>(tokenRes)).token;
  const reg = await app.request(
    "/v1/host/register",
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ sell_idle: true, os: "linux",
        hostname: `box-${Math.random().toString(16).slice(2, 8)}`,
        runner: "llamacpp",
        models,
        ...(poolId ? { pool_id: poolId } : {}),
      }),
    },
    env,
  );
  const host = (await json<{ host: { id: string } }>(reg)).host;
  return { token, host };
}

async function apiKey(
  app: ReturnType<typeof makeApp>["app"],
  env: ReturnType<typeof makeApp>["env"],
  cookie: string,
  poolId?: string,
  orgId?: string,
) {
  const keyRes = await app.request(
    "/v1/api-keys",
    {
      method: "POST",
      headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        ...(poolId ? { pool_id: poolId } : {}),
        ...(orgId ? { org_id: orgId } : {}),
      }),
    },
    env,
  );
  return (await json<{ key: string }>(keyRes)).key;
}

async function leaseJob(
  app: ReturnType<typeof makeApp>["app"],
  env: ReturnType<typeof makeApp>["env"],
  auth: Record<string, string>,
  hostId: string,
) {
  for (let i = 0; i < 40; i++) {
    const leased = await json<{ job: { id: string } | null }>(
      await app.request("/v1/host/lease", { method: "POST", headers: auth, body: JSON.stringify({ host_id: hostId }) }, env),
    );
    if (leased.job?.id) return leased.job.id;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("job was never leased");
}

describe("responsesToChat", () => {
  it("maps a string input onto a user message", () => {
    expect(responsesToChat({ model: "neuronpool-tiny-chat", input: "ping", max_output_tokens: 16 })).toEqual({
      model: "neuronpool-tiny-chat",
      messages: [{ role: "user", content: "ping" }],
      stream: false,
      max_tokens: 16,
      temperature: undefined,
      tools: undefined,
      tool_choice: undefined,
    });
  });

  it("prepends instructions and flattens input_text blocks", () => {
    const chat = responsesToChat({
      model: "m",
      instructions: "be brief",
      input: [{ role: "user", content: [{ type: "input_text", text: "hi" }] }],
      stream: true,
    });
    expect(chat?.messages).toEqual([
      { role: "system", content: "be brief" },
      { role: "user", content: "hi" },
    ]);
    expect(chat?.stream).toBe(true);
  });

  it("maps a developer role onto system so Cursor/Cline instructions survive", () => {
    const chat = responsesToChat({
      model: "m",
      input: [
        { type: "message", role: "developer", content: [{ type: "input_text", text: "be terse" }] },
        { role: "user", content: "ping" },
      ],
    });
    expect(chat?.messages).toEqual([
      { role: "system", content: "be terse" },
      { role: "user", content: "ping" },
    ]);
  });

  it("rejects an empty body", () => {
    expect(responsesToChat({})).toBeNull();
    expect(responsesToChat({ input: "" })).toBeNull();
    expect(responsesToChat({ input: [] })).toBeNull();
  });

  it("wraps Responses function tools and drops image_generation", () => {
    const chat = responsesToChat({
      model: "m",
      input: "read README",
      tools: [
        {
          type: "function",
          name: "read_file",
          description: "Read a file",
          parameters: { type: "object", properties: { path: { type: "string" } } },
        },
        { type: "image_generation", output_format: "png" },
        { type: "web_search" },
      ],
      tool_choice: { type: "function", name: "read_file" },
    });
    expect(chat?.tools).toEqual([
      {
        type: "function",
        function: {
          name: "read_file",
          description: "Read a file",
          parameters: { type: "object", properties: { path: { type: "string" } } },
        },
      },
    ]);
    expect(chat?.tool_choice).toEqual({ type: "function", function: { name: "read_file" } });
  });

  it("maps function_call and function_call_output onto the chat tool loop", () => {
    const chat = responsesToChat({
      model: "m",
      input: [
        { role: "user", content: "weather in Paris?" },
        { type: "function_call", call_id: "call_1", name: "get_weather", arguments: '{"city":"Paris"}' },
        { type: "function_call", call_id: "call_2", name: "get_time", arguments: "{}" },
        { type: "function_call_output", call_id: "call_1", output: "22C" },
      ],
    });
    expect(chat?.messages).toEqual([
      { role: "user", content: "weather in Paris?" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          { id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Paris"}' } },
          { id: "call_2", type: "function", function: { name: "get_time", arguments: "{}" } },
        ],
      },
      { role: "tool", content: "22C", tool_call_id: "call_1" },
    ]);
  });

  it("passes through already-wrapped chat tools", () => {
    const tools = [{ type: "function", function: { name: "get_weather", parameters: { type: "object" } } }];
    const chat = responsesToChat({ model: "m", input: "weather?", tools, tool_choice: "auto" });
    expect(chat?.tools).toEqual(tools);
    expect(chat?.tool_choice).toBe("auto");
  });
});

describe("chatToResponses", () => {
  it("wraps a chat.completion as object=response", () => {
    const out = chatToResponses(
      {
        id: "job_1",
        created: 1_700_000_000,
        model: "neuronpool-tiny-chat",
        choices: [{ message: { content: "pong" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
      },
      "job_1",
      "neuronpool-tiny-chat",
    );
    expect(out).toMatchObject({
      id: "resp_job_1",
      object: "response",
      status: "completed",
      model: "neuronpool-tiny-chat",
      output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: "pong" }] }],
      usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 },
    });
  });

  it("emits function_call output items from chat tool_calls", () => {
    const out = chatToResponses(
      {
        id: "job_tools",
        created: 1_700_000_000,
        model: "neuronpool-tiny-chat",
        choices: [
          {
            message: {
              content: null,
              tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Paris"}' } }],
            },
            finish_reason: "tool_calls",
          },
        ],
        usage: { prompt_tokens: 8, completion_tokens: 5, total_tokens: 13 },
      },
      "job_tools",
      "neuronpool-tiny-chat",
    );
    expect(out.status).toBe("completed");
    expect(out.output).toEqual([
      {
        type: "function_call",
        id: "fc_call_1",
        call_id: "call_1",
        name: "get_weather",
        arguments: '{"city":"Paris"}',
        status: "completed",
      },
    ]);
  });
});

describe("POST /v1/responses", () => {
  it("translates input → chat job → response object", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "resp@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed", Date.now());
    const { token, host } = await linuxHost(app, env, cookie);
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const key = await apiKey(app, env, cookie);

    const pending = app.request(
      "/v1/responses",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", input: "hello", max_output_tokens: 32 }),
      },
      env,
    );

    const jobId = await leaseJob(app, env, auth, host.id);
    const queued = await store.getJob(jobId);
    const forwarded = JSON.parse(queued!.request_json) as { messages: Array<{ role: string; content: string }> };
    expect(forwarded.messages).toEqual([{ role: "user", content: "hello" }]);

    await app.request(
      `/v1/host/jobs/${jobId}/complete`,
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          result: {
            id: jobId,
            object: "chat.completion",
            created: 1_700_000_000,
            model: "neuronpool-tiny-chat",
            choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
          },
          usage: { prompt_tokens: 3, completion_tokens: 1 },
        }),
      },
      env,
    );

    const res = await pending;
    expect(res.status).toBe(200);
    const completion = await json<{
      object: string;
      status: string;
      output: Array<{ content: Array<{ type: string; text: string }> }>;
      usage: { input_tokens: number; output_tokens: number };
    }>(res);
    expect(completion.object).toBe("response");
    expect(completion.status).toBe("completed");
    expect(completion.output[0]?.content).toEqual([{ type: "output_text", text: "pong", annotations: [] }]);
    expect(completion.usage).toMatchObject({ input_tokens: 3, output_tokens: 1 });
  });

  it("completes a free pool job and sets X-NeuronPool-Pool", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "resp-pool@example.com");
    const pool = (
      await json<{ pool: { id: string } }>(
        await app.request(
          "/v1/pools",
          { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: JSON.stringify({ name: "R" }) },
          env,
        ),
      )
    ).pool;
    const { token, host } = await linuxHost(app, env, cookie, ["neuronpool-tiny-chat"], pool.id);
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const key = await apiKey(app, env, cookie, pool.id);
    expect(await store.getBalance(body.account.id)).toBe(0);

    const pending = app.request(
      "/v1/responses",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "X-NeuronPool-Route": "pool" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", input: "ping" }),
      },
      env,
    );
    const jobId = await leaseJob(app, env, auth, host.id);
    await app.request(
      `/v1/host/jobs/${jobId}/complete`,
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          result: { id: jobId, choices: [{ message: { role: "assistant", content: "pong" }, finish_reason: "stop" }] },
          usage: { prompt_tokens: 2, completion_tokens: 1 },
        }),
      },
      env,
    );
    const res = await pending;
    expect(res.status).toBe(200);
    expect(res.headers.get("X-NeuronPool-Pool")).toBe(pool.id);
    expect(await store.getBalance(body.account.id)).toBe(0);
  });

  it("streams response.output_text.delta events and the pool header", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "resp-stream@example.com");
    const pool = (
      await json<{ pool: { id: string } }>(
        await app.request(
          "/v1/pools",
          { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: JSON.stringify({ name: "S" }) },
          env,
        ),
      )
    ).pool;
    const { token, host } = await linuxHost(app, env, cookie, ["neuronpool-tiny-chat"], pool.id);
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const key = await apiKey(app, env, cookie, pool.id);

    const pending = app.request(
      "/v1/responses",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "X-NeuronPool-Route": "pool" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", input: "hi", stream: true }),
      },
      env,
    );
    const jobId = await leaseJob(app, env, auth, host.id);
    await app.request(`/v1/host/jobs/${jobId}/push`, { method: "POST", headers: auth, body: JSON.stringify({ content: "ok" }) }, env);
    await app.request(
      `/v1/host/jobs/${jobId}/complete`,
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          result: { id: jobId, choices: [{ message: { role: "assistant", content: "ok" } }] },
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
      },
      env,
    );
    const res = await pending;
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(res.headers.get("X-NeuronPool-Pool")).toBe(pool.id);
    const text = await res.text();
    expect(text).toContain("event: response.output_text.delta");
    expect(text).toContain("event: response.completed");
    expect(text).toContain("ok");
  });

  it("returns function_call output when the host completes with tool_calls", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "resp-tools@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-resp-tools", Date.now());
    const { token, host } = await linuxHost(app, env, cookie);
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const key = await apiKey(app, env, cookie);

    const pending = app.request(
      "/v1/responses",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "neuronpool-tiny-chat",
          input: "weather in Paris?",
          tools: [{ type: "function", name: "get_weather", parameters: { type: "object" } }],
        }),
      },
      env,
    );
    const jobId = await leaseJob(app, env, auth, host.id);
    const queued = await store.getJob(jobId);
    const forwarded = JSON.parse(queued!.request_json) as { tools?: unknown[]; messages: unknown[] };
    expect(forwarded.tools).toEqual([{ type: "function", function: { name: "get_weather", parameters: { type: "object" } } }]);

    const toolCall = { id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Paris"}' } };
    await app.request(
      `/v1/host/jobs/${jobId}/complete`,
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          result: {
            id: jobId,
            choices: [{ message: { role: "assistant", content: null, tool_calls: [toolCall] }, finish_reason: "tool_calls" }],
          },
          usage: { prompt_tokens: 8, completion_tokens: 5 },
        }),
      },
      env,
    );
    const res = await pending;
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({
      object: "response",
      status: "completed",
      output: [
        {
          type: "function_call",
          call_id: "call_1",
          name: "get_weather",
          arguments: '{"city":"Paris"}',
        },
      ],
    });
  });

  it("streams function_call events when the host completes with tool_calls", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "resp-tools-stream@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-resp-tools-stream", Date.now());
    const { token, host } = await linuxHost(app, env, cookie);
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const key = await apiKey(app, env, cookie);

    const pending = app.request(
      "/v1/responses",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "neuronpool-tiny-chat",
          input: "weather?",
          stream: true,
          tools: [{ type: "function", name: "get_weather", parameters: { type: "object" } }],
        }),
      },
      env,
    );
    const jobId = await leaseJob(app, env, auth, host.id);
    await app.request(
      `/v1/host/jobs/${jobId}/complete`,
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          result: {
            id: jobId,
            choices: [
              {
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: '{"city":"Paris"}' } }],
                },
                finish_reason: "tool_calls",
              },
            ],
          },
          usage: { prompt_tokens: 4, completion_tokens: 6 },
        }),
      },
      env,
    );
    const res = await pending;
    const text = await res.text();
    expect(text).toContain("event: response.function_call_arguments.delta");
    expect(text).toContain("event: response.completed");
    expect(text).toContain("get_weather");
    expect(text).toContain("Paris");
    expect(text).not.toContain("event: response.failed");
  });

  it("does not bill public when a strict org's empty pool opted into public spend", async () => {
    const { app, env, store } = makeApp();
    const now = Date.now();
    const { cookie, body } = await signup(app, env, "resp-strict@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-resp-strict", now);

    const org = await store.createOrg({
      id: "org_strict_resp",
      slug: "strict-resp",
      name: "Strict Resp",
      plan: "enterprise",
      region: "auto",
      allowed_countries_json: null,
      strict_pool: 1,
      created_at: now,
    });
    await store.addOrgMember({ org_id: org.id, account_id: body.account.id, role: "owner", created_at: now });

    const pool = (
      await json<{ pool: { id: string } }>(
        await app.request(
          "/v1/pools",
          {
            method: "POST",
            headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" },
            body: JSON.stringify({ name: "Empty", allow_public_spend: true, org_id: org.id }),
          },
          env,
        ),
      )
    ).pool;

    const { host } = await linuxHost(app, env, cookie);
    await store.updateHostReputation(host.id, { reputation: 80, probation: 0, quarantined: 0 }, now);

    const key = await apiKey(app, env, cookie, pool.id, org.id);
    const prefer = await app.request(
      "/v1/responses",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
          "X-NeuronPool-Route": "prefer-pool",
        },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", input: "hi" }),
      },
      env,
    );
    expect(prefer.status).toBe(400);
    expect(await json(prefer)).toMatchObject({ error: { code: "strict_pool_required" } });

    const implicit = await app.request(
      "/v1/responses",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", input: "hi" }),
      },
      env,
    );
    expect(implicit.status).toBe(503);
    expect(await json(implicit)).toMatchObject({ error: { code: "no_pool_hosts" } });

    const poolOnlyKey = await apiKey(app, env, cookie, pool.id);
    const forcedPublic = await app.request(
      "/v1/responses",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${poolOnlyKey}`,
          "Content-Type": "application/json",
          "X-NeuronPool-Route": "public",
        },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", input: "hi" }),
      },
      env,
    );
    expect(forcedPublic.status).toBe(400);
    expect(await json(forcedPublic)).toMatchObject({ error: { code: "strict_pool_required" } });

    const fallback = await app.request(
      "/v1/responses",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${poolOnlyKey}`,
          "Content-Type": "application/json",
          "X-NeuronPool-Route": "prefer-pool",
        },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", input: "hi" }),
      },
      env,
    );
    expect(fallback.status).toBe(400);
    expect(await json(fallback)).toMatchObject({ error: { code: "strict_pool_required" } });

    expect(await store.getBalance(body.account.id)).toBe(10_000_000);
    expect(await store.listJobsForAccount(body.account.id, 0, 10)).toEqual([]);
  });

  it("returns 503 no_pool_hosts on an empty strict pool", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "resp-empty@example.com");
    const pool = (
      await json<{ pool: { id: string } }>(
        await app.request(
          "/v1/pools",
          { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: JSON.stringify({ name: "E" }) },
          env,
        ),
      )
    ).pool;
    const key = await apiKey(app, env, cookie, pool.id);
    const res = await app.request(
      "/v1/responses",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "X-NeuronPool-Route": "pool" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", input: "hi" }),
      },
      env,
    );
    expect(res.status).toBe(503);
    expect(await json(res)).toMatchObject({ error: { code: "no_pool_hosts" } });
  });

  it("rejects a missing input and an invalid key", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "resp-err@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-err", Date.now());
    const key = await apiKey(app, env, cookie);
    const empty = await app.request(
      "/v1/responses",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat" }),
      },
      env,
    );
    expect(empty.status).toBe(400);
    expect(await json(empty)).toMatchObject({ error: { code: "input_required" } });

    const unauth = await app.request(
      "/v1/responses",
      {
        method: "POST",
        headers: { Authorization: "Bearer sk-neuronpool-not-real", "Content-Type": "application/json" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", input: "hi" }),
      },
      env,
    );
    expect(unauth.status).toBe(401);
  });

  it("returns 400 for a malformed JSON body", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "resp-json@example.com");
    const key = await apiKey(app, env, cookie);
    const res = await app.request(
      "/v1/responses",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: "{not-json",
      },
      env,
    );
    expect(res.status).toBe(400);
    expect(await json(res)).toMatchObject({ error: { code: "invalid_json", type: "invalid_request_error" } });
  });

  it("emits response.failed instead of response.completed when the host fails the job", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "resp-fail@example.com");
    const pool = (
      await json<{ pool: { id: string } }>(
        await app.request(
          "/v1/pools",
          { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: JSON.stringify({ name: "F" }) },
          env,
        ),
      )
    ).pool;
    const { token, host } = await linuxHost(app, env, cookie, ["neuronpool-tiny-chat"], pool.id);
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const key = await apiKey(app, env, cookie, pool.id);

    const pending = app.request(
      "/v1/responses",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "X-NeuronPool-Route": "pool" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", input: "hi", stream: true }),
      },
      env,
    );
    const jobId = await leaseJob(app, env, auth, host.id);
    await app.request(`/v1/host/jobs/${jobId}/push`, { method: "POST", headers: auth, body: JSON.stringify({ content: "ok" }) }, env);
    await app.request(
      `/v1/host/jobs/${jobId}/fail`,
      { method: "POST", headers: auth, body: JSON.stringify({ error: "host_crashed" }) },
      env,
    );
    const res = await pending;
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const text = await res.text();
    expect(text).toContain("event: response.failed");
    expect(text).toContain("host_failed");
    expect(text).not.toContain("event: response.completed");
  });
});
