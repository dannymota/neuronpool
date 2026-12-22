import { describe, expect, it } from "vitest";
import { createApp } from "../app";
import { MemoryJobHub } from "../jobs/job-hub";
import { fakeRateLimit } from "../rate-limit";
import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import { startSqlite } from "../test-d1";
import { seeded, signup, testEnv } from "../test-helpers";
import { runRetentionPurge } from "./retention";

const START = Date.UTC(2026, 11, 21, 9, 7);
const DAY = 24 * 60 * 60 * 1000;

describe.each(["memory", "D1"])("what people leave behind, in %s", (kind) => {
  const open = async () => {
    const database = kind === "D1" ? await startSqlite() : null;
    const store = database ? new D1Store(database.d1) : new MemoryNeuronpoolStore();
    return { store, close: () => database?.close() };
  };

  it.each([9_801, 9_802, 9_803])("removes ended sign-ins and keeps the rest (seed %i)", async (seed) => {
    const random = seeded(seed);
    const { store, close } = await open();
    try {
      const env = testEnv();
      const { body } = await signup(createApp({ store, jobs: new MemoryJobHub(), now: () => START }), env, `s${seed}@example.com`);
      const org = await store.createOrg({ id: `org${seed}`, slug: `org${seed}`, name: "Org", plan: "community", region: null, created_at: START });
      const now = START + 60 * DAY;
      const kept: string[] = [];
      const ended: string[] = [];
      const count = 700 + Math.floor(random() * 600);
      for (let at = 0; at < count; at += 1) {
        const lives = random() < 0.1;
        const endsAt = lives ? now + 1 + Math.floor(random() * 30 * DAY) : now - DAY - 1 - Math.floor(random() * 20 * DAY);
        const { id } = await store.createSession(body.account.id, START, endsAt - START);
        (lives ? kept : ended).push(id);
      }
      await store.rememberSamlAssertion("old", org.id, now - 9 * DAY);
      await store.rememberSamlAssertion("recent", org.id, now - 6 * DAY);
      await runRetentionPurge({ store, now, hourly: true });
      for (const id of kept) expect(await store.getSession(id), id).not.toBeNull();
      const left = (await Promise.all(ended.map((id) => store.getSession(id)))).filter(Boolean);
      expect(left).toEqual([]);
      expect(await store.rememberSamlAssertion("recent", org.id, now)).toBe(false);
      expect(await store.rememberSamlAssertion("old", org.id, now)).toBe(true);
    } finally {
      close();
    }
  });

  it("keeps names short and invite links within dates a page can show", async () => {
    const { store, close } = await open();
    try {
      const env = testEnv();
      const app = createApp({ store, jobs: new MemoryJobHub(), now: () => START });
      const { cookie } = await signup(app, env, "names@example.com");
      const call = async (method: string, path: string, body?: unknown) => {
        const res = await app.request(path, { method, headers: { "Content-Type": "application/json", Cookie: `neuronpool_session=${cookie}` }, body: body === undefined ? undefined : JSON.stringify(body) }, env);
        const text = await res.text();
        return { status: res.status, body: (text.startsWith("{") ? JSON.parse(text) : {}) as Record<string, any> };
      };
      const long = `  ${"👩‍🔬 lab ".repeat(20_000)}`;
      const pool = (await call("POST", "/v1/pools", { name: long })).body.pool;
      const org = (await call("POST", "/v1/orgs", { name: long })).body.org;
      expect((await call("PATCH", `/v1/pools/${pool.id}`, { name: long })).status).toBe(200);
      expect((await call("PATCH", `/v1/orgs/${org.id}`, { name: long })).status).toBe(200);
      for (const name of [(await store.getPool(pool.id))!.name, (await store.getOrg(org.id))!.name]) {
        expect([...name].length).toBeLessThanOrEqual(80);
        expect(() => encodeURIComponent(name)).not.toThrow();
      }
      for (const name of ["", "   ", 7, null, {}]) expect((await call("POST", "/v1/pools", { name })).status, String(name)).toBe(400);
      for (const hours of [1e12, 87_601, 0, -1, "soon"]) expect((await call("POST", `/v1/pools/${pool.id}/invites`, { role: "member", expires_in_hours: hours })).status, String(hours)).toBe(400);
      expect((await call("POST", `/v1/pools/${pool.id}/invites`, { role: "member", expires_in_hours: 87_600 })).status).toBeLessThan(300);
      expect((await call("GET", `/pools/${pool.id}`)).status).toBe(200);
    } finally {
      close();
    }
  });

  it("does not let one address start company sign-ins without end", async () => {
    const { store, close } = await open();
    try {
      const app = createApp({ store, jobs: new MemoryJobHub(), now: () => START, rateLimits: { RL_API: fakeRateLimit(5) } });
      const start = async (address: string) => (await app.request("/sso/nobody/start", { headers: { "CF-Connecting-IP": address } }, testEnv())).status;
      const statuses = [];
      for (let at = 0; at < 8; at += 1) statuses.push(await start("203.0.113.9"));
      expect(statuses.map((status) => status === 429)).toEqual([false, false, false, false, false, true, true, true]);
      expect(await start("203.0.113.10")).not.toBe(429);
    } finally {
      close();
    }
  });
});
