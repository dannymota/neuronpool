import { OFFLINE_AFTER_MS } from "@neuronpool/shared";
import { describe, expect, it } from "vitest";
import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { NeuronpoolStore } from "../storage/store";
import { startSqlite } from "../test-d1";
import { seeded } from "../test-helpers";
import type { Host } from "../types";
import { MISMATCH_PENALTY, QUARANTINE_THRESHOLD, REPUTATION_MAX, REPUTATION_START, TIMEOUT_PENALTY, type ReputationEvent } from "./reputation";

const SEEDS = Array.from({ length: Number(process.env.SIM_SEEDS ?? 30) }, (_, i) => 2_701 + i);
const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const MODELS = ["alpha-1b", "beta-3b", "gamma_7b"];
const OWNERS = ["o1", "o2", "o3", "o4", "o5"];
const EVENTS: ReputationEvent[] = ["success", "canary_pass", "mismatch", "timeout"];

type Pair = { stores: [NeuronpoolStore, NeuronpoolStore]; close(): void };

async function pair(): Promise<Pair> {
  const { d1, close } = await startSqlite();
  for (const owner of [...OWNERS, "buyer"]) await d1.prepare("INSERT INTO accounts (id, email, password_hash, created_at, updated_at) VALUES (?, ?, 'x', 1, 1)").bind(owner, `${owner}@example.com`).run();
  return { stores: [new MemoryNeuronpoolStore(), new D1Store(d1)], close };
}

async function computer(store: NeuronpoolStore, id: string, more: Partial<Host> = {}): Promise<void> {
  await store.upsertHost({ id, account_id: "o1", os: "linux", hostname: id, runner: "llamacpp", models_json: JSON.stringify([MODELS[0]]), sell_idle: 1, last_heartbeat_at: NOW, created_at: NOW - 48 * HOUR, updated_at: NOW, ...more });
}

function score(host: Host | null) {
  return { reputation: host?.reputation ?? REPUTATION_START, probation: host?.probation ?? 1, quarantined: host?.quarantined ?? 0, canary_passes: host?.canary_passes ?? 0, success_count: host?.success_count ?? 0 };
}

describe("a computer's score", () => {
  it.each(SEEDS)("moves the same way in both stores for any run of events (seed %i)", async (seed) => {
    const random = seeded(seed);
    const { stores, close } = await pair();
    try {
      const created = NOW - Math.floor(random() * 60) * HOUR;
      for (const store of stores) await computer(store, "c", { created_at: created });
      let now = NOW;
      for (let step = 0; step < 140; step++) {
        now += Math.floor(random() * 20) * 60_000;
        const roll = random();
        const event = roll < 0.55 ? "success" : roll < 0.8 ? "canary_pass" : roll < 0.9 ? "timeout" : "mismatch";
        const confirmed = event === "mismatch" && random() < 0.15;
        const done = [];
        for (const store of stores) done.push(await store.applyHostEvent("c", event, { confirmed }, now));
        expect(score(done[1]!.host)).toEqual(score(done[0]!.host));
        expect(done[1]!.quarantinedNow).toBe(done[0]!.quarantinedNow);
        const state = score(done[0]!.host);
        expect(state.reputation).toBeGreaterThanOrEqual(0);
        expect(state.reputation).toBeLessThanOrEqual(REPUTATION_MAX);
        if (state.quarantined === 0) expect(state.reputation).toBeGreaterThanOrEqual(Math.min(QUARANTINE_THRESHOLD, REPUTATION_START));
      }
      for (const store of stores) expect(await store.applyHostEvent("missing", "success", {}, now)).toBeNull();
    } finally {
      close();
    }
  });

  it.each(SEEDS)("counts every event when many land at once (seed %i)", async (seed) => {
    const random = seeded(seed);
    const { stores, close } = await pair();
    try {
      const gains = Array.from({ length: 5 + Math.floor(random() * 40) }, () => (random() < 0.7 ? "success" : "canary_pass") as ReputationEvent);
      const losses = 1 + Math.floor(random() * 6);
      const start = 60 + Math.floor(random() * 30);
      for (const store of stores) {
        await computer(store, "up");
        await computer(store, "down");
        await store.updateHostReputation("down", { reputation: start }, NOW);
        await Promise.all(gains.map((event) => store.applyHostEvent("up", event, {}, NOW)));
        await Promise.all(Array.from({ length: losses }, () => store.applyHostEvent("down", "timeout", {}, NOW)));
        const up = score(await store.getHost("up"));
        const passes = gains.filter((event) => event === "canary_pass").length;
        const successes = gains.length - passes;
        expect(up.success_count).toBe(successes);
        expect(up.canary_passes).toBe(passes);
        expect(up.reputation).toBeGreaterThanOrEqual(Math.min(REPUTATION_MAX, REPUTATION_START + 2 * passes));
        expect(up.reputation).toBeLessThanOrEqual(Math.min(REPUTATION_MAX, REPUTATION_START + 2 * passes + Math.floor(successes / 5)));
        expect(score(await store.getHost("down")).reputation).toBe(Math.max(QUARANTINE_THRESHOLD, start - TIMEOUT_PENALTY * losses));
      }
    } finally {
      close();
    }
  });

  it.each(SEEDS.slice(0, 10))("reports a stop once however many confirmed failures arrive together (seed %i)", async (seed) => {
    const random = seeded(seed);
    const { stores, close } = await pair();
    try {
      const reports = 2 + Math.floor(random() * 5);
      for (const store of stores) {
        await computer(store, "bad");
        const done = await Promise.all(Array.from({ length: reports }, () => store.applyHostEvent("bad", "mismatch", { confirmed: true }, NOW)));
        expect(done.filter((each) => each?.quarantinedNow).length).toBe(1);
        const end = score(await store.getHost("bad"));
        expect(end.quarantined).toBe(1);
        expect(end.reputation).toBe(Math.max(0, REPUTATION_START - MISMATCH_PENALTY * reports));
      }
    } finally {
      close();
    }
  });
});

describe("who is tested and who may check", () => {
  it.each(SEEDS)("is the same list in both stores (seed %i)", async (seed) => {
    const random = seeded(seed);
    const { stores, close } = await pair();
    try {
      const count = 20 + Math.floor(random() * 40);
      for (let i = 0; i < count; i++) {
        const id = `c${String(i).padStart(3, "0")}`;
        const host: Partial<Host> = {
          account_id: OWNERS[Math.floor(random() * OWNERS.length)]!,
          sell_idle: random() < 0.7 ? 1 : 0,
          last_heartbeat_at: NOW - Math.floor(random() * 2 * OFFLINE_AFTER_MS),
          models_json: JSON.stringify(MODELS.filter(() => random() < 0.5)),
          revoked_at: random() < 0.1 ? NOW : null,
        };
        const flags = { probation: random() < 0.5 ? 1 : 0, quarantined: random() < 0.1 ? 1 : 0 };
        const uncheckable = random() < 0.2 ? 1 : 0;
        const checks = random() < 0.4;
        const tested = random() < 0.6 ? NOW - Math.floor(random() * 3 * HOUR) : null;
        for (const store of stores) {
          await computer(store, id, host);
          await store.updateHostReputation(id, flags, NOW);
          if (uncheckable) await store.updateHostUnverifiable(id, 1, NOW);
          if (checks) await store.upsertVerifier({ host_id: id, account_id: host.account_id!, artifact_sha256: "a".repeat(64), backend: "cpu", quant: null, last_heartbeat_at: NOW, created_at: NOW, updated_at: NOW });
          if (tested !== null) await store.createJob({ id: `s_${id}`, buyer_account_id: "buyer", host_id: id, status: "completed", model: MODELS[0]!, stream: 0, request_json: "{}", result_json: null, error: null, prompt_tokens: 10, completion_tokens: 40, gross_microusd: 100, lease_expires_at: null, created_at: NOW, updated_at: NOW, completed_at: NOW, billable: 1 });
          if (tested !== null) await store.createShadowJob({ id: `t_${id}`, source_job_id: `s_${id}`, host_id: id, kind: "canary", verdict: null, created_at: tested, resolved_at: null, probe_job_id: null, expected: null, channel_key: null, request_json: null });
        }
      }
      for (const limit of [5, 1000]) {
        const due = [];
        for (const store of stores) due.push((await store.listHostsDueForTest(NOW - OFFLINE_AFTER_MS, NOW - HOUR, limit)).map((host) => host.id));
        expect(due[1]).toEqual(due[0]);
        if (limit === 1000) {
          for (const store of stores) {
            for (const host of await store.listHosts()) {
              const online = (host.last_heartbeat_at ?? 0) >= NOW - OFFLINE_AFTER_MS;
              const wanted = (host.unverifiable ?? 0) === 1 || ((host.probation ?? 1) === 1 && ((host.sell_idle ?? 0) === 1 || (await store.getVerifier(host.id)) !== null));
              const recent = (await store.listShadowJobsForHost(host.id, 1))[0];
              const expected = host.revoked_at == null && (host.quarantined ?? 0) !== 1 && online && wanted && !(recent && recent.created_at > NOW - HOUR);
              expect(due[0]!.includes(host.id)).toBe(expected);
            }
          }
        }
      }
      for (const model of [...MODELS, "alpha", "missing"]) {
        const counts = [];
        for (const store of stores) counts.push(await store.countCheckerAccounts(model, NOW - OFFLINE_AFTER_MS));
        expect(counts[1]).toBe(counts[0]);
      }
      expect(await stores[0].countCheckerAccounts("alpha", NOW - OFFLINE_AFTER_MS)).toBe(0);
    } finally {
      close();
    }
  });
});
