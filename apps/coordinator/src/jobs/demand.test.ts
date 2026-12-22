import { describe, expect, it } from "vitest";
import { HOUR_MS, hourBucket, hostRamGb, modelFitsHostRam, recommendForHost, runDemandRollup, scoreRecommendations } from "./demand";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { CatalogModel } from "../catalog";
import type { Host, Job, ModelDemand } from "../types";

const NOW = 1_700_000_000_000;
const HOUR = hourBucket(NOW);

function hostRow(overrides: Partial<Host> = {}): Host {
  return {
    id: "host_1",
    account_id: "acct_1",
    os: "linux",
    hostname: "gpu1",
    runner: "llamacpp",
    models_json: '["neuronpool-tiny-chat"]',
    last_heartbeat_at: NOW,
    created_at: 1_000,
    updated_at: NOW,
    ...overrides,
  };
}

function jobRow(overrides: Partial<Job> = {}): Job {
  return {
    id: "job_1",
    buyer_account_id: "acct_1",
    host_id: "host_1",
    status: "completed",
    model: "neuronpool-tiny-chat",
    stream: 0,
    request_json: '{"messages":[{"role":"user","content":"SECRET_PROMPT"}]}',
    result_json: '{"content":"SECRET_RESPONSE"}',
    error: null,
    prompt_tokens: 10,
    completion_tokens: 20,
    gross_microusd: 100,
    lease_expires_at: null,
    created_at: NOW - 1_000,
    updated_at: NOW,
    completed_at: NOW,
    ...overrides,
  };
}

describe("demand rollup", () => {
  it("buckets timestamps to the UTC hour", () => {
    expect(hourBucket(HOUR + 1)).toBe(HOUR);
    expect(hourBucket(HOUR + HOUR_MS - 1)).toBe(HOUR);
    expect(hourBucket(HOUR + HOUR_MS)).toBe(HOUR + HOUR_MS);
  });

  it("counts per-model requests, unmet (failed/503), and live queue depth", async () => {
    const store = new MemoryNeuronpoolStore();
    const account = await store.createAccount("buyer@example.com", "pw", 1_000);
    await store.upsertHost(hostRow({ account_id: account.id, models_json: '["neuronpool-tiny-chat"]' }));

    await store.createJob(
      jobRow({
        id: "j_ok",
        buyer_account_id: account.id,
        status: "completed",
        model: "neuronpool-tiny-chat",
        created_at: HOUR + 10,
      }),
    );
    await store.createJob(
      jobRow({
        id: "j_fail",
        buyer_account_id: account.id,
        host_id: null,
        status: "failed",
        error: "http_503",
        model: "llama-3.1-8b-instruct",
        created_at: HOUR + 20,
      }),
    );
    await store.createJob(
      jobRow({
        id: "j_queued",
        buyer_account_id: account.id,
        host_id: null,
        status: "queued",
        model: "llama-3.1-8b-instruct",
        created_at: HOUR + 30,
      }),
    );
    await store.createJob(
      jobRow({
        id: "j_old",
        buyer_account_id: account.id,
        status: "failed",
        model: "llama-3.1-8b-instruct",
        created_at: HOUR - 1,
      }),
    );

    const rows = await runDemandRollup({ store, now: NOW });
    const tiny = rows.find((r) => r.model === "neuronpool-tiny-chat");
    const llama = rows.find((r) => r.model === "llama-3.1-8b-instruct" && r.hour === HOUR);
    expect(tiny).toMatchObject({ hour: HOUR, requests: 1, unmet: 0 });
    expect(llama).toMatchObject({ hour: HOUR, requests: 2, unmet: 2, queue_depth: 1 });
    expect(await store.getModelDemand("llama-3.1-8b-instruct", HOUR)).toMatchObject({
      requests: 2,
      unmet: 2,
      queue_depth: 1,
    });

    const serialized = JSON.stringify(rows);
    expect(serialized).not.toContain("SECRET_PROMPT");
    expect(serialized).not.toContain("SECRET_RESPONSE");
    expect(serialized).not.toMatch(/prompt|response/i);
  });

  it("is idempotent for the same hour when recomputed", async () => {
    const store = new MemoryNeuronpoolStore();
    const account = await store.createAccount("buyer@example.com", "pw", 1_000);
    await store.createJob(
      jobRow({ id: "j1", buyer_account_id: account.id, status: "failed", error: "no_hosts", created_at: HOUR + 5 }),
    );
    const first = await runDemandRollup({ store, now: NOW });
    const second = await runDemandRollup({ store, now: NOW + 1_000 });
    const model = first.find((r) => r.model === "neuronpool-tiny-chat")!.model;
    expect(second.find((r) => r.model === model)).toMatchObject({
      hour: HOUR,
      requests: 1,
      unmet: 1,
    });
  });
});

describe("recommendation scoring", () => {
  const tiny: CatalogModel = {
    id: "neuronpool-tiny-chat",
    family: "neuronpool",
    params_b: 0.5,
    quant: "Q4_0",
    context_len: 4096,
    min_ram_gb: 2,
    input_microusd_per_token: 1000,
    output_microusd_per_token: 2000,
    modalities_json: '["text"]',
    enabled: 1,
    created_at: 0,
  };
  const llama8: CatalogModel = {
    ...tiny,
    id: "llama-3.1-8b-instruct",
    family: "llama",
    params_b: 8,
    min_ram_gb: 8,
  };
  const qwen30: CatalogModel = {
    ...tiny,
    id: "qwen3-30b-a3b",
    family: "qwen",
    params_b: 30,
    min_ram_gb: 24,
  };

  it("reads host RAM from hardware_json and rejects models that do not fit", () => {
    expect(hostRamGb(JSON.stringify({ ram_gb: 16, gpus: [] }))).toBe(16);
    expect(hostRamGb(null)).toBe(0);
    expect(hostRamGb("{")).toBe(0);
    expect(modelFitsHostRam(8, 16)).toBe(true);
    expect(modelFitsHostRam(24, 16)).toBe(false);
    expect(modelFitsHostRam(null, 0)).toBe(true);
  });

  it("scores unmet × fits RAM × not oversupplied, ranking undersupplied models that fit", () => {
    const demand: ModelDemand[] = [
      { model: llama8.id, hour: HOUR, requests: 10, unmet: 8, queue_depth: 3, updated_at: NOW },
      { model: qwen30.id, hour: HOUR, requests: 20, unmet: 20, queue_depth: 5, updated_at: NOW },
      { model: tiny.id, hour: HOUR, requests: 4, unmet: 0, queue_depth: 0, updated_at: NOW },
    ];
    const recs = scoreRecommendations({
      demand,
      catalog: [tiny, llama8, qwen30],
      hostRamGb: 16,
      supply: new Map([
        [tiny.id, 3],
        [llama8.id, 0],
        [qwen30.id, 1],
      ]),
    });
    expect(recs.map((r) => r.model)).toEqual([llama8.id]);
    expect(recs[0]).toMatchObject({ unmet: 8, fits_ram: true, hosts_online: 0, score: 8 });
    expect(recs.find((r) => r.model === qwen30.id)).toBeUndefined();
    expect(recs.find((r) => r.model === tiny.id)).toBeUndefined();
  });

  it("prefers a zero-supply unmet model over a supplied one with the same unmet", () => {
    const demand: ModelDemand[] = [
      { model: llama8.id, hour: HOUR, requests: 6, unmet: 6, queue_depth: 1, updated_at: NOW },
      { model: tiny.id, hour: HOUR, requests: 6, unmet: 6, queue_depth: 1, updated_at: NOW },
    ];
    const recs = scoreRecommendations({
      demand,
      catalog: [tiny, llama8],
      hostRamGb: 32,
      supply: new Map([
        [tiny.id, 2],
        [llama8.id, 0],
      ]),
    });
    expect(recs[0]?.model).toBe(llama8.id);
    expect(recs[0]?.score).toBeGreaterThan(recs[1]?.score ?? 0);
  });

  it("recommendForHost picks undersupplied models that fit this host's RAM", async () => {
    const store = new MemoryNeuronpoolStore();
    const account = await store.createAccount("host@example.com", "pw", 1_000);
    const host = await store.upsertHost(
      hostRow({
        account_id: account.id,
        hardware_json: JSON.stringify({ ram_gb: 16, gpus: [] }),
        models_json: "[]",
        last_heartbeat_at: NOW,
      }),
    );
    await store.upsertHost(
      hostRow({
        id: "host_other",
        account_id: account.id,
        hostname: "gpu2",
        models_json: '["neuronpool-tiny-chat"]',
        last_heartbeat_at: NOW,
      }),
    );
    await store.saveModelDemand([{
      model: "llama-3.1-8b-instruct",
      hour: HOUR,
      requests: 5,
      unmet: 5,
      queue_depth: 2,
      updated_at: NOW,
    }]);
    await store.saveModelDemand([{
      model: "qwen3-30b-a3b",
      hour: HOUR,
      requests: 9,
      unmet: 9,
      queue_depth: 4,
      updated_at: NOW,
    }]);
    await store.saveModelDemand([{
      model: "neuronpool-tiny-chat",
      hour: HOUR,
      requests: 3,
      unmet: 0,
      queue_depth: 0,
      updated_at: NOW,
    }]);

    const recs = await recommendForHost(store, host, NOW);
    expect(recs.map((r) => r.model)).toEqual(["llama-3.1-8b-instruct"]);
    expect(recs[0]).toMatchObject({ unmet: 5, fits_ram: true, hosts_online: 0 });
    expect(JSON.stringify(recs)).not.toMatch(/SECRET_|prompt|response/i);
  });
});

