import { hostOnline, OFFLINE_AFTER_MS, TRUST_LEVELS } from "@neuronpool/shared";
import { describe, expect, it } from "vitest";
import { expireStale } from "../app";
import { isHostBackingOff, recordStallTimeout, resetStallStateForTests } from "../jobs/failover";
import { scoreHost } from "../jobs/scoring";
import { loadLeaderboard, loadNetworkStats, loadNetworkTotals } from "../network/public-stats";
import { runAccountDeletionTick } from "./account-deletion";
import { jobReceiptProof, RECEIPTS_A_PART, runDailyReceipts } from "../billing/chain/receipts";
import { receiptDayId, receiptLeafHex, verifyMerkleProof } from "../billing/chain/merkle";
import { CRON_GATES, type GateName, gatesDue, periodOf } from "../cron";
import { DAY_MS, EXTRA_TESTS_A_DAY, runDistributionMonitor, STATS_SETTLE_MS, utcDay } from "../integrations/distribution";
import { foldDemand, hourBucket, runDemandRollup } from "../jobs/demand";
import { shadowBuyerAccount } from "../jobs/shadow";
import { outsideFetch, timedFetch } from "../outside";
import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { NeuronpoolStore } from "../storage/store";
import { startSqlite } from "../test-d1";
import { hasModality } from "../catalog";
import { json, makeApp, seeded, signup } from "../test-helpers";
import type { Job } from "../types";
import { JOB_BODY_RETENTION_MS, JOB_ROW_RETENTION_MS, runRetentionPurge } from "./retention";

const NOW = Date.UTC(2026, 11, 21, 14, 12);
const SEEDS = Array.from({ length: Number(process.env.SIM_SEEDS ?? 12) }, (_, at) => 6_301 + at);
const MODELS = ["small", "large"];
const HOSTS = ["a", "b", "c", "d", "e"];

async function inBoth(work: (store: NeuronpoolStore, asker: string, name: string) => Promise<unknown>): Promise<unknown[]> {
  const { d1, close } = await startSqlite();
  try {
    const outcomes = [];
    for (const [name, store] of [["database", new D1Store(d1)], ["memory", new MemoryNeuronpoolStore()]] as const) {
      const asker = (await store.createAccount("asker@example.com", "x", 1)).id;
      for (const id of HOSTS) {
        const owner = (await store.createAccount(`${id}@example.com`, "x", 1)).id;
        await store.upsertHost({ id, account_id: owner, os: "linux", hostname: id, runner: "llamacpp", models_json: JSON.stringify(MODELS), sell_idle: 1, last_heartbeat_at: NOW, created_at: 1, updated_at: NOW });
      }
      outcomes.push(await work(store, asker, name));
    }
    return outcomes;
  } finally {
    close();
  }
}

const question = (id: string, asker: string, at: number, more: Partial<Job> = {}): Job => ({
  id,
  buyer_account_id: asker,
  host_id: "a",
  status: "completed",
  model: "small",
  kind: "chat",
  stream: 0,
  request_json: '{"messages":[{"role":"user","content":"private words"}]}',
  result_json: '{"choices":[{"message":{"content":"private answer"},"finish_reason":"stop"}]}',
  error: null,
  prompt_tokens: 1,
  completion_tokens: 40,
  gross_microusd: 10,
  lease_expires_at: null,
  created_at: at,
  updated_at: at,
  completed_at: at,
  pool_id: null,
  billable: 1,
  ...more,
});

describe("daily figures for each computer, simulated", () => {
  it.each(SEEDS)("count every public answer once, however the runs overlap, and an asker cannot lower a rival's standing (seed %i)", async (seed) => {
    const outcomes = await inBoth(async (store, asker, name) => {
      const random = seeded(seed);
      const pick = <T,>(from: readonly T[]) => from[Math.floor(random() * from.length)]!;
      const start = NOW - 26 * 3_600_000;
      const jobs = Array.from({ length: 900 }, (_, at) => {
        const host = pick(HOSTS);
        const refused = random() < 0.1;
        const json = random() < 0.2;
        const asked = start + Math.floor(random() * 26) * 3_600_000 + Math.floor(random() * 3) * 60_000;
        return question(`q${at}`, asker, asked, {
          completed_at: asked + Math.floor(random() * 35) * 60_000,
          host_id: host,
          model: pick(MODELS),
          completion_tokens: host === "e" ? 1 : 40 + Math.floor(random() * 200),
          billable: random() < 0.85 ? 1 : 0,
          status: random() < 0.9 ? "completed" : "failed",
          kind: random() < 0.9 ? "chat" : "image",
          request_json: json ? '{"response_format":{"type":"json_object"}}' : "{}",
          result_json: JSON.stringify({ choices: [{ message: { content: random() < 0.5 ? '{"fine":1}' : "not json" }, finish_reason: refused ? "content_filter" : "stop" }] }),
        });
      });
      const standing = async () => Promise.all(HOSTS.map(async (id) => (await store.getHost(id))!).map(async (host) => [(await host).reputation, (await host).quarantined]));
      const before = await standing();
      const waiting = [...jobs].sort((a, b) => a.created_at - b.created_at);
      const running: Job[] = [];
      const tests: string[] = [];
      const extra = new Map<string, number>();
      for (let now = start; now <= NOW + STATS_SETTLE_MS + 60_000; now += 30 * 60_000 + Math.floor(random() * 3) * 60_000) {
        while (waiting[0] && waiting[0].created_at <= now) {
          const job = waiting.shift()!;
          await store.createJob({ ...job, status: "running", completed_at: null });
          running.push(job);
        }
        for (const job of running.splice(0)) {
          if (job.completed_at! <= now) await store.updateJob(job.id, { status: job.status, completed_at: job.completed_at }, job.completed_at!);
          else running.push(job);
        }
        for (const id of HOSTS) await store.heartbeat(id, now);
        const runs = await Promise.all(Array.from({ length: 1 + Math.floor(random() * 3) }, () => runDistributionMonitor({ store, now, rng: seeded(seed) })));
        for (const run of runs) for (const id of run.tested) {
          const key = `${id} ${utcDay(now - STATS_SETTLE_MS)}`;
          extra.set(key, (extra.get(key) ?? 0) + 1);
          tests.push(id);
        }
      }
      expect([waiting.length, running.length]).toEqual([0, 0]);
      await runDistributionMonitor({ store, now: NOW + 2 * DAY_MS });
      for (const count of extra.values()) expect(count, name).toBeLessThanOrEqual(EXTRA_TESTS_A_DAY);
      expect(await standing(), name).toEqual(before);
      const figures = [];
      for (const day of [utcDay(start), utcDay(NOW), utcDay(NOW) + DAY_MS]) {
        const rows = await store.listHostStatsForDay(day);
        for (const host of HOSTS) for (const model of MODELS) {
          const mine = jobs.filter((job) => job.host_id === host && job.model === model && utcDay(job.completed_at!) === day && job.status === "completed" && job.billable === 1 && job.kind === "chat");
          const row = rows.find((one) => one.host_id === host && one.model === model);
          const wanted = {
            n_jobs: mine.length,
            length_sum: mine.reduce((sum, job) => sum + job.completion_tokens!, 0),
            refusal_n: mine.filter((job) => job.result_json!.includes("content_filter")).length,
            json_checked_n: mine.filter((job) => job.request_json.includes("json_object")).length,
            json_fail_n: mine.filter((job) => job.request_json.includes("json_object") && job.result_json!.includes("not json")).length,
          };
          if (mine.length > 0) expect(row, `${name} ${host} ${model}`).toMatchObject(wanted);
          else expect(row?.n_jobs ?? 0).toBe(0);
          figures.push(wanted);
        }
      }
      return { figures, tests, tested: tests.includes("e") };
    });
    expect(outcomes[1]).toEqual(outcomes[0]);
    expect(outcomes[0]).toMatchObject({ tested: true });
  });

  it("counts only the site's own finished tests, for the model they asked", async () => {
    const outcomes = await inBoth(async (store) => {
      const tester = (await shadowBuyerAccount(store, NOW))!.id;
      const day = utcDay(NOW);
      for (const [at, verdict] of (["pass", "mismatch", "unanswered", "pass", null] as const).entries()) {
        await store.createJob(question(`t${at}`, tester, day + at, { billable: 0, model: at === 3 ? "large" : "small" }));
        await store.createShadowJob({ id: `s${at}`, source_job_id: `t${at}`, host_id: "a", kind: "canary", verdict: null, created_at: day + at, resolved_at: null, probe_job_id: `t${at}` });
        if (verdict) expect(await store.resolveShadowJob(`s${at}`, verdict, day + at)).toMatchObject({ verdict, resolved_at: day + at });
        if (verdict) expect(await store.resolveShadowJob(`s${at}`, "pass", day + at)).toBeNull();
      }
      for (let run = 0; run < 2; run++) await store.countHostTests(day, day + DAY_MS, NOW);
      expect(await store.countDemand(0)).toEqual([]);
      return (await store.listHostStatsForDay(day)).map(({ model, n_jobs, canary_n, canary_mismatch_n }) => [model, n_jobs, canary_n, canary_mismatch_n]);
    });
    expect(outcomes).toEqual([[["large", 0, 1, 0], ["small", 0, 2, 1]], [["large", 0, 1, 0], ["small", 0, 2, 1]]]);
  });
});

describe("keeping the promise to erase, simulated", () => {
  it.each(SEEDS.slice(0, 3))("erases words after 7 days and records after 30 in one run at any volume, or over the next minutes when cut short (seed %i)", async (seed) => {
    await inBoth(async (store, asker, name) => {
      const random = seeded(seed);
      const ages = [JOB_ROW_RETENTION_MS + 1, JOB_BODY_RETENTION_MS + 1, 60_000];
      const jobs = Array.from({ length: 3_600 }, (_, at) => {
        const age = ages[at % 3]!;
        return question(`q${at}`, asker, NOW - age - Math.floor(random() * 5), { status: random() < 0.8 ? "completed" : "failed" });
      });
      for (const job of jobs) await store.createJob(job);
      const cut = seed % 2 === 0;
      let runs = 0;
      const total = { scrubbed: 0, deleted: 0 };
      for (; runs < 12; runs++) {
        const out = await runRetentionPurge({ store, now: NOW, ...(cut ? { longestMs: -1 } : {}) });
        total.scrubbed += out.scrubbed;
        total.deleted += out.deleted;
        if (out.scrubbed + out.deleted === 0) break;
      }
      expect(total, name).toEqual({ scrubbed: 1_200, deleted: 1_200 });
      expect(runs, name).toBeLessThanOrEqual(cut ? 6 : 1);
      for (const job of jobs) {
        const kept = await store.getJob(job.id);
        const age = NOW - job.created_at;
        if (age > JOB_ROW_RETENTION_MS) expect(kept, job.id).toBeNull();
        else expect(kept!.request_json.includes("private"), job.id).toBe(age < JOB_BODY_RETENTION_MS);
        if (kept && age > JOB_BODY_RETENTION_MS) expect(kept.result_json).toBeNull();
      }
      await store.createJob(question("next", asker, NOW - JOB_BODY_RETENTION_MS + 30_000));
      expect((await runRetentionPurge({ store, now: NOW + 60_000 })).scrubbed, name).toBe(1);
    });
  });
});

describe("receipts for a busy day, simulated", () => {
  it.each(SEEDS.slice(0, 2))("cover every answer under one root, also when runs are cut short and overlap (seed %i)", async (seed) => {
    const day = receiptDayId(NOW);
    const from = Date.parse(`${day}T00:00:00.000Z`);
    const roots = await inBoth(async (store, asker, name) => {
      const random = seeded(seed);
      const count = 2 * RECEIPTS_A_PART + Math.floor(random() * 300);
      const jobs = Array.from({ length: count }, (_, at) => question(`q${at}`, asker, from + Math.floor(random() * 86_000) * 1_000, { commitment: `mark-${at}`, gross_microusd: at }));
      jobs.push(question("late", asker, from - 60_000, { completed_at: from + 5, commitment: "late", gross_microusd: 3 }));
      for (const job of jobs) await store.createJob(job);
      await store.createJob(question("today", asker, from + DAY_MS + 5, { commitment: "today" }));
      const sent: string[] = [];
      let broken = true;
      const rpc = {
        store: async (root: string) => {
          if (broken) throw new Error("unreachable");
          sent.push(root);
          return { txHash: "0xabc" };
        },
      };
      let failures = 0;
      for (let run = 0; run < 8; run++) {
        if (run === 5) broken = false;
        await Promise.all([1, 2].map(() => runDailyReceipts({ store, now: NOW + run * 60_000, rpc: rpc as never, longestMs: -1 }).catch(() => (failures += 1))));
        if (run === 0) expect(await jobReceiptProof(store, jobs[0]!.id), name).toBeNull();
      }
      const row = (await store.getReceiptDay(day))!;
      expect(row, name).toMatchObject({ leaf_count: jobs.length, tx_hash: "0xabc" });
      expect(failures).toBeGreaterThan(0);
      expect(new Set(sent)).toEqual(new Set([`0x${row.root}`]));
      for (const job of [jobs[0]!, jobs.at(-1)!, ...Array.from({ length: 25 }, () => jobs[Math.floor(random() * jobs.length)]!)]) {
        const proof = (await jobReceiptProof(store, job.id))!;
        expect(proof.leaf_hash).toBe(receiptLeafHex(job.id, job.commitment!, job.gross_microusd!));
        expect(verifyMerkleProof(proof.leaf_hash, proof.proof, row.root), `${name} ${job.id}`).toBe(true);
      }
      expect(await jobReceiptProof(store, "today")).toBeNull();
      return row.root;
    });
    expect(roots[1]).toBe(roots[0]);
  });
});

describe("demand in a busy hour, simulated", () => {
  it("counts every question of the hour and keeps the rare model that nobody serves", async () => {
    const hour = hourBucket(NOW);
    const outcomes = await inBoth(async (store, asker) => {
      await store.createJob(question("rare", asker, hour, { model: "rare", status: "failed", host_id: null }));
      await store.createJob(question("rare-waiting", asker, hour - 5, { model: "rare", status: "queued", host_id: null }));
      await store.createJob(question("rare-now", asker, hour + 5, { model: "rare", status: "queued", host_id: null }));
      await store.createJob(question("served", asker, hour + 5, { model: "large", status: "running" }));
      for (let at = 0; at < 5_100; at++) await store.createJob(question(`q${at}`, asker, hour + at));
      await runDemandRollup({ store, now: NOW });
      return (await runDemandRollup({ store, now: NOW })).map(({ model, hour: asked, requests, unmet, queue_depth }) => [model, hour - asked, requests, unmet, queue_depth]);
    });
    const wanted = [["large", 0, 1, 0, 1], ["rare", 0, 2, 2, 2], ["small", 0, 5_100, 0, 0]];
    expect(outcomes.map((rows) => (rows as Array<[string, number]>).filter(([, back]) => back === 0))).toEqual([wanted, wanted]);
  });

  it.each(SEEDS)("ends with every hour's true numbers, whichever runs were missed, and counts each person turned away once an hour (seed %i)", async (seed) => {
    const first = hourBucket(NOW) - 12 * 3_600_000;
    const outcomes = await inBoth(async (store, asker, name) => {
      const random = seeded(seed);
      const jobs = Array.from({ length: 400 }, (_, at) => question(`q${at}`, asker, first + Math.floor(random() * 12 * 3_600_000), { model: random() < 0.3 ? "rare" : "small", status: random() < 0.2 ? "failed" : "completed" })).sort((a, b) => a.created_at - b.created_at);
      const away = Array.from({ length: 200 }, () => ({ model: random() < 0.5 ? "nobody-runs" : "small", at: first + Math.floor(random() * 12) * 3_600_000, who: `person-${Math.floor(random() * 6)}` }));
      for (const { model, at, who } of away) await store.noteTurnedAway(model, at, who);
      let down = 0;
      let next = 0;
      for (let now = first + 4 * 60_000; now <= NOW; now += 5 * 60_000) {
        while (jobs[next] && jobs[next]!.created_at <= now) await store.createJob(jobs[next++]!);
        if (down > 0) down -= 1;
        else if (random() < 0.08) down = Math.floor(random() * 40);
        else await runDemandRollup({ store, now });
      }
      while (jobs[next]) await store.createJob(jobs[next++]!);
      await runDemandRollup({ store, now: NOW });
      const rows = await store.listModelDemandSince(first);
      for (let hour = first; hour < NOW; hour += 3_600_000) for (const model of ["small", "rare", "nobody-runs"]) {
        const mine = jobs.filter((job) => job.model === model && hourBucket(job.created_at) === hour);
        const row = rows.find((one) => one.model === model && one.hour === hour);
        expect([row?.requests ?? 0, row?.unmet ?? 0, row?.turned_away ?? 0], `${name} ${model} ${hour}`).toEqual([
          mine.length,
          mine.filter((job) => job.status === "failed").length,
          new Set(away.filter((one) => one.model === model && one.at === hour).map((one) => one.who)).size,
        ]);
      }
      expect(foldDemand(rows).find((row) => row.model === "nobody-runs")!.unmet).toBeGreaterThan(0);
      return rows;
    });
    expect(outcomes[1]).toEqual(outcomes[0]);
  });
});

describe("outside services that never answer", () => {
  it("get a time limit on every call unless the caller sets its own", async () => {
    const seen: Array<AbortSignal | null | undefined> = [];
    const reach = (async (_input: unknown, init?: RequestInit) => {
      seen.push(init?.signal);
      return new Response("ok");
    }) as typeof fetch;
    const own = new AbortController().signal;
    for (const call of [outsideFetch({}, reach), timedFetch(reach)]) {
      await call("https://example.com/a");
      await call("https://example.com/a", { method: "POST", signal: own });
    }
    expect(seen.map((signal) => signal instanceof AbortSignal)).toEqual([true, true, true, true]);
    expect([seen[1] === own, seen[3] === own, seen[0] === own]).toEqual([true, true, false]);
  });
});

describe("upkeep that meets trouble, simulated", () => {
  it.each(SEEDS)("does each piece of work once a period, however minutes are skipped, late or doubled, and after the clock was wrong (seed %i)", async (seed) => {
    await inBoth(async (store, _asker, name) => {
      const random = seeded(seed);
      const gates = Object.keys(CRON_GATES) as GateName[];
      const done = new Map(gates.map((gate) => [gate, [] as number[]]));
      const awake: number[] = [];
      for (let minute = 0; minute < 400; minute++) {
        if (random() < 0.3) minute += Math.floor(random() * 25);
        const now = NOW + minute * 60_000 + Math.floor(random() * 60_000);
        awake.push(now);
        const ticks = await Promise.all(Array.from({ length: 1 + Math.floor(random() * 3) }, () => gatesDue(store, now)));
        for (const gate of gates) {
          const winners = ticks.filter((due) => due.has(gate)).length;
          expect(winners, `${name} ${gate} at ${minute}`).toBeLessThanOrEqual(1);
          if (winners) done.get(gate)!.push(periodOf(CRON_GATES[gate], now));
        }
      }
      for (const gate of gates) expect(done.get(gate), `${name} ${gate}`).toEqual([...new Set(awake.map((now) => periodOf(CRON_GATES[gate], now)))]);
      expect((await gatesDue(store, NOW + 900 * DAY_MS)).size).toBe(gates.length);
      expect((await gatesDue(store, NOW + DAY_MS)).size).toBe(gates.length);
      expect((await gatesDue(store, NOW + DAY_MS)).size).toBe(0);
    });
  });

  it("spreads the hour's work over different minutes", () => {
    for (const [name, gate] of Object.entries(CRON_GATES)) {
      const opens = Array.from({ length: 60 }, (_, minute) => minute).filter((minute) => {
        const now = Date.UTC(2026, 11, 21, 14, minute, 30);
        return periodOf(gate, now) !== periodOf(gate, now - 60_000);
      });
      expect(opens, name).toEqual(Array.from({ length: 60 / gate.every }, (_, turn) => gate.at + turn * gate.every));
    }
  });

  it("counts one verdict when two arrive for the same check at once", async () => {
    await inBoth(async (store, asker, name) => {
      await store.createJob(question("q", asker, NOW));
      await store.createVerifyJob({ id: "check", job_id: "q", host_id: "a", verifier_host_id: "b", model: "small", verdict: null, positions_k: 16, agreement: null, kl: null, created_at: NOW, resolved_at: null });
      const verdicts = await Promise.all((["mismatch", "pass", "mismatch"] as const).map((verdict) => store.resolveVerifyJob("check", verdict, NOW, { agreement: 0.5 })));
      expect(verdicts.filter((one) => one !== null), name).toHaveLength(1);
      expect(verdicts.find((one) => one !== null), name).toMatchObject({ resolved_at: NOW, agreement: 0.5 });
    });
  });

  it.each(SEEDS)("sends a day's receipt again until the chain has it, also days later (seed %i)", async (seed) => {
    await inBoth(async (store, asker, name) => {
      const random = seeded(seed);
      const days = Array.from({ length: 6 }, (_, back) => receiptDayId(NOW - back * DAY_MS));
      for (const [at, day] of days.entries()) if (at === 0 || random() < 0.8) await store.createJob(question(`q${at}`, asker, Date.parse(`${day}T00:00:00.000Z`) + 1_000, { commitment: `mark-${at}` }));
      const sent = new Map<number, number>();
      const rpc = (up: () => boolean) => ({ store: async (_root: string, day: number) => {
        if (!up()) throw new Error("unreachable");
        sent.set(day, (sent.get(day) ?? 0) + 1);
        return { txHash: `0x${day}` };
      } });
      for (let back = 5; back >= 0; back--) for (let run = 0; run < 3; run++) {
        if (random() < 0.4) continue;
        await runDailyReceipts({ store, now: NOW - back * DAY_MS, rpc: rpc(() => random() < 0.3) as never }).catch(() => undefined);
      }
      await runDailyReceipts({ store, now: NOW, rpc: rpc(() => true) as never });
      for (const day of days) {
        const row = await store.getReceiptDay(day);
        if (row) expect(row.tx_hash, `${name} ${day}`).toMatch(/^0x/);
      }
      expect((await store.getReceiptDay(days[0]!))?.root).toMatch(/^[0-9a-f]{64}$/);
      for (const times of sent.values()) expect(times).toBe(1);
    });
  });

  it("goes on past the one item that keeps failing", async () => {
    await inBoth(async (store) => {
      const people = await Promise.all(["one", "two", "three"].map((who) => store.createAccount(`${who}@example.com`, "x", 1)));
      for (const person of people) await store.updateAccount(person.id, { deletion_requested_at: 1, deletion_finalize_at: NOW - 1 }, NOW);
      const stuck = people[1]!.id;
      const real = store.getAccountById.bind(store);
      store.getAccountById = async (id) => {
        if (id === stuck) throw new Error("broken row");
        return real(id);
      };
      expect(await runAccountDeletionTick({ store, now: NOW })).toBe(2);
      store.getAccountById = real;
      expect(await runAccountDeletionTick({ store, now: NOW + 60_000 })).toBe(1);
    });
  });

  it("does not count silent computers as online after the clock is set back", async () => {
    await inBoth(async (store) => {
      const back = NOW - 3_600_000;
      expect(hostOnline(NOW, back)).toBe(false);
      await expireStale(store, back);
      await store.heartbeat("a", back + 50_000);
      const later = back + OFFLINE_AFTER_MS + 1_000;
      expect((await store.listHostsOnline(later - OFFLINE_AFTER_MS)).map((host) => host.id)).toEqual(["a"]);
    });
  });

  it("rests a computer that keeps stalling for ten minutes at most, and counts answers that stall together once", () => {
    resetStallStateForTests();
    for (let at = 0; at < 16; at++) expect(recordStallTimeout("together", NOW + at * 100)).toBe(0);
    for (let at = 0; at < 60; at++) {
      const now = NOW + at * 10_000;
      expect(recordStallTimeout("often", now) - now).toBeLessThanOrEqual(10 * 60_000);
    }
    expect(isHostBackingOff("often", NOW + 60 * 10_000 + 10 * 60_000)).toBe(false);
    resetStallStateForTests();
  });

  it("notes a person whose question no computer could take, once an hour, and nobody else's", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const { cookie } = await signup(app, env, "asker@example.com");
    const model = (await store.listEnabledModels()).find((one) => hasModality(one, "text"))!.id;
    const key = await app.request("/v1/api-keys", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json", Origin: env.APP_URL }, body: JSON.stringify({ name: "k" }) }, env);
    expect(key.status).toBeLessThan(300);
    const { key: secret, secret: other } = await json<{ key?: string; secret?: string }>(key);
    const withKey = (more: object = {}) =>
      app.request("/v1/chat/completions", { method: "POST", headers: { Authorization: `Bearer ${secret ?? other}`, "Content-Type": "application/json" }, body: JSON.stringify({ model, messages: [{ role: "user", content: "hi" }], ...more }) }, env);
    expect((await withKey({ messages: [] })).status).toBe(400);
    expect(await store.listModelDemandSince(0)).toEqual([]);
    for (let at = 0; at < 3; at++) expect(await json(await withKey({ route: "public" }))).toMatchObject({ error: { code: "no_hosts" } });
    expect(await store.listModelDemandSince(0)).toMatchObject([{ model, hour: hourBucket(NOW), requests: 0, unmet: 0, turned_away: 1 }]);
    await runRetentionPurge({ store, now: NOW + DAY_MS, hourly: true });
    expect(await store.listModelDemandSince(0)).toHaveLength(1);
    await runRetentionPurge({ store, now: NOW + 2 * DAY_MS + 3_600_000, hourly: true });
    expect(await store.listModelDemandSince(0)).toEqual([]);
  });

  it("ranks a better proven computer at least as high, and shows strangers only hardware of computers that passed their checks", async () => {
    await inBoth(async (store) => {
      const host = (await store.getHost("a"))!;
      const scores = TRUST_LEVELS.map((trust_level) => scoreHost({ ...host, trust_level }));
      expect([...scores].sort((a, b) => a - b)).toEqual(scores);
      const hardware_json = JSON.stringify({ ram_gb: 4_096, gpus: Array.from({ length: 16 }, () => ({ vendor: "nvidia", model: "Claimed", vram_gb: 512 })) });
      await store.upsertHost({ ...host, hardware_json, probation: 1 });
      expect((await loadNetworkTotals(store, NOW)).gpus).toBe(0);
      expect((await loadNetworkStats(store, NOW)).hardware.total_vram_gb).toBe(0);
      expect((await loadLeaderboard(store, NOW)).hosts).toEqual([]);
      await store.updateHostReputation("a", { probation: 0 }, NOW);
      expect((await loadNetworkTotals(store, NOW)).gpus).toBe(16);
    });
  });
});
