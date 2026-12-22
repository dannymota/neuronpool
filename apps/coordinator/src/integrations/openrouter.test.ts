import { OFFLINE_AFTER_MS } from "@neuronpool/shared";
import { describe, expect, it } from "vitest";
import { CATALOG_SEED } from "../catalog";
import { LONGEST_ANSWER_TOKENS } from "@neuronpool/shared";
import {
  advertisedCapacity,
  hostDatacenters,
  mapQuantization,
  OPENROUTER_DEPLOYMENT_REGION,
  parseCfIpCountry,
  perTokenCostUsd,
  toOpenRouterModel,
} from "./openrouter";
import { DEFAULT_API_KEY_RPM, DEFAULT_API_KEY_TPM } from "../rate-limit";
import { json, makeApp, signup } from "../test-helpers";
import type { Job, OpenRouterModel, OpenRouterModelDocument } from "../types";
import type { Host } from "../types";

const NOW = 5_000_000;

function settledJob(id: string, accountId: string, model: string, status: Job["status"]): Job {
  return {
    id,
    buyer_account_id: accountId,
    host_id: null,
    status,
    model,
    stream: 0,
    request_json: "{}",
    result_json: null,
    error: status === "failed" ? "host_failed" : null,
    prompt_tokens: 1,
    completion_tokens: 1,
    gross_microusd: 100,
    lease_expires_at: null,
    created_at: NOW - 1_000,
    updated_at: NOW,
    completed_at: NOW,
  };
}

function completedJob(id: string, accountId: string, model: string): Job {
  return settledJob(id, accountId, model, "completed");
}

function failedJob(id: string, accountId: string, model: string): Job {
  return settledJob(id, accountId, model, "failed");
}

type HostSeed = Partial<Host> & { id: string };

async function seedHost(
  store: { upsertHost: (h: Host) => Promise<Host> },
  accountId: string,
  seed: HostSeed,
): Promise<void> {
  await store.upsertHost({
    sell_idle: 1,
    account_id: accountId,
    os: "linux",
    hostname: `box-${seed.id}`,
    runner: "llamacpp",
    models_json: '["neuronpool-tiny-chat"]',
    last_heartbeat_at: NOW,
    created_at: NOW,
    updated_at: NOW,
    ...seed,
  } as Host);
}

const catalogById = new Map(CATALOG_SEED.map((m) => [m.id, m]));

describe("perTokenCostUsd (catalog scaled micro-USD → OpenRouter USD/token string)", () => {
  it("renders fixed-point decimals with trailing zeros trimmed, never scientific notation", () => {
    expect(perTokenCostUsd(20000)).toBe("0.00000002");
    expect(perTokenCostUsd(30000)).toBe("0.00000003");
    expect(perTokenCostUsd(15000)).toBe("0.000000015");
    expect(perTokenCostUsd(1000)).toBe("0.000000001");
    expect(perTokenCostUsd(5000)).toBe("0.000000005");
    expect(perTokenCostUsd(1_000_000_000_000)).toBe("1");
    expect(perTokenCostUsd(0)).toBe("0");
    for (const v of [1000, 15000, 20000, 70000, 1_000_000_000_000]) {
      expect(perTokenCostUsd(v)).not.toMatch(/[eE]/);
    }
  });

  it("guards against non-finite / negative inputs", () => {
    expect(perTokenCostUsd(Number.NaN)).toBe("0");
    expect(perTokenCostUsd(-42)).toBe("0");
  });
});

describe("mapQuantization (catalog label → OpenRouter enum)", () => {
  it("maps GGUF/MXFP labels to the OpenRouter quantization enum", () => {
    expect(mapQuantization("Q4_K_M")).toBe("int4");
    expect(mapQuantization("Q4_0")).toBe("int4");
    expect(mapQuantization("Q8_0")).toBe("int8");
    expect(mapQuantization("MXFP4")).toBe("mxfp4");
    expect(mapQuantization("fp16")).toBe("fp16");
    expect(mapQuantization("BF16")).toBe("bf16");
  });

  it("returns null for undeclared or unmappable precision", () => {
    expect(mapQuantization(null)).toBeNull();
    expect(mapQuantization(undefined)).toBeNull();
    expect(mapQuantization("")).toBeNull();
    expect(mapQuantization("mystery")).toBeNull();
  });
});

describe("toOpenRouterModel (schema v2.4 shape)", () => {
  it("builds the exact v2.4 entry for a catalog model", () => {
    const model = catalogById.get("llama-3.1-8b-instruct")!;
    expect(toOpenRouterModel(model)).toEqual({
      schema_version: "2.4",
      id: "llama-3.1-8b-instruct",
      name: "Llama 3.1 8B",
      hugging_face_id: "meta-llama/Llama-3.1-8B-Instruct",
      created: Math.floor(model.created_at / 1000),
      quantization: "int4",
      input_modalities: [
        {
          type: "text",
          supported_inputs: { max_context_length: { value: 32768, unit: "token" } },
          pricing: [{ type: "prompt", unit: "token", cost_usd: "0.00000002" }],
        },
      ],
      output_modalities: [
        {
          type: "text",
          max_length: { value: LONGEST_ANSWER_TOKENS, unit: "token" },
          streaming: true,
          supported_parameters: {
            temperature: { type: "range", min: 0, max: 2 },
            top_p: { type: "range", min: 0, max: 1 },
            max_tokens: { type: "integer", min: 1, max: LONGEST_ANSWER_TOKENS, unit: "token" },
            tools: { type: "boolean" },
            structured_outputs: { type: "boolean" },
          },
          pricing: [{ type: "completion", unit: "token", cost_usd: "0.00000003" }],
        },
      ],
      is_ready: false,
      openrouter: { slug: "neuronpool/llama-3.1-8b-instruct" },
      datacenters: [],
      deployment_region: OPENROUTER_DEPLOYMENT_REGION,
    } satisfies OpenRouterModel);
  });

  it("folds the readiness flag through when provided (default false)", () => {
    const model = catalogById.get("llama-3.1-8b-instruct")!;
    expect(toOpenRouterModel(model).is_ready).toBe(false);
    expect(toOpenRouterModel(model, LONGEST_ANSWER_TOKENS, true).is_ready).toBe(true);
  });

  it("carries per-model pricing derived straight from the catalog", () => {
    const gpt = catalogById.get("gpt-oss-20b")!;
    const doc = toOpenRouterModel(gpt);
    expect(doc.quantization).toBe("mxfp4");
    expect(doc.input_modalities[0]!.pricing[0]!.cost_usd).toBe("0.000000015");
    expect(doc.output_modalities[0]).toMatchObject({ pricing: [{ cost_usd: "0.00000007" }] });
    expect(doc.input_modalities[0]!.supported_inputs.max_context_length.value).toBe(32768);
  });

  it("sets hugging_face_id for Hub models and omits it on in-house fixtures", () => {
    expect(toOpenRouterModel(catalogById.get("llama-3.2-1b-instruct")!).hugging_face_id).toBe(
      "meta-llama/Llama-3.2-1B-Instruct",
    );
    expect(toOpenRouterModel(catalogById.get("nomic-embed-text")!).hugging_face_id).toBe(
      "nomic-ai/nomic-embed-text-v1.5",
    );
    expect(toOpenRouterModel(catalogById.get("neuronpool-tiny-chat")!).hugging_face_id).toBeUndefined();
  });
});

describe("parseCfIpCountry / hostDatacenters", () => {
  it("accepts ISO 3166-1 alpha-2 and rejects Cloudflare unknowns", () => {
    expect(parseCfIpCountry("us")).toBe("US");
    expect(parseCfIpCountry(" DE ")).toBe("DE");
    expect(parseCfIpCountry("XX")).toBeNull();
    expect(parseCfIpCountry("T1")).toBeNull();
    expect(parseCfIpCountry("USA")).toBeNull();
    expect(parseCfIpCountry("")).toBeNull();
  });

  it("builds a sorted distributed mix and skips hosts without a country", () => {
    expect(
      hostDatacenters([
        { country_code: "de" } as Host,
        { country_code: "US" } as Host,
        { country_code: "us" } as Host,
        { country_code: null } as Host,
        { country_code: "XX" } as Host,
      ]),
    ).toEqual([
      { country_code: "DE", region: "distributed" },
      { country_code: "US", region: "distributed" },
    ]);
  });
});

describe("GET /openrouter/models", () => {
  it("returns an empty document for a network with no online hosts", async () => {
    const { app, env } = makeApp({ now: () => NOW });
    const res = await app.request("/openrouter/models", {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=60");
    const body = await json<OpenRouterModelDocument>(res);
    expect(body).toEqual({ data: [] });
  });

  it("lists only models advertised by an online host, in catalog order", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const { body: acct } = await signup(app, env, "or.owner@example.com");

    await seedHost(store, acct.account.id, {
      id: "host_a",
      models_json: '["llama-3.1-8b-instruct","neuronpool-tiny-chat"]',
    });
    await seedHost(store, acct.account.id, {
      id: "host_b",
      models_json: '["gpt-oss-20b"]',
    });
    await seedHost(store, acct.account.id, {
      id: "host_offline",
      models_json: '["qwen2.5-7b-instruct"]',
      last_heartbeat_at: NOW - OFFLINE_AFTER_MS - 1,
    });
    await seedHost(store, acct.account.id, {
      id: "host_unknown",
      models_json: '["not-a-catalog-model"]',
    });

    const res = await app.request("/openrouter/models", {}, env);
    const body = await json<OpenRouterModelDocument>(res);

    expect(body.data.map((m) => m.id)).toEqual([
      "gpt-oss-20b",
      "llama-3.1-8b-instruct",
      "neuronpool-tiny-chat",
    ]);
    expect(body.data.map((m) => m.id)).not.toContain("qwen2.5-7b-instruct");
    expect(body.data.map((m) => m.id)).not.toContain("not-a-catalog-model");

    for (const m of body.data) {
      expect(m.schema_version).toBe("2.4");
      expect(m.input_modalities).toHaveLength(1);
      expect(m.output_modalities).toHaveLength(1);
      expect(m.input_modalities[0]!.type).toBe("text");
      expect(m.output_modalities[0]!.type).toBe("text");
      expect(m.output_modalities[0]).toMatchObject({ max_length: { value: Math.min(LONGEST_ANSWER_TOKENS, m.input_modalities[0]!.supported_inputs.max_context_length.value) }, pricing: [{ cost_usd: expect.any(String) }] });
      expect(m.openrouter.slug).toBe(`neuronpool/${m.id}`);
      expect(typeof m.input_modalities[0]!.pricing[0]!.cost_usd).toBe("string");
    }

    const leaked = JSON.stringify(body);
    for (const secret of ["or.owner@example.com", "host_a", "host_b", "host_offline", acct.account.id]) {
      expect(leaked).not.toContain(secret);
    }
  });

  it("matches the by-catalog builder pricing for an advertised model", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const { body: acct } = await signup(app, env, "or.pricing@example.com");
    await seedHost(store, acct.account.id, {
      id: "host_price",
      models_json: '["llama-3.1-8b-instruct"]',
    });
    const res = await app.request("/openrouter/models", {}, env);
    const body = await json<OpenRouterModelDocument>(res);
    const model = catalogById.get("llama-3.1-8b-instruct")!;
    expect(body.data).toEqual([
      toOpenRouterModel(model, LONGEST_ANSWER_TOKENS, false, { requests: 1, tokensPerMinute: 0 }),
    ]);
  });

  it("advertises datacenters from the online host country mix", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const { body: acct } = await signup(app, env, "or.geo@example.com");
    await seedHost(store, acct.account.id, {
      id: "host_us",
      models_json: '["llama-3.1-8b-instruct"]',
      country_code: "US",
    });
    await seedHost(store, acct.account.id, {
      id: "host_de",
      models_json: '["llama-3.1-8b-instruct"]',
      country_code: "DE",
    });
    await seedHost(store, acct.account.id, {
      id: "host_offline_fr",
      models_json: '["llama-3.1-8b-instruct"]',
      country_code: "FR",
      last_heartbeat_at: NOW - OFFLINE_AFTER_MS - 1,
    });

    const res = await app.request("/openrouter/models", {}, env);
    const body = await json<OpenRouterModelDocument>(res);
    expect(body.data).toHaveLength(1);
    expect(body.data[0]!.datacenters).toEqual([
      { country_code: "DE", region: "distributed" },
      { country_code: "US", region: "distributed" },
    ]);
    expect(body.data[0]!.deployment_region).toBe("global");
  });

  it("marks a model is_ready only when it clears the reliability floor", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const { body: acctA } = await signup(app, env, "or.ready.a@example.com");
    const { body: acctB } = await signup(app, env, "or.ready.b@example.com");

    const READY_MODEL = "llama-3.1-8b-instruct";
    await seedHost(store, acctA.account.id, {
      id: "sw_1",
      trust_level: "software",
      models_json: `["${READY_MODEL}"]`,
    });
    await seedHost(store, acctA.account.id, {
      id: "sw_2",
      trust_level: "software",
      models_json: `["${READY_MODEL}"]`,
    });
    await seedHost(store, acctB.account.id, {
      id: "sw_3",
      trust_level: "software",
      models_json: `["${READY_MODEL}"]`,
    });
    await seedHost(store, acctA.account.id, {
      id: "none_1",
      trust_level: "none",
      models_json: '["gpt-oss-20b"]',
    });

    for (let i = 0; i < 20; i++) {
      await store.createJob(completedJob(`ok-${i}`, acctA.account.id, READY_MODEL));
    }

    const res = await app.request("/openrouter/models", {}, env);
    const body = await json<OpenRouterModelDocument>(res);
    const ready = body.data.find((m) => m.id === READY_MODEL)!;
    const notReady = body.data.find((m) => m.id === "gpt-oss-20b")!;
    expect(ready.is_ready).toBe(true);
    expect(notReady.is_ready).toBe(false);
  });

  it("keeps a model not ready when its 7-day success rate is below 95%", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const { body: acctA } = await signup(app, env, "or.flaky.a@example.com");
    const { body: acctB } = await signup(app, env, "or.flaky.b@example.com");
    const MODEL = "llama-3.1-8b-instruct";
    for (const [id, account] of [
      ["sw_1", acctA],
      ["sw_2", acctA],
      ["sw_3", acctB],
    ] as const) {
      await seedHost(store, account.account.id, { id, trust_level: "software", models_json: `["${MODEL}"]` });
    }
    for (let i = 0; i < 90; i++) await store.createJob(completedJob(`ok-${i}`, acctA.account.id, MODEL));
    for (let i = 0; i < 10; i++) await store.createJob(failedJob(`bad-${i}`, acctA.account.id, MODEL));

    const res = await app.request("/openrouter/models", {}, env);
    const body = await json<OpenRouterModelDocument>(res);
    expect(body.data.find((m) => m.id === MODEL)!.is_ready).toBe(false);
  });

  it("caps advertised requests at DEFAULT_API_KEY_RPM", async () => {
    expect(advertisedCapacity({ requests: 1, tokensPerMinute: 0 }).requests).toBe(1);
    expect(advertisedCapacity({ requests: DEFAULT_API_KEY_RPM, tokensPerMinute: 0 }).requests).toBe(
      DEFAULT_API_KEY_RPM,
    );
    expect(advertisedCapacity({ requests: DEFAULT_API_KEY_RPM + 50, tokensPerMinute: 0 }).requests).toBe(
      DEFAULT_API_KEY_RPM,
    );
    expect(advertisedCapacity({ requests: 10, tokensPerMinute: 9_000 }, 600, 100).tokensPerMinute).toBe(100);
    expect(advertisedCapacity({ requests: 10, tokensPerMinute: 9_000 }, 600, DEFAULT_API_KEY_TPM).tokensPerMinute).toBe(
      9_000,
    );

    const { app, env, store } = makeApp({ now: () => NOW });
    const { body: acct } = await signup(app, env, "or.cap@example.com");
    await seedHost(store, acct.account.id, {
      id: "host_big_a",
      models_json: '["llama-3.1-8b-instruct"]',
      max_concurrency: 400,
    });
    await seedHost(store, acct.account.id, {
      id: "host_big_b",
      models_json: '["llama-3.1-8b-instruct"]',
      max_concurrency: 400,
    });
    store.hostSpeeds = async () => [
      { host_id: "host_big_a", model: "llama-3.1-8b-instruct", first_ms: null, tps: 20 },
      { host_id: "host_big_b", model: "llama-3.1-8b-instruct", first_ms: null, tps: 30 },
      { host_id: "host_big_b", model: "another-model", first_ms: null, tps: 900 },
    ];
    const res = await app.request("/openrouter/models", {}, env);
    const body = await json<OpenRouterModelDocument>(res);
    const listed = body.data.find((m) => m.id === "llama-3.1-8b-instruct")!;
    expect(listed.capacity).toEqual([{ type: "concurrency", unit: "request", value: DEFAULT_API_KEY_RPM }]);
    expect(listed.output_modalities[0]).toMatchObject({ capacity: [{ type: "completion", unit: "token", per: "minute", value: 3_000 }] });
  });
});
