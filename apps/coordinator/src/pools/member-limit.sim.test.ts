import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { NeuronpoolStore } from "../storage/store";
import { startSqlite } from "../test-d1";
import { seeded } from "../test-helpers";
import { enforcePoolQuota } from "./pool-quota";
import { PoolWorld } from "./pool-world";

const SEEDS = Array.from({ length: Number(process.env.SIM_SEEDS ?? 6) }, (_, at) => 9201 + at);
const POOL_MOST = 1_000_000;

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

describe("a pool's daily limit for each member", () => {
  it.each(RUNS)("holds for everyone, on servers with and without pool limits, and only managers change it (%s, seed %i)", async (kind, seed, make) => {
    const random = seeded(seed);
    const store: NeuronpoolStore = make();
    const world = new PoolWorld(store, `limit-${kind}-${seed}`);
    await world.start(3);
    const [owner, admin, member] = world.people as [(typeof world.people)[0], (typeof world.people)[0], (typeof world.people)[0]];
    for (const person of [admin, member]) await world.call("POST", "/v1/pools/join", world.as(person), { code: world.invite });
    const pool = `/v1/pools/${world.poolId}`;
    await world.call("PATCH", `${pool}/members/${admin.id}`, world.as(owner), { role: "admin" });
    let most: number | null = null;
    let used = new Map<string, number>();
    let total = 0;
    for (let step = 0; step < 60; step += 1) {
      const said = `seed ${seed} step ${step}`;
      if (random() < 0.2) {
        const next = [null, 1000, 20_000, 300_000, 2_000_000, 0, -5, 1.5, "900", 2_000_000_000][Math.floor(random() * 10)]!;
        const who = [owner, admin, member][Math.floor(random() * 3)]!;
        const fine = next === null || (typeof next === "number" && Number.isInteger(next) && next >= 1000 && next <= 1e9);
        const answer = await world.call("PATCH", pool, world.as(who), { member_daily_tokens: next });
        expect(answer.status, `${said} ${String(next)}`).toBe(who === member ? 403 : fine ? 200 : 400);
        if (who !== member && fine) most = next === 2_000_000 ? 1_999_999 : (next as number | null);
        const page = await (await world.app.request(`/pools/${world.poolId}`, { headers: world.as(owner) }, world.env)).text();
        expect(page.includes(`"memberLimit":${most}`), said).toBe(true);
        continue;
      }
      if (random() < 0.05) {
        world.now += 86_400_000;
        used = new Map();
        total = 0;
      }
      const who = world.people[Math.floor(random() * 3)]!;
      const tokens = Math.floor(random() ** 3 * 200_000);
      const open = random() < 0.5;
      const answer = await enforcePoolQuota({ store, pool: (await store.getPool(world.poolId))!, accountId: who.id, tokens, now: world.now, env: { POOL_LIMITS: open ? "off" : undefined } });
      const mine = (used.get(who.id) ?? 0) + tokens;
      const reason = !open && total + tokens > POOL_MOST ? "pool_quota_exceeded" : most !== null && mine > most ? "pool_member_quota" : !open && most === null && mine > 2_000_000 ? "pool_member_quota" : null;
      expect(answer.ok ? null : answer.code, said).toBe(reason);
      if (reason === null) {
        used.set(who.id, mine);
        total += tokens;
      }
    }
  });
});
