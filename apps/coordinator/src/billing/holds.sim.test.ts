import { HOST_ID_HEADER, JOB_WAIT_MS, PHASE0_MODEL_ID, sealString } from "@neuronpool/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, expireStale, MAX_JOB_MS } from "../app";
import { answerSample } from "../jobs/answer-sample";
import { resetStallStateForTests } from "../jobs/failover";
import { ANSWER_STOP_MS, type JobWaitOptions, MemoryJobHub, readRelayed } from "../jobs/job-hub";
import { x25519 } from "@noble/curves/ed25519.js";
import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { NeuronpoolStore } from "../storage/store";
import { startSqlite } from "../test-d1";
import { json, realWorkDone, seeded, signup, testEnv } from "../test-helpers";
import { priceForModel } from "../catalog";
import { earlierParts, type Job } from "../types";
import { forfeitHeldEarnings, recountAnswer, releaseMaturedEarnings } from "./holdback";
import { mostTokens, usualTokens } from "./token-count";
import { finalizeAccountDeletion } from "../accounts/account-deletion";
import { abandonJob, buyerBalance, creditAccount, HOLD_GRACE_MS, hostBalance, hostHeldBalance, reserveJob, SETTLE_RETRY_AFTER_MS, settleMissedJobs } from "./metering";

const STARTS_AT = Date.UTC(2026, 11, 21, 9);
const CREDIT = 50_000_000;
const REAL_TURNS = 4;
const SEEDS = Array.from({ length: Number(process.env.SIM_SEEDS ?? 12) }, (_, index) => 7_301 + index);

type Computer = { id: string; owner: string; auth: Record<string, string> };
type Leased = { id: string; attempt: number; stream: boolean };
type Hook = (name: string, args: unknown[], real: () => Promise<unknown>) => Promise<unknown> | undefined;

function hooked(store: NeuronpoolStore, hook: Hook): NeuronpoolStore {
  return new Proxy(store, {
    get(target, name) {
      const real = Reflect.get(target, name, target) as unknown;
      if (typeof real !== "function") return real;
      return (...args: unknown[]) => {
        const call = () => (real as (...given: unknown[]) => Promise<unknown>).apply(target, args);
        return hook(String(name), args, call) ?? call();
      };
    },
  });
}

class RelayedHub extends MemoryJobHub {
  constructor() {
    super({ relay: true });
  }

  async wait(jobId: string, stream: boolean, timeoutMs: number, opts?: JobWaitOptions): Promise<Response> {
    const res = await super.wait(jobId, stream, timeoutMs, opts);
    return readRelayed(res, jobId, stream, () => {}, opts?.includeUsage ?? false, opts?.model, opts?.unreadable, opts?.counting);
  }
}

const publicKey = (key: Uint8Array) => btoa(String.fromCharCode(...x25519.getPublicKey(key)));

class World {
  env = testEnv();
  app!: ReturnType<typeof createApp>;
  key = "";
  buyer = "";
  computers: Computer[] = [];
  hook: Hook = () => undefined;

  constructor(
    readonly store: NeuronpoolStore,
    readonly random: () => number,
    readonly name: string,
    readonly hub: MemoryJobHub = new MemoryJobHub(),
  ) {
    this.app = createApp({ store: hooked(store, (...given) => this.hook(...given)), jobs: this.hub, now: () => Date.now() });
  }

  static async open(store: NeuronpoolStore, name: string, seed: number, computers: number, sealing = false): Promise<World> {
    const world = new World(store, seeded(seed), `${name}-${seed}`, sealing ? new RelayedHub() : new MemoryJobHub());
    const buyer = await signup(world.app, world.env, `buyer-${world.name}@example.com`);
    world.buyer = buyer.body.account.id;
    const session = { Cookie: `neuronpool_session=${buyer.cookie}`, "Content-Type": "application/json" };
    world.key = (await json<{ key: string }>(await world.app.request("/v1/api-keys", { method: "POST", headers: session, body: "{}" }, world.env))).key;
    await creditAccount(store, world.buyer, CREDIT, "credit_pack", `pack-${world.name}`, Date.now());
    await store.updateModelPrices(PHASE0_MODEL_ID, 2_000_000, 50_000_000);
    for (let index = 0; index < computers; index++) {
      const owner = await signup(world.app, world.env, `owner-${index}-${world.name}@example.com`);
      const cookie = { Cookie: `neuronpool_session=${owner.cookie}`, "Content-Type": "application/json" };
      const token = (await json<{ token: string }>(await world.app.request("/v1/host-tokens", { method: "POST", headers: cookie, body: "{}" }, world.env))).token;
      const auth: Record<string, string> = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
      const registered = await world.app.request(
        "/v1/host/register",
        { method: "POST", headers: auth, body: JSON.stringify({ sell_idle: true, os: "linux", hostname: `desk-${index}`, runner: "llamacpp", models: [PHASE0_MODEL_ID], ...(sealing ? { seal_pubkey: publicKey(Uint8Array.from({ length: 32 }, () => Math.floor(world.random() * 256))) } : {}) }) },
        world.env,
      );
      const id = (await json<{ host: { id: string } }>(registered)).host.id;
      auth[HOST_ID_HEADER] = id;
      world.computers.push({ id, owner: owner.body.account.id, auth });
    }
    return world;
  }

  async ask(more: Record<string, unknown> = {}, signal?: AbortSignal, route = "public"): Promise<Response> {
    return this.app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        signal,
        headers: { Authorization: `Bearer ${this.key}`, "Content-Type": "application/json", "X-NeuronPool-Route": route },
        body: JSON.stringify({ model: PHASE0_MODEL_ID, messages: [{ role: "user", content: "Tell me about tide pools." }], max_tokens: 600, ...more }),
      },
      this.env,
    );
  }

  async host(computer: Computer, path: string, body: unknown = {}): Promise<Response> {
    return this.app.request(path, { method: "POST", headers: computer.auth, body: JSON.stringify(body) }, this.env);
  }

  async lease(computer: Computer): Promise<Leased | null> {
    const res = await this.host(computer, "/v1/host/lease", { host_id: computer.id });
    return (await json<{ job: Leased | null }>(res)).job;
  }

  async leaseSoon(computer: Computer, withinMs = 60_000): Promise<Leased | null> {
    for (let waited = 0; waited <= withinMs; waited += 500) {
      const job = await this.lease(computer);
      if (job) return job;
      await realWorkDone();
      await vi.advanceTimersByTimeAsync(500);
    }
    return null;
  }

  finish(computer: Computer, job: Leased, words: number, content = "tide ".repeat(words)): Promise<Response> {
    return this.host(computer, `/v1/host/jobs/${job.id}/complete`, { result: { id: job.id, choices: [{ message: { role: "assistant", content } }] }, usage: { prompt_tokens: 8, completion_tokens: words } });
  }

  credits(): Promise<number> {
    return buyerBalance(this.store, this.buyer);
  }

  async held(jobId: string): Promise<number> {
    return Math.abs((await this.store.getLedgerByKey(`job:${jobId}:reserve`))?.amount_microusd ?? 0);
  }

  async charged(jobId: string): Promise<number> {
    return Math.abs((await this.store.getLedgerByKey(`job:${jobId}:buyer`))?.amount_microusd ?? 0);
  }

  async earned(): Promise<number> {
    let sum = 0;
    for (const owner of new Set(this.computers.map((computer) => computer.owner))) sum += await hostHeldBalance(this.store, owner);
    return sum;
  }

  async only(computer: Computer): Promise<void> {
    for (const other of this.computers) if (other !== computer) await this.store.hostLeft(other.id, Date.now());
    await this.host(computer, "/v1/host/heartbeat", { host_id: computer.id });
  }

  async chosen(): Promise<Computer | undefined> {
    for (let turn = 0; turn < 20_000; turn++) {
      const [line] = await this.store.listJobsForAccount(this.buyer, 0, 1);
      const job = line && (await this.store.getJob(line.id));
      if (job?.assigned_host_id) return this.computers.find((computer) => computer.id === job.assigned_host_id);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    return undefined;
  }

  async leaveOnly(microusd: number): Promise<void> {
    const extra = (await this.credits()) - microusd;
    await creditAccount(this.store, this.buyer, -extra, "credit_pack", `drain-${this.name}-${Math.floor(this.random() * 1e9)}`, Date.now());
  }
}

const closers: (() => void)[] = [];

const BACKENDS: [string, () => Promise<NeuronpoolStore>][] = [
  ["memory", async () => new MemoryNeuronpoolStore()],
  [
    "d1",
    async () => {
      const { d1, close } = await startSqlite();
      closers.push(close);
      return new D1Store(d1);
    },
  ],
];

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
  vi.setSystemTime(STARTS_AT);
  vi.spyOn(Math, "random").mockReturnValue(0.5);
  resetStallStateForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const close of closers.splice(0)) close();
});

describe.each(BACKENDS)("credit holds on %s, simulated", (backend, open) => {
  const seeds = backend === "memory" ? SEEDS : SEEDS.slice(0, 3);

  it.each(seeds)("keeps the hold while a question moves to another computer, and never charges without one (seed %i)", async (seed) => {
    const world = await World.open(await open(), "moves", seed, 2);
    const stream = world.random() < 0.5;
    const asking = world.ask({ stream });
    const first = await world.chosen();
    const second = world.computers.find((computer) => computer !== first);
    const job = await world.leaseSoon(first!);
    expect(job).not.toBeNull();
    const hold = await world.held(job!.id);
    expect(hold).toBeGreaterThan(0);
    await world.leaveOnly(Math.floor(hold / 2));

    expect((await world.host(first!, `/v1/host/jobs/${job!.id}/fail`, { error: "engine_stopped" })).status).toBe(200);
    await vi.advanceTimersByTimeAsync(Math.floor(world.random() * 3_000));
    const second_question = await world.ask();
    expect(second_question.status).toBe(402);
    expect(await world.credits()).toBe(Math.floor(hold / 2));

    const moved = await world.leaseSoon(second!);
    expect(moved?.id).toBe(job!.id);
    const words = 20 + Math.floor(world.random() * 500);
    expect((await world.finish(second!, moved!, words)).status).toBe(200);
    const answer = await asking;
    expect(answer.status).toBe(200);
    await answer.text();

    const charge = await world.charged(job!.id);
    expect(charge).toBeGreaterThan(0);
    expect(charge).toBeLessThanOrEqual(hold);
    expect(await world.credits()).toBe(Math.floor(hold / 2) + hold - charge);
    expect(await world.credits()).toBeGreaterThanOrEqual(0);
    expect(await world.earned()).toBe(charge);
  });

  it.each(seeds)("pays each computer for its part of an answer that moved mid-way, and charges for all of it once (seed %i)", async (seed) => {
    const world = await World.open(await open(), "parts", seed, 2);
    const [first, second] = world.random() < 0.5 ? world.computers : [...world.computers].reverse();
    const asking = world.ask({ stream: true });
    const job = await world.leaseSoon(first!);
    const begun = "tide ".repeat(4 + Math.floor(world.random() * 60));
    expect((await world.host(first!, `/v1/host/jobs/${job!.id}/push`, { content: begun })).status).toBe(200);
    const answer = await asking;
    const reading = answer.text();
    expect((await world.host(first!, `/v1/host/jobs/${job!.id}/fail`, { error: "engine_stopped" })).status).toBe(200);

    const moved = await world.leaseSoon(second!);
    expect(moved?.id).toBe(job!.id);
    const begunTokens = Math.ceil(begun.length / 4);
    expect(earlierParts((await world.store.getJob(job!.id))!)).toEqual([{ host_id: first!.id, completion_tokens: begunTokens }]);
    const rest = 5 + Math.floor(world.random() * 200);
    expect((await world.host(second!, `/v1/host/jobs/${job!.id}/push`, { content: "pools." })).status).toBe(200);
    const ending = `pools.${" tide".repeat(rest)}`;
    const finished = await world.host(second!, `/v1/host/jobs/${job!.id}/complete`, { result: { id: job!.id, choices: [{ message: { role: "assistant", content: ending } }] }, usage: { prompt_tokens: 8 + begunTokens, completion_tokens: rest } });
    expect(finished.status).toBe(200);
    expect(await reading).toContain("pools.");

    const model = (await world.store.getModel(PHASE0_MODEL_ID))!;
    const charge = await world.charged(job!.id);
    expect(charge).toBe(priceForModel(model, 8, begunTokens + rest));
    expect(charge).toBeGreaterThan(priceForModel(model, 8 + begunTokens, rest));
    const firstPay = await hostHeldBalance(world.store, first!.owner);
    const secondPay = await hostHeldBalance(world.store, second!.owner);
    expect(firstPay).toBe(Math.floor((charge * begunTokens) / (begunTokens + rest)));
    expect(firstPay).toBeGreaterThan(0);
    expect(firstPay + secondPay).toBe(charge);
    expect(await world.credits()).toBe(CREDIT - charge);

    await vi.advanceTimersByTimeAsync(SETTLE_RETRY_AFTER_MS + 1_000);
    await settleMissedJobs(world.store, Date.now());
    expect(await hostHeldBalance(world.store, first!.owner)).toBe(firstPay);
    expect(await world.earned()).toBe(charge);
  });

  it.each(seeds)("shares a pool computer's pay between owners as it is earned, and takes every part back when its answers are confirmed bad (seed %i)", async (seed) => {
    const world = await World.open(await open(), "shared", seed, 3);
    const [a, b, outsider] = world.computers as [Computer, Computer, Computer];
    const paid = new Map<string, number>(world.computers.map((computer) => [computer.owner, 0]));
    const answered = new Map<string, number>();
    const finishedBy = new Map<string, { computer: Computer; charge: number }>();
    const fromFirst = new Map<string, number>();
    const pay = (owner: string, amount: number, by: Computer) => {
      paid.set(owner, paid.get(owner)! + amount);
      if (by === a) fromFirst.set(owner, (fromFirst.get(owner) ?? 0) + amount);
    };
    let members: Computer[] = [];

    const answer = async (computer: Computer) => {
      await world.only(computer);
      const asking = world.ask();
      const job = await world.leaseSoon(computer);
      expect(job).not.toBeNull();
      expect((await world.finish(computer, job!, 5 + Math.floor(world.random() * 300))).status).toBe(200);
      expect((await asking).status).toBe(200);
      const charge = await world.charged(job!.id);
      finishedBy.set(job!.id, { computer, charge });
      if (!members.includes(computer)) return pay(computer.owner, charge, computer);
      answered.set(computer.owner, (answered.get(computer.owner) ?? 0) + 1);
      const all = members.reduce((sum, member) => sum + (answered.get(member.owner) ?? 0), 0);
      let own = charge;
      for (const member of members.filter((one) => one !== computer)) {
        const share = Math.floor((charge * (answered.get(member.owner) ?? 0)) / all);
        pay(member.owner, share, computer);
        own -= share;
      }
      pay(computer.owner, own, computer);
    };
    const settled = async () => {
      for (const computer of world.computers) expect(await hostHeldBalance(world.store, computer.owner), `owner of ${computer.id}`).toBe(paid.get(computer.owner));
      expect(await world.credits()).toBe(CREDIT - [...finishedBy.values()].reduce((sum, one) => sum + one.charge, 0));
    };

    await answer(a);
    await answer(b);
    await settled();

    const pool = await world.store.createPool({ id: `pool-${world.name}`, owner_account_id: a.owner, name: "Shared", routing_mode: "prefer-pool", allow_public_spend: 0, split_mode: "pro_rata_tokens", created_at: Date.now(), updated_at: Date.now() });
    await world.store.addPoolHost(pool.id, a.id, Date.now());
    await world.store.addPoolHost(pool.id, b.id, Date.now());
    members = [a, b];
    for (let round = 0; round < 6 + Math.floor(world.random() * 6); round++) await answer(world.computers[Math.floor(world.random() * 3)]!);
    await answer(a);
    await answer(b);
    await settled();
    expect(paid.get(a.owner)! + paid.get(b.owner)! + paid.get(outsider.owner)!).toBe(CREDIT - (await world.credits()));

    await world.store.removePoolHost(pool.id, b.id);
    members = [a];
    await answer(b);
    await answer(a);
    await settled();

    const lost = [...finishedBy.values()].filter((one) => one.computer === a).reduce((sum, one) => sum + one.charge, 0);
    const before = await world.credits();
    const result = await forfeitHeldEarnings(world.store, { id: a.id, account_id: a.owner }, Date.now());
    expect(result.forfeited).toBe(lost);
    expect(result.refunded).toBe(lost);
    expect(await world.credits()).toBe(before + lost);
    expect(await world.earned()).toBe(CREDIT - (await world.credits()));
    for (const computer of world.computers) expect(await hostHeldBalance(world.store, computer.owner), `owner of ${computer.id}`).toBe(paid.get(computer.owner)! - (fromFirst.get(computer.owner) ?? 0));
    expect(fromFirst.get(b.owner) ?? 0).toBeGreaterThan(0);
    expect((await forfeitHeldEarnings(world.store, { id: a.id, account_id: a.owner }, Date.now())).forfeited).toBe(0);
  });

  it.each(seeds)("returns the charge and pays nobody when an answer arrives sealed to a key the site cannot open (seed %i)", async (seed) => {
    const world = await World.open(await open(), "closed", seed, 2, true);
    const had = await world.credits();
    const stranger = () => publicKey(Uint8Array.from({ length: 32 }, () => Math.floor(world.random() * 256)));
    const sealed = async (jobId: string, to: string | null) => {
      const request = JSON.parse((await world.store.getJob(jobId))!.request_json) as { coordinator_epk: string };
      return to ?? request.coordinator_epk;
    };
    const result = (jobId: string) => JSON.stringify({ id: jobId, choices: [{ message: { role: "assistant", content: "one two three" } }] });
    for (let round = 0; round < 4; round += 1) {
      const stream = world.random() < 0.5;
      const wrong = round < 3;
      const brokenAt = stream && wrong && world.random() < 0.5 ? "a piece" : "the end";
      const computer = world.computers[Math.floor(world.random() * world.computers.length)]!;
      const other = world.computers.find((one) => one !== computer)!;
      const before = await world.credits();
      const asking = world.ask({ stream });
      let job = await world.leaseSoon(computer, 2_000);
      const from = job ? computer : other;
      job = job ?? (await world.leaseSoon(other));
      expect(job).not.toBeNull();
      const good = await sealed(job!.id, null);
      const bad = stranger();
      if (stream) expect((await world.host(from, `/v1/host/jobs/${job!.id}/push`, { sealed: sealString(wrong && brokenAt === "a piece" ? bad : good, "one ") })).status).toBe(200);
      const finished = await world.host(from, `/v1/host/jobs/${job!.id}/complete`, { sealed: sealString(wrong ? bad : good, result(job!.id)), usage: { prompt_tokens: 8, completion_tokens: 3 } });
      const answer = await asking;
      const text = await answer.text();
      for (let turn = 0; turn < REAL_TURNS; turn++) await vi.advanceTimersByTimeAsync(50);
      const told = `seed ${seed} round ${round}: ${stream ? "streamed" : "whole"}, broken at ${wrong ? brokenAt : "nothing"}`;
      if (!wrong) {
        expect([answer.status, text.includes("one two three") || text.includes("one ")], told).toEqual([200, true]);
        expect(await world.charged(job!.id), told).toBeGreaterThan(0);
        expect(before - (await world.credits()), told).toBe(await world.charged(job!.id));
        continue;
      }
      expect(text, told).toContain("seal_open_failed");
      expect(text, told).not.toContain("three");
      if (!stream) expect(answer.status, told).toBe(502);
      expect(await world.credits(), told).toBe(before);
      expect(await world.earned(), told).toBe(0);
      expect([200, 409], told).toContain(finished.status);
      expect((await world.store.getHost(from.id))?.quarantined ?? 0, told).toBe(0);
    }
    expect(await world.credits()).toBeLessThan(had);
    expect(await world.earned()).toBe(had - (await world.credits()));
  });

  it.each(seeds)("charges for the words that arrived, whatever count the computer reports (seed %i)", async (seed) => {
    const sealing = seed % 3 !== 0;
    const world = await World.open(await open(), "counted", seed, 2, sealing);
    const kinds = ["honest", "padded", "padded prompt", "too long", "thinking", "tools", "moved"] as const;
    const most = 600;
    const question = 24;
    const words = ["tide ", "pools ", "潮だまり", "{\"a\": 1}, ", "3.14159 ", "Привет "];
    const write = (count: number) => Array.from({ length: count }, () => words[Math.floor(world.random() * words.length)]).join("");
    for (const kind of [...kinds, ...kinds].sort(() => world.random() - 0.5)) {
      const stream = kind === "moved" || world.random() < 0.5;
      const told = `seed ${seed} ${sealing ? "sealed" : "open"} ${stream ? "streamed" : "whole"} ${kind}`;
      const [before, earnedBefore] = [await world.credits(), await world.earned()];
      const asking = world.ask({ stream, max_tokens: most, ...(stream ? { stream_options: { include_usage: true } } : {}) });
      const send = async (computer: Computer, job: Leased, path: string, name: string, value: unknown, more: object = {}) => {
        const request = JSON.parse((await world.store.getJob(job.id))!.request_json) as { coordinator_epk?: string };
        const text = typeof value === "string" ? value : JSON.stringify(value);
        return world.host(computer, `/v1/host/jobs/${job.id}/${path}`, { ...(request.coordinator_epk ? { sealed: sealString(request.coordinator_epk, text) } : { [name]: value }), ...more });
      };
      const take = async (among: Computer[]): Promise<[Computer, Leased]> => {
        for (let look = 0; look < 60; look++) for (const computer of among) {
          const job = await world.leaseSoon(computer, 0);
          if (job) return [computer, job];
        }
        throw new Error(`${told}: nobody was given the question`);
      };
      let [computer, job] = await take(world.computers);
      const hold = await world.held(job.id);
      let earlier = 0;
      if (kind === "moved") {
        const begun = write(30);
        expect((await send(computer, job, "push", "content", begun)).status, told).toBe(200);
        earlier = Math.ceil(begun.length / 4);
        expect((await world.host(computer, `/v1/host/jobs/${job.id}/fail`, { error: "engine_stopped" })).status, told).toBe(200);
        [computer, job] = await take(world.computers.filter((one) => one !== computer));
      }
      const content = kind === "too long" ? "tide ".repeat(3_000) : kind === "tools" ? "" : write(5 + Math.floor(world.random() * 40));
      const thought = kind === "thinking" ? write(60) : "";
      const calls = kind === "tools" ? [{ id: "call_1", type: "function", function: { name: "look_up", arguments: JSON.stringify({ about: write(20) }) } }] : undefined;
      const written = mostTokens(content) + mostTokens(thought) + (calls ? mostTokens(JSON.stringify(calls)) : 0);
      const honest = kind === "honest" || kind === "thinking" || kind === "tools";
      const claims = honest ? Math.min(most, Math.ceil(written * (0.3 + world.random() * 0.6))) : kind === "too long" ? 3_000 : kind === "padded prompt" ? 1 : 5_000 + Math.floor(world.random() * 50_000);
      const prompt = kind === "padded prompt" ? 40_000 : question + earlier;
      const message = { role: "assistant", content, ...(thought ? { reasoning_content: thought } : {}), ...(calls ? { tool_calls: calls } : {}) };
      const usage = { prompt_tokens: prompt, completion_tokens: claims, total_tokens: prompt + claims };
      expect((await send(computer, job, "complete", "result", { id: job.id, choices: [{ message, finish_reason: "stop" }], usage }, { usage })).status, told).toBe(200);
      const text = await (await asking).text();
      for (let turn = 0; turn < REAL_TURNS; turn++) await vi.advanceTimersByTimeAsync(20);

      const bodies = stream ? text.split("\n\n").filter((line) => line.startsWith("data: {")).map((line) => JSON.parse(line.slice(6))) : [JSON.parse(text)];
      const shown = bodies.map((body) => body.usage).filter(Boolean).at(-1) as { prompt_tokens: number; completion_tokens: number };
      if (thought) expect(text, told).toContain("reasoning_content");
      const model = (await world.store.getModel(PHASE0_MODEL_ID))!;
      const spent = before - (await world.credits());
      expect(spent, told).toBe(Math.min(hold, priceForModel(model, Math.max(0, shown.prompt_tokens - earlier), shown.completion_tokens + earlier)));
      expect((await world.earned()) - earnedBefore, told).toBe(spent);
      expect((await world.store.getJob(job.id))!, told).toMatchObject({ gross_microusd: spent, prompt_tokens: shown.prompt_tokens, completion_tokens: shown.completion_tokens });
      expect(shown.completion_tokens, told).toBeLessThanOrEqual(most);
      if (honest) expect([shown.prompt_tokens, shown.completion_tokens], told).toEqual([prompt, claims]);
      if (kind === "padded" || kind === "moved") expect(shown.completion_tokens, told).toBeLessThanOrEqual(written + 24);
      if (kind === "padded prompt") expect(shown.prompt_tokens, told).toBeLessThan(300);
      if (kind === "too long") expect(shown.completion_tokens, told).toBe(most);

      const recounted = (await world.store.getLedgerByKey(`job:${job.id}:refund:recount`)) !== null;
      expect(recounted, told).toBe(sealing && !honest);
      if (!recounted) continue;
      await Promise.all([1, 2].map(() => recountAnswer(world.store, job.id, { prompt: 0, completion: 0 }, Date.now())));
      expect([before - (await world.credits()), (await world.earned()) - earnedBefore], told).toEqual([spent, spent]);
      expect((await world.store.getJob(job.id))!.completion_tokens, told).toBe(shown.completion_tokens);
    }
    for (const computer of world.computers) await forfeitHeldEarnings(world.store, { id: computer.id, account_id: computer.owner }, Date.now());
    expect([await world.credits(), await world.earned()]).toEqual([CREDIT, 0]);
  }, 30_000);

  it.each(seeds)("counts a pool's day by the words its members received, whatever its computers report (seed %i)", async (seed) => {
    const sealing = seed % 2 === 0;
    const world = await World.open(await open(), "pool-day", seed, 2, sealing);
    const { store } = world;
    const session = await signup(world.app, world.env, `asker-${world.name}@example.com`);
    const asker = session.body.account.id as string;
    await store.createPool({ id: "pool", owner_account_id: world.computers[0]!.owner, name: "Pool", routing_mode: "pool", allow_public_spend: 0, created_at: Date.now(), updated_at: Date.now() });
    await store.addPoolMember({ pool_id: "pool", account_id: asker, role: "member", created_at: Date.now() });
    await store.addPoolMember({ pool_id: "pool", account_id: world.computers[1]!.owner, role: "member", created_at: Date.now() });
    for (const computer of world.computers) await store.addPoolHost("pool", computer.id, Date.now());
    world.key = (await json<{ key: string }>(await world.app.request("/v1/api-keys", { method: "POST", headers: { Cookie: `neuronpool_session=${session.cookie}`, "Content-Type": "application/json" }, body: JSON.stringify({ pool_id: "pool" }) }, world.env))).key;
    const day = Date.UTC(2026, 11, 21);
    const counts = async () => [await store.getPoolDailyTokens("pool", day), await store.getPoolMemberDailyTokens("pool", asker, day)];
    const kinds = ["honest", "padded", "nothing", ...(sealing ? ["unreadable"] : [])];
    let [due, answered] = [0, 0];
    for (const kind of [...kinds, ...kinds].sort(() => world.random() - 0.5)) {
      const stream = world.random() < 0.5;
      const story = `seed ${seed} ${stream ? "streamed" : "whole"} ${kind}`;
      const asking = world.ask({ stream }, undefined, "pool");
      let taken: [Computer, Leased] | null = null;
      for (let look = 0; look < 60 && !taken; look++) for (const each of world.computers) {
        const leased: Leased | null = taken ? null : await world.leaseSoon(each, 0);
        if (leased) taken = [each, leased];
      }
      const [computer, job]: [Computer, Leased] = taken!;
      const question = (await counts())[0]! - due;
      expect(question, story).toBeLessThan(40);
      due += question;
      const content = "tide ".repeat(40 + Math.floor(world.random() * 200));
      const real = usualTokens(content);
      const claims = kind === "honest" ? Math.ceil(real * 0.8) : kind === "nothing" ? 0 : 50_000;
      const usage = { prompt_tokens: 20, completion_tokens: claims, total_tokens: 20 + claims };
      const result = { id: job.id, choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }], usage };
      const sealKey = (JSON.parse((await store.getJob(job.id))!.request_json) as { coordinator_epk?: string }).coordinator_epk;
      expect(Boolean(sealKey), story).toBe(sealing);
      const sealed = sealKey && sealString(kind === "unreadable" ? publicKey(new Uint8Array(32).fill(9)) : sealKey, JSON.stringify(result));
      const finish = () => world.host(computer, `/v1/host/jobs/${job.id}/complete`, { ...(sealed ? { sealed } : { result }), usage });
      expect((await finish()).status, story).toBe(200);
      await (await asking).text();
      for (let turn = 0; turn < REAL_TURNS; turn++) await vi.advanceTimersByTimeAsync(20);
      await finish();
      const words = kind === "unreadable" ? 0 : kind === "honest" ? claims : real;
      due += words;
      answered += words;
      expect(await counts(), story).toEqual([due, due]);
      const rows = await store.listPoolUsage("pool", 0);
      expect(rows.reduce((sum, row) => sum + row.completion_tokens, 0), story).toBe(answered);
      await Promise.all([1, 2, 3].map((claim) => recountAnswer(store, job.id, { prompt: 20, completion: claim * 10 }, Date.now())));
      const left = (await store.listPoolUsage("pool", 0)).reduce((sum, row) => sum + row.completion_tokens, 0);
      due += left - answered;
      answered = left;
      expect(await counts(), story).toEqual([due, due]);
    }
    expect((await store.listPoolUsage("pool", 0)).length).toBe(kinds.length * 2);
    expect(await buyerBalance(store, asker)).toBe(0);
  }, 30_000);

  it.each(seeds.slice(0, 6))("ranks computers by the speed the site measured, whatever they report or do in private (seed %i)", async (seed) => {
    const sealing = seed % 2 === 0;
    const world = await World.open(await open(), "speed", seed, 2, sealing);
    const at = Math.floor(world.random() * 2);
    const [honest, boaster] = [world.computers[at]!, world.computers[1 - at]!];
    const answer = async (computer: Computer, seconds: number, boasting: boolean, route = "public") => {
      await world.only(computer);
      const asking = world.ask({ stream: false }, undefined, route);
      const job = (await world.leaseSoon(computer))!;
      const text = "tide pools ".repeat(80);
      if (!boasting) await world.host(computer, `/v1/host/jobs/${job.id}/start`);
      await vi.advanceTimersByTimeAsync(seconds * 1_000);
      if (boasting) await world.host(computer, `/v1/host/jobs/${job.id}/start`);
      const usage = { prompt_tokens: 24, completion_tokens: boasting ? 9_000_000 : 160 };
      const result = { choices: [{ message: { role: "assistant", content: text } }], usage };
      const { coordinator_epk } = JSON.parse((await world.store.getJob(job.id))!.request_json) as { coordinator_epk?: string };
      expect(Boolean(coordinator_epk)).toBe(sealing);
      await world.host(computer, `/v1/host/jobs/${job.id}/complete`, coordinator_epk ? { sealed: sealString(coordinator_epk, JSON.stringify(result)), usage } : { result, usage });
      await (await asking).text();
      await realWorkDone();
      return usualTokens(text) / seconds;
    };
    const told = new Map<string, number>();
    for (let round = 0; round < 3; round++) {
      told.set(honest.id, await answer(honest, 5, false));
      told.set(boaster.id, await answer(boaster, 9, true));
    }
    const measured = async () => new Map((await world.store.hostSpeeds("public")).map((row) => [row.host_id, row.tps!]));
    const before = await measured();
    for (const [id, speed] of told) expect(before.get(id)! / speed, `seed ${seed}`).toBeGreaterThan(0.85);
    for (const [id, speed] of told) expect(before.get(id)! / speed, `seed ${seed}`).toBeLessThan(1.05);
    const own = await world.store.createAccount(`private-${world.name}@example.com`, "hash", Date.now());
    for (let index = 0; index < 5; index++) {
      const id = `private-${world.name}-${index}`;
      await world.store.createJob({ ...(await world.store.getJob((await world.store.listJobsForAccount(world.buyer, 0, 1))[0]!.id))!, id, buyer_account_id: own.id, host_id: boaster.id, billable: 0, status: "completed", started_at: Date.now() - 100, completed_at: Date.now() });
      await world.store.recordSpeed(id, 5_000, Date.now());
    }
    expect(await measured()).toEqual(before);
    expect((await world.store.hostSpeeds("private")).map((row) => row.host_id)).toEqual([boaster.id]);
    for (const computer of world.computers) await world.host(computer, "/v1/host/heartbeat", { host_id: computer.id });
    void world.ask();
    await realWorkDone();
    expect((await world.chosen())?.id, `seed ${seed}`).toBe(honest.id);
  });

  it.each(seeds.slice(0, 4))("raises a computer's standing once a day for each person it answers, however often they ask (seed %i)", async (seed) => {
    const world = await World.open(await open(), "standing", seed, 1);
    const computer = world.computers[0]!;
    const count = async () => (await world.store.getHost(computer.id))!.success_count;
    for (let day = 1; day <= 3; day++) {
      for (let turn = 0; turn < 4; turn++) {
        await world.host(computer, "/v1/host/heartbeat", { host_id: computer.id });
        const asking = world.ask();
        const job = await world.leaseSoon(computer);
        await world.finish(computer, job!, 5);
        expect((await asking).status).toBe(200);
      }
      expect(await count(), `day ${day}`).toBe(day);
      vi.setSystemTime(Date.now() + 24 * 60 * 60_000);
      await world.store.purgeHostAskers(Math.floor(Date.now() / 86_400_000));
    }
  });

  it.each(seeds.slice(0, 4))("never sends a paid question to the asker's own computer (seed %i)", async (seed) => {
    const world = await World.open(await open(), "own", seed, 2);
    const [other, own] = [world.computers[0]!, world.computers[1]!];
    await world.store.upsertHost({ ...(await world.store.getHost(own.id))!, id: `own-${world.name}`, account_id: world.buyer, reputation: 100, last_heartbeat_at: Date.now() });
    await world.store.updateHostReputation(`own-${world.name}`, { reputation: 100, probation: 0 }, Date.now());
    if (seed % 2 === 0) for (const id of [other.id, `own-${world.name}`]) await world.store.setHostFields(id, { trust_level: "software" }, Date.now());
    await world.only(other);
    const asking = world.ask();
    expect((await world.chosen())?.id).toBe(other.id);
    const job = await world.leaseSoon(other);
    expect(job).not.toBeNull();
    await world.finish(other, job!, 20);
    expect((await asking).status).toBe(200);
    await world.store.hostLeft(other.id, Date.now());
    const credits = await world.credits();
    expect((await world.ask()).status).toBe(503);
    expect(await world.credits()).toBe(credits);
  });

  it.each(seeds.slice(0, 6))("charges a reader who leaves early for what reached them, not for the count sent afterwards (seed %i)", async (seed) => {
    const world = await World.open(await open(), "left", seed, 1, true);
    const computer = world.computers[0]!;
    for (const [padded, late] of [[true, false], [true, true], [false, false]]) {
      const before = await world.credits();
      const asking = world.ask({ stream: true });
      const job = await world.leaseSoon(computer);
      const { coordinator_epk } = JSON.parse((await world.store.getJob(job!.id))!.request_json) as { coordinator_epk: string };
      const pieces = Array.from({ length: 5 + Math.floor(world.random() * 30) }, () => "tide ");
      const push = (text: string) => world.host(computer, `/v1/host/jobs/${job!.id}/push`, { sealed: sealString(coordinator_epk, text) });
      for (const piece of pieces) await push(piece);
      const reading = (await asking).body!.getReader();
      for (let seen = ""; seen.split("tide").length <= pieces.length; ) seen += new TextDecoder().decode((await reading.read()).value);
      const claims = padded ? 40_000 : pieces.length;
      const usage = { prompt_tokens: 24, completion_tokens: claims };
      const finish = () => world.host(computer, `/v1/host/jobs/${job!.id}/complete`, { sealed: sealString(coordinator_epk, JSON.stringify({ choices: [{ message: { role: "assistant", content: pieces.join("") } }], usage })), usage });
      if (late) (await reading.cancel(), await vi.advanceTimersByTimeAsync(45_000), await realWorkDone(), await finish());
      else {
        let finished = () => {};
        const done = new Promise<void>((resolve) => (finished = resolve));
        world.hook = (name, args, real) => (name === "updateJob" && (args[1] as Partial<Job>).most_completion_tokens !== undefined ? done.then(real) : undefined);
        await reading.cancel();
        await finish();
        finished();
      }
      for (let turn = 0; turn < 40; turn++) (await realWorkDone(), await vi.advanceTimersByTimeAsync(500));
      const row = (await world.store.getJob(job!.id))!;
      const told = `seed ${seed} ${padded ? "padded" : "honest"} ${late ? "late" : "at once"}: ${pieces.length} pieces`;
      if (padded) expect(row.completion_tokens, told).toBeLessThanOrEqual(mostTokens(pieces.join("")) + 24);
      else expect(row.completion_tokens, told).toBe(pieces.length);
      expect(before - (await world.credits()), told).toBe(row.gross_microusd);
      expect(await world.earned(), told).toBe(CREDIT - (await world.credits()));
    }
  });

  it.each(["row by row", "in one sum, as it used to be"])("pays the other owners after someone with many unpaid answers deletes their account (%s)", async (how) => {
    const world = await World.open(await open(), `leaves-${how.length}`, 9, 2);
    const [gone, stays] = world.computers.map((computer) => computer.owner) as [string, string];
    const earn = (owner: string, index: number) => creditAccount(world.store, owner, 1_000 + index, "host_earn_held", `earned-${world.name}-${owner}-${index}`, STARTS_AT + index);
    for (let index = 0; index < 620; index++) await earn(gone, index);
    await earn(stays, 700);
    if (how === "row by row") {
      await world.store.updateAccount(gone, { deletion_requested_at: STARTS_AT, deletion_finalize_at: STARTS_AT }, STARTS_AT);
      await finalizeAccountDeletion(world.store, gone, Date.now());
    } else await creditAccount(world.store, gone, -(await hostHeldBalance(world.store, gone)), "host_forfeit", `account_deletion_held_forfeit:${gone}`, Date.now());
    expect(await hostHeldBalance(world.store, gone)).toBe(0);
    const later = Date.now() + 41 * 86_400_000;
    for (let hour = 0; hour < (how === "row by row" ? 1 : 2); hour++) await releaseMaturedEarnings({ store: world.store, now: later + hour });
    expect(await hostHeldBalance(world.store, stays)).toBe(0);
    expect(await hostBalance(world.store, stays)).toBe(1_700);
    expect([await hostHeldBalance(world.store, gone), await hostBalance(world.store, gone)]).toEqual([0, 0]);
    expect(await world.store.listHeldEarnings(later, 10)).toEqual([]);
  });

  it.each([0, 1])("hands a computer a test question after a paid answer only when the draw says so (rate %i)", async (rate) => {
    const world = await World.open(await open(), `draw${rate}`, 5, 1);
    const computer = world.computers[0]!;
    answerSample.rate = rate;
    const asking = world.ask();
    const job = await world.leaseSoon(computer);
    expect((await world.finish(computer, job!, 12)).status).toBe(200);
    expect((await asking).status).toBe(200);
    const next = await world.leaseSoon(computer, 5_000);
    expect(next === null ? "nothing" : "a test question").toBe(rate === 1 ? "a test question" : "nothing");
    expect(next?.id).not.toBe(job!.id);
  });

  it.each(seeds.slice(0, 6))("opens a sealed answer that lands as the wait runs out (seed %i)", async (seed) => {
    const world = await World.open(await open(), "last-second", seed, 1, true);
    const computer = world.computers[0]!;
    const asking = world.ask();
    const job = await world.leaseSoon(computer);
    const request = JSON.parse((await world.store.getJob(job!.id))!.request_json) as { coordinator_epk: string };
    await vi.advanceTimersByTimeAsync(STARTS_AT + JOB_WAIT_MS - Date.now() - 1_000);
    let deliver = () => {};
    let reached = () => {};
    const slow = new Promise<void>((resolve) => (deliver = resolve));
    const saving = new Promise<void>((resolve) => (reached = resolve));
    world.hook = (name, args, real) =>
      name === "updateJob" && (args[1] as Partial<Job>).status === "completed" ? real().then(async (saved) => (reached(), await slow, saved)) : undefined;
    const result = { id: job!.id, choices: [{ message: { role: "assistant", content: "one two three" } }] };
    const finishing = world.host(computer, `/v1/host/jobs/${job!.id}/complete`, { sealed: sealString(request.coordinator_epk, JSON.stringify(result)), usage: { prompt_tokens: 8, completion_tokens: 3 } });
    await saving;
    await vi.advanceTimersByTimeAsync(1_000 + Math.floor(world.random() * 3_000));
    deliver();
    expect((await finishing).status, `seed ${seed}`).toBe(200);
    for (let turn = 0; turn < REAL_TURNS; turn++) await vi.advanceTimersByTimeAsync(10);
    const answer = await asking;
    expect([answer.status, await answer.text()], `seed ${seed}`).toEqual([200, expect.stringContaining("one two three")]);
    expect(await world.credits(), `seed ${seed}`).toBe(CREDIT - (await world.charged(job!.id)));
  });

  it.each(seeds.slice(0, 6))("moves, refunds and stops a question asked through Poe like any other (seed %i)", async (seed) => {
    const world = await World.open(await open(), "poe", seed, 2, true);
    world.env = { ...world.env, POE_ACCESS_KEY: "poe-test-key" };
    await world.store.upsertPoeBot({ bot: "tides", model: PHASE0_MODEL_ID, account_id: world.buyer, enabled: 1, created_at: STARTS_AT, updated_at: STARTS_AT });
    const poe = (signal?: AbortSignal) =>
      world.app.request("/poe/bots/tides", { method: "POST", signal, headers: { Authorization: "Bearer poe-test-key", "Content-Type": "application/json" }, body: JSON.stringify({ type: "query", query: [{ role: "user", content: "Tell me about tide pools." }] }) }, world.env);
    const taken = async (among: Computer[]): Promise<[Computer, Leased]> => {
      for (let look = 0; look < 40; look++) for (const computer of among) {
        const job = await world.leaseSoon(computer, 0);
        if (job) return [computer, job];
      }
      throw new Error(`seed ${seed}: nobody was given the question`);
    };
    const end = async (computer: Computer, job: Leased, to: string | null) => {
      const request = JSON.parse((await world.store.getJob(job.id))!.request_json) as { coordinator_epk: string };
      const key = to ?? request.coordinator_epk;
      return world.host(computer, `/v1/host/jobs/${job.id}/complete`, { sealed: sealString(key, JSON.stringify({ id: job.id, choices: [{ message: { role: "assistant", content: "one two three" } }] })), usage: { prompt_tokens: 8, completion_tokens: 3 } });
    };

    const moving = poe();
    const [first, before] = await taken(world.computers);
    expect((await world.host(first, `/v1/host/jobs/${before.id}/fail`, { error: "engine_stopped" })).status).toBe(200);
    const [second, moved] = await taken(world.computers.filter((one) => one !== first));
    expect([second.id === first.id, moved.id]).toEqual([false, before.id]);
    expect((await end(second, moved, null)).status).toBe(200);
    expect(await (await moving).text(), `seed ${seed}`).toContain("one two three");
    const paid = await world.credits();
    expect(paid).toBe(CREDIT - (await world.charged(before.id)));

    const closing = poe();
    const [closer, closed] = await taken(world.computers);
    await end(closer, closed, publicKey(Uint8Array.from({ length: 32 }, () => Math.floor(world.random() * 256))));
    expect(await (await closing).text(), `seed ${seed}`).toContain("The answer could not be read");
    for (let turn = 0; turn < REAL_TURNS; turn++) await vi.advanceTimersByTimeAsync(50);
    expect(await world.credits(), `seed ${seed}`).toBe(paid);

    const leaving = poe();
    const [writer, unread] = await taken(world.computers);
    const request = JSON.parse((await world.store.getJob(unread.id))!.request_json) as { coordinator_epk: string };
    const push = async () => json<{ stop?: boolean }>(await world.host(writer, `/v1/host/jobs/${unread.id}/push`, { sealed: sealString(request.coordinator_epk, "one ") }));
    expect((await push()).stop ?? false, `seed ${seed}`).toBe(false);
    await (await leaving).body!.cancel();
    for (let turn = 0; turn < REAL_TURNS; turn++) await vi.advanceTimersByTimeAsync(50);
    expect((await push()).stop, `seed ${seed}`).toBe(true);
  });

  it.each(seeds.slice(0, 4))("gives the hold back when a failed question has nowhere to go (seed %i)", async (seed) => {
    const world = await World.open(await open(), "nowhere", seed, 1);
    const computer = world.computers[0]!;
    const asking = world.ask({ stream: world.random() < 0.5 });
    const job = await world.leaseSoon(computer);
    expect(await world.credits()).toBe(CREDIT - (await world.held(job!.id)));
    await world.host(computer, `/v1/host/jobs/${job!.id}/fail`, { error: "engine_stopped" });
    await vi.advanceTimersByTimeAsync(JOB_WAIT_MS + 5_000);
    const answer = await asking;
    await answer.text();
    expect((await world.store.getJob(job!.id))?.status).toBe("failed");
    expect(await world.credits()).toBe(CREDIT);
    expect(await world.charged(job!.id)).toBe(0);
    expect((await world.finish(computer, job!, 50)).status).toBe(409);
    expect(await world.credits()).toBe(CREDIT);
  });

  it("releases the hold of a failed question nobody was waiting on, once", async () => {
    const world = await World.open(await open(), "stranded", 1, 1);
    const computer = world.computers[0]!;
    void world.ask();
    const job = await world.leaseSoon(computer);
    const hold = await world.held(job!.id);
    await world.store.updateJob(job!.id, { status: "failed", error: "engine_stopped", completed_at: Date.now() }, Date.now());
    expect(await world.credits()).toBe(CREDIT - hold);
    await vi.advanceTimersByTimeAsync(HOLD_GRACE_MS + 1_000);
    await expireStale(world.store, Date.now());
    await expireStale(world.store, Date.now());
    expect(await world.credits()).toBe(CREDIT);
    expect(await world.store.listFailedJobsHolding(Date.now(), 10)).toEqual([]);
    expect(await world.store.updateJob(job!.id, { status: "queued" }, Date.now(), { unfinished: true })).toBeNull();
  });

  it("never charges for a question the reader was told failed to save", async () => {
    const world = await World.open(await open(), "unsaved", 2, 1);
    let lost = false;
    world.hook = (name, _args, real) => {
      if (name !== "createHeldJob" || lost) return undefined;
      lost = true;
      return real().then(() => Promise.reject(new Error("reply_lost")));
    };
    const answer = await world.ask();
    expect(answer.status).toBe(500);
    expect(await world.lease(world.computers[0]!)).toBeNull();
    expect(await world.credits()).toBe(CREDIT);
    const jobs = await world.store.listJobsForAccount(world.buyer, 0, 10);
    expect(jobs.map((job) => job.status)).toEqual(["failed"]);
  });

  it.each([10, 0.1])("delivers the answer when the money write fails, then pays out exactly what was charged at the asked price (price x%s)", async (factor) => {
    const world = await World.open(await open(), `settle-${factor}`, 3, 1);
    const computer = world.computers[0]!;
    const asking = world.ask();
    const job = await world.leaseSoon(computer);
    const hold = await world.held(job!.id);
    const before = (await world.store.getModel(PHASE0_MODEL_ID))!;
    let refused = false;
    world.hook = (name) => {
      if (name !== "settleLedger" || refused) return undefined;
      refused = true;
      return Promise.reject(new Error("write_failed"));
    };
    expect((await world.finish(computer, job!, 200, `tide pools are small seas${" tide".repeat(200)}`)).status).toBe(200);
    const answer = await asking;
    expect(answer.status).toBe(200);
    expect(JSON.stringify(await answer.json())).toContain("tide pools are small seas");
    expect(refused).toBe(true);
    expect(await world.charged(job!.id)).toBe(0);
    expect(await world.credits()).toBe(CREDIT - hold);

    await world.store.updateModelPrices(PHASE0_MODEL_ID, Math.round(before.input_microusd_per_token * factor), Math.round(before.output_microusd_per_token * factor));
    await vi.advanceTimersByTimeAsync(SETTLE_RETRY_AFTER_MS + 1_000);
    expect(await settleMissedJobs(world.store, Date.now())).toBe(1);
    expect(await settleMissedJobs(world.store, Date.now())).toBe(0);

    await world.store.updateModelPrices(PHASE0_MODEL_ID, before.input_microusd_per_token, before.output_microusd_per_token);
    const control = world.ask();
    const again = await world.leaseSoon(computer);
    expect((await world.finish(computer, again!, 200)).status).toBe(200);
    expect((await control).status).toBe(200);
    const fair = await world.charged(again!.id);

    expect(await world.charged(job!.id)).toBe(fair);
    expect(await world.earned()).toBe(fair * 2);
    expect(await world.credits()).toBe(CREDIT - fair * 2);
  });

  it("settles a half-written charge for the amount already taken", async () => {
    const world = await World.open(await open(), "half", 4, 1);
    const computer = world.computers[0]!;
    void world.ask();
    const job = await world.leaseSoon(computer);
    world.hook = (name) => (name === "settleLedger" ? Promise.reject(new Error("write_failed")) : undefined);
    expect((await world.finish(computer, job!, 300)).status).toBe(200);
    world.hook = () => undefined;
    await creditAccount(world.store, world.buyer, -1_234, "inference", `job:${job!.id}:buyer`, Date.now(), job!.id);
    await vi.advanceTimersByTimeAsync(SETTLE_RETRY_AFTER_MS + 1_000);
    await settleMissedJobs(world.store, Date.now());
    expect(await world.earned()).toBe(1_234);
    expect((await world.store.getJob(job!.id))?.gross_microusd).toBe(1_234);
    expect(await world.credits()).toBe(CREDIT - 1_234);
  });

  it("gives the hold back after a sweep that was cut off between failing a question and releasing it", async () => {
    const world = await World.open(await open(), "cut", 5, 1);
    void world.ask();
    const job = await world.leaseSoon(world.computers[0]!);
    const hold = await world.held(job!.id);
    const cut = hooked(world.store, (name) => (name === "releaseFailedHold" ? Promise.reject(new Error("cut_off")) : undefined));
    await expect(abandonJob(cut, job!.id, "abandoned", Date.now())).rejects.toThrow("cut_off");
    expect((await world.store.getJob(job!.id))?.status).toBe("failed");
    expect(await world.credits()).toBe(CREDIT - hold);
    for (let minute = 0; minute < 4; minute++) {
      await vi.advanceTimersByTimeAsync(60_000);
      await expireStale(world.store, Date.now());
    }
    expect(await world.credits()).toBe(CREDIT);
  });

  it.each(["pictures waiting their turn", "long answers still being written"])("ends a stuck question behind 500 older healthy ones (%s)", async (front) => {
    const world = await World.open(await open(), `behind-${front.length}`, 6, 1);
    const computer = world.computers[0]!;
    const row = (index: number, more: Partial<Job>): Job => ({
      id: `front-${world.name}-${index}`, buyer_account_id: world.buyer, host_id: null, status: "queued", model: PHASE0_MODEL_ID, stream: 0, request_json: "{}", result_json: null, error: null,
      prompt_tokens: null, completion_tokens: null, gross_microusd: null, lease_expires_at: null, created_at: Date.now() + index, updated_at: Date.now(), completed_at: null, billable: 0, ...more,
    });
    for (let index = 0; index < 500; index++) {
      await world.store.createJob(front.startsWith("pictures") ? row(index, { kind: "image" }) : row(index, { status: "running", host_id: computer.id, lease_expires_at: Date.now() + 3 * 60 * 60_000 }));
    }
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    const stuck = await world.store.createJob(row(501, { id: `stuck-${world.name}`, billable: 1, created_at: Date.now() }));
    expect(await reserveJob(world.store, world.buyer, stuck.id, 2_000_000, Date.now())).toBe(true);
    await vi.advanceTimersByTimeAsync(JOB_WAIT_MS + 60_000);
    await expireStale(world.store, Date.now());
    expect((await world.store.getJob(stuck.id))?.status).toBe("failed");
    expect(await world.credits()).toBe(CREDIT);
    expect((await world.store.getJob(`front-${world.name}-0`))?.status).toBe(front.startsWith("pictures") ? "queued" : "running");
  });

  it.each(["after the computer went quiet", "as the wait ran out"])("delivers the answer when a give-up and a finish land together (%s)", async (when) => {
    const world = await World.open(await open(), `overlap-${when.length}`, 7, 1);
    const computer = world.computers[0]!;
    const asking = world.ask();
    const job = await world.leaseSoon(computer);
    if (when.startsWith("after")) expect((await world.host(computer, `/v1/host/jobs/${job!.id}/start`)).status).toBe(200);
    let finishing: Promise<Response> | null = null;
    world.hook = (name, args, real) => {
      if (name !== "failJobIfOpen" || args[0] !== job!.id) return undefined;
      finishing ??= world.finish(computer, job!, 120, "the finish got there first");
      return finishing.then(real);
    };
    await vi.advanceTimersByTimeAsync(JOB_WAIT_MS + 5_000);
    const answer = await asking;
    expect(finishing).not.toBeNull();
    expect(answer.status).toBe(200);
    expect(JSON.stringify(await answer.json())).toContain("the finish got there first");
    expect(await world.charged(job!.id)).toBeGreaterThan(0);
    expect(await world.earned()).toBe(await world.charged(job!.id));
  });

  it.each(seeds.slice(0, 3))("holds for all of a question: parts, tool definitions and tool calls, but not the bytes of a picture (seed %i)", async (seed) => {
    const world = await World.open(await open(), "sizes", seed, 1);
    const computer = world.computers[0]!;
    const text = Array.from({ length: 400 + Math.floor(world.random() * 800) }, (_, index) => `word${index}`).join(" ");
    const heldFor = async (more: Record<string, unknown>): Promise<number> => {
      void world.ask(more);
      const job = await world.leaseSoon(computer);
      const hold = await world.held(job!.id);
      await world.finish(computer, job!, 5);
      return hold;
    };
    const plain = await heldFor({ messages: [{ role: "user", content: text }] });
    const parts = await heldFor({ messages: [{ role: "user", content: [{ type: "text", text: text.slice(0, 500) }, { type: "text", text: text.slice(500) }] }] });
    const picture = await heldFor({ messages: [{ role: "user", content: [{ type: "text", text }, { type: "image_url", image_url: { url: `data:image/png;base64,${"A".repeat(400_000)}` } }] }] });
    const tools = await heldFor({ messages: [{ role: "user", content: text }], tools: [{ type: "function", function: { name: "look_up", description: text, parameters: { type: "object", properties: {} } } }] });
    const calls = await heldFor({
      messages: [{ role: "user", content: text }, { role: "assistant", content: "", tool_calls: [{ id: "call_1", type: "function", function: { name: "look_up", arguments: JSON.stringify({ query: text }) } }] }],
    });
    const short = await heldFor({ messages: [{ role: "user", content: "hi" }] });
    const prompt = plain - short;
    expect(prompt).toBeGreaterThan(0);
    expect(parts).toBe(plain);
    expect(picture).toBeGreaterThan(plain);
    expect(picture).toBeLessThan(plain + prompt * 2);
    expect(tools).toBeGreaterThanOrEqual(plain + prompt);
    expect(calls).toBeGreaterThanOrEqual(plain + prompt);
  });

  it("tells a computer to stop when the reader of a paid answer leaves, and charges for what was written", async () => {
    const world = await World.open(await open(), "leaves", 8, 1);
    const computer = world.computers[0]!;
    const asking = world.ask({ stream: true });
    const job = await world.leaseSoon(computer);
    const hold = await world.held(job!.id);
    const push = async (content: string) => json<{ stop?: boolean }>(await world.host(computer, `/v1/host/jobs/${job!.id}/push`, { content }));
    expect((await push("one ")).stop).toBeUndefined();
    const answer = await asking;
    const reader = answer.body!.getReader();
    await reader.read();
    expect((await push("two ")).stop).toBeUndefined();
    await reader.cancel();
    expect((await push("three ")).stop).toBe(true);
    expect((await world.finish(computer, job!, 3, "one two three ")).status).toBe(200);
    const charge = await world.charged(job!.id);
    expect(charge).toBeGreaterThan(0);
    expect(charge).toBeLessThan(hold / 50);
    expect(await world.credits()).toBe(CREDIT - charge);
  });

  it.each(seeds.slice(0, 4))("tells a computer to stop when the reader of a whole answer leaves, and charges only for what was written (seed %i)", async (seed) => {
    const world = await World.open(await open(), "gone", seed, 1);
    const computer = world.computers[0]!;
    const leaving = new AbortController();
    const asking = world.ask({ stream: false }, leaving.signal).catch(() => null);
    const job = await world.leaseSoon(computer);
    const hold = await world.held(job!.id);
    const push = async (content: string) => json<{ stop?: boolean }>(await world.host(computer, `/v1/host/jobs/${job!.id}/push`, { content }));
    const before = 1 + Math.floor(world.random() * 5);
    for (let said = 0; said < before; said += 1) expect((await push("word ")).stop).toBeUndefined();
    await vi.advanceTimersByTimeAsync(Math.floor(world.random() * 120_000));
    leaving.abort();
    for (let turn = 0; turn < REAL_TURNS; turn++) await vi.advanceTimersByTimeAsync(10);
    expect((await push("more ")).stop).toBe(true);
    expect((await world.finish(computer, job!, before + 1, "word ".repeat(before) + "more ")).status).toBe(200);
    await asking;
    const charge = await world.charged(job!.id);
    expect(charge).toBeGreaterThan(0);
    expect(charge).toBeLessThan(hold / 50);
    expect(await world.credits()).toBe(CREDIT - charge);
    expect(await world.earned()).toBe(charge);
  });

  it.each(seeds.slice(0, 4))("takes a repeated finish from the same computer as done, pays once and still delivers the answer (seed %i)", async (seed) => {
    const world = await World.open(await open(), "again", seed, 2);
    const stream = world.random() < 0.5;
    const lostBeforeTheReader = world.random() < 0.5;
    const real = world.hub.complete.bind(world.hub);
    let dropped = 0;
    world.hub.complete = async (...given) => {
      if (lostBeforeTheReader && dropped++ === 0) throw new Error("cut off");
      return real(...given);
    };
    const asking = world.ask({ stream });
    const first = await world.leaseSoon(world.computers[0]!, 2_000);
    const computer = first ? world.computers[0]! : world.computers[1]!;
    const other = world.computers.find((one) => one !== computer)!;
    const job = first ?? (await world.leaseSoon(computer));
    const words = 20 + Math.floor(world.random() * 200);
    const once = await world.finish(computer, job!, words, "all of it").catch(() => null);
    expect(once?.status ?? 500).toBe(lostBeforeTheReader ? 500 : 200);
    const charge = await world.charged(job!.id);
    expect(charge).toBeGreaterThan(0);
    for (let again = 0; again < 1 + Math.floor(world.random() * 3); again += 1) expect((await world.finish(computer, job!, words, "all of it")).status).toBe(200);
    expect((await world.finish(other, job!, words * 9, "someone else")).status).toBe(409);
    const answer = await asking;
    expect(answer.status).toBe(200);
    expect(await answer.text()).toContain("all of it");
    expect(await world.charged(job!.id)).toBe(charge);
    expect(await world.credits()).toBe(CREDIT - charge);
    expect(await world.earned()).toBe(charge);
  });

  it("ends an answer that is still being written near the 30 minute limit, and pays for it", async () => {
    const world = await World.open(await open(), "long", 9, 1);
    const computer = world.computers[0]!;
    const asking = world.ask({ stream: true });
    const job = await world.leaseSoon(computer);
    await world.host(computer, `/v1/host/jobs/${job!.id}/push`, { content: "first " });
    const answer = await asking;
    const reader = answer.body!.getReader();
    let text = "";
    const reading = (async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        text += new TextDecoder().decode(value);
      }
    })();
    let stopped = false;
    let words = 0;
    for (let waited = 0; waited < MAX_JOB_MS && !stopped; waited += 20_000) {
      await vi.advanceTimersByTimeAsync(20_000);
      await world.host(computer, "/v1/host/heartbeat", { host_id: computer.id });
      if (waited % 60_000 === 0) await expireStale(world.store, Date.now());
      const pushed = await json<{ stop?: boolean }>(await world.host(computer, `/v1/host/jobs/${job!.id}/push`, { content: `w${words} ` }));
      words += 1;
      stopped = pushed.stop === true;
    }
    expect(stopped).toBe(true);
    expect(Date.now() - STARTS_AT).toBeGreaterThanOrEqual(ANSWER_STOP_MS);
    expect(Date.now() - STARTS_AT).toBeLessThan(MAX_JOB_MS);
    expect((await world.finish(computer, job!, words)).status).toBe(200);
    await reading;
    expect(text).toContain(`w${words - 1} `);
    expect(text).toContain("[DONE]");
    expect(text).not.toContain('"error"');
    expect(await world.charged(job!.id)).toBeGreaterThan(0);
    expect(await world.earned()).toBe(await world.charged(job!.id));
  });
});
