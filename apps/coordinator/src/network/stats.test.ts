import { OFFLINE_AFTER_MS } from "@neuronpool/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../app";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { PublicNetworkStats } from "./public-stats";
import { readStatsSeries, recordNetworkStatsSample, recordStatsSample, SERIES_MINUTE_MS } from "./public-stats";
import { json, makeApp, signup, testEnv } from "../test-helpers";
import type { Bindings, Host } from "../types";

const NOW = 5_000_000;

class FakeKV {
  store = new Map<string, string>();
  puts = 0;
  async get(key: string): Promise<string | null> {
    return this.store.get(key) ?? null;
  }
  async put(key: string, value: string): Promise<void> {
    this.puts += 1;
    this.store.set(key, value);
  }
}

const THROWING_KV = {
  get() {
    throw new Error("kv down");
  },
  put() {
    throw new Error("kv down");
  },
} as unknown as Bindings["STATS_KV"];

type HostSeed = Partial<Host> & { id: string };

async function seedHost(
  store: { upsertHost: (h: Host) => Promise<Host> },
  accountId: string,
  seed: HostSeed,
): Promise<void> {
  await store.upsertHost({
    sell_idle: 1,
    probation: 0,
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

function hardware(gpus: Array<{ vendor?: string; model?: string; vram_gb?: number }>, arch = "x64"): string {
  return JSON.stringify({ arch, cpu: "Test CPU", ram_gb: 32, gpus });
}

describe("public /v1/stats aggregate", () => {
  it("returns an all-zero, PII-free payload for an empty network", async () => {
    const { app, env } = makeApp({ now: () => NOW });
    const res = await app.request("/v1/stats", {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=60");
    const body = await json<PublicNetworkStats>(res);
    expect(body.online_hosts).toBe(0);
    expect(body.total_hosts).toBe(0);
    expect(body.hardware).toEqual({
      gpu_count: 0,
      total_vram_gb: 0,
      cpu_only_hosts: 0,
      chips: [],
      vram_buckets: [],
    });
    expect(body.models).toEqual([]);
    expect(body.series).toEqual([]);
    expect(Object.keys(body).sort()).toEqual(["hardware", "models", "online_hosts", "series", "total_hosts"]);
  });

  it("aggregates online hosts, hardware inventory, and per-model provider counts without leaking identity", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const { body: acct } = await signup(app, env, "stats.owner@example.com");

    await seedHost(store, acct.account.id, {
      id: "host_gpu_a",
      hostname: "secret-rig-a",
      models_json: '["neuronpool-tiny-chat","llama-3.1-8b-instruct"]',
      hardware_json: hardware([{ vendor: "nvidia", model: "NVIDIA GeForce RTX 4090", vram_gb: 24 }]),
    });
    await seedHost(store, acct.account.id, {
      id: "host_gpu_b",
      hostname: "secret-rig-b",
      models_json: '["neuronpool-tiny-chat"]',
      hardware_json: hardware([{ vendor: "nvidia", model: "NVIDIA GeForce RTX 4090", vram_gb: 24 }]),
    });
    await seedHost(store, acct.account.id, {
      id: "host_gpu_c",
      hostname: "secret-rig-c",
      models_json: '["llama-3.1-8b-instruct"]',
      hardware_json: hardware([{ vendor: "apple", model: "Apple M2 Max", vram_gb: 64 }], "arm64"),
    });
    await seedHost(store, acct.account.id, {
      id: "host_cpu",
      hostname: "secret-cpu",
      models_json: '["neuronpool-tiny-chat"]',
      hardware_json: hardware([], "arm64"),
    });
    await seedHost(store, acct.account.id, {
      id: "host_offline",
      hostname: "secret-offline",
      models_json: '["neuronpool-tiny-chat"]',
      hardware_json: hardware([{ vendor: "nvidia", model: "NVIDIA GeForce RTX 3090", vram_gb: 24 }]),
      last_heartbeat_at: NOW - OFFLINE_AFTER_MS - 1,
    });

    const res = await app.request("/v1/stats", {}, env);
    const body = await json<PublicNetworkStats>(res);

    expect(body.online_hosts).toBe(4);
    expect(body.total_hosts).toBe(5);
    expect(body.hardware.gpu_count).toBe(3);
    expect(body.hardware.total_vram_gb).toBe(24 + 24 + 64);
    expect(body.hardware.cpu_only_hosts).toBe(1);
    expect(body.hardware.chips).toEqual([
      { chip: "NVIDIA GeForce RTX 4090", count: 2 },
      { chip: "Apple M2 Max", count: 1 },
    ]);
    expect(body.hardware.vram_buckets).toEqual([
      { bucket: "24-47", count: 2 },
      { bucket: "48+", count: 1 },
    ]);
    expect(body.models).toEqual([
      { model: "neuronpool-tiny-chat", providers: 3 },
      { model: "llama-3.1-8b-instruct", providers: 2 },
    ]);

    const leaked = JSON.stringify(body);
    for (const secret of [
      "stats.owner@example.com",
      "host_gpu_a",
      "host_gpu_b",
      "host_gpu_c",
      "host_cpu",
      "secret-rig-a",
      "secret-rig-b",
      "secret-cpu",
      "secret-offline",
      acct.account.id,
    ]) {
      expect(leaked).not.toContain(secret);
    }
  });
});

describe("KV ring buffer time series", () => {
  it("appends one minute-aligned sample per request and drops samples past 30 min", async () => {
    const kv = new FakeKV();
    const store = new MemoryNeuronpoolStore();
    let now = 60 * SERIES_MINUTE_MS;
    const app = createApp({ store, now: () => now });
    const env = testEnv({ STATS_KV: kv as unknown as Bindings["STATS_KV"] });

    await seedHost(store, "acct_series", { id: "series_host", last_heartbeat_at: now });

    const first = await json<PublicNetworkStats>(await app.request("/v1/stats", {}, env));
    expect(first.series).toEqual([{ t: now, online_hosts: 1, gpu_count: 0 }]);

    const putsAfterFirst = kv.puts;
    const again = await json<PublicNetworkStats>(await app.request("/v1/stats", {}, env));
    expect(again.series).toEqual(first.series);
    expect(kv.puts).toBe(putsAfterFirst);

    now += SERIES_MINUTE_MS;
    const second = await json<PublicNetworkStats>(await app.request("/v1/stats", {}, env));
    expect(second.series.map((s) => s.t)).toEqual([now - SERIES_MINUTE_MS, now]);

    now += 40 * SERIES_MINUTE_MS;
    await seedHost(store, "acct_series", { id: "series_host", last_heartbeat_at: now });
    const later = await json<PublicNetworkStats>(await app.request("/v1/stats", {}, env));
    expect(later.series).toEqual([{ t: now, online_hosts: 1, gpu_count: 0 }]);
  });

  it("cron tick records a sample with no HTTP request; the request-time write dedupes against it", async () => {
    const kv = new FakeKV();
    const store = new MemoryNeuronpoolStore();
    const now = 200 * SERIES_MINUTE_MS;
    await seedHost(store, "acct_cron", {
      id: "cron_host",
      last_heartbeat_at: now,
      hardware_json: hardware([{ vendor: "nvidia", model: "RTX", vram_gb: 8 }]),
    });

    await recordNetworkStatsSample(store, kv as unknown as Bindings["STATS_KV"], now);
    expect(await readStatsSeries(kv as unknown as Bindings["STATS_KV"], now)).toEqual([{ t: now, online_hosts: 1, gpu_count: 1 }]);
    expect(kv.puts).toBe(1);

    const app = createApp({ store, now: () => now });
    const env = testEnv({ STATS_KV: kv as unknown as Bindings["STATS_KV"] });
    const body = await json<PublicNetworkStats>(await app.request("/v1/stats", {}, env));
    expect(body.series).toEqual([{ t: now, online_hosts: 1, gpu_count: 1 }]);
    expect(kv.puts).toBe(1);

    await expect(recordNetworkStatsSample(store, undefined, now)).resolves.toBeUndefined();
  });

  it("never keeps more than 30 samples in the buffer", async () => {
    const kv = new FakeKV();
    let now = 100 * SERIES_MINUTE_MS;
    for (let i = 0; i < 45; i++) {
      await recordStatsSample(kv as unknown as Bindings["STATS_KV"], now, { online_hosts: i, gpu_count: 0 });
      now += SERIES_MINUTE_MS;
    }
    const series = await readStatsSeries(kv as unknown as Bindings["STATS_KV"], now - SERIES_MINUTE_MS);
    expect(series.length).toBe(30);
    for (let i = 1; i < series.length; i++) {
      expect(series[i]!.t).toBe(series[i - 1]!.t + SERIES_MINUTE_MS);
    }
  });

  it("returns an empty series when KV is unbound", async () => {
    const { app, env } = makeApp({ now: () => NOW });
    expect(env.STATS_KV).toBeUndefined();
    const body = await json<PublicNetworkStats>(await app.request("/v1/stats", {}, env));
    expect(body.series).toEqual([]);
  });

  it("stays up (200, empty series) when KV get/put throw", async () => {
    const store = new MemoryNeuronpoolStore();
    const app = createApp({ store, now: () => NOW });
    const env = testEnv({ STATS_KV: THROWING_KV });
    await seedHost(store, "acct_resilient", { id: "resilient_host", last_heartbeat_at: NOW });
    const res = await app.request("/v1/stats", {}, env);
    expect(res.status).toBe(200);
    const body = await json<PublicNetworkStats>(res);
    expect(body.online_hosts).toBe(1);
    expect(body.series).toEqual([]);
  });

  it("helpers ignore an unbound namespace", async () => {
    await expect(readStatsSeries(undefined, NOW)).resolves.toEqual([]);
    await expect(recordStatsSample(undefined, NOW, { online_hosts: 3, gpu_count: 1 })).resolves.toBeUndefined();
  });
});

describe("leaderboard, network totals, and landing counters", () => {
  it("ranks pseudonymized hosts by capacity and pools by online hosts without leaking ids", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const { body: acct } = await signup(app, env, "board.owner@example.com");

    await seedHost(store, acct.account.id, {
      id: "raw_host_apple",
      hostname: "raw-apple-box",
      models_json: '["neuronpool-tiny-chat","llama-3.1-8b-instruct"]',
      hardware_json: hardware([{ vendor: "apple", model: "Apple M2 Max", vram_gb: 64 }], "arm64"),
    });
    await seedHost(store, acct.account.id, {
      id: "raw_host_nvidia",
      hostname: "raw-nvidia-box",
      models_json: '["neuronpool-tiny-chat"]',
      hardware_json: hardware([{ vendor: "nvidia", model: "NVIDIA GeForce RTX 4090", vram_gb: 24 }]),
    });
    await seedHost(store, acct.account.id, {
      id: "raw_host_cpu",
      hostname: "raw-cpu-box",
      models_json: '["neuronpool-tiny-chat"]',
      hardware_json: hardware([], "arm64"),
    });
    await seedHost(store, acct.account.id, {
      id: "raw_host_offline",
      hostname: "raw-offline-box",
      hardware_json: hardware([{ vendor: "nvidia", model: "NVIDIA GeForce RTX 4090", vram_gb: 24 }]),
      last_heartbeat_at: NOW - OFFLINE_AFTER_MS - 1,
    });

    await store.createPool({
      id: "raw_pool_big",
      owner_account_id: acct.account.id,
      name: "Big Pool",
      routing_mode: "prefer-pool",
      allow_public_spend: 0,
      created_at: NOW,
      updated_at: NOW,
    });
    await store.createPool({
      id: "raw_pool_small",
      owner_account_id: acct.account.id,
      name: "Small Pool",
      routing_mode: "prefer-pool",
      allow_public_spend: 0,
      created_at: NOW,
      updated_at: NOW,
    });
    await store.addPoolHost("raw_pool_big", "raw_host_apple", NOW);
    await store.addPoolHost("raw_pool_big", "raw_host_nvidia", NOW);
    await store.addPoolHost("raw_pool_small", "raw_host_cpu", NOW);

    const res = await app.request("/v1/leaderboard", {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=300");
    const board = await json<{
      hosts: Array<{ id: string; os: string; runner: string; gpus: number; vram_gb: number; models: number }>;
      pools: Array<{ id: string; hosts_online: number; hosts_total: number }>;
    }>(res);

    expect(board.hosts.map((h) => h.vram_gb)).toEqual([64, 24, 0]);
    expect(board.hosts).toHaveLength(3);
    for (const h of board.hosts) expect(h.id).toMatch(/^host-[0-9a-f]{8}$/);
    expect(board.hosts[0]).toMatchObject({ gpus: 1, vram_gb: 64, models: 2 });

    expect(board.pools.map((p) => ({ o: p.hosts_online, t: p.hosts_total }))).toEqual([
      { o: 2, t: 2 },
      { o: 1, t: 1 },
    ]);
    for (const p of board.pools) expect(p.id).toMatch(/^pool-[0-9a-f]{8}$/);

    const leaked = JSON.stringify(board);
    for (const secret of [
      "board.owner@example.com",
      "raw_host_apple",
      "raw_host_nvidia",
      "raw_host_cpu",
      "raw_host_offline",
      "raw-apple-box",
      "raw-nvidia-box",
      "raw_pool_big",
      "raw_pool_small",
      "Big Pool",
      "Small Pool",
      acct.account.id,
    ]) {
      expect(leaked).not.toContain(secret);
    }
  });

  it("clamps the leaderboard limit", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const { body: acct } = await signup(app, env, "limit.owner@example.com");
    for (let i = 0; i < 5; i++) {
      await seedHost(store, acct.account.id, {
        id: `limit_host_${i}`,
        hardware_json: hardware([{ vendor: "nvidia", model: "RTX", vram_gb: 8 + i }]),
      });
    }
    const limited = await json<{ hosts: unknown[] }>(await app.request("/v1/leaderboard?limit=2", {}, env));
    expect(limited.hosts).toHaveLength(2);
    const defaulted = await json<{ hosts: unknown[] }>(await app.request("/v1/leaderboard?limit=abc", {}, env));
    expect(defaulted.hosts).toHaveLength(5);
  });

  it("reports headline network totals", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const { body: acct } = await signup(app, env, "totals.owner@example.com");
    await seedHost(store, acct.account.id, {
      id: "totals_host",
      models_json: '["neuronpool-tiny-chat","llama-3.1-8b-instruct"]',
      hardware_json: hardware([{ vendor: "nvidia", model: "RTX 4090", vram_gb: 24 }]),
    });
    await store.createPool({
      id: "totals_pool",
      owner_account_id: acct.account.id,
      name: "P",
      routing_mode: "prefer-pool",
      allow_public_spend: 0,
      created_at: NOW,
      updated_at: NOW,
    });

    const res = await app.request("/v1/network/totals", {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=60");
    const totals = await json<Record<string, number>>(res);
    expect(totals).toEqual({
      online_hosts: 1,
      total_hosts: 1,
      pools: 1,
      gpus: 1,
      total_vram_gb: 24,
      models_available: 2,
    });
    expect(JSON.stringify(totals)).not.toContain("totals.owner@example.com");
  });

  it("renders landing live counters wired to /v1/network/totals without server-rendered counts", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const { body: acct } = await signup(app, env, "counter.owner@example.com");
    await seedHost(store, acct.account.id, { id: "counter_host" });

    const landing = await (await app.request("/", {}, env)).text();
    expect(landing).not.toContain(">1</p>");
    expect(landing).not.toContain("counter.owner@example.com");
    expect(landing).not.toContain("counter_host");
  });
});
