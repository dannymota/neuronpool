import { describe, expect, it } from "vitest";
import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import { startSqlite } from "../test-d1";
import { seeded } from "../test-helpers";
import type { Host, Job } from "../types";
import { type Candidate, selectHost, type Speed } from "./scoring";
import { FIRST_WORDS_MOST_MS, measureAnswer } from "./speed";

const START = 1_800_000_000_000;
const SEEDS = Array.from({ length: Number(process.env.SIM_SEEDS ?? 20) }, (_, at) => 5_201 + at);

describe("measured speed, simulated", () => {
  it.each(SEEDS)("is the same in both stores and follows only finished written answers (seed %i)", async (seed) => {
    const random = seeded(seed);
    const pick = <T,>(from: readonly T[]) => from[Math.floor(random() * from.length)]!;
    const { d1, close } = await startSqlite();
    try {
      const stores = [new D1Store(d1), new MemoryNeuronpoolStore()];
      const plan = Array.from({ length: 60 }, (_, at) => ({
        at,
        host_id: pick(["a", "b"]),
        model: pick(["small", "large"]),
        kind: random() < 0.8 ? ("chat" as const) : pick(["image", "stt"] as const),
        billable: random() < 0.6 ? 1 : 0,
        probe: random() < 0.2,
        done: random() < 0.9,
        moved: random() < 0.1,
        words: Math.floor(random() * 300),
        took: Math.floor(random() * 20_000),
        first: Math.floor(random() * 90_000),
      }));
      for (const store of stores) {
        const asker = await store.createAccount("asker@example.com", "hash", START);
        for (const id of ["a", "b"]) await store.upsertHost({ id, account_id: (await store.createAccount(`${id}@example.com`, "hash", START)).id, os: "linux", hostname: id, runner: "llamacpp", models_json: "[]", last_heartbeat_at: START, created_at: START, updated_at: START });
        for (const one of plan) {
          const id = `job-${one.at}`;
          const row: Job = { id, buyer_account_id: asker.id, host_id: one.host_id, status: one.done ? "completed" : "running", model: one.model, kind: one.kind, stream: 0, request_json: "{}", result_json: "{}", error: null, prompt_tokens: 1, completion_tokens: 9_999_999, gross_microusd: null, lease_expires_at: null, created_at: START, updated_at: START, started_at: START, completed_at: one.done ? START + one.took : null, pool_id: null, billable: one.billable, assigned_host_id: one.host_id };
          await store.createJob(row);
          if (one.moved) await store.updateJob(id, { earlier_parts: "[]" }, START);
          if (one.probe) await store.createShadowJob({ id: `test-${one.at}`, source_job_id: id, host_id: one.host_id, kind: "canary", verdict: null, created_at: START, resolved_at: null, probe_job_id: id });
          await store.recordFirstWords(id, START + one.first);
          await measureAnswer(store, id, { choices: [{ message: { content: "word".repeat(one.words) } }] }, null, START + one.took);
        }
      }
      for (const audience of ["public", "private"] as const) {
        const [database, memory] = await Promise.all(stores.map(async (store) => (await store.hostSpeeds(audience)).sort((a, b) => `${a.host_id} ${a.model}`.localeCompare(`${b.host_id} ${b.model}`))));
        expect(database!.length).toBeGreaterThan(0);
        for (const [at, row] of database!.entries()) {
          const other = memory![at]!;
          expect([row.host_id, row.model]).toEqual([other.host_id, other.model]);
          expect(row.first_ms).toBeCloseTo(other.first_ms!, 3);
          expect(row.first_ms).toBeLessThanOrEqual(FIRST_WORDS_MOST_MS);
          if (other.tps === null) expect(row.tps).toBeNull();
          else expect(row.tps).toBeCloseTo(other.tps, 3);
          let [tokens, ms] = [0, 0];
          for (const one of plan) {
            const mine = one.host_id === row.host_id && one.model === row.model && (one.billable === 1 || one.probe) === (audience === "public");
            if (mine && one.done && !one.moved && one.kind === "chat" && one.words >= 16) [tokens, ms] = [tokens * 0.9 + one.words, ms * 0.9 + Math.max(1, one.took)];
          }
          if (ms > 0) expect(row.tps).toBeCloseTo((tokens * 1_000) / ms, 3);
          else expect(row.tps).toBeNull();
        }
        const [one] = await stores[0]!.hostSpeeds(audience, { model: "small", hostIds: ["a"] });
        if (one) expect([one.host_id, one.model]).toEqual(["a", "small"]);
      }
      expect([await stores[0]!.firstAnswerToday("a", "x", 5), await stores[0]!.firstAnswerToday("a", "x", 5), await stores[0]!.firstAnswerToday("a", "x", 6)]).toEqual([true, false, true]);
      await stores[0]!.purgeHostAskers(6);
      expect([await stores[0]!.firstAnswerToday("a", "x", 5), await stores[0]!.firstAnswerToday("a", "x", 6)]).toEqual([true, false]);
    } finally {
      close();
    }
  });

  const crowd = (seed: number, slots: number, questions: number) => {
    const random = seeded(seed);
    const candidate = (id: string, speed?: Speed): Candidate => ({ host: { id, reputation: 60, trust_level: "software", quarantined: 0, max_concurrency: slots } as Host, stats: { inFlight: 0, lastAssignedAt: null }, ...(speed ? { speed } : {}) });
    const usual = Array.from({ length: 8 }, (_, at) => candidate(`usual-${at}`, { tps: 30 + random() * 60, first_ms: 1_000 }));
    const all = [...usual, candidate("boasting", { tps: 1e7, first_ms: 0 }), candidate("new"), candidate("slow-start", { tps: 60, first_ms: 60_000 })];
    const given = new Map(all.map(({ host }) => [host.id, 0]));
    for (let question = 0; question < questions; question++) {
      const id = selectHost(all)!.id;
      const { stats } = all.find(({ host }) => host.id === id)!;
      stats.inFlight += 1;
      stats.lastAssignedAt = question;
      given.set(id, given.get(id)! + 1);
    }
    return { given, usual: usual.map(({ host }) => given.get(host.id)!), story: JSON.stringify([...given]) };
  };

  it.each(SEEDS)("cannot win every question by boasting, and a new computer gets a usual share (seed %i)", (seed) => {
    const { given, usual, story } = crowd(seed, 40, 44);
    expect(given.get("boasting"), story).toBeLessThanOrEqual(16);
    expect(given.get("new"), story).toBeGreaterThanOrEqual(Math.min(...usual));
  });

  it.each(SEEDS)("is found out soon for a computer new to a pool or the network, whatever speeds the others have (seed %i)", (seed) => {
    const random = seeded(seed + 900);
    const fresh = random() < 0.5 ? "a-new" : "z-new";
    for (const audience of ["private", "public"] as const) {
      const first = 100 + Math.floor(random() * 900);
      const usual = 20 + random() * 60;
      const spread = audience === "private" ? 60 : 4;
      const real = new Map(Array.from({ length: 6 }, (_, at) => [at === 5 ? fresh : `usual-${at}`, usual + random() * spread]));
      if (random() < 0.5) real.set(fresh, 2);
      const all: Candidate[] = [...real].map(([id, tps]) => ({ host: { id, reputation: 60, trust_level: "software", quarantined: 0, max_concurrency: 4 } as Host, stats: { inFlight: 0, lastAssignedAt: null }, ...(id === fresh ? {} : { speed: { tps, first_ms: first } }) }));
      const given = new Map([...real.keys()].map((id) => [id, 0]));
      for (let question = 0; question < 200; question += 1) {
        const id = selectHost(all, audience, Math.floor(random() * 2 ** 32))!.id;
        const picked = all.find(({ host }) => host.id === id)!;
        picked.speed = { tps: real.get(picked.host.id)!, first_ms: first };
        given.set(picked.host.id, given.get(picked.host.id)! + 1);
      }
      const story = `${audience} ${JSON.stringify([...given])} ${JSON.stringify([...real])}`;
      expect(given.get(fresh), story).toBeGreaterThan(0);
      if (real.get(fresh) === 2) expect(given.get(fresh), story).toBe(1);
    }
  });

  it.each(SEEDS)("cannot win nothing for good after one slow start (seed %i)", (seed) => {
    const { given, story } = crowd(seed, 4, 33);
    expect(given.get("slow-start"), story).toBeGreaterThan(0);
  });
});
