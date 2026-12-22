import { describe, expect, it } from "vitest";

import { freeName } from "../routes/training";
import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { NeuronpoolStore } from "../storage/store";
import { startSqlite } from "../test-d1";
import { seeded } from "../test-helpers";
import { PoolWorld, type Person } from "../pools/pool-world";

const SEEDS = Array.from({ length: Number(process.env.PRIVATE_SEEDS ?? 6) }, (_, at) => 17_201 + at);
const TRAINED = "mine-3f2a9c01/letters";
const GB = 1024 ** 3;

async function open(kind: string, name: string): Promise<{ world: PoolWorld; close: () => void }> {
  const database = kind === "D1" ? await startSqlite() : null;
  const store: NeuronpoolStore = database ? new D1Store(database.d1) : new MemoryNeuronpoolStore();
  const world = new PoolWorld(store, `${name}-${kind.toLowerCase()}`);
  await world.start(3);
  return { world, close: () => database?.close() };
}

const ASKS: Array<[string, Record<string, unknown>]> = [
  ["/v1/chat/completions", { messages: [{ role: "user", content: "Hello" }] }],
  ["/v1/completions", { prompt: "Hello" }],
  ["/v1/messages", { max_tokens: 20, messages: [{ role: "user", content: "Hello" }] }],
  ["/v1/responses", { input: "Hello" }],
];

describe.each(["memory", "D1"])("a privately trained model, in %s", (kind) => {
  it.each(SEEDS)("answers and shows itself only to its owner and the pool it is shared with (seed %i)", async (seed) => {
    const random = seeded(seed);
    const { world, close } = await open(kind, `private-${seed}`);
    try {
      const [owner, member, stranger] = world.people as [Person, Person, Person];
      const { store } = world;
      await world.link();
      await world.act(member, 0);
      await store.createTraining({ id: "t1", account_id: owner.id, pool_id: null, name: "Letters", method: "sft", base_name: "Small", plan_json: "{}", goal_json: "{}", status: "running", progress: 0, error: null, result_json: null, model_id: TRAINED, created_at: world.now, updated_at: world.now, finished_at: null });
      await store.putHostModel({ host_id: owner.computer, model_id: TRAINED, alias: null, name: "Letters", repo: "mine/letters", quant: "Q8_0", kind: "chat", size_bytes: GB, files_json: "[]", state: "ready", done_bytes: GB, error: null, attempt: 1, created_at: world.now, updated_at: world.now });
      world.now += 60 * 60_000;
      const keys = new Map<string, string>();
      for (const person of world.people) keys.set(person.id, (await world.call("POST", "/v1/api-keys", world.as(person), {})).body.key);
      const share = (person: Person, pool: unknown) => world.call("POST", "/v1/trainings/t1/share", world.as(person), { pool });
      expect((await share(owner, world.poolId)).status).toBe(409);
      await store.updateTraining("t1", { status: "done", finished_at: world.now });
      const chunks = Array.from({ length: 64 }, (_, at) => ({ host: `h${at}`, note: "x".repeat(500) }));
      for (let number = 0; number < 20; number++) await store.putTrainingRound({ training_id: "t1", number, closed_at: world.now, record_json: JSON.stringify({ number, seconds: 3, check: 0.5, loss: 1.5, notes: {}, chunks }) }, 200);
      const details = await world.call("GET", "/v1/trainings/t1", world.as(owner));
      expect(details.body.rounds).toHaveLength(20);
      expect(details.body.rounds[0]).toEqual({ number: 19, at: world.now, seconds: 3, check: 0.5, loss: 1.5, parts: 64 });
      expect((await world.call("GET", "/v1/trainings/t1?round=7", world.as(owner))).body.round.chunks).toHaveLength(64);
      for (const odd of ["20", "-1", "x", ""]) expect((await world.call("GET", `/v1/trainings/t1?round=${odd}`, world.as(owner))).status).toBe(404);
      expect((await world.call("GET", "/v1/trainings/t1?round=7", world.as(stranger))).status).toBe(404);

      let shared = false;
      let left = false;
      for (let step = 0; step < 6; step += 1) {
        const choice = random();
        if (choice < 0.5) {
          shared = !shared;
          expect((await share(owner, shared ? world.poolId : null)).status).toBe(200);
        } else if (choice < 0.7) {
          expect((await share([member, stranger][step % 2]!, world.poolId)).status).toBe(404);
          expect((await share(owner, "no-such-pool")).status).toBe(404);
          expect((await share(owner, 7)).status).toBe(404);
        } else if (!left) {
          await world.act(member, 1);
          left = true;
        }
        for (const person of world.people) {
          const may = person === owner || (person === member && shared && !left);
          const auth = { Authorization: `Bearer ${keys.get(person.id)}` };
          const where = `seed ${seed}, step ${step}, person ${world.people.indexOf(person)}`;
          for (const [path, body] of ASKS) {
            const said = await world.call("POST", path, auth, { model: TRAINED, ...body });
            expect(said.status === 404, `${where}, ${path}, ${said.status}`).toBe(!may);
            if (!may) expect(JSON.stringify(said.body), where).not.toContain("Letters");
          }
          const list = await world.call("GET", "/v1/models", auth);
          if (!may) expect(JSON.stringify(list.body), where).not.toContain(TRAINED);
          expect((await world.call("GET", `/v1/models/${TRAINED}`, auth)).status === 200 && !may, where).toBe(false);
          const playground = await (await world.app.request("/playground", { headers: { ...world.as(person), Accept: "text/html" } }, world.env)).text();
          if (!may) expect(playground, where).not.toContain(TRAINED);
        }
      }
    } finally {
      close();
    }
  });

  it.each(SEEDS)("a model still on its way to a computer says how far it is, on every route (seed %i)", async (seed) => {
    const random = seeded(seed);
    const { world, close } = await open(kind, `loading-${seed}`);
    try {
      const owner = world.people[0]!;
      const { store } = world;
      const model = "maker/on-its-way";
      const done = Math.floor(random() * GB);
      const state = (["waiting", "downloading", "making", "starting", "failed"] as const)[seed % 5]!;
      await store.putHostModel({ host_id: owner.computer, model_id: model, alias: null, name: "On Its Way", repo: "maker/on-its-way", quant: "Q8_0", kind: "chat", size_bytes: GB, files_json: "[]", state, done_bytes: done, error: state === "failed" ? "download_failed" : null, attempt: 1, created_at: world.now, updated_at: world.now });
      const inPool = random() < 0.5;
      if (inPool) expect((await world.call("POST", `/v1/pools/${world.poolId}/hosts`, world.as(owner), { host_id: owner.computer })).status).toBe(200);
      const key = (await world.call("POST", "/v1/api-keys", world.as(owner), inPool ? { pool_id: world.poolId } : {})).body.key;
      const percent = state === "starting" ? 99 : Math.min(99, Math.floor((done / GB) * 100));
      for (const [path, body] of ASKS) {
        const res = await world.app.request(path, { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "X-NeuronPool-Route": inPool ? "pool" : "self" }, body: JSON.stringify({ model, ...body }) }, world.env);
        const text = await res.text();
        const where = `seed ${seed}, ${path}, ${state}: ${text}`;
        expect(res.status, where).toBe(503);
        if (state === "failed") expect(text, where).not.toContain("downloading");
        else {
          expect(text, where).toContain(`(${percent}%)`);
          expect(Number(res.headers.get("Retry-After")), where).toBeGreaterThan(0);
        }
      }
    } finally {
      close();
    }
  });
});

describe.each(["memory", "D1"])("trainings started at the same moment, in %s", (kind) => {
  it.each(SEEDS)("never run more than allowed (seed %i)", async (seed) => {
    const random = seeded(seed);
    const { world, close } = await open(kind, `rush-${seed}`);
    try {
      const [owner, other] = world.people as [Person, Person, Person];
      const row = (id: string, account: string, status: "running" | "finishing" | "done") => ({ id, account_id: account, pool_id: null, name: "t", method: "sft" as const, base_name: "b", plan_json: "{}", goal_json: "{}", status, progress: 0, error: null, result_json: null, model_id: null, created_at: world.now, updated_at: world.now, finished_at: null });
      const before = Math.floor(random() * 3);
      for (let at = 0; at < before; at += 1) await world.store.createTraining(row(`${kind}-${seed}-old-${at}`, owner.id, random() < 0.5 ? "running" : "finishing"));
      await world.store.createTraining(row(`${kind}-${seed}-done`, owner.id, "done"));
      await world.store.createTraining(row(`${kind}-${seed}-theirs`, other.id, "running"));
      const started = await Promise.all(Array.from({ length: 10 }, (_, at) => world.store.startTraining(row(`${kind}-${seed}-new-${at}`, owner.id, "running"), 3)));
      expect(started.filter(Boolean)).toHaveLength(3 - before);
      expect((await world.store.listOwnTrainings(owner.id)).filter((one) => one.status !== "done")).toHaveLength(3);
    } finally {
      close();
    }
  });
});

describe("trainings that ask for the same name", () => {
  it.each([401, 402, 403, 404])("each get a name of their own, inside the limit (seed %i)", (seed) => {
    const random = seeded(seed);
    const taken: string[] = [];
    const wanted = ["Math Helper", "math helper", "x".repeat(60), "Math Helper 2", "\u{1F41D}".repeat(60)];
    for (let round = 0; round < 40; round += 1) {
      const ask = wanted[Math.floor(random() * wanted.length)]!;
      const name = freeName(ask, taken);
      expect(taken.map((one) => one.toLowerCase())).not.toContain(name.toLowerCase());
      expect([...name].length).toBeLessThanOrEqual(60);
      if (!taken.some((one) => one.toLowerCase() === ask.toLowerCase())) expect(name).toBe(ask);
      taken.push(name);
    }
  });
});
