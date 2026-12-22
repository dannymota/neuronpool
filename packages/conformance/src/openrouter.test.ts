import { describe, expect, it } from "vitest";
import { createApp } from "../../../apps/coordinator/src/app";
import { MemoryJobHub } from "../../../apps/coordinator/src/jobs/job-hub";
import { MemoryNeuronpoolStore } from "../../../apps/coordinator/src/storage/memory-store";
import { creditAccount } from "../../../apps/coordinator/src/billing/metering";
import { sessionCookie, testEnv } from "../../../apps/coordinator/src/test-helpers";
import { formatResults, type CheckContext, type Fetcher } from "./checks";
import {
  checkEarly429NotQueue,
  checkModelsSubset,
  isFirstContentToken,
  isKeepAliveComment,
  readStreamUntil,
  runOpenRouterConformance,
  type OpenRouterConformanceOptions,
} from "./openrouter";

const HOST_CTX: CheckContext = { hostId: "h1", os: "linux", runner: "llamacpp", models: [], hostname: "x" };

const NOW = 1_700_000_000_000;

function makeHarness(now: () => number = () => NOW) {
  const store = new MemoryNeuronpoolStore();
  const jobs = new MemoryJobHub();
  const app = createApp({ store, jobs, now });
  const env = testEnv();
  const fetch: Fetcher = async (path, init) => app.request(path, init, env);
  return { app, store, jobs, env, fetch };
}

async function bootstrap(app: ReturnType<typeof createApp>, env: ReturnType<typeof testEnv>) {
  const res = await app.request(
    "/v1/auth/signup",
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "or@example.com", password: "password1234", accepted_terms: true }) },
    env,
  );
  const cookie = sessionCookie(res);
  const account = (await res.json<{ account: { id: string } }>()).account;
  const tokRes = await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
  const hostToken = (await tokRes.json<{ token: string }>()).token;
  const keyRes = await app.request("/v1/api-keys", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
  const apiKey = (await keyRes.json<{ key: string }>()).key;
  return { accountId: account.id, cookie, hostToken, apiKey };
}

async function fundedHarness() {
  const h = makeHarness();
  const { accountId, hostToken, apiKey } = await bootstrap(h.app, h.env);
  await creditAccount(h.store, accountId, 10_000_000, "credit_pack", "seed:openrouter", NOW);
  const opts: OpenRouterConformanceOptions = {
    fetch: h.fetch,
    hostToken,
    apiKey,
    leaseDelayMs: 5,
    leaseAttempts: 200,
    keepAliveBudgetMs: 250,
  };
  return { ...h, accountId, hostToken, apiKey, opts };
}

function byName(results: Awaited<ReturnType<typeof runOpenRouterConformance>>, name: string) {
  return results.find((r) => r.name === name);
}

function sseResponse(lines: string[]): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      for (const line of lines) controller.enqueue(encoder.encode(line));
      controller.close();
    },
  });
  return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
}

describe("OpenRouter conformance: usage", () => {
  it("registers a host and asserts usage in the non-stream + stream paths", async () => {
    const { opts } = await fundedHarness();
    const results = await runOpenRouterConformance(opts);

    const failed = results.filter((r) => r.status === "fail");
    expect(failed, formatResults(results)).toEqual([]);
    expect(byName(results, "register")?.status).toBe("pass");
    expect(byName(results, "heartbeat")?.status).toBe("pass");
    expect(byName(results, "or-usage-nonstream")?.status, formatResults(results)).toBe("pass");
    expect(byName(results, "or-usage-stream")?.status, formatResults(results)).toBe("pass");
  });

  it("skips buyer-side checks when no api key is provided", async () => {
    const h = makeHarness();
    const { hostToken } = await bootstrap(h.app, h.env);
    const results = await runOpenRouterConformance({ fetch: h.fetch, hostToken });
    expect(byName(results, "register")?.status).toBe("pass");
    for (const n of ["or-usage-nonstream", "or-usage-stream", "or-stream-keepalive"]) {
      expect(byName(results, n)?.status, n).toBe("skip");
    }
  });
});

describe("OpenRouter conformance: keep-alive", () => {
  it("skips against a coordinator without idle keep-alive comments (gap)", async () => {
    const { opts } = await fundedHarness();
    const results = await runOpenRouterConformance(opts);
    const keepalive = byName(results, "or-stream-keepalive");
    expect(keepalive?.status, formatResults(results)).toBe("skip");
    expect(keepalive?.detail).toContain("keep-alive");
  });

  it("readStreamUntil detects a keep-alive comment line (pass path)", async () => {
    const res = sseResponse([": ping\n\n", 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\n']);
    const out = await readStreamUntil(res, isKeepAliveComment, 1_000);
    expect(out.matched).toBe(true);
  });

  it("readStreamUntil returns unmatched when only data frames arrive within budget", async () => {
    const res = sseResponse(['data: {"choices":[{"delta":{"content":"hi"}}]}\n\n']);
    const out = await readStreamUntil(res, isKeepAliveComment, 200);
    expect(out.matched).toBe(false);
  });
});

describe("OpenRouter conformance: tools + models", () => {
  it("round-trips tool_calls and holds /v1/models ⊆ /openrouter/models", async () => {
    const { opts } = await fundedHarness();
    const results = await runOpenRouterConformance(opts);

    const failed = results.filter((r) => r.status === "fail");
    expect(failed, formatResults(results)).toEqual([]);
    expect(byName(results, "or-tool-calls")?.status, formatResults(results)).toBe("pass");
    expect(byName(results, "or-models-subset")?.status, formatResults(results)).toBe("pass");
  });

  it("checkModelsSubset reports a non-trivial subset once a host advertises a model", async () => {
    const h = makeHarness();
    const { hostToken } = await bootstrap(h.app, h.env);
    await h.app.request(
      "/v1/host/register",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${hostToken}`, "Content-Type": "application/json" },
        body: JSON.stringify({ os: "linux", hostname: "or-host", runner: "llamacpp", models: ["neuronpool-tiny-chat"] }),
      },
      h.env,
    );
    const result = await checkModelsSubset({ fetch: h.fetch, hostToken });
    expect(result.status, result.detail).toBe("pass");
    expect(result.detail).toContain("⊆");
  });

  it("checkModelsSubset fails when /v1/models lists a model absent from the provider doc", async () => {
    const fetch: Fetcher = async (path) => {
      if (path === "/v1/models") return Response.json({ object: "list", data: [{ id: "ghost-model" }] });
      if (path === "/openrouter/models") return Response.json({ data: [{ id: "neuronpool-tiny-chat" }] });
      return new Response("{}", { status: 404 });
    };
    const result = await checkModelsSubset({ fetch, hostToken: "ht-neuronpool-x" });
    expect(result.status).toBe("fail");
    expect(result.detail).toContain("ghost-model");
  });
});

describe("OpenRouter conformance: load + TTFT", () => {
  it("meets the TTFT budget with a warm host and reports the no-capacity 429 gap", async () => {
    const { opts } = await fundedHarness();
    const results = await runOpenRouterConformance(opts);

    const failed = results.filter((r) => r.status === "fail");
    expect(failed, formatResults(results)).toEqual([]);
    expect(byName(results, "or-ttft-budget")?.status, formatResults(results)).toBe("pass");
    const early429 = byName(results, "or-early-429-not-queue");
    expect(early429?.status, formatResults(results)).toBe("skip");
    expect(early429?.detail).toContain("T35.3");
  });

  it("fails the TTFT budget when first token exceeds it", async () => {
    const { opts } = await fundedHarness();
    const results = await runOpenRouterConformance({ ...opts, ttftBudgetMs: -1 });
    expect(byName(results, "or-ttft-budget")?.status).toBe("fail");
  });

  it("checkEarly429NotQueue passes on a fast 429 + Retry-After", async () => {
    const fetch: Fetcher = async (path) =>
      path === "/v1/chat/completions"
        ? new Response(JSON.stringify({ error: { message: "over_capacity", type: "rate_limit_exceeded" } }), {
            status: 429,
            headers: { "Retry-After": "7" },
          })
        : new Response("{}", { status: 200 });
    const result = await checkEarly429NotQueue(
      { fetch, hostToken: "ht-neuronpool-x", apiKey: "sk-neuronpool-x", noCapacityBudgetMs: 1_000 },
      HOST_CTX,
    );
    expect(result.status, result.detail).toBe("pass");
    expect(result.detail).toContain("Retry-After");
  });

  it("checkEarly429NotQueue fails when the request queues past the budget", async () => {
    const fetch: Fetcher = (path) =>
      path === "/v1/chat/completions"
        ? new Promise<Response>((r) => setTimeout(() => r(new Response("{}", { status: 200 })), 400))
        : Promise.resolve(new Response("{}", { status: 200 }));
    const result = await checkEarly429NotQueue(
      { fetch, hostToken: "ht-neuronpool-x", apiKey: "sk-neuronpool-x", noCapacityBudgetMs: 100 },
      HOST_CTX,
    );
    expect(result.status).toBe("fail");
    expect(result.detail).toContain("queued");
  });

  it("checkEarly429NotQueue fails when no-capacity returns a success", async () => {
    const fetch: Fetcher = async () => new Response("{}", { status: 200 });
    const result = await checkEarly429NotQueue(
      { fetch, hostToken: "ht-neuronpool-x", apiKey: "sk-neuronpool-x", noCapacityBudgetMs: 1_000 },
      HOST_CTX,
    );
    expect(result.status).toBe("fail");
    expect(result.detail).toContain("200");
  });

  it("checkEarly429NotQueue skips a fast non-429 error with a follow-up note", async () => {
    const fetch: Fetcher = async () =>
      new Response(JSON.stringify({ error: { message: "no_hosts", type: "server_error" } }), { status: 503 });
    const result = await checkEarly429NotQueue(
      { fetch, hostToken: "ht-neuronpool-x", apiKey: "sk-neuronpool-x", noCapacityBudgetMs: 1_000 },
      HOST_CTX,
    );
    expect(result.status).toBe("skip");
    expect(result.detail).toContain("T35.3");
  });
});

describe("OpenRouter conformance: SSE line predicates", () => {
  it("isKeepAliveComment matches comment lines only", () => {
    expect(isKeepAliveComment(": ping")).toBe(true);
    expect(isKeepAliveComment(":keep-alive")).toBe(true);
    expect(isKeepAliveComment("data: {}"))
      .toBe(false);
    expect(isKeepAliveComment("")).toBe(false);
  });

  it("isFirstContentToken matches a data frame carrying assistant content", () => {
    expect(isFirstContentToken('data: {"choices":[{"delta":{"content":"hi"}}]}')).toBe(true);
    expect(isFirstContentToken("data: [DONE]")).toBe(false);
    expect(isFirstContentToken('data: {"choices":[{"delta":{}}]}')).toBe(false);
    expect(isFirstContentToken(": ping")).toBe(false);
  });
});
