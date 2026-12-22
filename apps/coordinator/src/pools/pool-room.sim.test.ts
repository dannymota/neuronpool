import { describe, expect, it } from "vitest";
import { API_KEY_PREFIX } from "@neuronpool/shared";
import { createApp } from "../app";
import { randomToken, sha256Hex } from "../crypto";
import { MemoryJobHub } from "../jobs/job-hub";
import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { NeuronpoolStore } from "../storage/store";
import { startSqlite } from "../test-d1";
import { seeded, signup, testEnv } from "../test-helpers";
import { poolHasRoom } from "./pool-quota";

const NOW = Date.UTC(2026, 11, 21, 9);
const MODEL = "neuronpool-tiny-chat";

async function open(kind: string): Promise<{ store: NeuronpoolStore; close: () => void }> {
  if (kind === "memory") return { store: new MemoryNeuronpoolStore(), close: () => {} };
  const database = await startSqlite();
  return { store: new D1Store(database.d1), close: database.close };
}

function slow(store: NeuronpoolStore, random: () => number): NeuronpoolStore {
  return new Proxy(store, {
    get(target, name) {
      const method = Reflect.get(target, name, target) as unknown;
      if (typeof method !== "function") return method;
      return async (...args: unknown[]) => {
        await new Promise((resolve) => setTimeout(resolve, Math.floor(random() * 3)));
        return (method as (...args: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}

describe.each(["memory", "D1"])("questions asked of a pool at the same moment, in %s", (kind) => {
  it.each(Array.from({ length: 6 }, (_, at) => 9_901 + at))("fill the pool's room and no more (seed %i)", async (seed) => {
    const random = seeded(seed);
    const { store, close } = await open(kind);
    try {
      const env = testEnv();
      const app = createApp({ store: slow(store, random), jobs: new MemoryJobHub(), now: () => NOW });
      const people = await Promise.all(["owner", "friend"].map((who) => signup(app, env, `${who}-${seed}@example.com`)));
      const ids = people.map((person) => person.body.account.id as string);
      await store.createPool({ id: "pool", owner_account_id: ids[0]!, name: "Pool", routing_mode: "pool", allow_public_spend: 0, created_at: NOW, updated_at: NOW });
      await store.addPoolMember({ pool_id: "pool", account_id: ids[1]!, role: "member", created_at: NOW });
      const slots = Array.from({ length: 1 + Math.floor(random() * 4) }, () => 1 + Math.floor(random() * 4));
      for (const [at, max] of slots.entries()) {
        await store.upsertHost({ id: `h${at}`, account_id: ids[at % 2]!, os: "linux", hostname: `h${at}`, runner: "llamacpp", models_json: JSON.stringify([MODEL]), max_concurrency: max, last_heartbeat_at: NOW, created_at: NOW, updated_at: NOW });
        await store.addPoolHost("pool", `h${at}`, NOW);
      }
      const room = Math.max(4, slots.reduce((sum, max) => sum + max, 0));
      const askers = random() < 0.5 ? [0] : [0, 1];
      const keys: string[] = [];
      for (const who of askers) {
        const key = randomToken(API_KEY_PREFIX);
        await store.createApiKey({ id: `key-${who}`, account_id: ids[who]!, key_hash: await sha256Hex(key), prefix: key.slice(0, 12), name: "k", pool_id: "pool", created_at: NOW });
        keys.push(key);
      }
      const leaving = new AbortController();
      const refused: { status: number; text: string; retry: string | null }[] = [];
      for (let at = 0; at < room + 10; at += 1) {
        const asked = app.request("/v1/chat/completions", { method: "POST", signal: leaving.signal, headers: { "Content-Type": "application/json", Authorization: `Bearer ${keys[at % keys.length]}` }, body: JSON.stringify({ model: MODEL, messages: [{ role: "user", content: `q${at}` }] }) }, env);
        void Promise.resolve(asked).then(async (res) => refused.push({ status: res.status, text: await res.text(), retry: res.headers.get("Retry-After") }));
      }
      for (let turn = 0; turn < 400 && refused.length < 10; turn += 1) await new Promise((resolve) => setTimeout(resolve, 5));
      const asking = await store.countPoolInFlightByAsker("pool");
      const inFlight = [...asking.values()].reduce((sum, count) => sum + count, 0);
      const story = JSON.stringify({ seed, slots, askers, inFlight, refused });
      expect(inFlight, story).toBeGreaterThanOrEqual(room);
      expect(inFlight, story).toBeLessThanOrEqual(askers.length === 1 ? room : room + Math.ceil(room / 2));
      for (const answer of refused) {
        expect([answer.status, answer.text.includes("pool_busy") || answer.text.includes("overloaded")], story).toEqual([429, true]);
        expect(Number(answer.retry), story).toBeGreaterThan(0);
      }
      const day = await store.getPoolDailyTokens("pool", Date.UTC(2026, 11, 21));
      const each = Math.ceil(JSON.stringify([{ role: "user", content: "q1" }]).length / 4);
      expect(day, story).toBeLessThanOrEqual(inFlight * (each + 1));
      leaving.abort();
      await new Promise((resolve) => setTimeout(resolve, 100));
    } finally {
      close();
    }
  }, 20_000);

  it.each([9_951, 9_952, 9_953])("are let in by the same rule everywhere (seed %i)", async (seed) => {
    const random = seeded(seed);
    const { store, close } = await open(kind);
    try {
      const env = testEnv();
      const app = createApp({ store, jobs: new MemoryJobHub(), now: () => NOW });
      const ids: string[] = [];
      for (let at = 0; at < 4; at += 1) ids.push((await signup(app, env, `p${at}-${seed}@example.com`)).body.account.id);
      await store.createPool({ id: "pool", owner_account_id: ids[0]!, name: "Pool", routing_mode: "pool", allow_public_spend: 0, created_at: NOW, updated_at: NOW });
      const most = 2 + Math.floor(random() * 9);
      const held = new Map<string, number>();
      for (let at = 0; at < 60; at += 1) {
        const buyer = ids[Math.floor(random() * random() * ids.length)]!;
        const expected = poolHasRoom(held, buyer, most);
        const row = await store.createPoolJob({ id: `j${at}`, buyer_account_id: buyer, host_id: null, status: "queued", model: MODEL, stream: 0, request_json: "{}", result_json: null, error: null, prompt_tokens: null, completion_tokens: null, gross_microusd: null, lease_expires_at: null, created_at: NOW + at, updated_at: NOW, completed_at: null, pool_id: "pool", billable: 0 }, most);
        expect(row !== null, JSON.stringify({ seed, at, most, held: [...held] })).toBe(expected);
        if (row) held.set(buyer, (held.get(buyer) ?? 0) + 1);
      }
      expect(await store.createPoolJob({ id: "free", buyer_account_id: ids[0]!, host_id: null, status: "queued", model: MODEL, stream: 0, request_json: "{}", result_json: null, error: null, prompt_tokens: null, completion_tokens: null, gross_microusd: null, lease_expires_at: null, created_at: NOW, updated_at: NOW, completed_at: null, pool_id: "pool", billable: 0 }, Number.POSITIVE_INFINITY)).not.toBeNull();
    } finally {
      close();
    }
  });
});
