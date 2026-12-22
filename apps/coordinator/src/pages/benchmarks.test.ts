import { summarizeLatency } from "../network/latency";
import { describe, expect, it } from "vitest";
import { TRUST_LEVELS } from "@neuronpool/shared";
import { createApp } from "../app";
import { MemoryJobHub } from "../jobs/job-hub";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import { evaluateSlo } from "../network/slo";
import { makeApp, signup, testEnv } from "../test-helpers";
import type { Host, Job } from "../types";
import {
  BENCHMARKS_CACHE_CONTROL,
  evaluateBenchmarks,
} from "./benchmarks";

const NOW = 1_700_000_000_000;
const MODEL = "llama-3.1-8b-instruct";

function host(overrides: Partial<Host> & { id: string; account_id: string }): Host {
  return {
    os: "linux",
    hostname: `box-${overrides.id}`,
    runner: "llamacpp",
    models_json: JSON.stringify([MODEL]),
    sell_idle: 1,
    last_heartbeat_at: NOW,
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  } as Host;
}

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

describe("evaluateBenchmarks", () => {
  it("aggregates host TTFT/TPS EWMAs per model × trust tier and copies SLO latency/success", () => {
    const hosts = [
      host({
        id: "h_sw_a",
        account_id: "acct",
        trust_level: "software",
      }),
      host({
        id: "h_sw_b",
        account_id: "acct",
        trust_level: "software",
      }),
      host({
        id: "h_none",
        account_id: "acct",
        trust_level: "none",
      }),
      host({
        id: "h_offline",
        account_id: "acct",
        trust_level: "software",
        last_heartbeat_at: NOW - 600_000,
      }),
    ];
    const slo = evaluateSlo({
      catalog: [{ id: MODEL }],
      hosts,
      now: NOW,
      windows: {
        "7d": {
          reliability: [{ model: MODEL, completed: 2, failed: 1 }],
          latencies: summarizeLatency([
            { model: MODEL, latency_ms: 120 },
            { model: MODEL, latency_ms: 180 },
          ]),
        },
        "30d": { reliability: [{ model: MODEL, completed: 2, failed: 1 }], latencies: [] },
      },
    });

    const report = evaluateBenchmarks({
      slo,
      hosts,
      speeds: [
        { host_id: "h_sw_a", model: MODEL, first_ms: 100, tps: 40 },
        { host_id: "h_sw_b", model: MODEL, first_ms: 300, tps: 80 },
        { host_id: "h_none", model: MODEL, first_ms: 50, tps: 10 },
        { host_id: "h_offline", model: MODEL, first_ms: 9, tps: 999 },
        { host_id: "h_sw_a", model: "another-model", first_ms: 1, tps: 999 },
      ],
      now: NOW,
    });

    expect(report.sparse).toBe(false);
    expect(report.online_hosts).toBe(3);
    const model = report.models.find((m) => m.model === MODEL)!;
    expect(model.success_7d).toBeCloseTo(2 / 3);
    expect(model.latency_p50_ms).toBe(120);
    expect(model.latency_p95_ms).toBe(180);
    expect(model.online_hosts).toBe(3);
    expect(model.tiers.map((t) => t.trust)).toEqual([...TRUST_LEVELS]);

    const software = model.tiers.find((t) => t.trust === "software")!;
    expect(software.host_count).toBe(2);
    expect(software.ttft_p50_ms).toBe(100);
    expect(software.ttft_p95_ms).toBe(300);
    expect(software.tps_p50).toBe(40);

    const none = model.tiers.find((t) => t.trust === "none")!;
    expect(none.host_count).toBe(1);
    expect(none.ttft_p50_ms).toBe(50);
    expect(none.tps_p50).toBe(10);

    const hardware = model.tiers.find((t) => t.trust === "hardware")!;
    expect(hardware.host_count).toBe(0);
    expect(hardware.ttft_p50_ms).toBeNull();
    expect(hardware.tps_p50).toBeNull();
  });

  it("marks the report sparse when nothing has settled and no hosts are online", () => {
    const slo = evaluateSlo({
      catalog: [{ id: MODEL }],
      hosts: [],
      now: NOW,
      windows: {
        "7d": { reliability: [], latencies: [] },
        "30d": { reliability: [], latencies: [] },
      },
    });
    const report = evaluateBenchmarks({ slo, hosts: [], speeds: [], now: NOW });
    expect(report.sparse).toBe(true);
    expect(report.online_hosts).toBe(0);
    expect(report.models[0]!.success_7d).toBeNull();
    expect(report.models[0]!.latency_p50_ms).toBeNull();
    expect(report.models[0]!.tiers.every((t) => t.host_count === 0)).toBe(true);
  });
});

describe("GET /benchmarks", () => {
  it("is public: 200 HTML with no auth, cache-friendly", async () => {
    const { app, env } = makeApp({ now: () => NOW });
    const res = await app.request("/benchmarks", {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type") ?? "").toMatch(/text\/html/);
    expect(res.headers.get("cache-control")).toBe(BENCHMARKS_CACHE_CONTROL);
    const html = await res.text();
    expect(html).toContain("<!doctype html>");
  });

  it("does not require a session even when other pages would redirect", async () => {
    const store = new MemoryNeuronpoolStore();
    const jobs = new MemoryJobHub();
    const app = createApp({ store, jobs, now: () => NOW });
    const env = testEnv();
    const res = await app.request("/benchmarks", {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
  });

  it("renders a sparse-data fallback when there are no hosts or settled jobs", async () => {
    const { app, env } = makeApp({ now: () => NOW });
    const res = await app.request("/benchmarks", {}, env);
    expect(res.status).toBe(200);
  });

  it("renders per-model latency / TTFT / throughput / availability from existing stats", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const { body: acct } = await signup(app, env, "bench.owner@example.com");
    await store.upsertHost(
      host({
        id: "host_ok",
        account_id: acct.account.id,
        trust_level: "software",
      }),
    );
    await store.upsertHost(
      host({
        id: "host_none",
        account_id: acct.account.id,
        trust_level: "none",
      }),
    );
    store.hostSpeeds = async () => [
      { host_id: "host_ok", model: MODEL, first_ms: 250, tps: 42.5 },
      { host_id: "host_none", model: MODEL, first_ms: 80, tps: 12 },
    ];
    await completedJob(store, {
      id: "j1",
      accountId: acct.account.id,
      model: MODEL,
      createdAt: NOW - 1_000,
      latencyMs: 120,
    });
    await completedJob(store, {
      id: "j2",
      accountId: acct.account.id,
      model: MODEL,
      createdAt: NOW - 2_000,
      latencyMs: 180,
    });
    await store.createJob({
      id: "j_fail",
      buyer_account_id: acct.account.id,
      host_id: null,
      status: "failed",
      model: MODEL,
      stream: 0,
      request_json: JSON.stringify({ messages: [{ role: "user", content: "SECRET_PROMPT" }] }),
      result_json: JSON.stringify({ choices: [{ message: { content: "SECRET_RESULT" } }] }),
      error: "boom",
      prompt_tokens: 0,
      completion_tokens: 0,
      gross_microusd: null,
      lease_expires_at: null,
      created_at: NOW - 1_500,
      updated_at: NOW,
      completed_at: null,
    });

    const res = await app.request("/benchmarks", {}, env);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toMatch(/66\.7%/);
    expect(html).not.toContain("SECRET_PROMPT");
    expect(html).not.toContain("SECRET_RESULT");
    expect(html).not.toContain("host_ok");
    expect(html).not.toContain(acct.account.id);
    expect(html).not.toContain("bench.owner@example.com");
  });
});
