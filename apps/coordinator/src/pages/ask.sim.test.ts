import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { MODEL, PoolWorld } from "../pools/pool-world";
import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { NeuronpoolStore } from "../storage/store";
import { startSqlite } from "../test-d1";
import { seeded } from "../test-helpers";
import type { HostModel } from "../types";

const SEEDS = Array.from({ length: Number(process.env.SIM_SEEDS ?? 6) }, (_, at) => 7301 + at);
const DAY = 86_400_000;

let d1: D1Database;
let close: () => void;
beforeAll(async () => {
  ({ d1, close } = await startSqlite());
});
afterAll(() => close());
beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});

const STORES = [["memory", () => new MemoryNeuronpoolStore()], ["d1", () => new D1Store(d1)]] as const;
const RUNS = STORES.flatMap(([kind, make]) => SEEDS.map((seed) => [kind, seed, make] as const));
const STATES = ["waiting", "downloading", "making", "starting", "ready", "failed"] as const;
const SAYS: Record<(typeof STATES)[number], ((name: string, on: string, done: number) => string) | null> = {
  waiting: (name, on) => `${name} is waiting to start on ${on}.`,
  downloading: (name, on, done) => `${name} is downloading on ${on}, ${done}%.`,
  making: (name, on) => `${name} is being prepared on ${on}.`,
  starting: (name, on) => `${name} is starting on ${on}.`,
  ready: null,
  failed: null,
};

type Seen = { places: { id: string; name: string; models: string[]; coming?: string }[]; names: Record<string, string> };

async function open(make: () => NeuronpoolStore, name: string, people: number) {
  const world = new PoolWorld(make(), name);
  await world.start(people);
  for (const person of world.people) {
    if (person !== world.people[0]) await world.call("POST", "/v1/pools/join", world.as(person), { code: world.invite });
    await world.call("POST", `/v1/pools/${world.poolId}/hosts`, world.as(person), { host_id: person.computer });
  }
  return world;
}

describe("the Ask page while a model is on its way", () => {
  it.each(RUNS)("says what is coming and where until it can answer (%s, seed %i)", async (kind, seed, make) => {
    const random = seeded(seed);
    const world = await open(make, `coming-${kind}-${seed}`, 2);
    const [owner, member] = world.people as [(typeof world.people)[0], (typeof world.people)[0]];
    const places = async (person: typeof owner) => (await world.call("GET", "/v1/ask/places", world.as(person))).body as Seen;
    expect((await world.call("GET", "/v1/ask/places", {})).status).toBe(401);
    for (const person of world.people) {
      const host = (await world.store.getHost(person.computer))!;
      await world.store.upsertHost({ ...host, models_json: "[]", resident_models_json: "[]" });
      await world.store.setHostLibrary(person.computer, true);
    }
    const row: HostModel = {
      host_id: owner.computer, model_id: `org/little-${kind}-${seed}`, alias: null, name: "Little 1B", repo: "org/little", quant: "Q8_0", kind: "chat",
      size_bytes: 1000, files_json: JSON.stringify([{ path: "a.gguf", size: 1000, sha256: "0".repeat(64) }]), state: "waiting", done_bytes: 0, error: null, attempt: 1, created_at: world.now, updated_at: world.now,
    };
    expect((await places(owner)).places.every((place) => place.models.length === 0 && place.coming === undefined)).toBe(true);
    for (let step = 0; step < 14; step += 1) {
      const state = STATES[Math.floor(random() * STATES.length)]!;
      const done = Math.floor(random() * 1001);
      world.now += 1000;
      await world.store.putHostModel({ ...row, state, done_bytes: done, updated_at: world.now });
      const named = `computer-${step}`;
      await world.call("PATCH", `/v1/hosts/${owner.computer}`, world.as(owner), { name: named });
      const says = SAYS[state]?.("Little 1B", named, Math.min(99, Math.floor(done / 10)));
      const said = `seed ${seed} step ${step} ${state}`;
      const [mine, theirs] = [await places(owner), await places(member)];
      for (const place of [...mine.places, theirs.places.find((item) => item.id === world.poolId)!]) {
        expect(place.coming, `${said} ${place.name}`).toBe(says);
        expect(place.models, `${said} ${place.name}`).toEqual(state === "ready" ? [row.model_id] : []);
      }
      expect(theirs.places.find((item) => item.id === "mine"), said).toMatchObject({ models: [] });
      expect(theirs.places.find((item) => item.id === "mine")!.coming, said).toBeUndefined();
      const page = await (await world.app.request("/playground", { headers: world.as(owner) }, world.env)).text();
      expect(page.includes(says ?? "No chat model loaded"), said).toBe(state !== "ready");
    }
  });
});

describe("who answered what in a pool", () => {
  it.each(RUNS)("is counted per computer for the last seven days, on both pages (%s, seed %i)", async (kind, seed, make) => {
    const random = seeded(seed);
    const world = await open(make, `counts-${kind}-${seed}`, 3);
    const [owner] = world.people as [(typeof world.people)[0]];
    const other = (await world.call("POST", "/v1/pools", world.as(owner), { name: "Elsewhere" })).body.pool.id as string;
    await world.call("POST", `/v1/pools/${other}/hosts`, world.as(owner), { host_id: owner.computer });
    const counts = new Map<string, number>();
    for (let at = 0; at < 60; at += 1) {
      const pool = random() < 0.8 ? world.poolId : other;
      const host = random() < 0.1 ? null : world.people[Math.floor(random() * 3)]!.computer;
      const age = Math.floor(random() * 10 * DAY);
      await world.store.insertPoolUsage({ id: `${world.name}-${at}`, pool_id: pool, account_id: owner.id, host_id: host, model: MODEL, prompt_tokens: 1, completion_tokens: 1, created_at: world.now - age });
      if (host && age <= 7 * DAY) counts.set(`${pool} ${host}`, (counts.get(`${pool} ${host}`) ?? 0) + 1);
    }
    const read = async (path: string) => (await (await world.app.request(path, { headers: world.as(owner) }, world.env)).text()).replaceAll("<!-- -->", "");
    const pool = await read(`/pools/${world.poolId}`);
    for (const person of world.people) {
      const jobs = counts.get(`${world.poolId} ${person.computer}`) ?? 0;
      if (jobs > 0) expect(pool, `seed ${seed}`).toContain(`Answered ${jobs} question${jobs === 1 ? "" : "s"} in 7 days`);
    }
    const mine = await read("/dashboard/machines");
    for (const [id, name] of [[world.poolId, "Simulated"], [other, "Elsewhere"]] as const) {
      const jobs = counts.get(`${id} ${owner.computer}`) ?? 0;
      expect(mine, `seed ${seed}`).toContain(jobs > 0 ? `${name} (${jobs} answer${jobs === 1 ? "" : "s"} in 7 days)` : name);
    }
  });
});
