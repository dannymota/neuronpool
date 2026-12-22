import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { NeuronpoolStore } from "../storage/store";
import { startSqlite } from "../test-d1";
import { seeded } from "../test-helpers";
import type { Host } from "../types";
import { setupSteps } from "./setup";

const NOW = Date.UTC(2026, 11, 22, 9);
let d1: D1Database;
let close: () => void;
beforeAll(async () => {
  ({ d1, close } = await startSqlite());
});
afterAll(() => close());

const STORES = [["memory", () => new MemoryNeuronpoolStore()], ["d1", () => new D1Store(d1)]] as const;
const SEEDS = Array.from({ length: Number(process.env.SIM_SEEDS ?? 20) }, (_, at) => 8_401 + at);

describe("setup on Home", () => {
  it.each(STORES.flatMap(([kind, make]) => SEEDS.map((seed) => [kind, seed, make] as const)))("asks only for what the person still needs, and ends (%s, seed %i)", async (kind, seed, make) => {
    const random = seeded(seed);
    const store: NeuronpoolStore = make();
    const person = await store.createAccount(`${kind}-setup-${seed}@example.com`, "hash", NOW);
    const friend = await store.createAccount(`${kind}-friend-${seed}@example.com`, "hash", NOW);
    const add = async (owner: string, name: string, models: string[]) => {
      const id = `${kind}-${seed}-${name}`;
      await store.upsertHost({ id, account_id: owner, os: "linux", hostname: id, runner: "llamacpp", models_json: JSON.stringify(models), last_heartbeat_at: NOW, created_at: NOW, updated_at: NOW } as Host);
      return id;
    };
    const pool = (["none", "owner", "member"] as const)[Math.floor(random() * 3)]!;
    const pools: { id: string; role?: string }[] = [];
    let shared = 0;
    let running = false;
    if (pool !== "none") {
      const id = `${kind}-pool-${seed}`;
      await store.createPool({ id, name: "Garage", owner_account_id: pool === "owner" ? person.id : friend.id, routing_mode: "pool", allow_public_spend: 0, created_at: NOW, updated_at: NOW });
      pools.push({ id, role: pool });
      shared = Math.floor(random() * 3);
      for (let at = 0; at < shared; at += 1) {
        const models = random() < 0.5 ? ["llama"] : [];
        running ||= models.length > 0;
        await store.addPoolHost(id, await add(friend.id, `friend${at}`, models), NOW);
      }
    }
    const own = Math.floor(random() * 3);
    for (let at = 0; at < own; at += 1) {
      const models = random() < 0.5 ? ["llama"] : [];
      running ||= models.length > 0;
      const id = await add(person.id, `own${at}`, models);
      if (pools[0] && random() < 0.5) await store.addPoolHost(pools[0].id, id, NOW);
    }
    const see = async (asked: boolean) => setupSteps(store, { pools, hosts: await store.listHosts(person.id), asked });
    const steps = (await see(false))!;
    const said = `seed ${seed} pool ${pool} shared ${shared} own ${own} running ${running}: ${JSON.stringify(steps)}`;
    const step = (name: string) => steps.find((item) => item.kind === name);
    expect(steps.at(-1), said).toEqual({ kind: "ask", title: "Ask", done: false });
    expect(step("pool"), said).toEqual(pool === "none" ? (own > 0 ? undefined : { kind: "pool", title: "Create pool", done: false }) : { kind: "pool", title: pool === "member" ? "Join pool" : "Create pool", done: true });
    expect(step("computer")!.done, said).toBe(own + shared > 0);
    expect(step("model")?.done, said).toBe(own > 0 ? running : undefined);
    expect(steps.find((item) => !item.done)!.kind, said).toBe(own + shared === 0 ? (pool === "none" ? "pool" : "computer") : own > 0 && !running ? "model" : "ask");
    expect((await see(true)) === null, said).toBe(pool !== "none" || own > 0);
  });
});
