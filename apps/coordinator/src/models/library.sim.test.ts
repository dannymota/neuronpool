import { LIBRARY_LIMIT, MADE_VERSIONS, MAKE_SOURCES, madeSize } from "@neuronpool/shared";
import type { Miniflare } from "miniflare";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { createApp } from "../app";
import { MemoryJobHub } from "../jobs/job-hub";
import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { NeuronpoolStore } from "../storage/store";
import { startD1 } from "../test-d1";
import { seeded, signup, testEnv } from "../test-helpers";
import { modelDetails, type HubFetch } from "./hub";

const START = Date.UTC(2026, 11, 17, 9);
const JSON_TYPE = { "Content-Type": "application/json" };
const GB = 1024 ** 3;
const HUB_WAIT_MS = 10_000;
const MOST_TURNS = 5_000;
const FAULTS = ["hangs", "fails", "garbage"] as const;
const STATES = ["downloading", "making", "starting", "ready", "failed"] as const;

type Fault = (typeof FAULTS)[number];
type Version = { quant: string; size: number; parts: number };
type Repo = { name: string; id: string; gated: boolean; versions: Version[] };
type Computer = { id: string; name: string; cards: number; memory: number };
type Person = { id: string; cookie: string; token: string; computers: Computer[] };
type Held = { state: string; size: number; make: string | null };

const needs = (size: number) => size * 1.05 + 0.4 * GB + Math.min(0.8 * GB, size * 1.3);

function makeRepos(random: () => number): Repo[] {
  const sizes = [0.1, 0.4, 1.2, 3, 7, 16, 40, 120];
  return Array.from({ length: 14 }, (_, index) => {
    const base = sizes[Math.floor(random() * sizes.length)]! * GB;
    const quants = ["Q4_K_M", "Q8_0", "Q2_K", "Q6_K", "F16"].filter(() => random() < 0.6);
    return {
      name: `maker${index % 5}/Model-${index}-GGUF`,
      id: `maker${index % 5}/model-${index}`,
      gated: random() < 0.12,
      versions: (random() < 0.1 ? [] : quants.length > 0 ? quants : ["Q4_K_M"]).map((quant, at) => ({ quant, size: Math.round(base * (0.6 + at * 0.45)), parts: random() < 0.2 ? 2 : 1 })),
    };
  });
}

type Offer = { quant: string; size: number; made: boolean };

function offered(repo: Repo): Offer[] {
  const published = repo.versions.map((version) => ({ quant: version.quant, size: Math.round(version.size / version.parts) * version.parts, made: false }));
  const source = MAKE_SOURCES.flatMap((quant) => published.find((version) => version.quant === quant) ?? [])[0];
  const made = MADE_VERSIONS.flatMap((quant) => {
    const size = source ? madeSize(published, source.quant, quant) : null;
    return size === null || published.some((version) => version.quant === quant) ? [] : [{ quant, size, made: true }];
  });
  return [...published, ...made];
}

class Hub {
  calls = 0;
  fault: Fault | null = null;

  constructor(readonly repos: Repo[]) {}

  fetch: HubFetch = (input, init) => {
    this.calls += 1;
    const fault = this.fault;
    if (fault === "hangs") {
      return new Promise((_, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    }
    if (fault === "fails") return Promise.resolve(new Response("busy", { status: 503 }));
    if (fault === "garbage") return Promise.resolve(new Response("<html>", { status: 200 }));
    const url = new URL(input);
    if (url.pathname === "/api/models") {
      const words = (url.searchParams.get("search") ?? "").toLowerCase();
      const rows = this.repos.filter((repo) => repo.name.toLowerCase().includes(words)).map((repo) => ({ id: repo.name, downloads: 10, gated: repo.gated, pipeline_tag: "text-generation", tags: [], gguf: { total: 1e9 } }));
      return Promise.resolve(Response.json(rows));
    }
    const repo = this.repos.find((item) => `/api/models/${item.name}` === url.pathname);
    if (!repo) return Promise.resolve(new Response("{}", { status: 404 }));
    const siblings = repo.versions.flatMap((version) =>
      Array.from({ length: version.parts }, (_, part) => {
        const size = Math.round(version.size / version.parts);
        const suffix = version.parts > 1 ? `-${String(part + 1).padStart(5, "0")}-of-${String(version.parts).padStart(5, "0")}` : "";
        return { rfilename: `model-${version.quant}${suffix}.gguf`, size, lfs: { sha256: "a".repeat(64), size } };
      }),
    );
    return Promise.resolve(Response.json({ id: repo.name, sha: "abc123", gated: repo.gated, downloads: 10, gguf: { total: 1e9 }, siblings }));
  };
}

class World {
  now = START;
  env = testEnv({ POOL_LIMITS: "off" });
  people: Person[] = [];
  held = new Map<string, Held>();
  app: ReturnType<typeof createApp>;

  constructor(
    readonly store: NeuronpoolStore,
    readonly name: string,
    readonly hub: Hub,
  ) {
    this.app = createApp({ store, jobs: new MemoryJobHub(), now: () => this.now, hubFetch: hub.fetch });
  }

  async call(method: string, path: string, auth: Record<string, string>, body?: unknown): Promise<{ status: number; body: Record<string, any>; text: string }> {
    const sent = Promise.resolve(this.app.request(path, { method, headers: { ...JSON_TYPE, ...auth }, body: body === undefined ? undefined : JSON.stringify(body) }, this.env));
    let settled = false;
    void sent.finally(() => {
      settled = true;
    });
    for (let turn = 0; this.hub.fault === "hangs" && !settled && turn < MOST_TURNS; turn += 1) {
      await new Promise((resolve) => setImmediate(resolve));
      if (vi.getTimerCount() > 0) await vi.advanceTimersByTimeAsync(HUB_WAIT_MS);
    }
    const res = await sent;
    const text = await res.text();
    return { status: res.status, body: text.startsWith("{") ? JSON.parse(text) : {}, text };
  }

  as(person: Person) {
    return { Cookie: `neuronpool_session=${person.cookie}` };
  }

  async start(random: () => number, count: number) {
    for (let index = 0; index < count; index += 1) {
      const { cookie, body } = await signup(this.app, this.env, `${this.name}-${index}@example.com`);
      const person: Person = { id: body.account.id, cookie, token: "", computers: [] };
      person.token = (await this.call("POST", "/v1/host-tokens", this.as(person), {})).body.token;
      for (let made = 0; made < 1 + Math.floor(random() * 3); made += 1) {
        const hardware = { arch: "x64", ram_gb: [4, 8, 16, 32, 64][Math.floor(random() * 5)]!, gpus: random() < 0.4 ? [{ vendor: "nvidia", vram_gb: [8, 12, 24][Math.floor(random() * 3)]! }] : [] };
        const cards = hardware.gpus.reduce((sum, gpu) => sum + gpu.vram_gb * 0.92 * GB, 0);
        const name = `${this.name}-${index}-pc${made}`;
        const registered = await this.call("POST", "/v1/host/register", { Authorization: `Bearer ${person.token}` }, { os: "linux", hostname: name, runner: "llamacpp", models: [], library: true, hardware });
        expect(registered.status).toBe(200);
        person.computers.push({ id: registered.body.host.id, name, cards: cards || hardware.ram_gb * 0.6 * GB, memory: cards + hardware.ram_gb * 0.6 * GB });
      }
      this.people.push(person);
    }
  }

  key(computer: Computer, model: string) {
    return `${computer.id}|${model}`;
  }

  count(computer: Computer) {
    return [...this.held.keys()].filter((key) => key.startsWith(`${computer.id}|`)).length;
  }

  used(computer: Computer, besides: string) {
    return [...this.held.entries()].filter(([key, row]) => key.startsWith(`${computer.id}|`) && key !== this.key(computer, besides) && row.state !== "failed").reduce((sum, [, row]) => sum + needs(row.size), 0);
  }

  async check(person: Person) {
    const listed = await this.call("GET", "/v1/library", this.as(person));
    expect(listed.status).toBe(200);
    const mine = new Set(person.computers.map((computer) => computer.id));
    const expected = [...this.held.entries()].filter(([key]) => mine.has(key.split("|")[0]!)).map(([key, row]) => `${key}|${row.state}`);
    expect(listed.body.models.map((row: { id: string; state: string; computer: { id: string } }) => `${row.computer.id}|${row.id}|${row.state}`).sort()).toEqual(expected.sort());
  }
}

async function run(store: NeuronpoolStore, seed: number, name: string, steps: number) {
  const random = seeded(seed);
  const pick = <T,>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
  const hub = new Hub(makeRepos(random));
  const world = new World(store, name, hub);
  await world.start(random, 3);
  const everyone = world.people.flatMap((person) => person.computers);
  const seen = new Map<string, number>();
  const note = (what: string) => seen.set(what, (seen.get(what) ?? 0) + 1);
  for (let step = 0; step < steps; step += 1) {
    world.now += 1_000;
    const person = pick(world.people);
    const offline = random() < 0.1;
    world.env = testEnv({ POOL_LIMITS: "off", AIR_GAPPED: offline ? "1" : "0" });
    hub.fault = !offline && random() < 0.2 ? pick(FAULTS) : null;
    const before = hub.calls;
    const repo = pick(hub.repos);
    const choice = Math.floor(random() * 7);
    const story = `seed ${seed} step ${step} choice ${choice} fault ${hub.fault} offline ${offline} repo ${repo.name}`;
    if (choice === 0) {
      const found = await world.call("GET", `/v1/library/search?q=${encodeURIComponent(pick(["", "model", "model-1", "nothing-like-this"]))}`, world.as(person));
      expect(found.status, story).toBe(hub.fault ? 502 : 200);
      if (found.status === 200) {
        expect(Boolean(found.body.offline), story).toBe(offline);
        for (const model of found.body.models as { repo: string }[]) expect(hub.repos.find((item) => item.name === model.repo)?.gated, story).toBe(false);
      }
    } else if (choice === 1) {
      const room = random() < 0.5 ? Math.ceil(pick(person.computers).memory) : null;
      const details = await world.call("GET", `/v1/library/model?repo=${encodeURIComponent(repo.name)}${room === null ? "" : `&room=${room}`}`, world.as(person));
      const expected = offline ? 409 : hub.fault ? 502 : repo.gated ? 403 : repo.versions.length === 0 ? 422 : 200;
      expect(details.status, story).toBe(expected);
      if (details.status === 200) {
        const onHub = offered(repo).filter((version) => !version.made);
        if (room === null) expect(details.body, story).not.toHaveProperty("fits");
        else if (onHub.some((version) => version.size <= room)) expect(onHub.find((version) => version.quant === details.body.fits)!.size, story).toBeLessThanOrEqual(room);
        else expect(details.body.fits, story).toBeNull();
        expect(details.body.computers.map((row: { id: string }) => row.id).sort(), story).toEqual(person.computers.map((computer) => computer.id).sort());
        for (const row of details.body.computers as { id: string; fits: boolean; best: string | null }[]) {
          const computer = person.computers.find((item) => item.id === row.id)!;
          const used = world.used(computer, repo.id);
          const within = (memory: number) => offered(repo).filter((version) => needs(version.size) + used <= memory);
          expect(row.fits, story).toBe(within(computer.memory).length > 0);
          const best = offered(repo).find((version) => version.quant === row.best);
          expect(best === undefined, story).toBe(!row.fits);
          if (best) expect(needs(best.size) + used, story).toBeLessThanOrEqual(computer.memory);
          const fast = within(computer.cards);
          if (fast.length > 0) {
            expect(fast, story).toContainEqual(best);
            if (fast.some((version) => !version.made)) expect(best!.made, story).toBeFalsy();
          } else if (best) note("slower");
        }
      }
    } else if (choice === 2 || choice === 3) {
      const computer = random() < 0.7 ? pick(person.computers) : pick(everyone);
      const own = person.computers.includes(computer);
      const wanted = random() < 0.4 ? pick(["q4_k_m", "Q5_K_M", "q3_k_m", "Q8_0", "F16", "Q9_X"]) : null;
      const added = await world.call("POST", `/v1/hosts/${computer.id}/models`, world.as(person), { repo: repo.name, ...(wanted ? { quant: wanted } : {}) });
      const fits = offered(repo).filter((version) => needs(version.size) + world.used(computer, repo.id) <= computer.memory && (!wanted || version.quant === wanted.toUpperCase()));
      const has = world.held.has(world.key(computer, repo.id));
      const known = !wanted || offered(repo).some((version) => version.quant === wanted.toUpperCase());
      const expected = !own ? 404 : offline ? 409 : hub.fault ? 502 : repo.gated ? 403 : repo.versions.length === 0 ? 422 : !has && world.count(computer) >= LIBRARY_LIMIT ? 422 : !known ? 404 : fits.length === 0 ? 422 : 200;
      expect(added.status, story).toBe(expected);
      note(`add ${added.status} ${added.body.error ?? "ok"}`);
      if (added.status === 200) {
        const chosen = offered(repo).find((version) => version.quant === added.body.model.quant)!;
        if (wanted) expect(added.body.model.quant, story).toBe(wanted.toUpperCase());
        note(chosen.made ? "made" : "published");
        world.held.set(world.key(computer, repo.id), { state: "waiting", size: added.body.model.size, make: chosen.made ? chosen.quant : null });
      }
    } else if (choice === 4) {
      const computer = pick(everyone);
      const own = person.computers.includes(computer);
      const has = world.held.has(world.key(computer, repo.id));
      const removed = await world.call("POST", `/v1/hosts/${computer.id}/models/remove`, world.as(person), { model: repo.id });
      expect(removed.status, story).toBe(own && has ? 200 : 404);
      if (removed.status === 200) world.held.delete(world.key(computer, repo.id));
    } else if (choice === 5) {
      const computer = pick(person.computers);
      const mine = [...world.held.keys()].filter((key) => key.startsWith(`${computer.id}|`)).map((key) => key.split("|")[1]!);
      const report = mine.filter(() => random() < 0.7).map((id) => ({ id, state: pick(STATES), done: Math.floor(random() * 1e9), error: null as string | null }));
      for (const row of report) if (row.state === "failed") row.error = pick(["no_space", "download_failed", "damaged"]);
      const leased = await world.call("POST", "/v1/host/lease", { Authorization: `Bearer ${person.token}` }, { host_id: computer.id, library_rev: -1, library_report: report });
      expect(leased.status, story).toBe(200);
      expect((leased.body.library?.models ?? []).map((row: { id: string }) => row.id).sort(), story).toEqual(mine.sort());
      for (const row of (leased.body.library?.models ?? []) as { id: string; make?: { quant: string; size: number }; files: unknown[] }[]) {
        const held = world.held.get(world.key(computer, row.id))!;
        expect(row.make?.quant ?? null, story).toBe(held.make);
        if (row.make) expect(row.make.size, story).toBe(held.size);
        expect(row.files.length, story).toBeGreaterThan(0);
      }
      for (const row of report) world.held.get(world.key(computer, row.id))!.state = row.state;
    } else {
      const computer = pick(everyone);
      const own = person.computers.includes(computer);
      const has = world.held.has(world.key(computer, repo.id));
      const retried = await world.call("POST", `/v1/hosts/${computer.id}/models/retry`, world.as(person), { model: repo.id });
      expect(retried.status, story).toBe(own && has ? 200 : 404);
      if (retried.status === 200) world.held.get(world.key(computer, repo.id))!.state = "waiting";
    }
    if (offline) expect(hub.calls, story).toBe(before);
    hub.fault = null;
    await world.check(person);
  }
  world.env = testEnv({ POOL_LIMITS: "off" });
  for (const person of world.people) {
    const page = await world.call("GET", "/dashboard/models", world.as(person));
    expect(page.status).toBe(200);
    for (const other of world.people) {
      for (const computer of other.computers) {
        const shown = page.text.includes(computer.name);
        const holds = world.count(computer) > 0;
        expect(shown, `${computer.name} on the page of ${person.id}`).toBe(other === person && holds);
      }
    }
  }
  if (process.env.SIM_SAY) console.log(JSON.stringify({ seed, held: world.held.size, seen: Object.fromEntries(seen) }));
  expect(seen.get("add 200 ok") ?? 0).toBeGreaterThan(0);
  const stranger = await world.app.request("/dashboard/models", {}, world.env);
  expect(stranger.status).toBe(302);
  return seen;
}

describe("the model library, simulated", () => {
  let mf: Miniflare;
  let store: D1Store;

  beforeAll(async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const started = await startD1();
    mf = started.mf;
    store = new D1Store(started.d1);
  }, 60_000);

  afterEach(() => {
    vi.clearAllTimers();
  });

  afterAll(async () => {
    vi.useRealTimers();
    await mf.dispose();
  });

  it.each([11, 23, 37, 41, 59, 67, 73, 89, 97, 101, 113, 127])("keeps every computer's models right in memory (seed %i)", async (seed) => {
    await run(new MemoryNeuronpoolStore(), seed, `m${seed}`, 160);
  });

  it("offers versions a computer makes itself when they are not published", async () => {
    const seen = await run(new MemoryNeuronpoolStore(), 211, "made", 400);
    expect(seen.get("made") ?? 0).toBeGreaterThan(0);
    expect(seen.get("published") ?? 0).toBeGreaterThan(0);
    expect(seen.get("slower") ?? 0).toBeGreaterThan(0);
    expect(seen.get("add 422 too_big") ?? 0).toBeGreaterThan(0);
  });

  it.each([301, 302, 303, 304, 305, 306, 307, 308])("finds the ready-to-run files behind a model's original name (seed %i)", async (seed) => {
    const random = seeded(seed);
    const locked = seed % 2 === 0;
    const copied = seed % 3 !== 0;
    const kinds = random() < 0.5 ? ["Q4_K_M"] : ["Q4_K_M", "Q8_0"];
    const asked: string[] = [];
    const hub: HubFetch = async (input) => {
      const { pathname, searchParams } = new URL(input);
      asked.push(pathname);
      const base = { relation: "quantized", models: [{ id: "Maker/Big-Model" }] };
      const other = { id: "someone/Big-Model-Tuned-GGUF", downloads: 9_000, gated: false, tags: [], pipeline_tag: "text-generation" };
      if (pathname === "/api/models") return Response.json(searchParams.get("search") || searchParams.getAll("filter").length > 0 ? [other, ...(copied ? [{ id: "bartowski/Big-Model-GGUF", downloads: 10, gated: false, tags: [], pipeline_tag: "text-generation", baseModels: base }] : [])] : []);
      if (pathname === "/api/models/Maker/Big-Model") return Response.json({ id: "Maker/Big-Model", sha: "a", gated: locked ? "manual" : false, siblings: [{ rfilename: "model.safetensors", size: 10 }] });
      if (pathname === "/api/models/bartowski/Big-Model-GGUF") return Response.json({ id: "bartowski/Big-Model-GGUF", sha: "b", gated: false, cardData: { base_model: "Maker/Big-Model" }, siblings: kinds.map((quant) => ({ rfilename: `Big-Model-${quant}.gguf`, size: 100, lfs: { sha256: "a".repeat(64), size: 100 } })) });
      return new Response("{}", { status: 404 });
    };
    const found = await modelDetails(hub, { repo: "Maker/Big-Model" }).then(
      (details) => `${details.id} ${details.repo}`,
      (error: { code?: string }) => error.code,
    );
    expect(found).toBe(copied ? "maker/big-model bartowski/Big-Model-GGUF" : locked ? "needs_permission" : "no_files");
    expect(asked.length).toBeLessThan(8);
  });

  it.each([5, 17])(
    "keeps every computer's models right in the database (seed %i)",
    async (seed) => {
      await run(store, seed, `d${seed}`, 80);
    },
    120_000,
  );
});
