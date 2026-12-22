import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { creditAccount } from "../billing/metering";
import { enforcePoolQuota } from "./pool-quota";
import { priceForModel } from "../catalog";
import { POOL_FIRST_MS } from "../storage/store";
import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import { startSqlite } from "../test-d1";
import { seeded, testEnv } from "../test-helpers";
import { JSON_TYPE, MODEL, PoolWorld, type Person } from "./pool-world";

describe("a full pool", () => {
  let d1: D1Database;
  let close: () => void;
  beforeAll(async () => {
    ({ d1, close } = await startSqlite());
  });
  afterAll(() => close());

  it.each([["in memory", () => new MemoryNeuronpoolStore()], ["in D1", () => new D1Store(d1)]] as const)("lets every member ask while one member fills the pool with a batch, %s", async (kind, make) => {
    for (const seed of [11, 12, 13, 14]) {
      const random = seeded(seed);
      const world = new PoolWorld(make(), `share-${kind.replace(/\W/g, "")}-${seed}`);
      await world.start(3 + Math.floor(random() * 4));
      for (const person of world.people.slice(1)) await world.act(person, 0);
      const pool = (await world.store.getPool(world.poolId))!;
      const limit = 2 + Math.floor(random() * 5);
      const limited = { ...pool, max_concurrency: limit };
      const ask = (person: Person) => enforcePoolQuota({ env: {}, store: world.store, pool: limited, accountId: person.id, tokens: 1, now: world.now });
      const hold = async (person: Person, id: string) => world.store.createJob({ id, buyer_account_id: person.id, host_id: null, model: MODEL, status: "queued", stream: 0, request_json: "{}", result_json: null, prompt_tokens: null, completion_tokens: null, gross_microusd: null, lease_expires_at: null, error: null, created_at: world.now, updated_at: world.now, completed_at: null, pool_id: world.poolId, billable: 0 });
      const [batch, ...others] = world.people;
      let held = 0;
      for (; (await ask(batch!)).ok; held += 1) await hold(batch!, `batch-${world.name}-${held}`);
      expect(held).toBe(limit);
      for (const [index, person] of others.entries()) {
        expect((await ask(person)).ok, `seed ${seed}: member ${index} asks while the batch holds the pool`).toBe(true);
        await hold(person, `member-${world.name}-${index}`);
        expect((await ask(batch!)).ok, `seed ${seed}: the batch waits`).toBe(false);
      }
      const asking = await world.store.countPoolInFlightByAsker(world.poolId);
      expect([...asking.values()].reduce((sum, count) => sum + count, 0)).toBe(limit + others.length);
      expect(asking.get(batch!.id)).toBe(limit);
    }
  }, 60_000);

  it.concurrent.each([["in memory", () => new MemoryNeuronpoolStore()], ["in D1", () => new D1Store(d1)]] as const)("spends credits on the network only when the pool is full and its switch is on, and keeps a pool key in its pool, %s", async (kind, make) => {
    const ASKS = [
      ["/v1/chat/completions", { messages: [{ role: "user", content: "count 5" }] }],
      ["/v1/completions", { prompt: "count 5" }],
      ["/v1/messages", { max_tokens: 64, messages: [{ role: "user", content: "count 5" }] }],
      ["/v1/responses", { input: "count 5" }],
    ] as const;
    await Promise.all([21, 22, 23].map(async (seed) => {
      const random = seeded(seed);
      const world = new PoolWorld(make(), `full-${kind.replace(/\W/g, "")}-${seed}`);
      world.env = testEnv({});
      await world.start(3);
      const [owner, friend, seller] = world.people as [Person, Person, Person];
      await world.act(owner, 3);
      await world.act(friend, 0);
      expect((await world.call("POST", `/v1/hosts/${seller.computer}/sell-idle`, world.as(seller), { sell_idle: true })).status).toBe(200);
      const limit = 1 + Math.floor(random() * 3);
      await world.store.updatePool(world.poolId, { max_concurrency: limit }, world.now);
      const key = (await world.call("POST", "/v1/api-keys", world.as(friend), { pool_id: world.poolId })).body.key as string;
      let asked = 0;
      const watching: Promise<unknown>[] = [];
      const context = { waitUntil: (work: Promise<unknown>) => void watching.push(work), passThroughOnException: () => undefined, props: {} } as unknown as ExecutionContext;
      const ask = async (route: string | null) => {
        const [path, body] = ASKS[asked++ % ASKS.length]!;
        const before = new Set((await world.store.listJobsForAccount(friend.id, 0, 500)).map((job) => job.id));
        const res = await world.app.request(path, { method: "POST", headers: { ...JSON_TYPE, Authorization: `Bearer ${key}`, ...(route ? { "X-NeuronPool-Route": route } : {}) }, body: JSON.stringify({ model: MODEL, stream: true, ...body }) }, world.env, context);
        const line = (await world.store.listJobsForAccount(friend.id, 0, 500)).find((row) => !before.has(row.id));
        const job = line && (await world.store.getJob(line.id));
        await res.body?.cancel();
        if (job) {
          await world.store.updateJob(job.id, { status: "completed" }, world.now);
          await world.hub.complete(job.id, { choices: [] });
        }
        return { path, status: res.status, pool: job?.pool_id ?? null, paid: job?.billable ?? null };
      };
      const free = { status: 200, pool: world.poolId, paid: 0 };
      const network = { status: 200, pool: null, paid: 1 };
      const turn = (on: boolean) => world.call("PATCH", `/v1/pools/${world.poolId}`, world.as(owner), { allow_public_spend: on });
      const credits = () => world.store.getBalance(friend.id);

      for (const route of [null, "public", "pool", null]) expect(await ask(route), `seed ${seed}: room in the pool, route ${route}`).toMatchObject(free);
      for (let held = 0; held < limit; held += 1) await world.store.createJob({ id: `held-${world.name}-${held}`, buyer_account_id: friend.id, host_id: null, model: MODEL, status: "queued", stream: 0, request_json: "{}", result_json: null, prompt_tokens: null, completion_tokens: null, gross_microusd: null, lease_expires_at: null, error: null, created_at: world.now, updated_at: world.now, completed_at: null, pool_id: world.poolId, billable: 0 });
      await creditAccount(world.store, friend.id, 10_000_000, "credit_pack", `seed-${world.name}`, world.now);
      const had = await credits();
      for (const route of [null, "public", "pool", null]) expect(await ask(route), `seed ${seed}: full pool, switch off, route ${route}`).toMatchObject({ status: 429, paid: null });
      expect(await credits()).toBe(had);

      expect((await turn(true)).status).toBe(200);
      expect((await world.store.getPoolMembership(world.poolId, owner.id))?.spends_credits).toBe(1);
      for (const route of [null, "public", "pool", null]) expect(await ask(route), `seed ${seed}: full pool, switch on, friend has not agreed to spend, route ${route}`).toMatchObject({ status: 429, paid: null });
      expect(await credits()).toBe(had);
      const agree = (person: Person, spend: unknown) => world.call("PUT", `/v1/pools/${world.poolId}/my-credits`, world.as(person), { spend });
      expect((await agree(seller, true)).status).toBe(404);
      expect((await agree(friend, "yes")).status).toBe(400);
      expect((await agree(friend, true)).body).toEqual({ spend: true });
      expect(await ask("pool"), `seed ${seed}: full pool, asked for the pool only`).toMatchObject({ status: 429, paid: null });
      for (const route of [null, "public", null, "prefer-pool"]) expect(await ask(route), `seed ${seed}: full pool, switch on, route ${route}`).toMatchObject(network);
      expect(await credits()).toBeLessThan(had);

      await world.store.insertLedger({ id: `spent-${world.name}`, account_id: friend.id, amount_microusd: -(await credits()), reason: "inference", job_id: null, idempotency_key: `spent-${world.name}`, created_at: world.now });
      for (const route of [null, "public", null, null]) expect(await ask(route), `seed ${seed}: full pool, switch on, no credits, route ${route}`).toMatchObject({ status: 429, paid: null });

      for (let held = 0; held < limit; held += 1) await world.store.updateJob(`held-${world.name}-${held}`, { status: "completed" }, world.now);
      for (const route of [null, "public", null, null]) expect(await ask(route), `seed ${seed}: room again, route ${route}`).toMatchObject(free);
      await Promise.all(watching);
    }));
  }, 120_000);

  it.each([["in memory", () => new MemoryNeuronpoolStore()], ["in D1", () => new D1Store(d1)]] as const)("fits an answer to the credits left when no length was asked for, and otherwise names both amounts, %s", async (kind, make) => {
    for (const seed of [31, 32, 33]) {
      const random = seeded(seed);
      const world = new PoolWorld(make(), `short-${kind.replace(/\W/g, "")}-${seed}`);
      const onSale = random() < 0.5;
      world.env = testEnv(onSale ? { STRIPE_SECRET_KEY: "sk_test_x", STRIPE_WEBHOOK_SECRET: "whsec_test" } : {});
      await world.start(2);
      const [asker, seller] = world.people as [Person, Person];
      await world.act(seller, 3);
      expect((await world.call("POST", `/v1/hosts/${seller.computer}/sell-idle`, world.as(seller), { sell_idle: true })).status).toBe(200);
      const model = (await world.store.listEnabledModels()).find((one) => one.id === MODEL)!;
      await world.store.updateModelPrices(MODEL, 1_000_000, 2_000_000);
      const key = (await world.call("POST", "/v1/api-keys", world.as(asker), {})).body.key as string;
      const ask = (path: string, body: object) => world.app.request(path, { method: "POST", headers: { ...JSON_TYPE, Authorization: `Bearer ${key}`, "X-NeuronPool-Route": "public" }, body: JSON.stringify({ model: MODEL, stream: true, messages: [{ role: "user", content: "count 5" }], ...body }) }, world.env);
      const told = async (res: Response) => ((await res.json()) as { error: { message: string; code?: string; checkout_url?: string } }).error;
      const credits = 700 + Math.floor(random() * 6_000);
      await creditAccount(world.store, asker.id, credits, "credit_pack", `few-${world.name}`, world.now);

      const long = { max_tokens: 4_096 };
      for (const path of ["/v1/chat/completions", "/v1/messages"]) {
        const refused = await ask(path, long);
        expect(refused.status).toBe(402);
        const error = await told(refused);
        expect(error.message).toMatch(/^Not enough credits\. This request can cost up to \$0\.0\d+, and \$0\.0\d+ is left\. /);
        expect(error.message).toContain(`$${(credits / 1_000_000).toFixed(6).replace(/0{1,4}$/, "")} is left`);
        expect(error.message.includes("Add credits at")).toBe(onSale);
        if (path === "/v1/chat/completions") expect([error.code, Boolean(error.checkout_url)]).toEqual(["insufficient_credits", onSale]);
      }
      const answered = await ask("/v1/chat/completions", {});
      expect(answered.status, `seed ${seed}: ${credits} left`).toBe(200);
      const [line] = await world.store.listJobsForAccount(asker.id, 0, 5);
      const job = (await world.store.getJob(line!.id))!;
      const sent = (await world.store.leaseNextJob(job.assigned_host_id!, world.now, 60_000, 600_000))!;
      expect(sent.id).toBe(job.id);
      const left = await world.store.getBalance(asker.id);
      expect(left).toBeGreaterThanOrEqual(0);
      expect(left).toBeLessThan(priceForModel({ ...model, input_microusd_per_token: 0, output_microusd_per_token: 2_000_000 }, 0, 100));
      await answered.body?.cancel();
      expect((await ask("/v1/chat/completions", {})).status).toBe(402);
      await world.store.updateModelPrices(MODEL, model.input_microusd_per_token, model.output_microusd_per_token);
    }
  }, 60_000);

  it.each([["in memory", () => new MemoryNeuronpoolStore()], ["in D1", () => new D1Store(d1)]] as const)("answers its own pool before strangers, who still get their turn, %s", async (kind, make) => {
    for (const seed of [41, 42, 43]) {
      const random = seeded(seed);
      const world = new PoolWorld(make(), `first-${kind.replace(/\W/g, "")}-${seed}`);
      await world.start(3);
      const [owner, friend, stranger] = world.people as [Person, Person, Person];
      await world.act(owner, 3);
      await world.call("POST", `/v1/hosts/${owner.computer}/sell-idle`, world.as(owner), { sell_idle: true });
      const waiting = Array.from({ length: 8 }, (_, index) => ({ id: `wait-${world.name}-${index}`, paid: random() < 0.5, at: world.now - Math.floor(random() * 2 * POOL_FIRST_MS) }));
      for (const one of waiting) {
        await world.store.createJob({ id: one.id, buyer_account_id: one.paid ? stranger.id : friend.id, host_id: null, model: MODEL, status: "queued", stream: 0, request_json: "{}", result_json: null, prompt_tokens: null, completion_tokens: null, gross_microusd: null, lease_expires_at: null, error: null, created_at: one.at, updated_at: one.at, completed_at: null, pool_id: one.paid ? null : world.poolId, billable: one.paid ? 1 : 0, assigned_host_id: owner.computer });
      }
      const standsBack = (one: (typeof waiting)[number]) => (one.paid && one.at > world.now - POOL_FIRST_MS ? 1 : 0);
      const expected = [...waiting].sort((a, b) => standsBack(a) - standsBack(b) || a.at - b.at).map((one) => one.id);
      const taken: string[] = [];
      for (let turn = 0; turn < waiting.length; turn++) {
        const job = await world.store.leaseNextJob(owner.computer!, world.now, 60_000, 600_000);
        taken.push(job!.id);
        await world.store.updateJob(job!.id, { status: "completed" }, world.now);
      }
      expect(taken, `seed ${seed}`).toEqual(expected);
    }
  }, 60_000);
});
