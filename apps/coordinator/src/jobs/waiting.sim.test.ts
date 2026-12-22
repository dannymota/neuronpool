import { CLOCK_SLACK_MS } from "@neuronpool/shared";
import { x25519 } from "@noble/curves/ed25519.js";
import { afterEach, describe, expect, it } from "vitest";
import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { NeuronpoolStore } from "../storage/store";
import { startD1 } from "../test-d1";
import { seeded } from "../test-helpers";
import type { Job } from "../types";
import { rememberJobPlaintext, resetStallStateForTests, waitWithFailover } from "./failover";
import type { FirstEvent, JobHub } from "./job-hub";

const MODEL = "llama-3.2-1b-instruct";
const START = 1_800_000_000_000;
const WAIT_MS = 180_000;
const FIRST_WORD_MS = 20_000;
const SLOWEST_LOOK_MS = 6_000;
const SEEDS = Array.from({ length: Number(process.env.SIM_SEEDS ?? 24) }, (_, i) => 1_401 + i);

type Ending = "mine_frees" | "another_frees" | "nobody_frees";
type Leaving = "it_leaves" | "all_leave" | "stops_sharing" | "is_removed";
type Reads = { looks: number; everyComputer: number; computerRows: number; mostRowsInALook: number };
type Outcome = { status: number; answeredBy: string | null; moves: string[]; failed: string | null; waitedMs: number; leftFor: number; freedFor: number; assigned: string; reads: Reads };

function counting(store: NeuronpoolStore, reads: Reads): NeuronpoolStore {
  let inLook = 0;
  return new Proxy(store, {
    get(target, name) {
      const real = Reflect.get(target, name, target) as unknown;
      if (typeof real !== "function") return real;
      const call = (...args: unknown[]) => (real as (...a: unknown[]) => unknown).apply(target, args);
      if (name === "listHosts") {
        return async (...args: unknown[]) => {
          reads.everyComputer += 1;
          return call(...args);
        };
      }
      if (name === "hostIdsWithRoom") {
        return async (...args: unknown[]) => {
          reads.looks += 1;
          inLook = 0;
          return call(...args);
        };
      }
      if (name === "hostsThatMayTake") {
        return async (...args: unknown[]) => {
          const rows = (await call(...args)) as unknown[];
          reads.computerRows += rows.length;
          inLook += rows.length;
          reads.mostRowsInALook = Math.max(reads.mostRowsInALook, inLook);
          return rows;
        };
      }
      return call;
    },
  });
}

async function play(seed: number, real: NeuronpoolStore, size: { mine: number; strangers: number }, ending: Ending, leaving?: Leaving): Promise<Outcome> {
  resetStallStateForTests();
  const random = seeded(seed);
  const reads: Reads = { looks: 0, everyComputer: 0, computerRows: 0, mostRowsInALook: 0 };
  const store = counting(real, reads);
  let now = START;
  let ids = 0;
  const computers: string[] = [];
  const running = new Map<string, string[]>();
  const slots = new Map<string, number>();
  const job = (id: string, more: Partial<Job>): Job => ({
    id,
    buyer_account_id: "owner",
    host_id: null,
    status: "queued",
    model: MODEL,
    stream: 1,
    request_json: "{}",
    result_json: null,
    error: null,
    prompt_tokens: null,
    completion_tokens: null,
    gross_microusd: null,
    lease_expires_at: null,
    created_at: now,
    updated_at: now,
    completed_at: null,
    billable: 0,
    ...more,
  });
  const add = async (id: string, owner: string, fill: boolean) => {
    const most = 1 + Math.floor(random() * 2);
    const key = Buffer.from(x25519.getPublicKey(new Uint8Array(32).map(() => Math.floor(random() * 256)))).toString("base64");
    await real.upsertHost({ id, account_id: owner, os: "linux", hostname: id, runner: "llamacpp", models_json: JSON.stringify([MODEL]), sell_idle: 1, max_concurrency: most, seal_pubkey: key, last_heartbeat_at: START + CLOCK_SLACK_MS, created_at: START - 86_400_000, updated_at: START });
    slots.set(id, most);
    running.set(id, []);
    if (!fill) return;
    for (let slot = 0; slot < most; slot++) {
      const held = `held_${++ids}`;
      await real.createJob(job(held, { status: "running", host_id: id, assigned_host_id: id, started_at: now }));
      running.get(id)!.push(held);
    }
  };
  for (let i = 0; i < size.mine; i++) {
    computers.push(`mine_${seed}_${i}`);
    await add(computers[i]!, "owner", true);
  }
  for (let i = 0; i < size.strangers; i++) await add(`other_${seed}_${i}`, "stranger", random() < 0.5);

  const assigned = computers[Math.floor(random() * computers.length)]!;
  const another = computers.find((id) => id !== assigned) ?? assigned;
  const freesAt = START + 4_000 + Math.floor(random() * 60_000);
  const frees = ending === "mine_frees" ? assigned : ending === "another_frees" ? another : null;
  const leavesAt = START + 1_000 + Math.floor(random() * 40_000);
  const pooled = leaving === "it_leaves" || leaving === "all_leave";
  if (pooled) for (const id of computers) await real.addPoolHost("pool", id, START);
  let left = false;
  const leave = async () => {
    left = true;
    for (const id of leaving === "all_leave" ? computers : [assigned]) {
      if (pooled) await real.removePoolHost("pool", id);
      else if (leaving === "is_removed") await real.revokeHost(id, "owner", now);
      else {
        const { created_at, ...host } = (await real.getHost(id))!;
        await real.upsertHost({ ...host, created_at, sell_idle: 0 });
      }
    }
  };
  const barred = async (id: string) => {
    const host = (await real.getHost(id))!;
    return host.revoked_at != null || (pooled ? !(await real.listPoolHosts("pool")).includes(id) : leaving === "stops_sharing" && host.sell_idle !== 1);
  };
  await real.createJob(job("waiting", { assigned_host_id: assigned, pool_id: pooled ? "pool" : null, ...(leaving === "stops_sharing" ? { billable: 1, buyer_account_id: "asker" } : { billable: 0 }) }));
  rememberJobPlaintext("waiting", { forwarded: { model: MODEL, messages: [{ role: "user", content: "hello" }] }, eligibleHostIds: [...computers], orgId: null });

  const moves: string[] = [];
  let failed: string | null = null;
  let answeredBy: string | null = null;
  let freed = false;
  let settle!: (res: Response) => void;
  const answer = new Promise<Response>((resolve) => (settle = resolve));
  const turn = async () => {
    if (leaving && !left && now >= leavesAt) await leave();
    if (frees && !freed && now >= freesAt) {
      freed = true;
      await real.updateJob(running.get(frees)!.pop()!, { status: "completed", completed_at: now }, now);
    }
    const waiting = (await real.getJob("waiting"))!;
    if (waiting.status !== "queued" || !waiting.assigned_host_id) return;
    if (moves.at(-1) !== waiting.assigned_host_id && waiting.assigned_host_id !== assigned) moves.push(waiting.assigned_host_id);
    const at = waiting.assigned_host_id;
    if ((running.get(at)?.length ?? Infinity) >= (slots.get(at) ?? 0) || (await barred(at))) return;
    running.get(at)!.push("waiting");
    await real.updateJob("waiting", { status: "running", host_id: at, started_at: now }, now);
    answeredBy = at;
  };
  const hub: JobHub = {
    wait: () => answer,
    async push() {
      return { unread: false, first: false };
    },
    async complete() {},
    async fail(_jobId: string, reason: string) {
      failed ??= reason;
      settle(Response.json({ error: reason }, { status: 504 }));
    },
    async watchFirst(_jobId: string, span: number): Promise<FirstEvent> {
      if (answeredBy) return "chunk";
      const until = now + span;
      while (now < until) {
        now = Math.min(until, now + 500);
        await turn();
        if (answeredBy) {
          settle(Response.json({ id: "waiting" }));
          return "chunk";
        }
      }
      return "timeout";
    },
    async watchEnd() {
      return "done";
    },
    async said() {
      return null;
    },
    async letGo() {
      return true;
    },
  } as JobHub;
  let watching: Promise<unknown> = Promise.resolve();
  const res = await waitWithFailover({ store, jobs: hub, jobId: "waiting", stream: true, timeoutMs: WAIT_MS, ttftMs: FIRST_WORD_MS, now: () => now, keep: (work) => void (watching = work) });
  await watching;
  return { status: res.status, answeredBy, moves, failed, waitedMs: now - START, leftFor: leaving ? now - leavesAt : 0, freedFor: now - freesAt, assigned, reads };
}

function check(outcome: Outcome, size: { mine: number }, ending: Ending, story: string) {
  expect(outcome.reads.everyComputer, story).toBe(0);
  expect(outcome.reads.mostRowsInALook, story).toBeLessThanOrEqual(2);
  expect(outcome.reads.computerRows, story).toBeLessThan(size.mine + 3 * outcome.reads.looks + 8);
  expect(outcome.reads.looks, story).toBeLessThanOrEqual(Math.ceil(outcome.waitedMs / SLOWEST_LOOK_MS) + 3);
  if (ending === "nobody_frees") {
    expect(outcome.failed, story).toBe("job_timeout");
    expect(outcome.status, story).toBe(504);
    expect(outcome.moves, story).toEqual([]);
    expect(outcome.waitedMs, story).toBe(WAIT_MS);
    return;
  }
  expect(outcome.failed, story).toBeNull();
  expect(outcome.status, story).toBe(200);
  expect(outcome.answeredBy?.startsWith("mine_"), story).toBe(true);
  expect(outcome.moves.every((id) => id.startsWith("mine_")), story).toBe(true);
  if (ending === "mine_frees") expect(outcome.moves, story).toEqual([]);
  if (ending === "another_frees") expect(outcome.moves, story).toEqual([outcome.answeredBy]);
}

describe("a question waiting in line", () => {
  afterEach(() => resetStallStateForTests());

  it.each(SEEDS)("rereads only its own computer and moves the moment another one frees (seed %i)", async (seed) => {
    const pick = seeded(seed * 7);
    const ending = (["mine_frees", "another_frees", "nobody_frees"] as const)[seed % 3]!;
    const size = { mine: 2 + Math.floor(pick() * 40), strangers: Math.floor(pick() * 30) };
    const outcome = await play(seed, new MemoryNeuronpoolStore(), size, ending);
    check(outcome, size, ending, JSON.stringify({ seed, size, ending, outcome }));
  });

  it.each(Array.from({ length: 24 }, (_, at) => 1_601 + at))("does not wait for a computer that may no longer answer it (seed %i)", async (seed) => {
    const leaving = (["it_leaves", "all_leave", "stops_sharing", "is_removed"] as const)[seed % 4]!;
    const mine = leaving !== "all_leave" && seed % 8 < 4 ? 1 : 2 + (seed % 5);
    const alone = mine === 1 || leaving === "all_leave";
    const outcome = await play(seed, new MemoryNeuronpoolStore(), { mine, strangers: 3 }, alone ? "nobody_frees" : "another_frees", leaving);
    const story = JSON.stringify({ seed, leaving, mine, outcome });
    if (alone) {
      expect(outcome.failed, story).toBe("host_barred");
      expect(outcome.leftFor, story).toBeLessThanOrEqual(SLOWEST_LOOK_MS + 1_000);
      return;
    }
    expect([outcome.failed, outcome.status], story).toEqual([null, 200]);
    expect(outcome.answeredBy, story).not.toBe(outcome.assigned);
    expect(outcome.freedFor, story).toBeLessThanOrEqual(SLOWEST_LOOK_MS + 1_000);
  });

  it.each([1_491, 1_492, 1_493])("costs the same few rows on the real database with hundreds of computers (seed %i)", async (seed) => {
    const { mf, d1 } = await startD1();
    try {
      for (const id of ["owner", "stranger"]) await d1.prepare("INSERT INTO accounts (id, email, password_hash, created_at, updated_at) VALUES (?, ?, 'x', 0, 0)").bind(id, `${id}@example.com`).run();
      let rowsRead = 0;
      let counted = false;
      const watched = (statement: D1PreparedStatement): D1PreparedStatement =>
        new Proxy(statement, {
          get(target, name) {
            const real = Reflect.get(target, name, target) as unknown;
            if (typeof real !== "function") return real;
            if (name === "bind") return (...args: unknown[]) => watched((real as (...a: unknown[]) => D1PreparedStatement).apply(target, args));
            if (name === "all" || name === "run")
              return async (...args: unknown[]) => {
                const result = (await (real as (...a: unknown[]) => Promise<D1Result>).apply(target, args)) as D1Result;
                if (counted) rowsRead += Number(result.meta?.rows_read ?? 0);
                return result;
              };
            return (...args: unknown[]) => (real as (...a: unknown[]) => unknown).apply(target, args);
          },
        });
      const db = new Proxy(d1, {
        get(target, name) {
          const real = Reflect.get(target, name, target) as unknown;
          if (name === "prepare") return (sql: string) => watched(target.prepare(sql));
          return typeof real === "function" ? (real as (...a: unknown[]) => unknown).bind(target) : real;
        },
      });
      const ending = (["mine_frees", "another_frees", "nobody_frees"] as const)[seed % 3]!;
      const size = { mine: Number(process.env.SIM_MINE ?? 120), strangers: Number(process.env.SIM_STRANGERS ?? 200) };
      const store = new D1Store(db);
      const filled = store.createJob.bind(store);
      store.createJob = async (row) => {
        if (row.id === "waiting") counted = true;
        return filled(row);
      };
      const outcome = await play(seed, store, size, ending);
      const story = JSON.stringify({ seed, size, ending, rowsRead, outcome });
      check(outcome, size, ending, story);
      const twin = await play(seed, new MemoryNeuronpoolStore(), size, ending);
      expect({ ...outcome, reads: null }, story).toEqual({ ...twin, reads: null });
      expect(rowsRead / Math.max(1, outcome.reads.looks), story).toBeLessThan(size.mine * 10);
    } finally {
      await mf.dispose();
    }
  }, 120_000);
});
