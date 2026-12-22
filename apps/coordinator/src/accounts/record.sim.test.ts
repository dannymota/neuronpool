import { PHASE0_MODEL_ID } from "@neuronpool/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../app";
import { MemoryJobHub } from "../jobs/job-hub";
import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { NeuronpoolStore } from "../storage/store";
import { startSqlite } from "../test-d1";
import { json, seeded, signup, testEnv } from "../test-helpers";
import type { AuditEvent } from "../types";
import { pushSiemBatch, recordAudit, SIEM_SETTLE_MS, verifyAuditChain } from "./audit";

const START = 1_800_000_000_000;
const SEEDS = Array.from({ length: Number(process.env.SIM_SEEDS ?? 6) }, (_, at) => 9_101 + at);
const STEPS = 45;

type Expected = Partial<AuditEvent> & { via?: string };
type Move = { name: string; run: () => Promise<Expected | null> };

async function everyRow(store: NeuronpoolStore): Promise<AuditEvent[]> {
  const all: AuditEvent[] = [];
  for (;;) {
    const last = all.at(-1);
    const page = await store.listAuditLog({ limit: 500, ...(last ? { afterTs: last.ts, afterId: last.id } : {}) });
    all.push(...page);
    if (page.length < 500) return all;
  }
}

async function eachStore(run: (store: NeuronpoolStore) => Promise<void>): Promise<void> {
  const { d1, close } = await startSqlite();
  try {
    await run(new D1Store(d1));
    await run(new MemoryNeuronpoolStore());
  } finally {
    close();
  }
}

async function walk(store: NeuronpoolStore, seed: number): Promise<void> {
  const random = seeded(seed);
  let now = START;
  const app = createApp({ store, jobs: new MemoryJobHub(), now: () => now });
  const env = testEnv();
  const send = (path: string, method: string, headers: Record<string, string>, body?: unknown) => app.request(path, { method, redirect: "manual", headers: { "Content-Type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, env);
  const made = async <T>(res: Response): Promise<T> => {
    expect(res.status, `${seed} ${res.url}`).toBeLessThan(300);
    return json<T>(res);
  };
  const alice = await signup(app, env, `alice${seed}@example.com`);
  const bob = await signup(app, env, `bob${seed}@example.com`);
  const cookie = (id: string) => ({ Cookie: `neuronpool_session=${id}` });
  const owner = cookie(alice.cookie);
  const friend = cookie(bob.cookie);
  const [aliceId, bobId] = [alice.body.account.id, bob.body.account.id];
  const org = (await made<{ org: { id: string } }>(await send("/v1/orgs", "POST", owner, { name: "Acme" }))).org.id;
  await store.addOrgMember({ org_id: org, account_id: bobId, role: "member", created_at: now });
  const manager = await made<{ id: string; key: string }>(await send("/v1/api-keys", "POST", owner, { manage: true }));
  const byKey = { Authorization: `Bearer ${manager.key}` };
  const token = await made<{ id: string; token: string }>(await send("/v1/host-tokens", "POST", friend, {}));
  const byComputer = { Authorization: `Bearer ${token.token}` };
  const registered = await send("/v1/host/register", "POST", byComputer, { os: "linux", hostname: "box", runner: "llamacpp", models: [PHASE0_MODEL_ID] });
  const host = (await made<{ host: { id: string } }>(registered)).host.id;
  expect((await everyRow(store)).filter((row) => row.action === "host.add"), `seed ${seed}`).toMatchObject([{ actor_id: bobId, target_id: host }]);

  const makePool = async (company: boolean) => {
    const pool = (await made<{ pool: { id: string } }>(await send("/v1/pools", "POST", owner, { name: "Pool", ...(company ? { org_id: org } : {}) }))).pool.id;
    await store.addPoolMember({ pool_id: pool, account_id: bobId, role: "member", created_at: now });
    return pool;
  };

  const moves: Move[] = [
    { name: "company key made and removed", run: async () => {
      const key = await made<{ id: string }>(await send("/v1/api-keys", "POST", owner, { org_id: org }));
      const before = (await everyRow(store)).filter((row) => row.target_id === key.id);
      expect(before, "made").toMatchObject([{ action: "key.create", org_id: org }]);
      await made(await send(`/v1/api-keys/${key.id}`, "DELETE", owner));
      return { action: "key.revoke", org_id: org, target_id: key.id, actor_id: aliceId };
    } },
    { name: "company computer token made and removed", run: async () => {
      const one = await made<{ id: string }>(await send("/v1/host-tokens", "POST", owner, { org_id: org }));
      expect((await everyRow(store)).filter((row) => row.target_id === one.id), "made").toMatchObject([{ action: "host_token.create", org_id: org }]);
      await made(await send(`/v1/host-tokens/${one.id}`, "DELETE", owner));
      return { action: "host_token.revoke", org_id: org, target_id: one.id, actor_id: aliceId };
    } },
    ...[true, false].flatMap((company): Move[] => [
      { name: `pool renamed (${company})`, run: async () => {
        const pool = await makePool(company);
        expect((await everyRow(store)).filter((row) => row.target_id === pool), "made").toMatchObject([{ action: "pool.create", org_id: company ? org : null }]);
        await made(await send(`/v1/pools/${pool}`, "PATCH", owner, { name: "New" }));
        return { action: "pool.update", org_id: company ? org : null, target_id: pool, actor_id: aliceId };
      } },
      { name: `pool deleted by key (${company})`, run: async () => {
        const pool = await makePool(company);
        expect((await send(`/v1/pools/${pool}`, "DELETE", company ? owner : byKey)).status).toBeLessThan(300);
        return { action: "pool.delete", org_id: company ? org : null, target_id: pool, actor_id: aliceId, ...(company ? {} : { via: "api_key", via_id: manager.id }) };
      } },
      { name: `computer added by itself (${company})`, run: async () => {
        const pool = await makePool(company);
        await made(await send(`/v1/pools/${pool}/hosts`, "POST", byComputer, { host_id: host }));
        return { action: "pool.host.add", org_id: company ? org : null, target_id: pool, actor_id: bobId, via: "computer" };
      } },
      { name: `computer taken out (${company})`, run: async () => {
        const pool = await makePool(company);
        await store.addPoolHost(pool, host, now);
        await made(await send(`/v1/pools/${pool}/hosts/${host}`, "DELETE", owner));
        return { action: "pool.host.remove", org_id: company ? org : null, target_id: host, actor_id: aliceId };
      } },
    ]),
    { name: "company pool joined by link", run: async () => {
      const pool = await makePool(true);
      await store.removePoolMember(pool, bobId, now);
      now += 1_000;
      const { invite } = await made<{ invite: { code: string } }>(await send(`/v1/pools/${pool}/invites`, "POST", owner, {}));
      const res = random() < 0.5 ? await send(`/join/${invite.code}`, "POST", friend, {}) : await send("/v1/pools/join", "POST", friend, { code: invite.code });
      expect(res.status).toBeLessThan(400);
      return { action: "pool.join", org_id: org, target_id: pool, actor_id: bobId };
    } },
    { name: "refused cash out", run: async () => (await send("/cashout", "POST", owner, {}), null) },
    { name: "refused weekly payouts", run: async () => (await send("/auto-payout", "POST", owner, { enabled: 1 }), null) },
    { name: "refused wallet", run: async () => (await send("/usdc-payout", "POST", owner, { wallet: "not-a-wallet" }), null) },
    { name: "refused payment", run: async () => (await send("/checkout", "POST", owner, { pack: "starter" }), null) },
    { name: "refused device security", run: async () => (await send("/org/edr", "POST", friend, { org, provider: "crowdstrike", client_id: "x", client_secret: "y" }), null) },
    { name: "email notices", run: async () => {
      await send("/v1/account/notify-email", "POST", friend, { enabled: random() < 0.5 });
      return { action: "account.notify_email", actor_id: bobId, target_id: bobId };
    } },
    { name: "signed out", run: async () => {
      const session = await store.createSession(bobId, now, 60_000);
      await send(random() < 0.5 ? "/logout" : "/v1/auth/logout", "POST", cookie(session.id), {});
      return { action: "auth.logout", actor_type: "account", actor_id: bobId };
    } },
    { name: "signed in over another account", run: async () => {
      await made(await send("/v1/auth/login", "POST", owner, { email: `bob${seed}@example.com`, password: "password1234" }));
      return { action: "auth.login", actor_type: "account", actor_id: bobId };
    } },
    { name: "account deleted", run: async () => {
      const leaver = await signup(app, env, `leaver${now}@example.com`);
      await made(await send("/v1/account/delete", "POST", cookie(leaver.cookie), {}));
      return { action: "account.delete", actor_type: "account", actor_id: leaver.body.account.id, target_id: leaver.body.account.id };
    } },
  ];

  const order = Array.from({ length: Math.max(STEPS, moves.length) }, (_, at) => (at < moves.length ? moves[at]! : moves[Math.floor(random() * moves.length)]!));
  for (const move of order) {
    now += 1_000 + Math.floor(random() * 60_000);
    const known = new Set((await everyRow(store)).map((row) => row.id));
    const expected = await move.run();
    const fresh = (await everyRow(store)).filter((row) => !known.has(row.id));
    const where = `seed ${seed}: ${move.name}`;
    if (!expected) {
      expect(fresh.map((row) => row.action), where).toEqual([]);
      continue;
    }
    const matching = fresh.filter((row) => row.action === expected.action);
    expect(matching.length, where).toBe(1);
    const { via, via_id: _credential, ...fields } = expected as Expected & { via_id?: string };
    expect(matching[0], where).toMatchObject(fields);
    expect((JSON.parse(matching[0]!.meta_json) as { via?: string }).via, where).toBe(via);
    expect(fresh.every((row) => row.actor_type !== "anonymous"), where).toBe(true);
  }
  const rows = await everyRow(store);
  for (const chain of [null, org]) expect(await verifyAuditChain(rows.filter((row) => row.org_id === chain)), `seed ${seed}`).toEqual({ ok: true });
  for (const secret of [manager.key, token.token]) expect(JSON.stringify(rows)).not.toContain(secret);
}

describe("the record of who did what", () => {
  it.each(SEEDS)("names the person, the company and the key or computer, and leaves out what was refused (seed %i)", async (seed) => {
    await eachStore((store) => walk(store, seed));
  });

  it.each(SEEDS)("reaches the company's log service whole, however late a row is written (seed %i)", async (seed) => {
    await eachStore(async (store) => {
      const random = seeded(seed);
      await store.createOrg({ id: "org-a", slug: "org-a", name: "Acme", plan: "community", region: null, created_at: START });
      const got = new Map<string, number>();
      const wrote: string[] = [];
      let now = START;
      const push = async () => {
        await pushSiemBatch({ store, env: { SIEM_WEBHOOK_URL: "https://siem.example.test/in" }, now, fetch: (async (_url: unknown, init: { body: string }) => {
          for (const event of (JSON.parse(init.body) as { events: Array<{ id: string }> }).events) got.set(event.id, (got.get(event.id) ?? 0) + 1);
          return new Response("ok");
        }) as unknown as typeof fetch });
      };
      for (let step = 0; step < 120; step += 1) {
        now += Math.floor(random() * 30_000);
        const burst = 1 + Math.floor(random() * 4);
        for (let one = 0; one < burst; one += 1) {
          const late = Math.floor(random() * (SIEM_SETTLE_MS - 1_000));
          const row = await recordAudit(store, { org_id: random() < 0.5 ? "org-a" : null, actor_id: "someone", action: "org.update", target_type: "org", ts: now - late });
          wrote.push(row.id);
        }
        if (random() < 0.5) await push();
      }
      now += SIEM_SETTLE_MS * 2;
      await push();
      await push();
      expect([...got.keys()].sort(), `seed ${seed}`).toEqual([...wrote].sort());
      expect([...got.values()].every((times) => times === 1), `seed ${seed}`).toBe(true);
    });
  });

  it("gives a closing account no working sign-in", async () => {
    await eachStore(async (store) => {
      const app = createApp({ store, jobs: new MemoryJobHub(), now: () => START });
      const env = testEnv();
      const { cookie, body } = await signup(app, env, "closing@example.com");
      await app.request("/v1/account/delete", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: "{}" }, env);
      const late = await store.createSession(body.account.id, START, 60_000);
      const made = await app.request("/v1/api-keys", { method: "POST", headers: { Cookie: `neuronpool_session=${late.id}`, "Content-Type": "application/json" }, body: "{}" }, env);
      expect(made.status).toBe(401);
    });
  });

  it("signs a computer in when the reply to its last check was lost, for a minute", async () => {
    await eachStore(async (store) => {
      let now = START;
      const app = createApp({ store, jobs: new MemoryJobHub(), now: () => now });
      const env = testEnv();
      const { cookie, body } = await signup(app, env, "lost@example.com");
      const issued = await json<{ device_code: string; user_code: string }>(await app.request("/v1/device/code", { method: "POST" }, env));
      await store.approveDeviceCode(issued.user_code, body.account.id, now);
      const check = () => app.request("/v1/device/token", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ device_code: issued.device_code }) }, env);
      const first = await json<{ access_token: string }>(await check());
      now += 6_000;
      expect((await json<{ access_token: string }>(await check())).access_token).toBe(first.access_token);
      expect((await store.listHostTokens(body.account.id)).length).toBe(1);
      const works = await app.request("/v1/host/register", { method: "POST", headers: { Authorization: `Bearer ${first.access_token}`, "Content-Type": "application/json" }, body: JSON.stringify({ os: "linux", hostname: "box", runner: "llamacpp", models: [] }) }, env);
      expect(works.status).toBe(200);
      now += 6_000;
      await store.revokeHostToken((await store.listHostTokens(body.account.id))[0]!.id, body.account.id, now);
      expect((await check()).status).toBe(400);
      now += 61_000;
      expect((await check()).status).toBe(400);
      expect(cookie).not.toBe("");
    });
  });
});
