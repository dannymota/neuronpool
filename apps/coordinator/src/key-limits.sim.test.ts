import { describe, expect, it } from "vitest";
import { createApp } from "./app";
import { MemoryJobHub } from "./jobs/job-hub";
import { countInWindow, memoryQuotaCounter, quotaWindowId, sharedQuotaCounter, type WindowCount } from "./rate-limit";
import { D1Store } from "./storage/d1-store";
import { MemoryNeuronpoolStore } from "./storage/memory-store";
import { startSqlite } from "./test-d1";
import { seeded, signup, testEnv } from "./test-helpers";

const START = Date.UTC(2026, 11, 21, 9);
const MINUTE = 60_000;
const MODEL = "neuronpool-tiny-chat";

function objects(broken: () => boolean = () => false) {
  const held = new Map<string, WindowCount>();
  return {
    held,
    space: {
      idFromName: (name: string) => name,
      get: (name: string) => ({
        async fetch(url: string) {
          if (broken()) throw new Error("away");
          const asked = new URL(url).searchParams;
          const next = countInWindow(held.get(name), Number(asked.get("n")), asked.get("window")!);
          held.set(name, next);
          return Response.json({ n: next.n });
        },
      }),
    } as unknown as DurableObjectNamespace,
  };
}

describe("a key's limits", () => {
  it.each(Array.from({ length: 20 }, (_, at) => 9_701 + at))("let no more through when requests arrive out of order around a minute (seed %i)", async (seed) => {
    const random = seeded(seed);
    const limit = 1 + Math.floor(random() * 8);
    for (const counter of [memoryQuotaCounter(), sharedQuotaCounter(objects().space)]) {
      let through = 0;
      for (let at = 0; at < 60; at += 1) {
        const when = START + MINUTE + Math.floor((random() - 0.5) * 4_000);
        if ((await counter.add(`late-${seed}`, 1, quotaWindowId(when))) <= limit) through += 1;
      }
      expect(through).toBeLessThanOrEqual(2 * limit);
    }
  });

  it("are still counted when the shared count cannot be reached", async () => {
    const counter = sharedQuotaCounter(objects(() => true).space);
    const counts = [];
    for (let at = 0; at < 3; at += 1) counts.push(await counter.add("alone", 1, "5"));
    expect(counts).toEqual([1, 2, 3]);
  });

  it.each(["memory", "D1"])("are set by the owner and hold across every copy of the server, in %s", async (kind) => {
    const database = kind === "D1" ? await startSqlite() : null;
    try {
      const store = database ? new D1Store(database.d1) : new MemoryNeuronpoolStore();
      const env = testEnv({ ACCOUNT_LOCK: objects().space });
      let now = START;
      const hub = new MemoryJobHub();
      const copies = [0, 1, 2].map(() => createApp({ store, jobs: hub, now: () => now }));
      const [owner, other] = [await signup(copies[0]!, env, "owner@example.com"), await signup(copies[0]!, env, "other@example.com")];
      const call = async (method: string, path: string, by: { cookie?: string; key?: string }, body?: unknown, copy = 0) => {
        const headers = { "Content-Type": "application/json", ...(by.cookie ? { Cookie: `neuronpool_session=${by.cookie}` } : { Authorization: `Bearer ${by.key}` }) };
        const res = await copies[copy]!.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }, env);
        return { status: res.status, body: (await res.json()) as Record<string, any>, headers: res.headers };
      };
      const made = (await call("POST", "/v1/api-keys", owner, { name: "app" })).body;
      expect(made).toMatchObject({ rpm: 600, tpm: 0 });
      const path = `/v1/api-keys/${made.id}`;
      expect((await call("PATCH", path, other, { rpm: 5 })).status).toBe(404);
      expect((await call("PATCH", path, { key: made.key }, { rpm: 5 })).status).toBe(401);
      for (const wrong of [{ rpm: 0 }, { rpm: 6_001 }, { rpm: 1.5 }, { rpm: "9" }, { tpm: -1 }, { tpm: 1e12 }]) expect((await call("PATCH", path, owner, wrong)).status, JSON.stringify(wrong)).toBe(400);
      expect((await call("PATCH", path, owner, { rpm: 5 })).body).toEqual({ id: made.id, rpm: 5, tpm: 0 });
      expect((await call("GET", "/v1/api-keys", owner)).body.keys[0]).toMatchObject({ rpm: 5, tpm: 0 });

      const manager = (await call("POST", "/v1/api-keys", owner, { manage: true })).body;
      expect((await call("PATCH", `/v1/api-keys/${manager.id}`, { key: manager.key }, { rpm: 6_000 })).status).toBe(403);
      expect((await call("PATCH", path, { key: manager.key }, { tpm: 50_000 })).body).toEqual({ id: made.id, rpm: 5, tpm: 50_000 });

      const ask = async (copy: number) => (await call("POST", "/v1/chat/completions", { key: made.key }, { model: MODEL, messages: [{ role: "user", content: "hi" }] }, copy)).status;
      const first = [];
      for (let at = 0; at < 9; at += 1) first.push(await ask(at % 3));
      expect(first.filter((status) => status !== 429)).toHaveLength(5);
      now += MINUTE;
      expect(await ask(1)).not.toBe(429);
      expect((await call("PATCH", path, owner, { rpm: null, tpm: null })).body).toEqual({ id: made.id, rpm: 600, tpm: 0 });
    } finally {
      database?.close();
    }
  });
});
