import { OFFLINE_AFTER_MS } from "@neuronpool/shared";
import { describe, expect, it } from "vitest";
import {
  SLO_SUCCESS_TARGET,
  SLO_WINDOW_KEYS,
  SLO_WINDOW_MS,
  computeNetworkSlo,
  evaluateSlo,
  percentile,
} from "./slo";
import { summarizeLatency } from "./latency";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import { json, makeApp, signup } from "../test-helpers";
import type { NetworkSlo, SloWindowInput, SloWindowKey } from "./slo";
import type { Host, Job, JobLatencySample, JobReliability } from "../types";

const NOW = 5_000_000;
const MODEL = "llama-3.1-8b-instruct";
const OTHER = "gpt-oss-20b";

const catalog = [{ id: MODEL }, { id: OTHER }];

function host(overrides: Partial<Host> & { id: string }): Host {
  return {
    account_id: `acct-${overrides.id}`,
    os: "linux",
    hostname: `box-${overrides.id}`,
    runner: "llamacpp",
    models_json: JSON.stringify([MODEL]),
    trust_level: "software",
    sell_idle: 1,
    last_heartbeat_at: NOW,
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  } as Host;
}

function samples(model: string, latencies: number[]): JobLatencySample[] {
  return latencies.map((latency_ms) => ({ model, latency_ms }));
}

function windows(input: {
  d7: { reliability?: JobReliability[]; latencies?: JobLatencySample[] };
  d30: { reliability?: JobReliability[]; latencies?: JobLatencySample[] };
}): Record<SloWindowKey, SloWindowInput> {
  return {
    "7d": { reliability: input.d7.reliability ?? [], latencies: summarizeLatency(input.d7.latencies ?? []) },
    "30d": { reliability: input.d30.reliability ?? [], latencies: summarizeLatency(input.d30.latencies ?? []) },
  };
}

describe("percentile (nearest-rank)", () => {
  it("returns null on an empty sample set", () => {
    expect(percentile([], 50)).toBeNull();
    expect(percentile([], 95)).toBeNull();
  });

  it("returns the single value for any percentile of one sample", () => {
    expect(percentile([42], 50)).toBe(42);
    expect(percentile([42], 95)).toBe(42);
  });

  it("picks the nearest-rank element for p50 and p95", () => {
    const ten = [100, 200, 300, 400, 500, 600, 700, 800, 900, 1000];
    expect(percentile(ten, 50)).toBe(500);
    expect(percentile(ten, 95)).toBe(1000);
    expect(percentile([100, 200, 300], 50)).toBe(200);
    expect(percentile([100, 200, 300], 95)).toBe(300);
  });

  it("clamps out-of-range percentiles to the endpoints", () => {
    const three = [100, 200, 300];
    expect(percentile(three, 0)).toBe(100);
    expect(percentile(three, -5)).toBe(100);
    expect(percentile(three, 100)).toBe(300);
    expect(percentile(three, 150)).toBe(300);
  });

  it("does not mutate the caller's array via internal sort", () => {
    const unsorted = [300, 100, 200];
    expect(percentile([...unsorted].sort((a, b) => a - b), 50)).toBe(200);
    expect(unsorted).toEqual([300, 100, 200]);
  });
});

describe("evaluateSlo (network + per-model)", () => {
  it("computes success rate, latency percentiles, and host availability per model", () => {
    const r = evaluateSlo({
      catalog,
      hosts: [host({ id: "h1" }), host({ id: "h2" })],
      now: NOW,
      windows: windows({
        d7: {
          reliability: [{ model: MODEL, completed: 19, failed: 1 }],
          latencies: samples(MODEL, [100, 200, 300]),
        },
        d30: {
          reliability: [{ model: MODEL, completed: 95, failed: 5 }],
          latencies: samples(MODEL, [100, 200, 300, 400, 500, 600, 700, 800, 900, 1000]),
        },
      }),
    });

    expect(r.generated_at).toBe(NOW);
    expect(r.targets).toEqual({ success_rate: SLO_SUCCESS_TARGET });
    expect(r.window_ms).toEqual({ "7d": SLO_WINDOW_MS["7d"], "30d": SLO_WINDOW_MS["30d"] });
    expect(r.online_hosts).toBe(2);

    const model = r.models.find((m) => m.model === MODEL)!;
    expect(model.online_hosts).toBe(2);

    expect(model.windows["7d"].success_rate).toBe(0.95);
    expect(model.windows["7d"].meets_success_slo).toBe(true);
    expect(model.windows["7d"].settled_jobs).toBe(20);
    expect(model.windows["7d"].latency).toEqual({ p50_ms: 200, p95_ms: 300, samples: 3 });

    expect(model.windows["30d"].success_rate).toBe(0.95);
    expect(model.windows["30d"].latency).toEqual({ p50_ms: 500, p95_ms: 1000, samples: 10 });

    expect(r.windows["7d"].success_rate).toBe(0.95);
    expect(r.windows["7d"].latency.p95_ms).toBe(300);
  });

  it("keeps 7d and 30d windows independent per model", () => {
    const r = evaluateSlo({
      catalog,
      hosts: [host({ id: "h1" })],
      now: NOW,
      windows: windows({
        d7: { reliability: [{ model: MODEL, completed: 8, failed: 2 }], latencies: samples(MODEL, [500]) },
        d30: { reliability: [{ model: MODEL, completed: 99, failed: 1 }], latencies: samples(MODEL, [100, 100]) },
      }),
    });
    const model = r.models.find((m) => m.model === MODEL)!;
    expect(model.windows["7d"].success_rate).toBeCloseTo(0.8, 10);
    expect(model.windows["7d"].meets_success_slo).toBe(false);
    expect(model.windows["30d"].success_rate).toBe(0.99);
    expect(model.windows["30d"].meets_success_slo).toBe(true);
  });

  it("flags meets_success_slo false just below 95% and true at exactly 95%", () => {
    const below = evaluateSlo({
      catalog,
      hosts: [],
      now: NOW,
      windows: windows({
        d7: { reliability: [{ model: MODEL, completed: 18, failed: 2 }] },
        d30: {},
      }),
    });
    expect(below.models.find((m) => m.model === MODEL)!.windows["7d"].meets_success_slo).toBe(false);

    const boundary = evaluateSlo({
      catalog,
      hosts: [],
      now: NOW,
      windows: windows({
        d7: { reliability: [{ model: MODEL, completed: 19, failed: 1 }] },
        d30: {},
      }),
    });
    const win = boundary.models.find((m) => m.model === MODEL)!.windows["7d"];
    expect(win.success_rate).toBe(0.95);
    expect(win.meets_success_slo).toBe(true);
  });

  it("reports null success rate + null latency and meets_success_slo false when nothing settled", () => {
    const r = evaluateSlo({ catalog, hosts: [], now: NOW, windows: windows({ d7: {}, d30: {} }) });
    for (const model of r.models) {
      for (const key of SLO_WINDOW_KEYS) {
        expect(model.windows[key].success_rate).toBeNull();
        expect(model.windows[key].settled_jobs).toBe(0);
        expect(model.windows[key].meets_success_slo).toBe(false);
        expect(model.windows[key].latency).toEqual({ p50_ms: null, p95_ms: null, samples: 0 });
      }
      expect(model.online_hosts).toBe(0);
    }
    expect(r.online_hosts).toBe(0);
  });

  it("counts only online hosts advertising the model toward availability", () => {
    const hosts = [
      host({ id: "h1", models_json: JSON.stringify([MODEL]) }),
      host({ id: "h2", models_json: JSON.stringify([MODEL]) }),
      host({ id: "h3", models_json: JSON.stringify([OTHER]) }),
      host({ id: "h_off", models_json: JSON.stringify([MODEL]), last_heartbeat_at: NOW - OFFLINE_AFTER_MS - 1 }),
    ];
    const r = evaluateSlo({ catalog, hosts, now: NOW, windows: windows({ d7: {}, d30: {} }) });
    expect(r.models.find((m) => m.model === MODEL)!.online_hosts).toBe(2);
    expect(r.models.find((m) => m.model === OTHER)!.online_hosts).toBe(1);
    expect(r.online_hosts).toBe(3);
  });

  it("aggregates the network across all models", () => {
    const r = evaluateSlo({
      catalog,
      hosts: [],
      now: NOW,
      windows: windows({
        d7: {
          reliability: [
            { model: MODEL, completed: 10, failed: 0 },
            { model: OTHER, completed: 5, failed: 5 },
          ],
          latencies: [...samples(MODEL, [100, 300]), ...samples(OTHER, [200, 400])],
        },
        d30: {},
      }),
    });
    expect(r.windows["7d"].completed_jobs).toBe(15);
    expect(r.windows["7d"].failed_jobs).toBe(5);
    expect(r.windows["7d"].success_rate).toBe(0.75);
    expect(r.windows["7d"].meets_success_slo).toBe(false);
    expect(r.windows["7d"].latency).toEqual({ p50_ms: 200, p95_ms: 400, samples: 4 });
  });
});

async function completedJob(
  store: MemoryNeuronpoolStore,
  overrides: { id: string; accountId: string; model: string; createdAt: number; latencyMs: number },
): Promise<void> {
  const job: Job = {
    id: overrides.id,
    buyer_account_id: overrides.accountId,
    host_id: null,
    status: "completed",
    model: overrides.model,
    stream: 0,
    request_json: "{}",
    result_json: null,
    error: null,
    prompt_tokens: 1,
    completion_tokens: 1,
    gross_microusd: 100,
    lease_expires_at: null,
    created_at: overrides.createdAt,
    updated_at: overrides.createdAt + overrides.latencyMs,
    completed_at: overrides.createdAt + overrides.latencyMs,
  };
  await store.createJob(job);
}

describe("computeNetworkSlo (over the store)", () => {
  it("reads live hosts + windowed job outcomes and computes SLOs", async () => {
    const store = new MemoryNeuronpoolStore();
    const acct = await store.createAccount("a@example.com", "pw", NOW);
    await store.upsertHost(host({ id: "h1", account_id: acct.id, models_json: JSON.stringify([MODEL]) }));

    await completedJob(store, { id: "j1", accountId: acct.id, model: MODEL, createdAt: NOW - 1_000, latencyMs: 100 });
    await completedJob(store, { id: "j2", accountId: acct.id, model: MODEL, createdAt: NOW - 2_000, latencyMs: 200 });
    await completedJob(store, { id: "j3", accountId: acct.id, model: MODEL, createdAt: NOW - 3_000, latencyMs: 300 });

    await completedJob(store, {
      id: "j_old",
      accountId: acct.id,
      model: MODEL,
      createdAt: NOW - 8 * 24 * 60 * 60 * 1000,
      latencyMs: 900,
    });
    await store.createJob({
      id: "j_fail",
      buyer_account_id: acct.id,
      host_id: null,
      status: "failed",
      model: MODEL,
      stream: 0,
      request_json: "{}",
      result_json: null,
      error: "boom",
      prompt_tokens: 0,
      completion_tokens: 0,
      gross_microusd: null,
      lease_expires_at: null,
      created_at: NOW - 1_500,
      updated_at: NOW,
      completed_at: null,
    });
    await completedJob(store, {
      id: "j_ancient",
      accountId: acct.id,
      model: MODEL,
      createdAt: NOW - SLO_WINDOW_MS["30d"] - 1,
      latencyMs: 50,
    });

    const r = await computeNetworkSlo(store, NOW);
    expect(r.online_hosts).toBe(1);
    const model = r.models.find((m) => m.model === MODEL)!;
    expect(model.online_hosts).toBe(1);

    expect(model.windows["7d"].completed_jobs).toBe(3);
    expect(model.windows["7d"].failed_jobs).toBe(1);
    expect(model.windows["7d"].success_rate).toBe(0.75);
    expect(model.windows["7d"].latency).toEqual({ p50_ms: 200, p95_ms: 300, samples: 3 });

    expect(model.windows["30d"].completed_jobs).toBe(4);
    expect(model.windows["30d"].failed_jobs).toBe(1);
    expect(model.windows["30d"].success_rate).toBe(0.8);
    expect(model.windows["30d"].latency.samples).toBe(4);
    expect(model.windows["30d"].latency.p95_ms).toBe(900);
  });

  it("reports an empty, not-met SLO on an empty network", async () => {
    const store = new MemoryNeuronpoolStore();
    const r = await computeNetworkSlo(store, NOW);
    expect(r.online_hosts).toBe(0);
    for (const key of SLO_WINDOW_KEYS) {
      expect(r.windows[key].success_rate).toBeNull();
      expect(r.windows[key].meets_success_slo).toBe(false);
    }
    expect(r.models.length).toBeGreaterThan(0);
    expect(r.models.every((m) => m.online_hosts === 0)).toBe(true);
  });
});

describe("GET /v1/slo", () => {
  it("serves the SLO report, caches 60s, and stays pseudonymized", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const { body: acct } = await signup(app, env, "slo.a@example.com");
    await store.upsertHost(host({ id: "h1", account_id: acct.account.id, models_json: JSON.stringify([MODEL]) }));
    await completedJob(store, { id: "j1", accountId: acct.account.id, model: MODEL, createdAt: NOW - 1_000, latencyMs: 150 });

    const res = await app.request("/v1/slo", {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=60");

    const body = await json<NetworkSlo>(res);
    expect(body.generated_at).toBe(NOW);
    expect(body.targets).toEqual({ success_rate: SLO_SUCCESS_TARGET });
    expect(body.online_hosts).toBe(1);
    const model = body.models.find((m) => m.model === MODEL)!;
    expect(model.online_hosts).toBe(1);
    expect(model.windows["7d"].completed_jobs).toBe(1);
    expect(model.windows["7d"].latency).toEqual({ p50_ms: 150, p95_ms: 150, samples: 1 });

    const raw = JSON.stringify(body);
    expect(raw).not.toContain("h1");
    expect(raw).not.toContain(acct.account.id);
    expect(raw).not.toContain("acct-h1");
  });
});
