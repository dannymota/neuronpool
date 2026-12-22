import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp, expireStale } from "../app";
import { randomToken, sha256Hex } from "../crypto";
import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { NeuronpoolStore } from "../storage/store";
import { startSqlite } from "../test-d1";
import { realWorkDone, seeded, signup, testEnv } from "../test-helpers";
import { API_KEY_PREFIX, ATTEMPT_HEADER, HOST_ID_HEADER, HOST_TOKEN_PREFIX } from "@neuronpool/shared";
import type { Bindings } from "../types";
import { resetStallStateForTests } from "./failover";
import { MemoryJobHub } from "./job-hub";

const MODEL = "llama-3.2-1b-instruct";
const STEP_MS = 500;
const JSON_TYPE = { "Content-Type": "application/json" };
const SEEDS = Array.from({ length: Number(process.env.SIM_SEEDS ?? 3) }, (_, at) => 12_401 + at);

type Trouble = "goes_silent" | "stops_checking_in" | "loses_replies" | "reads_fail" | "comes_back" | "none";
type Work = { id: string; attempt: number; stream: boolean; at: number; piece: number; from: number; words: string[]; again: boolean };

class Computer {
  id = "";
  work: Work | null = null;
  beatAt = 0;
  silent = false;
  beating = true;

  constructor(readonly name: string, readonly token: string, readonly wordsAStep: number) {}
}

class World {
  app: ReturnType<typeof createApp>;
  env: Bindings = testEnv();
  computers: Computer[] = [];
  first: Computer | null = null;
  failing = 0;
  refusedFinishes = 0;

  constructor(readonly store: NeuronpoolStore, readonly random: () => number, readonly total: number, readonly trouble: Trouble) {
    const flaky = new Proxy(store, {
      get: (target, name) => {
        const method = Reflect.get(target, name, target) as unknown;
        if (typeof method !== "function") return method;
        return async (...args: unknown[]) => {
          if (this.failing > 0 && (name === "getJob" || name === "hostsThatMayTake" || name === "hostRoutingLoad") && new Error().stack?.includes("failover.ts")) {
            this.failing -= 1;
            throw new Error("D1_ERROR: Network connection lost.");
          }
          return (method as (...args: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    this.app = createApp({ store: flaky, jobs: new MemoryJobHub(), now: () => Date.now() });
  }

  async call(computer: Computer, path: string, body: unknown, work?: Work): Promise<{ status: number; body: Record<string, unknown> }> {
    const headers = { ...JSON_TYPE, Authorization: `Bearer ${computer.token}`, ...(computer.id ? { [HOST_ID_HEADER]: computer.id } : {}), ...(work ? { [ATTEMPT_HEADER]: String(work.attempt) } : {}) };
    const res = await this.app.request(path, { method: "POST", headers, body: JSON.stringify(body) }, this.env);
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  }

  async turn(computer: Computer): Promise<void> {
    if (computer.silent) return;
    const now = Date.now();
    if (computer.beating && now - computer.beatAt >= 15_000) {
      computer.beatAt = now;
      await this.call(computer, "/v1/host/heartbeat", { host_id: computer.id, models: [MODEL] });
    }
    if (!computer.work) {
      const { body } = await this.call(computer, "/v1/host/lease", { host_id: computer.id });
      const job = body.job as { id: string; attempt: number; stream: boolean; request: { messages: { role: string; content: string }[] } } | null;
      if (!job) return;
      this.first ??= computer;
      const last = job.request.messages.at(-1)!;
      const from = last.role === "assistant" ? last.content.trim().split(" ").length : 0;
      computer.work = { id: job.id, attempt: job.attempt, stream: job.stream, at: from, piece: 0, from, words: [], again: false };
      await this.call(computer, `/v1/host/jobs/${job.id}/start`, {}, computer.work);
      return;
    }
    const work = computer.work;
    const said = Array.from({ length: Math.min(computer.wordsAStep, this.total - work.at) }, (_, i) => `${work.at + i + 1} `);
    const content = work.stream ? said.join("") : "";
    const sent = await this.call(computer, `/v1/host/jobs/${work.id}/push`, { content, piece: work.piece }, work);
    if (this.trouble === "loses_replies" && this.random() < 0.3 && sent.status === 200) await this.call(computer, `/v1/host/jobs/${work.id}/push`, { content, piece: work.piece }, work);
    if (sent.status !== 200) {
      computer.work = null;
      return;
    }
    work.piece += 1;
    work.at += said.length;
    work.words.push(...said);
    if (work.at < this.total) return;
    const done = await this.call(computer, `/v1/host/jobs/${work.id}/complete`, { result: { model: MODEL, choices: [{ index: 0, message: { role: "assistant", content: work.words.join("") }, finish_reason: "stop" }] }, usage: { prompt_tokens: 5, completion_tokens: work.words.length } }, work);
    if (done.status !== 200) this.refusedFinishes += 1;
    computer.work = null;
  }
}

const words = (text: string) =>
  text
    .split("\n\n")
    .filter((line) => line.startsWith("data: {"))
    .map((line) => (JSON.parse(line.slice(6)) as { choices?: { delta?: { content?: string } }[] }).choices?.[0]?.delta?.content ?? "")
    .join("");

async function play(kind: string, seed: number, trouble: Trouble, stream: boolean) {
  const random = seeded(seed);
  resetStallStateForTests();
  const database = kind === "D1" ? await startSqlite() : null;
  const store = database ? new D1Store(database.d1) : new MemoryNeuronpoolStore();
  const seconds = 100 + Math.floor(random() * 260);
  const world = new World(store, random, seconds * 2, trouble);
  const { body } = await signup(world.app, world.env, `silent-${seed}@example.com`);
  const owner = body.account.id as string;
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"], now: Date.UTC(2026, 11, 21) + Math.floor(random() * 60_000) });
  try {
    for (let at = 0; at < (trouble === "comes_back" ? 1 : 2); at += 1) {
      const token = randomToken(HOST_TOKEN_PREFIX);
      await store.createHostToken({ id: `t${at}`, account_id: owner, prefix: token.slice(0, 16), token_hash: await sha256Hex(token), created_at: Date.now() });
      const computer = new Computer(`c${at}`, token, 1);
      const made = await world.call(computer, "/v1/host/register", { os: "linux", hostname: computer.name, runner: "llamacpp", models: [MODEL], sell_idle: false });
      computer.id = (made.body.host as { id: string }).id;
      world.computers.push(computer);
    }
    const key = randomToken(API_KEY_PREFIX);
    await store.createApiKey({ id: "key", account_id: owner, key_hash: await sha256Hex(key), prefix: key.slice(0, 12), name: "k", pool_id: null, created_at: Date.now() });
    const troubleAt = Date.now() + (10 + Math.floor(random() * (seconds - 40))) * 1_000;
    const askedAt = Date.now();
    let answer: { status: number; text: string; at: number } | null = null;
    void Promise.resolve(
      world.app.request("/v1/chat/completions", { method: "POST", headers: { ...JSON_TYPE, Authorization: `Bearer ${key}`, "X-NeuronPool-Route": "self" }, body: JSON.stringify({ model: MODEL, stream, max_tokens: 4_000, messages: [{ role: "user", content: "count" }] }) }, world.env),
    ).then(async (res) => (answer = { status: res.status, text: await res.text(), at: Date.now() }));
    let sweptAt = Date.now();
    let struck = false;
    let backAt = Infinity;
    while (!answer && Date.now() - askedAt < 1_500_000) {
      if (!struck && Date.now() >= troubleAt && world.first?.work) {
        struck = true;
        if (trouble === "goes_silent" || trouble === "reads_fail") world.first.silent = true;
        if (trouble === "comes_back") {
          world.first.silent = true;
          backAt = Date.now() + 106_000 + Math.floor(random() * 16_000);
        }
        if (trouble === "stops_checking_in") world.first.beating = false;
        if (trouble === "reads_fail") world.failing = 1 + Math.floor(random() * 2);
      }
      if (Date.now() >= backAt && world.first!.silent) {
        world.first!.silent = false;
        world.first!.work = null;
      }
      await Promise.all(world.computers.map((computer) => world.turn(computer)));
      if (Date.now() - sweptAt >= (trouble === "comes_back" ? 2_000 : 60_000)) {
        sweptAt = Date.now();
        await expireStale(store, Date.now());
      }
      await vi.advanceTimersByTimeAsync(STEP_MS);
      await realWorkDone();
    }
    const [job] = await store.listJobsForAccount(owner, 0, 5);
    const done = answer as { status: number; text: string; at: number } | null;
    const text = !done ? null : stream ? words(done.text) : ((JSON.parse(done.text) as { choices?: { message: { content: string } }[] }).choices?.[0]?.message.content ?? done.text);
    return { status: done?.status, text, expected: Array.from({ length: seconds * 2 }, (_, i) => `${i + 1} `).join(""), job, tookMs: (done?.at ?? Infinity) - askedAt, seconds, refused: world.refusedFinishes, struck };
  } finally {
    vi.useRealTimers();
    database?.close();
  }
}

afterEach(() => {
  vi.useRealTimers();
});

describe.each(["memory", "D1"])("a computer that goes quiet and comes back empty-handed, in %s", (kind) => {
  it.each([...SEEDS, ...SEEDS.map((seed) => seed + 100), ...SEEDS.map((seed) => seed + 200)])("never repeats words the reader already has (seed %i)", async (seed) => {
    const seen = await play(kind, seed, "comes_back", true);
    const story = JSON.stringify({ ...seen, text: seen.text?.slice(-120), expected: seen.expected.length, job: { ...seen.job, result_json: null, request_json: null } });
    expect(seen.expected.startsWith(seen.text ?? "none"), story).toBe(true);
    expect(seen.job?.status, story).toBe(seen.text === seen.expected ? "completed" : "failed");
  }, 60_000);
});

describe.each(["memory", "D1"])("an answer whose computer is in trouble, in %s", (kind) => {
  describe.each(["goes_silent", "stops_checking_in", "loses_replies", "reads_fail", "none"] as Trouble[])("%s", (trouble) => {
    it.each(SEEDS)("reaches the reader once and whole (seed %i)", async (seed) => {
      for (const stream of [true, false]) {
        const seen = await play(kind, seed, trouble, stream);
        const story = JSON.stringify({ ...seen, stream, text: seen.text?.slice(-120), expected: seen.expected.length, job: { ...seen.job, result_json: null, request_json: null } });
        expect(seen.status, story).toBe(200);
        expect(seen.text === seen.expected, story).toBe(true);
        expect(seen.job?.status, story).toBe("completed");
        expect(seen.refused, story).toBe(0);
        const moved = trouble === "goes_silent" || trouble === "reads_fail";
        expect(seen.tookMs, story).toBeLessThan((seen.seconds * (moved && !stream ? 2 : 1) + (moved ? 200 : 20)) * 1_000);
      }
    }, 60_000);
  });
});
