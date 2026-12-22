import { answerSealer, openString, type SealedEnvelope, sealString } from "@neuronpool/shared";
import type { LineNews } from "@neuronpool/shared";
import { ATTEMPT_HEADER, HOST_ID_HEADER, LINE_RETURN_MS, LINK_RETURN_MS, PHASE0_MODEL_ID } from "@neuronpool/shared";
import { x25519 } from "@noble/curves/ed25519.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import { json, realWorkDone, seeded, signup, testEnv } from "../test-helpers";
import type { ChatRequest } from "../types";
import { resetStallStateForTests } from "./failover";
import { type JobWaitOptions, type LineAbout, type LineEar, MemoryJobHub, readRelayed } from "./job-hub";
import type { Ring } from "./ring";
import { extractCompleteCommitment } from "./verify";

type Wire = { from: number; stop: boolean; closed: boolean; ear: LineEar | null };

class SimHub extends MemoryJobHub {
  constructor(private relayed = false) {
    super(relayed ? { relay: true } : {});
  }

  async wait(jobId: string, stream: boolean, timeoutMs: number, opts?: JobWaitOptions): Promise<Response> {
    const res = await super.wait(jobId, stream, timeoutMs, opts);
    return this.relayed ? readRelayed(res, jobId, stream, () => {}, opts?.includeUsage ?? false, opts?.model) : res;
  }

  wires = new Map<string, Wire>();
  finishing = new Map<string, () => Promise<void>>();
  finished = new Map<string, number>();

  async letGo(jobId: string, attempt: number, unlessSpoken?: boolean): Promise<boolean> {
    const released = await super.letGo(jobId, attempt, unlessSpoken);
    const finish = this.finishing.get(jobId);
    this.finishing.delete(jobId);
    await finish?.();
    return released;
  }

  async complete(...given: Parameters<MemoryJobHub["complete"]>): Promise<void> {
    this.finished.set(given[0], (this.finished.get(given[0]) ?? 0) + 1);
    return super.complete(...given);
  }

  async connect(jobId: string, _request: Request, about: LineAbout): Promise<Response> {
    const wire: Wire = { from: 0, stop: false, closed: false, ear: null };
    const hear = (news: LineNews) => {
      if ("from" in news) wire.from = news.from;
      else wire.stop = true;
    };
    wire.ear = this.connectLine(jobId, { tell: hear, close: () => void (wire.closed = true) }, about);
    this.wires.set(`${jobId}:${about.host}:${about.attempt}`, wire);
    return new Response(null, { status: 200 });
  }
}

type Fault = "drops_briefly" | "drops_for_long" | "fails" | "dies" | "loses_the_end" | "finishes_unheard";

type Computer = {
  id: string;
  auth: Record<string, string>;
  slots: number;
  pace: number;
  linked: boolean;
  alive: boolean;
  dark: boolean;
  paused: boolean;
  key: Uint8Array | null;
  busy: number;
  faults: Fault[];
  chance: number;
  faulted: Set<string>;
  wires: Set<Wire>;
};

type Reader = { question: number; stream: boolean; done: boolean; ok: boolean; text: string; jobId: string | null; status: number; ending: string; took: number; code: string | null };

type World = {
  app: ReturnType<typeof createApp>;
  env: ReturnType<typeof testEnv>;
  store: MemoryNeuronpoolStore;
  hub: SimHub;
  random: () => number;
  computers: Computer[];
  readers: Reader[];
  key: string;
  session: Record<string, string>;
  removed: number | null;
  leases: Map<string, string[]>;
  rung: string[];
  faults: Map<string, Fault[]>;
  broken: string[];
  calls: number;
  deathsLeft: number;
  tools: boolean;
  refuses: number;
};

type Shape = {
  tools?: boolean;
  computers: number;
  steady: number;
  questions: number;
  faults: Fault[];
  chance: number;
  deaths: number;
  streamed: (random: () => number) => boolean;
  paused?: number;
  sealed?: number;
  allPauseAt?: number;
  removeAt?: { from: number; count: number };
  refuses?: number;
  relay?: boolean;
  dark?: number;
  darkFor?: number;
  slots?: number;
  pace?: number;
};

const STARTS_AT = 1_800_000_000_000;
const TRACED = process.env.SIM_TRACE ? Number(process.env.SIM_TRACE) : -1;
const MOVES_BEFORE_A_DEATH = 2;
const STALE_TALK_MS = 250;
const PAUSED_ANSWER_MS = 5_000;
const ENDING_SHOWN = 90;
const MOST_REAL_TURNS = 40;
const MOST_IDLE_TURNS = 200;
const SETTLE_STEPS = 20;
const SETTLE_STEP_MS = 250;
const later = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const ASKING_TURNS = 12;
const realTurn = () => new Promise<void>((resolve) => setImmediate(resolve));
const realTurns = async (count: number) => {
  for (let turn = 0; turn < count; turn++) await realTurn();
};
const pick = (random: () => number, low: number, high: number) => low + Math.floor(random() * (high - low + 1));

function answerTo(question: number): string {
  const words = 6 + ((question * 37) % 50);
  return Array.from({ length: words }, (_, word) => `q${question}w${word} `).join("");
}

async function settled(world: World): Promise<void> {
  await realWorkDone(() => world.calls > 0, MOST_REAL_TURNS);
}

async function call(world: World, path: string, init: RequestInit): Promise<Response> {
  world.calls += 1;
  try {
    return await world.app.request(path, init, world.env);
  } finally {
    world.calls -= 1;
  }
}

async function newWorld(seed: number, shape: Shape): Promise<World> {
  const random = seeded(seed);
  const store = new MemoryNeuronpoolStore();
  const hub = new SimHub(shape.relay === true);
  const computers: Computer[] = [];
  const ring: Ring = async (hostId) => {
    const computer = computers.find((one) => one.id === hostId);
    world.rung.push(hostId);
    if (!computer?.alive) return "gone";
    if (!computer.linked) return "unlinked";
    if (computer.dark) return "heard";
    void look(world, computer);
    return "heard";
  };
  const app = createApp({ store, jobs: hub, ring, now: () => Date.now() });
  const env = testEnv();
  const world: World = { app, env, store, hub, random, computers, readers: [], key: "", session: {}, removed: null, leases: new Map(), rung: [], faults: new Map(), broken: [], calls: 0, deathsLeft: shape.deaths, tools: shape.tools === true, refuses: shape.refuses ?? 0 };
  const { cookie } = await signup(app, env, `owner${seed}@example.com`);
  const session = { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" };
  world.session = session;
  world.key = (await json<{ key: string }>(await call(world, "/v1/api-keys", { method: "POST", headers: session, body: "{}" }))).key;
  for (let index = 0; index < shape.computers; index++) {
    const token = (await json<{ token: string }>(await call(world, "/v1/host-tokens", { method: "POST", headers: session }))).token;
    const auth: Record<string, string> = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const slots = shape.slots ?? pick(random, 1, 4);
    const key = random() < (shape.sealed ?? 0.5) ? Uint8Array.from({ length: 32 }, () => pick(random, 0, 255)) : null;
    const registered = await call(world, "/v1/host/register", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ os: "linux", hostname: `computer-${index}`, runner: "llamacpp", models: [PHASE0_MODEL_ID], slots, ...(key ? { seal_pubkey: btoa(String.fromCharCode(...x25519.getPublicKey(key))) } : {}) }),
    });
    const steady = index < shape.steady;
    const id = (await json<{ host: { id: string } }>(registered)).host.id;
    auth[HOST_ID_HEADER] = id;
    computers.push({
      id,
      auth,
      slots,
      pace: shape.pace ?? pick(random, 4, 30),
      linked: random() < 0.7,
      alive: true,
      dark: index >= shape.computers - (shape.dark ?? 0),
      paused: index < (shape.paused ?? 0),
      key,
      busy: 0,
      faults: steady ? [] : shape.faults,
      chance: steady ? 0 : shape.chance,
      faulted: new Set(),
      wires: new Set(),
    });
    if (index < (shape.paused ?? 0)) await call(world, "/v1/host/heartbeat", { method: "POST", headers: auth, body: JSON.stringify({ host_id: id, paused_reason: "manual" }) });
  }
  return world;
}

function die(world: World, computer: Computer): void {
  computer.alive = false;
  for (const wire of computer.wires) wire.ear?.lost();
  computer.wires.clear();
  if (computer.linked) void later(LINK_RETURN_MS).then(() => world.store.hostLeft(computer.id, Date.now()));
}

type Held = { id: string; attempt: number; request: ChatRequest | { sealed: SealedEnvelope; coordinator_epk: string } };

async function openLine(world: World, computer: Computer, job: Held, auth: Record<string, string>): Promise<Wire | null> {
  const res = await call(world, `/v1/host/jobs/${job.id}/line`, { headers: { ...auth, Upgrade: "websocket" } });
  if (res.status !== 200) return null;
  const wire = world.hub.wires.get(`${job.id}:${computer.id}:${job.attempt}`) ?? null;
  if (!computer.alive) {
    wire?.ear?.lost();
    return null;
  }
  if (wire) computer.wires.add(wire);
  return wire;
}

function nextFault(world: World, computer: Computer, jobId: string, streamed: boolean): Fault | null {
  if (computer.faulted.has(jobId) || world.random() >= computer.chance) return null;
  const fault = computer.faults[Math.floor(world.random() * computer.faults.length)] ?? null;
  if (!fault || (fault === "dies" && world.deathsLeft < 1) || (fault === "loses_the_end" && !streamed)) return null;
  const moves = (world.faults.get(jobId) ?? []).filter((earlier) => earlier !== "drops_briefly" && earlier !== "loses_the_end").length;
  if ((fault === "fails" || fault === "drops_for_long" || fault === "finishes_unheard") && moves >= MOVES_BEFORE_A_DEATH) return null;
  if (fault === "dies") world.deathsLeft -= 1;
  computer.faulted.add(jobId);
  world.faults.set(jobId, [...(world.faults.get(jobId) ?? []), fault]);
  return fault;
}

async function answer(world: World, computer: Computer, job: Held): Promise<void> {
  const auth = { ...computer.auth, [ATTEMPT_HEADER]: String(job.attempt) };
  const reply = "sealed" in job.request ? job.request.coordinator_epk : null;
  const request = "sealed" in job.request ? (JSON.parse(openString(computer.key!, job.request.sealed)) as ChatRequest) : job.request;
  const asked = request.messages;
  const question = Number(String(asked[0]?.content ?? "").slice(1));
  const seal = reply && question % 3 > 0 ? answerSealer(reply) : (words: string) => sealString(reply!, words);
  const piece = (words: string) => (reply ? { sealed: seal(words) } : { words });
  const last = asked.at(-1);
  const said = last?.role === "assistant" ? String(last.content) : "";
  const whole = answerTo(question);
  const say = (what: string) => void (TRACED === question && console.log(`T+${Date.now() - STARTS_AT} q${question} ${computer.id.slice(-4)} try ${job.attempt}: ${what}`));
  say(`took it, ${said.length} characters already said`);
  if (!whole.startsWith(said)) world.broken.push(`question ${question} was continued from words nobody said`);
  const rest = whole.slice(said.length).match(/\S+ /g) ?? [];
  const streamed = request.stream === true;
  if (world.refuses > 0 && question % world.refuses === 0) {
    const opened = world.random() < 0.7 ? await openLine(world, computer, job, auth) : null;
    say(`the model refuses this question, line ${opened ? "opened and hung up" : "never opened"}`);
    if (opened) {
      await later(pick(world.random, 0, 300));
      opened.ear?.lost();
      computer.wires.delete(opened);
    }
    await call(world, `/v1/host/jobs/${job.id}/fail`, { method: "POST", headers: auth, body: JSON.stringify({ error: "request_refused:context_length_exceeded" }) });
    return;
  }
  const pieces: string[] = [];
  for (let at = 0; streamed && at < rest.length; ) {
    const size = pick(world.random, 1, 3);
    pieces.push(rest.slice(at, at + size).join(""));
    at += size;
  }
  const content = streamed ? pieces.join("") : rest.join("");
  const finish = async (): Promise<void> => {
    const result = { id: job.id, model: PHASE0_MODEL_ID, choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }] };
    await call(world, `/v1/host/jobs/${job.id}/complete`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ ...(reply ? { sealed: seal(JSON.stringify(result)) } : { result }), usage: { prompt_tokens: 3, completion_tokens: rest.length }, pieces: pieces.length }),
    });
  };
  let wire = await openLine(world, computer, job, auth);
  if (!wire) return say("line refused at the start");
  const steps = streamed ? pieces.length : pick(world.random, 2, 8);
  const faultAt = pick(world.random, 0, steps);
  let deaf = false;
  for (let step = 0; step <= steps; step++) {
    if (step === faultAt) {
      const fault = nextFault(world, computer, job.id, streamed);
      say(`step ${step} of ${steps}, fault ${fault}`);
      if (fault === "dies") return die(world, computer);
      if (fault === "fails") {
        if (world.random() < 0.7) wire.ear?.lost();
        computer.wires.delete(wire);
        await call(world, `/v1/host/jobs/${job.id}/fail`, { method: "POST", headers: auth, body: JSON.stringify({ error: "engine_stopped" }) });
        return;
      }
      if (fault === "loses_the_end") deaf = true;
      else if (fault === "finishes_unheard") {
        wire.ear?.lost();
        computer.wires.delete(wire);
        if (world.random() < 0.6) await call(world, `/v1/host/jobs/${job.id}/push`, { method: "POST", headers: auth, body: JSON.stringify({ content: "" }) });
        world.hub.finishing.set(job.id, finish);
        await later(LINE_RETURN_MS + pick(world.random, 0, 4_000));
        if (!world.hub.finishing.delete(job.id) || !computer.alive) return;
        break;
      } else if (fault) {
        const left = wire;
        left.ear?.lost();
        computer.wires.delete(left);
        const away = fault === "drops_briefly" ? pick(world.random, 50, 3_000) : pick(world.random, 5_000, 12_000);
        for (let gone = 0; gone < away && computer.alive; gone += STALE_TALK_MS) {
          await later(Math.min(STALE_TALK_MS, away - gone));
          const now = await world.store.getJob(job.id);
          if (now?.host_id === computer.id && now.attempt === job.attempt) continue;
          await left.ear?.hear(piece("words on a line the site let go "));
          const late = "words sent after the question moved ";
          await world.hub.push(job.id, reply ? "" : late, reply ? seal(late) : undefined, job.attempt);
        }
        if (!computer.alive) return;
        if (world.random() < 0.6) await call(world, `/v1/host/jobs/${job.id}/push`, { method: "POST", headers: auth, body: JSON.stringify({ content: "" }) });
        const back = await openLine(world, computer, job, auth);
        say(back ? `line back, site heard ${back.from}` : "line refused");
        if (!back) return;
        wire = back;
      }
    }
    if (step === steps) break;
    await later(computer.pace);
    if (!computer.alive) return;
    if (wire.closed) return say("line closed by the site");
    if (!streamed || deaf) continue;
    if (wire.from < step) world.broken.push(`question ${question}: the site heard ${wire.from} pieces but ${step} were sent`);
    for (let at = Math.min(wire.from, step); at <= step; at++) {
      if (at < wire.from) continue;
      await wire.ear?.hear(piece(pieces[at]!));
      wire.from = at + 1;
    }
  }
  say("finishing");
  computer.wires.delete(wire);
  await finish();
}

async function look(world: World, computer: Computer): Promise<void> {
  while (computer.alive && !computer.dark && !computer.paused && computer.busy < computer.slots) {
    computer.busy += 1;
    const res = await call(world, "/v1/host/lease", { method: "POST", headers: computer.auth, body: JSON.stringify({ host_id: computer.id }) });
    const job = res.ok ? (await json<{ job: Held | null }>(res)).job : null;
    if (!job || !computer.alive) {
      computer.busy -= 1;
      return;
    }
    world.leases.set(job.id, [...(world.leases.get(job.id) ?? []), computer.id]);
    void answer(world, computer, job)
      .catch((error) => void world.broken.push(`computer threw: ${String(error)}`))
      .finally(() => {
        computer.busy -= 1;
        void look(world, computer);
      });
  }
}

async function live(world: World, computer: Computer): Promise<void> {
  for (let beat = 0; computer.alive; beat++) {
    await look(world, computer);
    await later(computer.linked ? 5_000 : 400);
    if (computer.alive && !computer.dark && beat % 8 === 7) await call(world, "/v1/host/heartbeat", { method: "POST", headers: computer.auth, body: JSON.stringify({ host_id: computer.id, ...(computer.paused ? { paused_reason: "manual" } : {}) }) });
  }
}

function spoken(body: string): { ok: boolean; text: string; code?: string | null } {
  let text = "";
  let ended = false;
  for (const frame of body.split("\n\n")) {
    const data = frame.replace(/^data: /, "").trim();
    if (!data || data.startsWith(":")) continue;
    if (data === "[DONE]") {
      ended = true;
      continue;
    }
    const event = JSON.parse(data) as { error?: { code?: string }; choices?: Array<{ delta?: { content?: string } }> };
    if (event.error) return { ok: false, text, code: event.error.code ?? null };
    text += event.choices?.[0]?.delta?.content ?? "";
  }
  return { ok: ended, text };
}

function safe(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

async function ask(world: World, reader: Reader): Promise<void> {
  world.calls += 1;
  void realTurns(ASKING_TURNS).then(() => void (world.calls -= 1));
  const began = Date.now();
  const res = await world.app.request("/v1/chat/completions", {
    method: "POST",
    headers: { Authorization: `Bearer ${world.key}`, "Content-Type": "application/json", "X-NeuronPool-Route": "self" },
    body: JSON.stringify({ model: PHASE0_MODEL_ID, stream: reader.stream, max_tokens: 4_000, messages: [{ role: "user", content: `q${reader.question}` }], ...(world.tools ? { tools: [{ type: "function", function: { name: "look_up" } }] } : {}) }),
  }, world.env);
  reader.status = res.status;
  reader.jobId = res.headers.get("Inference-Id");
  const body = await res.text();
  reader.ending = body.slice(-ENDING_SHOWN).replace(/\s+/g, " ");
  if (reader.stream && res.ok) Object.assign(reader, spoken(body));
  else if (res.ok && (safe(body) as { choices?: unknown } | null)?.choices) {
    reader.ok = true;
    reader.text = (JSON.parse(body) as { choices: Array<{ message: { content: string } }> }).choices[0]!.message.content;
  } else reader.code = (safe(body) as { error?: { code?: string } } | null)?.error?.code ?? null;
  reader.took = Date.now() - began;
  reader.done = true;
  if (TRACED === reader.question) console.log(`T+${Date.now() - STARTS_AT} q${reader.question} reader done: ${reader.status} ${reader.ending}`);
}

async function play(seed: number, shape: Shape, limitMs: number): Promise<World> {
  const world = await newWorld(seed, shape);
  for (const computer of world.computers) void live(world, computer);
  for (let question = 0; question < shape.questions; question++) {
    const reader: Reader = { question, stream: shape.streamed(world.random), done: false, ok: false, text: "", jobId: null, status: 0, ending: "", took: 0, code: null };
    world.readers.push(reader);
    void later(pick(world.random, 0, 3_000)).then(() => ask(world, reader));
  }
  if (shape.darkFor !== undefined) void later(shape.darkFor).then(() => world.computers.forEach((computer) => void (computer.dark = false)));
  if (shape.allPauseAt !== undefined) {
    void later(shape.allPauseAt).then(async () => {
      for (const computer of world.computers) {
        computer.paused = true;
        await call(world, "/v1/host/heartbeat", { method: "POST", headers: computer.auth, body: JSON.stringify({ host_id: computer.id, paused_reason: "manual" }) });
      }
    });
  }
  if (shape.removeAt) {
    const { from, count } = shape.removeAt;
    void later(from).then(async () => {
      world.removed = Date.now();
      for (const computer of world.computers.slice(-count)) {
        const rung = world.rung.length;
        expect((await call(world, `/v1/hosts/${computer.id}/revoke`, { method: "POST", headers: world.session })).status).toBe(200);
        expect(world.rung.slice(rung)).toContain(computer.id);
      }
    });
  }
  const limit = Date.now() + limitMs;
  for (let idle = 0; world.readers.some((reader) => !reader.done) && Date.now() < limit && idle < MOST_IDLE_TURNS; ) {
    idle = vi.getTimerCount() > 0 ? 0 : idle + 1;
    if (idle === 0) await vi.advanceTimersToNextTimerAsync();
    await settled(world);
  }
  for (let step = 0; step < SETTLE_STEPS; step++) {
    await vi.advanceTimersByTimeAsync(SETTLE_STEP_MS);
    await settled(world);
  }
  if (process.env.SIM_SAY) console.log(JSON.stringify({ seed, took: Date.now() - (limit - limitMs), open: world.readers.filter((r) => !r.done).map((r) => `q${r.question}${r.stream ? "s" : "w"} ${(world.faults.get(r.jobId ?? "") ?? []).join("+")} leases ${(world.leases.get(r.jobId ?? "") ?? []).length}`), alive: world.computers.map((c) => `${c.alive ? "up" : "down"}${c.linked ? "L" : "P"} busy ${c.busy}/${c.slots} chance ${c.chance}`) }));
  for (const computer of world.computers) computer.alive = false;
  return world;
}

function story(world: World, seed: number): string {
  const unfinished = world.readers.filter((reader) => !reader.done).map((reader) => reader.question);
  const wrong = world.readers
    .filter((reader) => reader.done && (!reader.ok || reader.text !== answerTo(reader.question)))
    .map((reader) => `q${reader.question} ${reader.stream ? "streamed" : "whole"} status ${reader.status} faults ${(world.faults.get(reader.jobId ?? "") ?? []).join("+") || "none"} computers ${(world.leases.get(reader.jobId ?? "") ?? []).length} got ${reader.text.length}/${answerTo(reader.question).length} ending ${reader.ending}`);
  const twice = [...world.hub.finished].filter(([, times]) => times > 1).map(([job]) => `the site took two finished answers for ${job}`);
  return JSON.stringify({ seed, unfinished, wrong, broken: [...world.broken, ...twice] }, null, 1);
}

const CLEAN = (seed: number) => JSON.stringify({ seed, unfinished: [], wrong: [], broken: [] }, null, 1);
const SEEDS = process.env.SIM_SEED ? [Number(process.env.SIM_SEED)] : Array.from({ length: Number(process.env.SIM_SEEDS ?? 12) }, (_, index) => 7_001 + index * 97);

describe("answers over live connections, simulated", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    vi.setSystemTime(STARTS_AT);
  });
  afterEach(() => {
    vi.useRealTimers();
    resetStallStateForTests();
  });

  it.each(SEEDS)("gives every reader the exact words while computers drop, fail and die (seed %i)", async (seed) => {
    const world = await play(
      seed,
      { computers: 2 + (seed % 4), steady: 1, questions: 24, faults: ["drops_briefly", "drops_for_long", "fails", "dies", "loses_the_end", "finishes_unheard"], chance: 0.5, deaths: 1, streamed: (random) => random() < 0.7 },
      600_000,
    );
    expect(story(world, seed)).toBe(CLEAN(seed));
    const load = await world.store.hostRoutingLoad();
    expect(load.filter((row) => row.in_flight > 0)).toEqual([]);
    const jobs = await world.store.listJobsByIds(world.readers.flatMap((reader) => (reader.jobId ? [reader.jobId] : [])));
    expect(jobs.filter((job) => job.status !== "completed").map((job) => job.status)).toEqual([]);
  });

  it.each(SEEDS)("gives every reader the exact words when the site only passes sealed pieces along (seed %i)", async (seed) => {
    const world = await play(
      seed,
      { computers: 2 + (seed % 3), steady: 1, questions: 20, faults: ["drops_briefly", "drops_for_long", "fails", "loses_the_end", "finishes_unheard"], chance: 0.6, deaths: 0, streamed: (random) => random() < 0.8, sealed: 1, relay: true },
      600_000,
    );
    expect(story(world, seed)).toBe(CLEAN(seed));
  });

  it.each(SEEDS)("gives every reader the exact words when an answer moves between computers that seal and computers that do not (seed %i)", async (seed) => {
    const world = await play(
      seed,
      { computers: 3 + (seed % 3), steady: 1, questions: 20, faults: ["drops_for_long", "fails", "loses_the_end"], chance: 0.6, deaths: 0, streamed: (random) => random() < 0.8, sealed: 0.5, relay: true },
      600_000,
    );
    expect(story(world, seed)).toBe(CLEAN(seed));
  });

  it.each(SEEDS.slice(0, 6))("answers the reader whatever a computer sends as its proof (seed %i)", async (seed) => {
    const random = seeded(seed);
    const odd = ["\n", "\r", "\u0000", "é", " ", "\u2028", "=", "abc", "+/", "_-"];
    for (let round = 0; round < 200; round += 1) {
      const proof = Array.from({ length: pick(random, 0, 12) }, () => odd[pick(random, 0, odd.length - 1)]!).join("");
      const field = random() < 0.5 ? "commitment" : "attestation";
      const hub = new MemoryJobHub();
      const job = `proof-${seed}-${round}`;
      const reader = hub.wait(job, false, 5_000);
      await hub.complete(job, { id: job, choices: [{ message: { role: "assistant", content: "ok" } }], [field]: proof });
      const res = await reader;
      expect(res.status, JSON.stringify(proof)).toBe(200);
      const body = (await res.json()) as Record<string, unknown>;
      expect([body.commitment, body.attestation]).toEqual([undefined, undefined]);
      expect(extractCompleteCommitment({ [field]: proof }) ?? "").toMatch(/^[A-Za-z0-9+/_=-]*$/);
    }
  });

  it.each(SEEDS.slice(0, 6))("ends a reader within half an hour however long a computer keeps saying it is still working (seed %i)", async (seed) => {
    const random = seeded(seed);
    const hub = new MemoryJobHub();
    const job = `held-open-${seed}`;
    const onLine = seed % 2 === 0;
    const ear = onLine ? hub.connectLine(job, { tell: () => {}, close: () => {} }, { job, host: "computer", attempt: 0, counts: false, stopAt: 0 }) : null;
    const asked = hub.wait(job, true, 180_000);
    for (const word of ["one ", "two ", "three ", "four"]) await (ear ? ear.hear({ words: word }) : hub.push(job, word));
    const reader = await asked;
    let ended = 0;
    let waited = 0;
    void reader.text().then(() => (ended = waited));
    const every = pick(random, 20_000, 170_000);
    for (; waited < 4 * 3_600_000 && !ended; waited += every) {
      await vi.advanceTimersByTimeAsync(every);
      await (ear ? ear.hear({ words: "" }) : hub.push(job, "")).catch(() => undefined);
    }
    expect(ended).toBeGreaterThan(0);
    expect(ended).toBeLessThanOrEqual(30 * 60_000 + every);
  });

  it.each(SEEDS.slice(0, 6))("gives the last words when they never arrive on the line (seed %i)", async (seed) => {
    const world = await play(seed, { computers: 3, steady: 0, questions: 16, faults: ["loses_the_end", "finishes_unheard"], chance: 1, deaths: 0, streamed: (random) => random() < 0.8 }, 300_000);
    expect(story(world, seed)).toBe(CLEAN(seed));
    const jobs = await world.store.listJobsByIds(world.readers.flatMap((reader) => (reader.jobId ? [reader.jobId] : [])));
    expect(jobs.filter((job) => job.status !== "completed").map((job) => job.status)).toEqual([]);
  });

  it.each(SEEDS.slice(0, 6))("keeps an answer on its computer when the line returns in time (seed %i)", async (seed) => {
    const world = await play(seed, { computers: 3, steady: 0, questions: 16, faults: ["drops_briefly"], chance: 1, deaths: 0, streamed: () => true }, 300_000);
    expect(story(world, seed)).toBe(CLEAN(seed));
    expect([...world.leases.values()].filter((computers) => computers.length !== 1)).toEqual([]);
    expect(world.faults.size).toBe(16);
  });

  it.each(SEEDS.slice(0, 6))("waits for the computer when an answer with tools cannot move (seed %i)", async (seed) => {
    const world = await play(seed, { computers: 3, steady: 0, questions: 16, faults: ["drops_for_long"], chance: 1, deaths: 0, streamed: () => true, tools: true }, 300_000);
    expect(story(world, seed)).toBe(CLEAN(seed));
    expect(world.faults.size).toBeGreaterThan(0);
  });

  it.each(SEEDS.slice(0, 6))("asks nothing of a computer its owner paused (seed %i)", async (seed) => {
    const world = await play(seed, { computers: 4, steady: 4, questions: 20, faults: [], chance: 0, deaths: 0, streamed: (random) => random() < 0.5, paused: 2 + (seed % 2), sealed: 1 }, 300_000);
    expect(story(world, seed)).toBe(CLEAN(seed));
    const paused = new Set(world.computers.filter((computer) => computer.paused).map((computer) => computer.id));
    expect(world.rung.filter((id) => paused.has(id))).toEqual([]);
    expect([...world.leases.values()].flat().filter((id) => paused.has(id))).toEqual([]);
  });

  it.each(SEEDS.slice(0, 6))("ends a question at once when every computer was paused after it was handed out (seed %i)", async (seed) => {
    const world = await play(seed, { computers: 3, steady: 3, questions: 20, faults: [], chance: 0, deaths: 0, streamed: (random) => random() < 0.5, sealed: 1, allPauseAt: 1_500 }, 600_000);
    expect(world.readers.filter((reader) => !reader.done).map((reader) => reader.question)).toEqual([]);
    expect(world.broken).toEqual([]);
    for (const reader of world.readers.filter((one) => one.ok)) expect(reader.text).toBe(answerTo(reader.question));
    expect(world.readers.filter((reader) => !reader.ok).length).toBeGreaterThan(0);
    expect(world.readers.filter((reader) => !reader.ok && reader.took > PAUSED_ANSWER_MS).map((reader) => `q${reader.question} waited ${reader.took} ms: ${reader.ending}`)).toEqual([]);
  });

  it.each(SEEDS.slice(0, 8))("moves every answer off a computer its owner removed, at once (seed %i)", async (seed) => {
    const world = await play(seed, { computers: 3, steady: 3, questions: 12, faults: [], chance: 0, deaths: 0, streamed: (random) => random() < 0.6, slots: 4, pace: 200, sealed: seed % 2, removeAt: { from: 2_500, count: 1 + (seed % 2) } }, 600_000);
    expect(story(world, seed)).toBe(CLEAN(seed));
    expect(world.readers.filter((reader) => reader.took > 40_000).map((reader) => `q${reader.question} waited ${reader.took} ms`)).toEqual([]);
    const jobs = await world.store.listJobsByIds(world.readers.flatMap((reader) => (reader.jobId ? [reader.jobId] : [])));
    expect(jobs.filter((job) => job.status !== "completed").map((job) => job.status)).toEqual([]);
  });

  it.each(SEEDS.slice(0, 8))("ends an answer at once when its only computer was removed (seed %i)", async (seed) => {
    const world = await play(seed, { computers: 1, steady: 1, questions: 3, faults: [], chance: 0, deaths: 0, streamed: (random) => random() < 0.6, slots: 4, pace: 600, sealed: seed % 2, removeAt: { from: 4_000, count: 1 } }, 600_000);
    expect(world.readers.filter((reader) => !reader.done).map((reader) => reader.question)).toEqual([]);
    expect(world.broken).toEqual([]);
    expect(world.readers.filter((reader) => !reader.ok).length).toBeGreaterThan(0);
    for (const reader of world.readers) expect(reader.ok || reader.took < 4_000 + PAUSED_ANSWER_MS, `q${reader.question} ${reader.stream ? "streamed" : "whole"} waited ${reader.took} ms: ${reader.ending}`).toBe(true);
  });

  it.each(SEEDS.slice(0, 6))("says at once why a model refused a question, and answers the rest (seed %i)", async (seed) => {
    const world = await play(seed, { computers: 1 + (seed % 3), steady: 3, questions: 18, faults: [], chance: 0, deaths: 0, streamed: (random) => random() < 0.5, sealed: seed % 2, refuses: 3 }, 300_000);
    expect(world.readers.filter((reader) => !reader.done).map((reader) => reader.question)).toEqual([]);
    expect(world.broken).toEqual([]);
    const refused = world.readers.filter((reader) => reader.question % 3 === 0);
    expect(refused.filter((reader) => reader.ok || reader.code !== "context_length_exceeded" || (!reader.stream && reader.status !== 400)).map((reader) => `q${reader.question} ${reader.stream ? "streamed" : "whole"} ${reader.status} ${reader.code}: ${reader.ending}`)).toEqual([]);
    expect(refused.filter((reader) => reader.took > PAUSED_ANSWER_MS).map((reader) => `q${reader.question} waited ${reader.took} ms`)).toEqual([]);
    for (const reader of world.readers.filter((one) => one.question % 3 !== 0)) expect(reader.ok && reader.text, `q${reader.question} ${reader.status} ${reader.ending}`).toBe(answerTo(reader.question));
  });

  it.each(SEEDS.slice(0, 8))("moves a question off a computer that went silent as soon as another is free (seed %i)", async (seed) => {
    const world = await play(seed, { computers: 2, steady: 2, questions: 5, faults: [], chance: 0, deaths: 0, streamed: () => true, dark: 1, slots: 1, pace: 450, sealed: seed % 2, ...(seed % 2 ? { darkFor: 20_000 + (seed % 7) * 6_000 } : {}) }, 600_000);
    expect(story(world, seed)).toBe(CLEAN(seed));
    expect(world.readers.filter((reader) => reader.took > 90_000).map((reader) => `q${reader.question} waited ${reader.took} ms`)).toEqual([]);
  });

  it.each(SEEDS.slice(0, 6))("ends a question within a minute when its only computer went silent (seed %i)", async (seed) => {
    const world = await play(seed, { computers: 1, steady: 1, questions: 3, faults: [], chance: 0, deaths: 0, streamed: (random) => random() < 0.5, dark: 1, sealed: seed % 2 }, 600_000);
    expect(world.readers.filter((reader) => !reader.done).map((reader) => reader.question)).toEqual([]);
    expect(world.broken).toEqual([]);
    expect(world.readers.filter((reader) => reader.ok || reader.took > 60_000).map((reader) => `q${reader.question} ${reader.status} after ${reader.took} ms: ${reader.ending}`)).toEqual([]);
  });

  it.each(SEEDS.slice(0, 8))("moves a question within seconds of its computer dying (seed %i)", async (seed) => {
    const world = await play(seed, { computers: 3, steady: 2, questions: 12, faults: ["dies"], chance: 1, deaths: 1, streamed: (random) => random() < 0.5, slots: 4, pace: 20, sealed: seed % 2 }, 600_000);
    expect(story(world, seed)).toBe(CLEAN(seed));
    const moved = world.readers.filter((reader) => (world.leases.get(reader.jobId ?? "") ?? []).length > 1);
    expect(moved.length).toBeGreaterThan(0);
    expect(moved.filter((reader) => reader.took >= LINE_RETURN_MS + 2_000).map((reader) => `q${reader.question} waited ${reader.took} ms`)).toEqual([]);
  });

  it.each(SEEDS.slice(0, 6))("ends every question when all computers are gone (seed %i)", async (seed) => {
    const world = await play(seed, { computers: 3, steady: 0, questions: 12, faults: ["dies"], chance: 1, deaths: 3, streamed: (random) => random() < 0.5 }, 900_000);
    expect(world.readers.filter((reader) => !reader.done).map((reader) => reader.question)).toEqual([]);
    expect(world.broken).toEqual([]);
    for (const reader of world.readers.filter((one) => one.ok)) expect(reader.text).toBe(answerTo(reader.question));
    const jobs = await world.store.listJobsByIds(world.readers.flatMap((reader) => (reader.jobId ? [reader.jobId] : [])));
    expect(jobs.filter((job) => job.status !== "completed" && job.status !== "failed").map((job) => job.status)).toEqual([]);
  });
  it.each(SEEDS.slice(0, 6))("counts a computer that is writing a tool call as working, without showing the reader anything (seed %i)", async (seed) => {
    const random = seeded(seed);
    const hub = new MemoryJobHub();
    const job = `tool-call-${seed}`;
    const ear = hub.connectLine(job, { tell: () => {}, close: () => {} }, { job, host: "computer", attempt: 0, counts: false, stopAt: 0 });
    const silent = hub.watchFirst(job, 2_000);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await silent).toBe("timeout");
    const first = hub.watchFirst(job, 10_000);
    await vi.advanceTimersByTimeAsync(pick(random, 100, 7_000));
    expect(await ear.hear({ words: "" })).toEqual({ unread: false, first: false });
    expect(await first).toBe("chunk");
    for (let sent = 0; sent < pick(random, 2, 9); sent++) {
      await vi.advanceTimersByTimeAsync(2_500);
      await ear.hear({ words: "" });
    }
    const reader = await hub.wait(job, true, 60_000);
    await hub.complete(job, { id: job, model: PHASE0_MODEL_ID, choices: [{ index: 0, message: { role: "assistant", content: "", tool_calls: [{ id: "call_1", type: "function", function: { name: "save", arguments: "{}" } }] }, finish_reason: "tool_calls" }] });
    const body = await reader.text();
    expect(body).toContain("tool_calls");
    expect(body.split("\n\n").filter((frame) => frame.includes('"delta":{"content"')).length).toBe(0);
  });
});
