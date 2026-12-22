import { HOST_EARN_HELD_REASON } from "@neuronpool/shared";
import { describe, expect, it } from "vitest";
import { hostHeldBalance } from "../billing/metering";
import { PROBATION_MIN_AGE_MS, PROBATION_MIN_PASSES, REPUTATION_START } from "../hosts/reputation";
import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { NeuronpoolStore } from "../storage/store";
import { startSqlite } from "../test-d1";
import { json, makeApp, seeded, signup } from "../test-helpers";
import type { Host, Job, TokenLogprob } from "../types";
import { completeShadowProbe, failShadowProbe, runShadowSampler, testHost } from "./shadow";
import { CHECK_EXPIRY_MS, completeVerifyProbe, D1_BLOB_MAX, leaseVerifyJob } from "./verify";

const MODEL = "llama-3.2-1b-instruct";
const SEEDS = Array.from({ length: Number(process.env.SIM_SEEDS ?? 8) }, (_, i) => 9_100 + i);
const MINUTE = 60_000;

type Engine = "honest" | "other_model" | "silent" | "no_ids" | "other_words" | "emoji";
type Checker = "honest" | "other_model" | "empty";

type World = { store: NeuronpoolStore; random: () => number; now: number; ids: number };

function world(seed: number, store: NeuronpoolStore = new MemoryNeuronpoolStore()): World {
  return { store, random: seeded(seed), now: 1_800_000_000_000, ids: 0 };
}

async function computer(w: World, id: string, owner: string, more: Partial<Host> = {}): Promise<Host> {
  await w.store.upsertHost({
    id,
    account_id: owner,
    os: "linux",
    hostname: id,
    runner: "llamacpp",
    models_json: JSON.stringify([MODEL]),
    sell_idle: 1,
    last_heartbeat_at: w.now,
    created_at: w.now - 30 * 24 * 60 * MINUTE,
    updated_at: w.now,
    ...more,
  });
  return (await w.store.getHost(id))!;
}

async function checker(w: World, id: string, owner: string, proven = true): Promise<Host> {
  await computer(w, id, owner, { sell_idle: 0 });
  await w.store.upsertVerifier({ host_id: id, account_id: owner, artifact_sha256: "a".repeat(64), backend: "cpu", quant: null, last_heartbeat_at: w.now, created_at: w.now, updated_at: w.now });
  if (proven) await w.store.updateHostReputation(id, { probation: 0, canary_passes: PROBATION_MIN_PASSES }, w.now);
  return (await w.store.getHost(id))!;
}

function hash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
}

function truth(question: string, position: number, model: string, noise: () => number): TokenLogprob {
  const pick = seeded(hash(`${model}|${question}|${position}`));
  const raw = Array.from({ length: 5 }, () => 0.2 + pick() * 4).sort((a, b) => b - a);
  raw[0] = raw[0]! + (pick() < 0.7 ? 2 : 0.2);
  const total = Math.log(raw.reduce((sum, x) => sum + Math.exp(x), 0)) + 0.05;
  const top = raw.map((x, rank) => ({ token: `t${rank}`, token_id: 100 + rank * 40_000 + Math.floor(pick() * 30_000), logprob: x - total + (noise() - 0.5) * 0.06 }));
  return { token: top[0]!.token, token_id: top[0]!.token_id, logprob: top[0]!.logprob, top };
}

function questionOf(job: Job): string {
  const parsed = JSON.parse(job.request_json) as { messages: Array<{ content: string }> };
  return parsed.messages.at(-1)!.content;
}

const WORDS = "The harbor opens at six and the first boat leaves soon after.";

async function reply(w: World, host: Host, job: Job, engine: Engine, streamed: boolean, length?: number, widest = 0): Promise<Job> {
  const tokens = length ?? 24 + Math.floor(w.random() * 60);
  const question = questionOf(job);
  const count = engine === "emoji" ? tokens - 3 - Math.floor(w.random() * 9) : streamed ? tokens - 1 : tokens;
  const said = engine === "other_words" ? "Entirely different text that the numbers never produced." : engine === "emoji" ? `${WORDS} \u{1F41D}\u{1F36F}` : WORDS;
  const spelled = engine === "other_words" ? WORDS : said;
  const rows = Array.from({ length: count }, (_, i) => ({ ...truth(question, i, engine === "other_model" ? "small" : MODEL, w.random), token: spelled.slice(Math.floor((i * spelled.length) / count), Math.floor(((i + 1) * spelled.length) / count)) }));
  if (widest > 0) for (const row of rows) for (const t of row.top) t.token = t.token.padEnd(widest, "~");
  const logprobs = engine === "silent" ? null : engine === "no_ids" ? rows.map((row) => ({ token: row.token, logprob: row.logprob, top: row.top.map((t) => ({ token: t.token, logprob: t.logprob })) })) : rows;
  const body = { logprobs, result: { choices: [{ message: { content: said } }] } };
  const done = (await w.store.updateJob(job.id, { status: "completed", host_id: host.id, completion_tokens: tokens, prompt_tokens: 12, completed_at: w.now, result_json: JSON.stringify(body.result) }, w.now))!;
  await completeShadowProbe({ store: w.store, job: done, body, now: w.now, rng: w.random });
  return done;
}

async function online(w: World): Promise<void> {
  for (const each of await w.store.listHosts()) await w.store.heartbeat(each.id, w.now);
}

async function answer(w: World, host: Host, engine: Engine, streamed: boolean): Promise<Job | null> {
  await online(w);
  const test = await testHost({ store: w.store, host: (await w.store.getHost(host.id))!, model: MODEL, now: w.now, rng: w.random });
  if (!test?.probe_job_id) return null;
  return reply(w, host, (await w.store.getJob(test.probe_job_id))!, engine, streamed);
}

const TRIES = 40;

async function check(w: World, by: Host, kind: Checker, tries = TRIES): Promise<string | null> {
  for (let slot = 0; slot < tries; slot++) {
    await online(w);
    const work = await leaseVerifyJob(w.store, (await w.store.getHost(by.id))!, w.now);
    if (work) {
      const question = (work.messages.at(-1) as { content: string }).content;
      const rows = kind === "empty" ? [] : work.positions.map((i) => truth(question, i, kind === "other_model" ? "small" : MODEL, w.random));
      const resolved = await completeVerifyProbe({ store: w.store, verifyId: work.probe.id, verifierLogprobs: rows, now: w.now });
      return resolved?.verdict ?? null;
    }
    w.now += MINUTE;
  }
  return null;
}

async function hold(w: World, host: Host, amount: number): Promise<void> {
  const id = `paid_${(w.ids += 1)}`;
  await w.store.createJob({
    id,
    buyer_account_id: "buyer",
    host_id: host.id,
    status: "completed",
    model: MODEL,
    stream: 0,
    request_json: "{}",
    result_json: null,
    error: null,
    prompt_tokens: 1,
    completion_tokens: 1,
    gross_microusd: amount,
    lease_expires_at: null,
    created_at: w.now,
    updated_at: w.now,
    completed_at: w.now,
  } as Job);
  await w.store.insertLedger({ id: `led_${id}`, account_id: host.account_id, amount_microusd: amount, reason: HOST_EARN_HELD_REASON, job_id: id, idempotency_key: `held:${id}`, created_at: w.now });
}

async function state(w: World, id: string): Promise<Host> {
  return (await w.store.getHost(id))!;
}

describe("answer checks", () => {
  it.each(SEEDS)("never stop an honest computer, on any mix of honest, empty and wrong checkers (seed %i)", async (seed) => {
    const w = world(seed);
    const honest = await computer(w, "honest", "owner_a");
    await hold(w, honest, 30_000_000);
    const good = await checker(w, "good", "owner_b");
    const empty = await checker(w, "empty", "owner_c");
    const wrong = await checker(w, "wrong", "owner_d");
    const verdicts: Array<string | null> = [];
    for (let round = 0; round < 40; round++) {
      w.now += 11 * MINUTE;
      await answer(w, honest, "honest", w.random() < 0.5);
      expect((await w.store.getJob((await w.store.listShadowJobsForHost("honest", 1))[0]!.probe_job_id!))!.logprobs_blob).toBeTruthy();
      const order = [
        [good, "honest"],
        [empty, "empty"],
        [wrong, "other_model"],
      ] as Array<[Host, Checker]>;
      order.sort(() => w.random() - 0.5);
      for (const [by, kind] of order) verdicts.push(await check(w, by, kind, 12));
      const now = await state(w, "honest");
      expect(now.quarantined ?? 0).toBe(0);
      expect(now.unverifiable ?? 0).toBe(0);
    }
    expect(await hostHeldBalance(w.store, "owner_a")).toBe(30_000_000);
    expect(verdicts.filter((v) => v === "pass").length).toBeGreaterThan(10);
    expect(verdicts.filter((v) => v === "mismatch").length).toBeLessThanOrEqual(1);
    expect((await state(w, "honest")).reputation ?? REPUTATION_START).toBeGreaterThanOrEqual(REPUTATION_START);
  });

  async function caught(w: World): Promise<void> {
    const cheat = await computer(w, "cheat", "owner_x");
    const other = await computer(w, "other", "owner_x");
    await hold(w, cheat, 7_000_000);
    await hold(w, other, 5_000_000);
    const first = await checker(w, "c1", "owner_b");
    const second = await checker(w, "c2", "owner_c");
    await answer(w, cheat, "other_model", false);
    expect(await check(w, first, "honest")).toBe("mismatch");
    let now = await state(w, "cheat");
    expect(now.quarantined ?? 0).toBe(0);
    expect(await hostHeldBalance(w.store, "owner_x")).toBe(12_000_000);
    w.now += MINUTE;
    await answer(w, cheat, "other_model", true);
    expect(await check(w, first, "honest", 12)).toBeNull();
    expect(await check(w, second, "honest")).toBe("mismatch");
    now = await state(w, "cheat");
    expect(now.quarantined).toBe(1);
    expect(await hostHeldBalance(w.store, "owner_x")).toBe(5_000_000);
    expect((await state(w, "other")).quarantined ?? 0).toBe(0);
    expect(await testHost({ store: w.store, host: now, model: MODEL, now: w.now, rng: w.random })).toBeNull();
  }

  it.each(SEEDS)("stop a computer that runs another model after two checkers with different owners say so, and cancel only its own held earnings (seed %i)", async (seed) => {
    await caught(world(seed));
  });

  it("do the same on the database the site runs on", async () => {
    const { d1, close } = await startSqlite();
    try {
      const store = new D1Store(d1);
      for (const owner of ["owner_x", "owner_b", "owner_c", "buyer"]) await d1.prepare("INSERT INTO accounts (id, email, password_hash, created_at, updated_at) VALUES (?, ?, 'x', 1, 1)").bind(owner, `${owner}@example.com`).run();
      await caught(world(SEEDS[0]!, store));
    } finally {
      close();
    }
  }, 60_000);

  it.each(SEEDS.slice(0, 4))("set aside a computer that sends no numbers without lowering its score, and bring it back on its next good test (seed %i)", async (seed) => {
    const w = world(seed);
    const host = await computer(w, "quiet", "owner_a");
    await checker(w, "good", "owner_b");
    await answer(w, host, w.random() < 0.5 ? "silent" : "no_ids", false);
    let now = await state(w, "quiet");
    expect(now.unverifiable).toBe(1);
    expect(now.reputation ?? REPUTATION_START).toBe(REPUTATION_START);
    w.now += 61 * MINUTE;
    await online(w);
    const sent = await runShadowSampler({ store: w.store, now: w.now, rng: w.random });
    expect(sent.filter((test) => test.host_id === "quiet")).toHaveLength(1);
    const job = (await w.store.getJob(sent[0]!.probe_job_id!))!;
    await w.store.updateJob(job.id, { status: "failed", host_id: host.id, error: "host_failed", completed_at: w.now }, w.now);
    await failShadowProbe({ store: w.store, job: { id: job.id, host_id: host.id, error: "host_failed" }, now: w.now });
    expect((await state(w, "quiet")).reputation ?? REPUTATION_START).toBe(REPUTATION_START);
    w.now += 61 * MINUTE;
    await answer(w, host, "honest", true);
    now = await state(w, "quiet");
    expect(now.unverifiable ?? 0).toBe(0);
    expect(now.quarantined ?? 0).toBe(0);
  });

  it.each(SEEDS.slice(0, 4))("set aside a computer whose numbers do not spell the answer it sent (seed %i)", async (seed) => {
    const w = world(seed);
    const host = await computer(w, "liar", "owner_a");
    await hold(w, host, 4_000_000);
    await answer(w, host, "other_words", w.random() < 0.5);
    const now = await state(w, "liar");
    expect(now.unverifiable).toBe(1);
    expect(now.quarantined ?? 0).toBe(0);
    expect(await hostHeldBalance(w.store, "owner_a")).toBe(4_000_000);
  });

  it.each(SEEDS.slice(0, 4))("ask again when an honest answer has characters the engine reports in fewer rows, and set the computer aside only after three in a row (seed %i)", async (seed) => {
    const w = world(seed);
    const host = await computer(w, "bee", "owner_a");
    const waiting = async () => {
      for (const test of await w.store.listShadowJobsForHost("bee", 6)) {
        if (test.verdict == null && (await w.store.getJob(test.probe_job_id!))!.status !== "completed") return test;
      }
      return null;
    };
    await answer(w, host, "emoji", false);
    expect((await state(w, "bee")).unverifiable ?? 0).toBe(0);
    const again = (await waiting())!;
    expect(again).not.toBeNull();
    await reply(w, host, (await w.store.getJob(again.probe_job_id!))!, "honest", w.random() < 0.5);
    expect((await state(w, "bee")).unverifiable ?? 0).toBe(0);
    expect((await w.store.listShadowJobsForHost("bee", 5)).filter((test) => test.verdict === "unanswered").length).toBe(1);

    w.now += 30 * MINUTE;
    await answer(w, host, "emoji", false);
    for (let more = 0; more < 2; more++) {
      expect((await state(w, "bee")).unverifiable ?? 0).toBe(0);
      w.now += MINUTE;
      const next = (await waiting())!;
      expect(next).not.toBeNull();
      await reply(w, host, (await w.store.getJob(next.probe_job_id!))!, "emoji", false);
    }
    const end = await state(w, "bee");
    expect(end.unverifiable).toBe(1);
    expect(end.reputation ?? REPUTATION_START).toBeGreaterThanOrEqual(REPUTATION_START);
    expect(await waiting()).toBeNull();
  });

  it.each(SEEDS.slice(0, 4))("give no check to a computer that has not passed its own, however often it asks (seed %i)", async (seed) => {
    const w = world(seed);
    const honest = await computer(w, "honest", "owner_a");
    await hold(w, honest, 9_000_000);
    const fresh = await checker(w, "0", "owner_new", false);
    for (let round = 0; round < 6; round++) {
      await answer(w, honest, "honest", false);
      expect(await check(w, fresh, "empty", 20)).toBeNull();
    }
    const now = await state(w, "honest");
    expect(now.quarantined ?? 0).toBe(0);
    expect(now.reputation ?? REPUTATION_START).toBe(REPUTATION_START);
    expect(await hostHeldBalance(w.store, "owner_a")).toBe(9_000_000);
    expect((await w.store.listLedger("owner_new")).length).toBe(0);
  });

  it.each(SEEDS.slice(0, 4))("hand checks out by lot, so asking more often wins no more of them (seed %i)", async (seed) => {
    const w = world(seed);
    const honest = await computer(w, "honest", "owner_a");
    const owners = 4 + Math.floor(w.random() * 4);
    const fair: Host[] = [];
    for (let i = 0; i < owners; i++) fair.push(await checker(w, `fair${i}`, `owner_f${i}`));
    const greedy = await checker(w, "0", "owner_greedy");
    let taken = 0;
    let all = 0;
    for (let round = 0; round < 300; round++) {
      await answer(w, honest, "honest", false);
      let done = false;
      for (let slot = 0; slot < 30 && !done; slot++) {
        await online(w);
        for (let ask = 0; ask < 20 && !done; ask++) {
          if ((await check(w, greedy, "honest", 1)) !== null) {
            taken += 1;
            done = true;
          }
          w.now -= MINUTE;
          w.now += 1_000;
        }
        w.now += MINUTE - 20_000;
        for (const each of fair) {
          if (done) break;
          if ((await check(w, each, "honest", 1)) !== null) done = true;
          w.now -= MINUTE;
        }
        w.now += MINUTE;
      }
      if (done) all += 1;
    }
    expect(all).toBeGreaterThanOrEqual(290);
    expect(taken / all).toBeLessThan(2.5 / (owners + 1));
    expect((await state(w, "honest")).quarantined ?? 0).toBe(0);
  });

  async function firstDay(w: World): Promise<void> {
    const born = w.now;
    await w.store.upsertHost({ id: "new", account_id: "owner_a", os: "linux", hostname: "new", runner: "llamacpp", models_json: JSON.stringify([MODEL]), sell_idle: 1, last_heartbeat_at: w.now, created_at: w.now, updated_at: w.now });
    let tests = 0;
    let left: number | null = null;
    for (let minute = 0; minute < 30 * 60; minute++) {
      w.now += MINUTE;
      await online(w);
      for (const test of await runShadowSampler({ store: w.store, now: w.now, rng: w.random })) {
        tests += 1;
        await reply(w, (await state(w, "new"))!, (await w.store.getJob(test.probe_job_id!))!, "honest", w.random() < 0.5);
      }
      if (left === null && (await state(w, "new")).probation === 0) left = w.now - born;
    }
    expect(left).not.toBeNull();
    expect(left!).toBeGreaterThanOrEqual(PROBATION_MIN_AGE_MS);
    expect(left!).toBeLessThanOrEqual(PROBATION_MIN_AGE_MS + 2 * CHECK_EXPIRY_MS);
    expect(tests).toBeLessThanOrEqual(27);
    expect((await w.store.listOpenVerifyJobs(50)).length).toBe(0);
    const kept = await w.store.listShadowJobsForHost("new", 100);
    for (const test of kept) expect((await w.store.getJob(test.probe_job_id!))!.logprobs_blob ?? null).toBeNull();
  }

  it.each(SEEDS)("look like anyone's questions to the computer that gets them, and run to the end when streamed (seed %i)", async (seed) => {
    const { app, env, store } = makeApp();
    const random = seeded(seed);
    const { cookie } = await signup(app, env, `tested-${seed}@example.com`);
    const post = async (path: string, headers: Record<string, string>, body: unknown) => json<Record<string, any>>(await app.request(path, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) }, env));
    const { token } = await post("/v1/host-tokens", { Cookie: `neuronpool_session=${cookie}` }, {});
    const computer = { Authorization: `Bearer ${token}` };
    const { host } = await post("/v1/host/register", computer, { os: "linux", hostname: "box", runner: "llamacpp", models: [MODEL] });
    const seen = { streamed: 0, role: 0, talk: 0, warm: 0, usual: 0 };
    const rounds = 40;
    for (let round = 0; round < rounds; round += 1) {
      const test = (await testHost({ store, host: (await store.getHost(host.id))!, model: MODEL, now: Date.now(), rng: random }))!;
      const { job } = await post("/v1/host/lease", computer, { host_id: host.id });
      expect(job.id).toBe(test.probe_job_id);
      const { request } = job as { request: { messages: { role: string; content: string }[]; stream?: boolean; temperature?: number; max_tokens: number } };
      expect(job.stream).toBe(request.stream === true);
      expect(request.messages.at(-1)!.role).toBe("user");
      seen.streamed += request.stream ? 1 : 0;
      seen.role += request.messages[0]!.role === "system" ? 1 : 0;
      seen.talk += request.messages.some((message) => message.role === "assistant") ? 1 : 0;
      seen.warm += request.temperature === undefined ? 0 : 1;
      seen.usual += request.max_tokens === 4_096 ? 1 : 0;
      await post(`/v1/host/jobs/${job.id}/start`, computer, {});
      if (request.stream) for (const word of ["The ", "harbor ", "opens."]) expect((await post(`/v1/host/jobs/${job.id}/push`, computer, { content: word })).stop).toBeUndefined();
      const rows = Array.from({ length: 4 }, (_, at) => ({ ...truth("q", at, MODEL, random), token: ["The ", "harbor ", "opens", "."][at]! }));
      await post(`/v1/host/jobs/${job.id}/complete`, computer, { result: { choices: [{ message: { role: "assistant", content: "The harbor opens." } }] }, logprobs: rows, usage: { prompt_tokens: 3, completion_tokens: 4 } });
      expect((await store.getJob(job.id))!.logprobs_blob).toBeTruthy();
      expect((await store.getHost(host.id))!.unverifiable ?? 0).toBe(0);
    }
    for (const [what, times] of Object.entries(seen)) {
      expect(times, `${what} ${JSON.stringify(seen)}`).toBeGreaterThan(0);
      expect(times, `${what} ${JSON.stringify(seen)}`).toBeLessThan(rounds);
    }
  });

  it.each(SEEDS.slice(0, 3))("reach answers too long to keep whole (seed %i)", async (seed) => {
    const w = world(seed);
    const cheat = await computer(w, "cheat", "owner_x");
    const good = await checker(w, "good", "owner_b");
    await online(w);
    const test = (await testHost({ store: w.store, host: cheat, model: MODEL, now: w.now, rng: w.random }))!;
    await reply(w, cheat, (await w.store.getJob(test.probe_job_id!))!, "other_model", false, 3_000 + Math.floor(w.random() * 1_000), 300);
    expect((await w.store.getJob(test.probe_job_id!))!.logprobs_blob!.length).toBeLessThanOrEqual(D1_BLOB_MAX);
    expect(await check(w, good, "honest")).toBe("mismatch");
  });

  it.each(SEEDS.slice(0, 3))("let a new computer finish its trial in about a day when nobody is there to check it, one test an hour (seed %i)", async (seed) => {
    await firstDay(world(seed));
  });

  it("let a new computer finish its trial on the database the site runs on", async () => {
    const { d1, close } = await startSqlite();
    try {
      await d1.prepare("INSERT INTO accounts (id, email, password_hash, created_at, updated_at) VALUES ('owner_a', 'a@example.com', 'x', 1, 1)").run();
      await firstDay(world(SEEDS[0]!, new D1Store(d1)));
    } finally {
      close();
    }
  }, 120_000);
});
