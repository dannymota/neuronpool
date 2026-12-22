import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PoolWorld, type Person } from "../pools/pool-world";
import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import { startSqlite } from "../test-d1";
import { seeded } from "../test-helpers";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));

const SEEDS = Array.from({ length: Number(process.env.SIM_SEEDS ?? 8) }, (_, at) => 9_301 + at);
const NAMES = ["llama3.2:3b", "qwen2.5-coder:7b", "deepseek-r1", "meta-llama/llama-3.3-70b-instruct", "Team/Mixed-Case-Model", "neuronpool-tiny-chat"];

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

describe("models a computer's own engine holds", () => {
  it.each(RUNS)("answer for their owner and pool, and nobody else (%s, seed %i)", async (kind, seed, make) => {
    const random = seeded(seed);
    const world = new PoolWorld(make(), `engine-${kind}-${seed}`);
    await world.start(3);
    const [owner, friend, stranger] = world.people as [Person, Person, Person];
    await world.act(friend, 0);
    const held = NAMES.filter(() => random() < 0.7);
    const host = { Authorization: `Bearer ${owner.token}` };
    const beat = (models: string[]) => world.call("POST", "/v1/host/heartbeat", host, { host_id: owner.computer, models, resident: models });
    await beat(held);
    const pooled = random() < 0.7;
    await world.store.putHostModel({ host_id: owner.computer, model_id: "maker/before", alias: null, name: "Before", repo: "maker/before", quant: "Q8_0", kind: "chat", size_bytes: 10, files_json: "[]", state: random() < 0.5 ? "ready" : "downloading", done_bytes: 0, error: null, attempt: 1, created_at: world.now, updated_at: world.now });
    if (pooled) await world.act(owner, 3);
    const keyOf = async (person: Person) => ({ Authorization: `Bearer ${(await world.call("POST", "/v1/api-keys", world.as(person), { name: "apps" })).body.key}` });
    const keys = { owner: await keyOf(owner), friend: await keyOf(friend), stranger: await keyOf(stranger) };
    const own = held.filter((name) => name !== "neuronpool-tiny-chat");

    for (const [who, auth] of Object.entries(keys)) {
      const reaches = who === "owner" || (who === "friend" && pooled);
      const said = `seed ${seed} ${who} pooled ${pooled} holds ${held.join()}`;
      const listed = ((await world.call("GET", "/v1/models", auth)).body.data as { id: string }[]).map((model) => model.id);
      expect(listed.filter((id) => id !== "neuronpool-tiny-chat").sort(), said).toEqual(reaches ? [...own].sort() : []);
      for (const name of NAMES.slice(0, -1)) {
        const asked = random() < 0.5 ? name.toUpperCase() : name;
        const answer = await world.call("POST", "/v1/embeddings", auth, { model: asked, input: "hello" });
        const known = reaches && own.includes(name);
        expect([answer.status, answer.body.error?.code], `${said} asks ${asked}`).toEqual(known ? [400, answer.body.error.code] : [404, "model_not_found"]);

        const chat = world.call("POST", "/v1/chat/completions", { ...auth, ...(random() < 0.3 ? { "X-NeuronPool-Route": "public" } : {}) }, { model: asked, messages: [{ role: "user", content: "hi" }] });
        if (!known) {
          expect((await chat).status, said).toBe(404);
          continue;
        }
        let job: { id: string; model: string } | null = null;
        for (let turn = 0; turn < 200 && !job; turn += 1) job = (await world.call("POST", "/v1/host/lease", host, { host_id: owner.computer })).body.job;
        expect(job?.model, `${said} asks ${asked}`).toBe(name);
        const row = await world.store.getJob(job!.id);
        expect([row?.billable, row?.pool_id ?? null], said).toEqual([0, who === "owner" ? (row?.pool_id ?? null) : world.poolId]);
        await world.call("POST", `/v1/host/jobs/${job!.id}/complete`, host, { result: { choices: [{ message: { role: "assistant", content: "Hello." }, finish_reason: "stop" }] }, usage: { prompt_tokens: 3, completion_tokens: 2 } });
        const done = await chat;
        expect([done.status, done.body.choices?.[0]?.message?.content], said).toEqual([200, "Hello."]);
      }
    }

    const places = (await world.call("GET", "/v1/ask/places", world.as(owner))).body.places as { id: string; models: string[] }[];
    expect([...(places.find((place) => place.id === "mine")?.models ?? [])].sort()).toEqual([...held].sort());
    if (pooled) expect([...(places.find((place) => place.id === world.poolId)?.models ?? [])].sort()).toEqual([...held].sort());

    const { org } = (await world.call("POST", "/v1/orgs", world.as(owner), { name: `Company ${kind} ${seed}` })).body as { org: { id: string } };
    const { token } = (await world.call("POST", "/v1/host-tokens", world.as(owner), { org_id: org.id })).body as { token: string };
    const company = (await world.call("POST", "/v1/host/register", { Authorization: `Bearer ${token}` }, { hostname: "company", os: "linux", runner: "llamacpp", models: ["company-secret:7b"] })).body as { host: { id: string } };
    expect(company, JSON.stringify([org, company])).toHaveProperty("host");
    await world.call("POST", "/v1/host/heartbeat", { Authorization: `Bearer ${token}` }, { host_id: company.host.id, models: ["company-secret:7b"], resident: ["company-secret:7b"] });
    expect(((await world.call("GET", "/v1/models", keys.owner)).body.data as { id: string }[]).map((model) => model.id)).not.toContain("company-secret:7b");
    expect((await world.call("POST", "/v1/chat/completions", keys.owner, { model: "company-secret:7b", messages: [{ role: "user", content: "hi" }] })).status).toBe(404);

    await beat([]);
    if (own.length > 0) expect((await world.call("POST", "/v1/chat/completions", keys.owner, { model: own[0], messages: [{ role: "user", content: "hi" }] })).status).toBe(404);
  });
});
