import { createServer, type Server } from "node:http";
import { describe, expect, it } from "vitest";
import {
  LlamaCppRunner,
  MlxRunner,
  MockRunner,
  assertSupportedHost,
  configuredModelIds,
  createRunner,
  residentModelIds,
  defaultRunnerFor,
  llamaServerBinName,
  llamaServerArgs,
  formatGpuLayers,
  resolveGpuLayers,
  isGpuLlamaBackend,
  pathLookupCommand,
  resolveRunnerId,
  resolveJobKind,
  selectRunner,
  sanitizeRequest,
  HOST_MAX_TOKENS,
  ImageRunner,
  SttRunner,
  IMAGE_MODEL_ID,
  STT_MODEL_ID,
  RUNNER_UNAVAILABLE,
  MODEL_NOT_FOUND,
} from "./runner";
import { executeJob } from "./serve";
import type { InferenceRunner } from "./runner";

async function startFakeOpenAi(reply = "llama-pong"): Promise<{
  url: string;
  close: () => Promise<void>;
  lastChat: Record<string, unknown> | null;
  lastCompletion: Record<string, unknown> | null;
  lastEmbed: Record<string, unknown> | null;
}> {
  const state: {
    lastChat: Record<string, unknown> | null;
    lastCompletion: Record<string, unknown> | null;
    lastEmbed: Record<string, unknown> | null;
  } = {
    lastChat: null,
    lastCompletion: null,
    lastEmbed: null,
  };
  const llamaPrefill = {
    completion_probabilities: [
      { content: "t0", id: 1, logprob: -0.1, top_logprobs: [{ content: "t0", id: 1, logprob: -0.1 }] },
      { content: "t1", id: 2, logprob: -0.2, top_logprobs: [{ content: "t1", id: 2, logprob: -0.2 }] },
    ],
  };
  const server: Server = createServer((req, res) => {
    if (req.url?.startsWith("/v1/models")) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data: [{ id: "tinyllama" }] }));
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c as Buffer));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString() || "{}") as Record<string, unknown>;
      if (req.url === "/completion" || req.url?.startsWith("/completion")) {
        state.lastCompletion = body;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(llamaPrefill));
        return;
      }
      if (req.url?.startsWith("/v1/embeddings") || req.url === "/embedding" || req.url?.startsWith("/embedding")) {
        state.lastEmbed = body;
        res.setHeader("content-type", "application/json");
        if (req.url?.startsWith("/v1/embeddings")) {
          res.end(
            JSON.stringify({
              object: "list",
              data: [{ object: "embedding", embedding: [0.1, 0.2, 0.3], index: 0 }],
              usage: { prompt_tokens: 4, total_tokens: 4 },
            }),
          );
        } else {
          res.end(JSON.stringify({ embedding: [0.1, 0.2, 0.3] }));
        }
        return;
      }
      if (req.url?.startsWith("/v1/completions")) {
        state.lastCompletion = body;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ choices: [{ logprobs: { content: llamaPrefill.completion_probabilities } }] }));
        return;
      }
      state.lastChat = body;
      if (body.stream) {
        res.setHeader("content-type", "text/event-stream");
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "llama-" } }] })}\n\n`);
        res.write(
          `data: ${JSON.stringify({ choices: [{ delta: { content: "pong" } }], usage: { prompt_tokens: 3, completion_tokens: 2 } })}\n\n`,
        );
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          choices: [{ message: { content: reply } }],
          usage: { prompt_tokens: 3, completion_tokens: 2 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("no listen port");
  return {
    url: `http://127.0.0.1:${addr.port}`,
    get lastChat() {
      return state.lastChat;
    },
    get lastCompletion() {
      return state.lastCompletion;
    },
    get lastEmbed() {
      return state.lastEmbed;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

async function assertInferenceContract(runner: InferenceRunner) {
  await runner.start();
  expect(["llamacpp", "mlx", "mock", "image", "stt", "vllm", "ollama"]).toContain(runner.id);
  expect(runner.kinds.length).toBeGreaterThan(0);
  const models = await runner.models();
  expect(models.length).toBeGreaterThan(0);
  expect(models).toContain("neuronpool-tiny-chat");
  const seen: string[] = [];
  const streamed = await runner.complete({ messages: [{ role: "user", content: "hi" }] }, async (t) => {
    seen.push(t);
  });
  expect(streamed.content.length).toBeGreaterThan(0);
  expect(seen.join("")).toBe(streamed.content);
  expect(streamed.completion_tokens).toBeGreaterThan(0);
  const plain = await runner.complete({ messages: [{ role: "user", content: "hi" }] });
  expect(plain.content.length).toBeGreaterThan(0);
  await runner.stop();
}

describe("runner selection", () => {
  it("defaults darwin to mlx and linux to llamacpp", () => {
    expect(resolveRunnerId("darwin")).toBe("mlx");
    expect(resolveRunnerId("darwin", undefined)).toBe("mlx");
    expect(resolveRunnerId("darwin", "")).toBe("mlx");
    expect(resolveRunnerId("linux")).toBe("llamacpp");
    expect(resolveRunnerId("linux", undefined)).toBe("llamacpp");
  });

  it("allows llama.cpp fallback on darwin", () => {
    expect(resolveRunnerId("darwin", "llamacpp")).toBe("llamacpp");
  });

  it("refuses mlx on linux", () => {
    expect(() => resolveRunnerId("linux", "mlx")).toThrow(/runs only on Macs/);
  });

  it("resolves vllm and ollama on every platform", () => {
    expect(resolveRunnerId("linux", "vllm")).toBe("vllm");
    expect(resolveRunnerId("darwin", "vllm")).toBe("vllm");
    expect(resolveRunnerId("linux", "ollama")).toBe("ollama");
    expect(resolveRunnerId("darwin", "ollama")).toBe("ollama");
    expect(resolveRunnerId("win32", "ollama")).toBe("ollama");
  });

  it("refuses unknown runners", () => {
    expect(() => resolveRunnerId("linux", "not-a-runner")).toThrow(/isn't an engine NeuronPool knows/);
  });

  it("defaults win32 to llamacpp and allows the host", () => {
    expect(defaultRunnerFor("win32")).toBe("llamacpp");
    expect(resolveRunnerId("win32")).toBe("llamacpp");
    expect(() => assertSupportedHost("win32")).not.toThrow();
  });

  it("uses llama-server.exe and `where` on win32", () => {
    expect(llamaServerBinName("win32")).toBe("llama-server.exe");
    expect(llamaServerBinName("linux")).toBe("llama-server");
    expect(pathLookupCommand("win32")).toBe("where");
    expect(pathLookupCommand("linux")).toBe("which");
  });

  it("createRunner returns mlx vs llamacpp ids", () => {
    expect(createRunner("mlx").id).toBe("mlx");
    expect(createRunner("llamacpp").id).toBe("llamacpp");
    expect(createRunner("image").id).toBe("image");
    expect(createRunner("stt").id).toBe("stt");
    expect(createRunner("vllm").id).toBe("vllm");
    expect(createRunner("ollama").id).toBe("ollama");
  });

  it("resolves image and stt runner ids on any host OS", () => {
    expect(resolveRunnerId("linux", "image")).toBe("image");
    expect(resolveRunnerId("darwin", "stt")).toBe("stt");
    expect(resolveJobKind(undefined)).toBe("chat");
    expect(resolveJobKind("image")).toBe("image");
    expect(resolveJobKind("stt")).toBe("stt");
    expect(resolveJobKind("other")).toBe("chat");
  });

  it("selectRunner starts ollama when reachable and fails closed otherwise", async () => {
    const prev = process.env.NEURONPOOL_RUNNER;
    const server = await startFakeOpenAi("ollama-pong");
    try {
      process.env.NEURONPOOL_RUNNER = "ollama";
      process.env.NEURONPOOL_OLLAMA_URL = server.url;
      const runner = await selectRunner("linux");
      expect(runner.id).toBe("ollama");
      await runner.stop();
    } finally {
      if (prev === undefined) delete process.env.NEURONPOOL_RUNNER;
      else process.env.NEURONPOOL_RUNNER = prev;
      delete process.env.NEURONPOOL_OLLAMA_URL;
      await server.close();
    }
  });

  it("selectRunner refuses mlx on linux via env", async () => {
    const prev = process.env.NEURONPOOL_RUNNER;
    try {
      process.env.NEURONPOOL_RUNNER = "mlx";
      await expect(selectRunner("linux")).rejects.toThrow(/runs only on Macs/);
    } finally {
      if (prev === undefined) delete process.env.NEURONPOOL_RUNNER;
      else process.env.NEURONPOOL_RUNNER = prev;
    }
  });
});

describe("NEURONPOOL_MODELS advertisement", () => {
  it("defaults to the neuronpool-tiny-chat dogfood id", () => {
    expect(configuredModelIds({})).toEqual(["neuronpool-tiny-chat"]);
    expect(configuredModelIds({ NEURONPOOL_MODELS: "" })).toEqual(["neuronpool-tiny-chat"]);
    expect(configuredModelIds({ NEURONPOOL_MODELS: "   " })).toEqual(["neuronpool-tiny-chat"]);
  });

  it("parses a comma list of catalog ids and trims blanks", () => {
    expect(configuredModelIds({ NEURONPOOL_MODELS: "llama-3.2-1b-instruct" })).toEqual(["llama-3.2-1b-instruct"]);
    expect(configuredModelIds({ NEURONPOOL_MODELS: " llama-3.2-1b-instruct , qwen2.5-7b-instruct ,," })).toEqual([
      "llama-3.2-1b-instruct",
      "qwen2.5-7b-instruct",
    ]);
  });

  it("advertises the configured catalog ids from a live runner", async () => {
    const prev = process.env.NEURONPOOL_MODELS;
    const server = await startFakeOpenAi();
    try {
      process.env.NEURONPOOL_MODELS = "llama-3.2-1b-instruct,gpt-oss-20b";
      const models = await new LlamaCppRunner(server.url).models();
      expect(models).toContain("llama-3.2-1b-instruct");
      expect(models).toContain("gpt-oss-20b");
      expect(models).not.toContain("neuronpool-tiny-chat");
    } finally {
      if (prev === undefined) delete process.env.NEURONPOOL_MODELS;
      else process.env.NEURONPOOL_MODELS = prev;
      await server.close();
    }
  });
});

describe("residentModelIds", () => {
  it("keeps every advertised model resident when pin is unset", () => {
    expect(residentModelIds(["llama-3.2-1b-instruct", "gpt-oss-20b"])).toEqual([
      "llama-3.2-1b-instruct",
      "gpt-oss-20b",
    ]);
    expect(residentModelIds(["llama-3.2-1b-instruct"], undefined)).toEqual(["llama-3.2-1b-instruct"]);
  });

  it("restricts residency to the pin list intersected with advertised ids", () => {
    expect(residentModelIds(["llama-3.2-1b-instruct", "gpt-oss-20b"], ["gpt-oss-20b"])).toEqual(["gpt-oss-20b"]);
    expect(residentModelIds(["llama-3.2-1b-instruct"], [])).toEqual([]);
    expect(residentModelIds(["llama-3.2-1b-instruct"], ["not-installed"])).toEqual([]);
  });
});

describe("InferenceRunner contract", () => {
  it("mock runner matches the shared contract and advertises catalog ids only", async () => {
    const runner = new MockRunner();
    await assertInferenceContract(runner);
    const models = await runner.models();
    expect(models).toEqual(["neuronpool-tiny-chat"]);
  });

  it("LlamaCppRunner talks to OpenAI /v1/models and /v1/chat/completions", async () => {
    const llama = await startFakeOpenAi("llama-pong");
    try {
      const runner = new LlamaCppRunner(llama.url);
      expect(runner.id).toBe("llamacpp");
      await assertInferenceContract(runner);
      const models = await runner.models();
      expect(models).toContain("tinyllama");
      expect(models).toContain("neuronpool-tiny-chat");
      const result = await runner.complete({ model: "tinyllama", messages: [{ role: "user", content: "hi" }] });
      expect(result.content).toBe("llama-pong");
      expect(result.prompt_tokens).toBe(3);
      expect(llama.lastChat).toMatchObject({ model: "tinyllama", stream: false });
    } finally {
      await llama.close();
    }
  });

  it("MlxRunner uses the same OpenAI-compatible contract as llama.cpp (fake server in CI)", async () => {
    const mlx = await startFakeOpenAi("mlx-pong");
    try {
      const runner = new MlxRunner(mlx.url);
      expect(runner.id).toBe("mlx");
      await assertInferenceContract(runner);
      const models = await runner.models();
      expect(models).toContain("tinyllama");
      expect(models).not.toContain("mlx");
      expect(models).toContain("neuronpool-tiny-chat");
      const result = await runner.complete({ model: "tinyllama", messages: [{ role: "user", content: "hi" }] });
      expect(result.content).toBe("mlx-pong");
      expect(result.prompt_tokens).toBe(3);
      expect(mlx.lastChat).toMatchObject({ model: "tinyllama", stream: false });
    } finally {
      await mlx.close();
    }
  });

  it("routes a catalog id the backend does not list to its single served model (mlx_lm.server has no alias flag)", async () => {
    const mlx = await startFakeOpenAi("mlx-pong");
    try {
      const runner = new MlxRunner(mlx.url);
      const result = await runner.complete({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "hi" }] });
      expect(result.content).toBe("mlx-pong");
      expect(mlx.lastChat).toMatchObject({ model: "tinyllama" });
      await runner.complete({ model: "tinyllama", messages: [{ role: "user", content: "hi" }] });
      expect(mlx.lastChat).toMatchObject({ model: "tinyllama" });
    } finally {
      await mlx.close();
    }
  });

  it("executeJob streams llama.cpp tokens then completes the lease", async () => {
    const llama = await startFakeOpenAi();
    try {
      const runner = new LlamaCppRunner(llama.url);
      const events: string[] = [];
      const status = await executeJob(
        {
          start: async () => {
            events.push("start");
          },
          push: async (_id, content) => {
            events.push(`push:${content}`);
          },
          complete: async () => {
            events.push("complete");
          },
          fail: async () => {
            events.push("fail");
          },
        },
        runner,
        { id: "job-1", model: "tinyllama", request: { stream: true, messages: [{ role: "user", content: "hi" }] } },
      );
      expect(status).toBe("completed");
      expect(events[0]).toBe("start");
      expect(events).toContain("push:llama-");
      expect(events).toContain("push:pong");
      expect(events.at(-1)).toBe("complete");
      expect(llama.lastChat).toMatchObject({ stream: true });
    } finally {
      await llama.close();
    }
  });

  it("executeJob runs a non-streamed job single-shot (stream:false to the backend, logprobs still requested, no pushes)", async () => {
    const llama = await startFakeOpenAi();
    try {
      const runner = new LlamaCppRunner(llama.url);
      const events: string[] = [];
      let posted: { choices?: Array<{ message?: { content?: string } }> } | null = null;
      const status = await executeJob(
        {
          start: async () => {
            events.push("start");
          },
          push: async (_id, content) => {
            events.push(`push:${content}`);
          },
          complete: async (_id, completion) => {
            posted = completion as typeof posted;
            events.push("complete");
          },
          fail: async () => {
            events.push("fail");
          },
        },
        runner,
        { id: "job-2", model: "tinyllama", request: { stream: false, messages: [{ role: "user", content: "hi" }] } },
      );
      expect(status).toBe("completed");
      expect(events).toEqual(["start", "complete"]);
      expect(posted!.choices?.[0]?.message?.content).toBe("llama-pong");
      expect(llama.lastChat).toMatchObject({ stream: false, logprobs: true, top_logprobs: 5, n_probs: 5 });
    } finally {
      await llama.close();
    }
  });

  it("preserves tool_calls + finish_reason and forwards tool params", async () => {
    const toolCall = {
      id: "call_1",
      type: "function",
      function: { name: "get_weather", arguments: '{"city":"Paris"}' },
    };
    const state: { lastChat: Record<string, unknown> | null } = { lastChat: null };
    const server: Server = createServer((req, res) => {
      if (req.url?.startsWith("/v1/models")) {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ data: [{ id: "tinyllama" }] }));
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c as Buffer));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString() || "{}") as Record<string, unknown>;
        state.lastChat = body;
        if (body.stream) {
          res.setHeader("content-type", "text/event-stream");
          res.write(
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: null, tool_calls: [{ index: 0, id: toolCall.id, type: "function", function: { name: "get_weather", arguments: "" } }] } }] })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: toolCall.function.arguments } }] } }] })}\n\n`,
          );
          res.write(
            `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 7, completion_tokens: 4 } })}\n\n`,
          );
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: null, tool_calls: [toolCall] }, finish_reason: "tool_calls" }],
            usage: { prompt_tokens: 7, completion_tokens: 4 },
          }),
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no listen port");
    const url = `http://127.0.0.1:${addr.port}`;
    try {
      const runner = new LlamaCppRunner(url);
      const tools = [{ type: "function", function: { name: "get_weather", parameters: { type: "object" } } }];
      const result = await runner.complete({
        model: "tinyllama",
        messages: [{ role: "user", content: "weather?" }],
        tools,
        tool_choice: "auto",
        response_format: { type: "json_object" },
      });
      expect(state.lastChat).toMatchObject({
        tools,
        tool_choice: "auto",
        response_format: { type: "json_object" },
        logprobs: true,
        top_logprobs: 5,
        n_probs: 5,
      });
      expect(result.tool_calls).toEqual([toolCall]);
      expect(result.finish_reason).toBe("tool_calls");

      let posted: { choices?: Array<{ message?: { tool_calls?: unknown[] }; finish_reason?: string }> } | null = null;
      const status = await executeJob(
        {
          start: async () => {},
          push: async () => {},
          complete: async (_id, completion) => {
            posted = completion as typeof posted;
          },
          fail: async () => {},
        },
        runner,
        { id: "job-tool", model: "tinyllama", request: { messages: [{ role: "user", content: "weather?" }], tools } },
      );
      expect(status).toBe("completed");
      expect(posted!.choices?.[0]?.finish_reason).toBe("tool_calls");
      expect(posted!.choices?.[0]?.message?.tool_calls).toEqual([toolCall]);
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });

  it("retries once without tools when llama.cpp returns an empty tool parse", async () => {
    const chats: Array<Record<string, unknown>> = [];
    const server: Server = createServer((req, res) => {
      if (req.url?.startsWith("/v1/models")) {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ data: [{ id: "tinyllama" }] }));
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c as Buffer));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString() || "{}") as Record<string, unknown>;
        chats.push(body);
        const emptyTools = Array.isArray(body.tools) && body.tools.length > 0;
        if (body.stream) {
          res.setHeader("content-type", "text/event-stream");
          if (emptyTools) {
            res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 80, completion_tokens: 0 } })}\n\n`);
          } else {
            res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Pong." } }] })}\n\n`);
            res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 80, completion_tokens: 2 } })}\n\n`);
          }
          res.write("data: [DONE]\n\n");
          res.end();
          return;
        }
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify(
            emptyTools
              ? { choices: [{ message: { role: "assistant", content: "" }, finish_reason: "stop" }], usage: { prompt_tokens: 80, completion_tokens: 0 } }
              : { choices: [{ message: { role: "assistant", content: "Pong." }, finish_reason: "stop" }], usage: { prompt_tokens: 80, completion_tokens: 2 } },
          ),
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no listen port");
    try {
      const runner = new LlamaCppRunner(`http://127.0.0.1:${addr.port}`);
      const tools = [{ type: "function", function: { name: "read_file", parameters: { type: "object" } } }];
      const streamed: string[] = [];
      const result = await runner.complete(
        { model: "tinyllama", messages: [{ role: "user", content: "pong" }], tools, tool_choice: "auto" },
        async (token) => {
          streamed.push(token);
        },
      );
      expect(chats).toHaveLength(2);
      expect(chats[0]).toMatchObject({ tools, tool_choice: "auto", stream: true });
      expect(chats[0]).not.toHaveProperty("logprobs");
      expect(chats[0]).not.toHaveProperty("top_logprobs");
      expect(chats[0]).not.toHaveProperty("n_probs");
      expect(chats[1]).not.toHaveProperty("tools");
      expect(chats[1]).not.toHaveProperty("tool_choice");
      expect(chats[1]).toMatchObject({ logprobs: true, top_logprobs: 5, n_probs: 5 });
      expect(result.content).toBe("Pong.");
      expect(streamed).toEqual(["Pong."]);
      expect(result.tool_calls).toBeUndefined();
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });

  it("does not retry without tools when tool_choice is required", async () => {
    const chats: unknown[] = [];
    const server = createServer((req, res) => {
      if (req.method !== "POST" || req.url !== "/v1/chat/completions") {
        res.statusCode = 404;
        res.end();
        return;
      }
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        chats.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            choices: [{ message: { role: "assistant", content: "" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 8, completion_tokens: 0 },
          }),
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no listen port");
    try {
      const runner = new LlamaCppRunner(`http://127.0.0.1:${addr.port}`);
      const tools = [{ type: "function", function: { name: "read_file", parameters: { type: "object" } } }];
      const asked = runner.complete({
        model: "tinyllama",
        messages: [{ role: "user", content: "read README" }],
        tools,
        tool_choice: "required",
      });
      await expect(asked).rejects.toThrow("request_refused:tools_unsupported");
      expect(chats).toHaveLength(1);
      expect(chats[0]).toMatchObject({ tools, tool_choice: "required" });
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });

  it("executeJob streams mlx tokens then completes the lease", async () => {
    const mlx = await startFakeOpenAi();
    try {
      const runner = new MlxRunner(mlx.url);
      const events: string[] = [];
      const status = await executeJob(
        {
          start: async () => {
            events.push("start");
          },
          push: async (_id, content) => {
            events.push(`push:${content}`);
          },
          complete: async () => {
            events.push("complete");
          },
          fail: async () => {
            events.push("fail");
          },
        },
        runner,
        { id: "job-2", model: "neuronpool-tiny-chat", request: { stream: true, messages: [{ role: "user", content: "hi" }] } },
      );
      expect(status).toBe("completed");
      expect(events).toContain("push:llama-");
      expect(events.at(-1)).toBe("complete");
      expect(runner.id).toBe("mlx");
    } finally {
      await mlx.close();
    }
  });
});

describe("logprobs + teacher-forced prefill", () => {

  it("LlamaCppRunner requests logprobs and does not throw when the backend omits them", async () => {
    const llama = await startFakeOpenAi("llama-pong");
    try {
      const runner = new LlamaCppRunner(llama.url);
      const result = await runner.complete({ model: "tinyllama", messages: [{ role: "user", content: "hi" }] });
      expect(result.content).toBe("llama-pong");
      expect(result.logprobs).toBeNull();
      expect(llama.lastChat).toMatchObject({ logprobs: true, n_probs: 5, top_logprobs: 5 });
    } finally {
      await llama.close();
    }
  });

  it("omits runner logprobs when the buyer request includes tools (Continue + llama.cpp)", async () => {
    const llama = await startFakeOpenAi("llama-pong");
    try {
      const runner = new LlamaCppRunner(llama.url);
      await runner.complete(
        {
          model: "tinyllama",
          messages: [{ role: "user", content: "hi" }],
          tools: [{ type: "function", function: { name: "get_weather", parameters: { type: "object" } } }],
        },
        async () => {},
      );
      expect(llama.lastChat).toMatchObject({ stream: true });
      expect(llama.lastChat).not.toHaveProperty("logprobs");
      expect(llama.lastChat).not.toHaveProperty("top_logprobs");
      expect(llama.lastChat).not.toHaveProperty("n_probs");
    } finally {
      await llama.close();
    }
  });

});

describe("embeddings execution", () => {
  it("MockRunner.embed returns a unit vector per input", async () => {
    const runner = new MockRunner();
    const one = await runner.embed("hello");
    expect(one.data).toHaveLength(1);
    expect(one.data[0]!.embedding.length).toBeGreaterThan(0);
    expect(one.data[0]!.index).toBe(0);
    const mag = Math.sqrt(one.data[0]!.embedding.reduce((s, x) => s + x * x, 0));
    expect(mag).toBeCloseTo(1, 5);
    const batched = await runner.embed(["a", "b"]);
    expect(batched.data.map((d) => d.index)).toEqual([0, 1]);
  });

  it("LlamaCppRunner hits OpenAI /v1/embeddings", async () => {
    const llama = await startFakeOpenAi();
    try {
      const runner = new LlamaCppRunner(llama.url);
      const result = await runner.embed("embed me", "nomic-embed-text");
      expect(llama.lastEmbed).toMatchObject({ model: "nomic-embed-text", input: "embed me" });
      expect(result.data[0]!.embedding).toEqual([0.1, 0.2, 0.3]);
      expect(result.prompt_tokens).toBe(4);
    } finally {
      await llama.close();
    }
  });

  it("complete({ embedding: true }) does not call chat completions", async () => {
    const llama = await startFakeOpenAi();
    try {
      const runner = new LlamaCppRunner(llama.url);
      const result = await runner.complete({
        model: "nomic-embed-text",
        messages: [{ role: "user", content: "embed me" }],
        embedding: true,
        input: "embed me",
      });
      expect(llama.lastChat).toBeNull();
      expect(llama.lastEmbed).toMatchObject({ input: "embed me" });
      const parsed = JSON.parse(result.content) as { data: Array<{ embedding: number[] }> };
      expect(parsed.data[0]!.embedding).toEqual([0.1, 0.2, 0.3]);
      expect(result.completion_tokens).toBe(0);
    } finally {
      await llama.close();
    }
  });
});

describe("image and stt runners", () => {
  it("MockRunner generates images and transcribes without leaking payloads into the result shape", async () => {
    const runner = new MockRunner();
    expect(runner.kinds).toEqual(["chat", "image", "stt"]);
    const img = await runner.generateImage({ prompt: "a lamp", n: 2 });
    expect(img.n).toBe(2);
    expect(img.images).toHaveLength(2);
    expect(img.images[0]?.b64_json).toEqual(expect.any(String));
    const stt = await runner.transcribe({ audio_b64: "QQ==", duration_seconds: 4 });
    expect(stt).toEqual({ text: "mock transcript", duration_seconds: 4 });
  });

  it("ImageRunner posts to a local OpenAI-compatible image HTTP endpoint", async () => {
    const hits: string[] = [];
    const server = createServer((req, res) => {
      hits.push(`${req.method} ${req.url}`);
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c as Buffer));
      req.on("end", () => {
        res.setHeader("content-type", "application/json");
        if (req.url === "/v1/images/generations") {
          res.end(JSON.stringify({ created: 1, data: [{ b64_json: "Zmx1eA==" }] }));
          return;
        }
        res.statusCode = 404;
        res.end("{}");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    try {
      const runner = new ImageRunner(`http://127.0.0.1:${port}`);
      expect(await runner.models()).toEqual([IMAGE_MODEL_ID]);
      const out = await runner.generateImage({ prompt: "a cube", n: 1 });
      expect(out.images).toEqual([{ b64_json: "Zmx1eA==" }]);
      expect(hits).toContain("POST /v1/images/generations");
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });

  it("SttRunner posts multipart audio to whisper.cpp / OpenAI transcription HTTP", async () => {
    const hits: string[] = [];
    const server = createServer((req, res) => {
      hits.push(`${req.method} ${req.url}`);
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c as Buffer));
      req.on("end", () => {
        res.setHeader("content-type", "application/json");
        if (req.url === "/v1/audio/transcriptions") {
          res.end(JSON.stringify({ text: "hello world", duration: 3 }));
          return;
        }
        res.statusCode = 404;
        res.end("{}");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    try {
      const runner = new SttRunner(`http://127.0.0.1:${port}`);
      expect(await runner.models()).toEqual([STT_MODEL_ID]);
      const out = await runner.transcribe({ audio_b64: Buffer.from("hi").toString("base64"), duration_seconds: 1 });
      expect(out).toEqual({ text: "hello world", duration_seconds: 3 });
      expect(hits).toContain("POST /v1/audio/transcriptions");
    } finally {
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    }
  });
});

describe("sanitizeRequest + llama spawn hardening", () => {
  it("strips unknown fields, clamps max_tokens, and rejects non-chat payloads", () => {
    const cleaned = sanitizeRequest({
      model: "tinyllama",
      messages: [{ role: "user", content: "hi" }],
      max_tokens: 320_000,
      temperature: 0.2,
      grammar: "root ::= \"x\"",
      n_probs: 99,
      lora: [{ id: 1 }],
      image_data: [{ data: "aaa" }],
      logit_bias: { "1": 99 },
    });
    expect(cleaned).toEqual({
      model: "tinyllama",
      messages: [{ role: "user", content: "hi" }],
      max_tokens: HOST_MAX_TOKENS,
      temperature: 0.2,
    });
    expect(cleaned).not.toHaveProperty("grammar");
    expect(cleaned).not.toHaveProperty("n_probs");
    expect(cleaned).not.toHaveProperty("lora");
    expect(cleaned).not.toHaveProperty("image_data");
    expect(cleaned).not.toHaveProperty("logit_bias");
    expect(() => sanitizeRequest({ model: "tinyllama", grammar: "x" })).toThrow("invalid_request");
    expect(() => sanitizeRequest({ messages: [] })).toThrow("invalid_request");
  });

  it("binds llama-server to 127.0.0.1 with --no-webui", () => {
    const args = llamaServerArgs({ model: "/tmp/model.gguf", port: "8080", alias: "neuronpool-tiny-chat", gpuLayers: 0 });
    expect(args).toContain("--host");
    expect(args[args.indexOf("--host") + 1]).toBe("127.0.0.1");
    expect(args).toContain("--no-webui");
    expect(args).not.toContain("0.0.0.0");
  });

  it("forwards --n-gpu-layers from NEURONPOOL_GPU_LAYERS or GPU-build default", () => {
    expect(resolveGpuLayers({ NEURONPOOL_GPU_LAYERS: "12" }, false)).toBe(12);
    expect(resolveGpuLayers({}, true)).toBe(-1);
    expect(resolveGpuLayers({}, false)).toBe(0);
    expect(formatGpuLayers(-1)).toBe("all");
    expect(isGpuLlamaBackend("vulkan")).toBe(true);
    expect(isGpuLlamaBackend("cpu")).toBe(false);
    const args = llamaServerArgs({
      model: "/tmp/model.gguf",
      port: "8080",
      alias: "neuronpool-tiny-chat",
      gpuLayers: -1,
    });
    expect(args).toContain("--n-gpu-layers");
    expect(args[args.indexOf("--n-gpu-layers") + 1]).toBe("-1");
  });

  it("forwards only the allowlist to the backend and clamps max_tokens", async () => {
    const llama = await startFakeOpenAi("ok");
    try {
      const runner = new LlamaCppRunner(llama.url);
      await runner.complete({
        model: "tinyllama",
        messages: [{ role: "user", content: "hi" }],
        max_tokens: 320_000,
        grammar: "root ::= \"x\"",
        n_probs: 99,
      } as Parameters<LlamaCppRunner["complete"]>[0]);
      expect(llama.lastChat).toMatchObject({ model: "tinyllama", max_tokens: HOST_MAX_TOKENS });
      expect(llama.lastChat).not.toHaveProperty("grammar");
      expect(llama.lastChat?.n_probs).toBe(5);
    } finally {
      await llama.close();
    }
  });
});

describe("abandoned jobs stop generating", () => {
  it("rejects with JobGoneError and closes the backend stream when the coordinator drops the job", async () => {
    const { JobGoneError } = await import("./abort");
    let closed = false;
    const server: Server = createServer((req, res) => {
      if (req.url?.startsWith("/v1/models")) {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ data: [{ id: "tinyllama" }] }));
        return;
      }
      req.resume();
      req.on("end", () => {
        res.setHeader("content-type", "text/event-stream");
        let i = 0;
        const timer = setInterval(() => {
          res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: `t${i++} ` } }] })}\n\n`);
        }, 5);
        res.on("close", () => {
          closed = true;
          clearInterval(timer);
        });
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no listen port");
    try {
      const runner = new LlamaCppRunner(`http://127.0.0.1:${addr.port}`);
      const seen: string[] = [];
      await expect(
        runner.complete({ model: "tinyllama", messages: [{ role: "user", content: "go" }] }, async (token) => {
          seen.push(token);
          if (seen.length === 3) throw new JobGoneError("job-x", 409);
        }),
      ).rejects.toBeInstanceOf(JobGoneError);
      for (let i = 0; i < 50 && !closed; i++) await new Promise((r) => setTimeout(r, 10));
      expect(closed).toBe(true);
      expect(seen).toHaveLength(3);
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
