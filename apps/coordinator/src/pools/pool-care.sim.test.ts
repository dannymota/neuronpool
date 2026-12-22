import { ASK_KEY_NAME } from "@neuronpool/shared";
import { describe, expect, it } from "vitest";

import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { NeuronpoolStore } from "../storage/store";
import { startSqlite } from "../test-d1";
import { finalizeAccountDeletion } from "../accounts/account-deletion";
import { creditAccount } from "../billing/metering";
import { seeded } from "../test-helpers";
import { JSON_TYPE, MODEL, PoolWorld, type Person } from "./pool-world";

const SEEDS = Array.from({ length: Number(process.env.CARE_SEEDS ?? 6) }, (_, at) => 13_101 + at);

async function open(kind: string, seed: number, people: number): Promise<{ world: PoolWorld; close: () => void }> {
  const database = kind === "D1" ? await startSqlite() : null;
  const store: NeuronpoolStore = database ? new D1Store(database.d1) : new MemoryNeuronpoolStore();
  const world = new PoolWorld(store, `care-${kind}-${seed}`);
  await world.start(people);
  return { world, close: () => database?.close() };
}

const page = async (world: PoolWorld, path: string, person: Person) => (await world.app.request(path, { headers: { ...world.as(person), Accept: "text/html" } }, world.env)).text();

describe.each(["memory", "D1"])("looking after a pool, in %s", (kind) => {
  it.each(SEEDS)("a pool with no computer free says why, the same on every route, and never asks for money (seed %i)", async (seed) => {
    const random = seeded(seed);
    const { world, close } = await open(kind, seed, 3);
    try {
      const [owner, stranger] = world.people as [Person, Person];
      await creditAccount(world.store, owner.id, 10_000_000, "credit_pack", `seed-${seed}`, world.now);
      const pool = `/v1/pools/${world.poolId}`;
      const keepsIn = random() < 0.5;
      const spends = keepsIn && random() < 0.5;
      expect((await world.call("PATCH", pool, world.as(owner), { routing_mode: keepsIn ? "pool" : "prefer-pool" })).body.pool.routing_mode).toBe(keepsIn ? "pool" : "prefer-pool");
      await world.store.updatePool(world.poolId, { allow_public_spend: spends ? 1 : 0 }, world.now);
      await world.store.setHostFields(stranger.computer, { sell_idle: 1 }, world.now);
      const state = (["paused", "offline", "empty"] as const)[Math.floor(random() * 3)]!;
      if (state !== "empty") expect((await world.call("POST", `${pool}/hosts`, world.as(owner), { host_id: owner.computer })).status).toBeLessThan(300);
      if (state === "paused") await world.call("POST", "/v1/host/heartbeat", { Authorization: `Bearer ${owner.token}` }, { host_id: owner.computer, models: [MODEL], paused_reason: "manual" });
      if (state === "offline") await world.store.hostLeft(owner.computer, world.now);
      const hidden = (await world.call("POST", "/v1/api-keys", world.as(owner), { pool_id: world.poolId, name: ASK_KEY_NAME })).body.key as string;
      const fresh = await page(world, `/pools/${world.poolId}`, owner);
      expect(fresh).toContain("This pool only. Free.");
      expect(fresh).not.toContain(hidden.slice(0, 16));
      const key = (await world.call("POST", "/v1/api-keys", world.as(owner), { pool_id: world.poolId })).body.key as string;
      expect(await page(world, `/pools/${world.poolId}`, owner)).toContain("Current key: ");
      const asking = await page(world, `/playground?pool=${world.poolId}`, owner);
      const resting = state === "paused" && !(await world.store.getHost(owner.computer))!.revoked_at;
      expect(asking.includes("Computers in Simulated paused. Resume one."), state).toBe(resting);
      expect(asking.includes("No computers online in Simulated."), state).toBe(!resting);
      const listed = (await world.call("GET", "/v1/hosts", world.as(owner))).body.hosts as { id: string; paused: boolean }[];
      expect(listed.find((host) => host.id === owner.computer)!.paused, state).toBe(state === "paused");
      const messages = [{ role: "user", content: "hello" }];
      const asks: [string, Record<string, unknown>][] = [
        ["/v1/chat/completions", { model: MODEL, messages }],
        ["/v1/messages", { model: MODEL, max_tokens: 20, messages }],
        ["/v1/responses", { model: MODEL, input: "hello" }],
        ["/v1/completions", { model: MODEL, prompt: "hello" }],
      ];
      for (const [path, body] of asks) {
        const said = await world.call("POST", path, { Authorization: `Bearer ${key}` }, body);
        const story = JSON.stringify({ seed, state, spends, keepsIn, path, said });
        expect(said.status, story).toBe(503);
        expect(said.body.error.code, story).toBe(state === "paused" ? "pool_paused" : "no_pool_hosts");
        expect(JSON.stringify(said.body), story).not.toContain("checkout");
      }
      expect((await world.call("PATCH", pool, world.as(owner), { allow_public_spend: true })).body.pool.routing_mode).toBe("prefer-pool");
    } finally {
      close();
    }
  });

  it.each(SEEDS)("Invite People only ever shows a link that works and makes a member (seed %i)", async (seed) => {
    const random = seeded(seed);
    const { world, close } = await open(kind, seed, 7);
    try {
      const [owner, ...joiners] = world.people as [Person, ...Person[]];
      const pool = `/v1/pools/${world.poolId}`;
      for (const link of await world.store.listPoolInvites(world.poolId)) await world.store.revokePoolInvite(link.id, world.poolId, world.now);
      const good: string[] = [];
      const bad: string[] = [];
      for (let at = 0; at < 6; at += 1) {
        world.now += 1;
        const role = random() < 0.5 ? "admin" : "member";
        const fate = (["works", "ended", "expired", "used"] as const)[Math.floor(random() * 4)]!;
        const made = (await world.call("POST", `${pool}/invites`, world.as(owner), { role, ...(fate === "used" ? { max_uses: 1 } : {}), ...(fate === "expired" ? { expires_in_hours: 1 } : {}) })).body.invite;
        if (fate === "ended") await world.call("DELETE", `${pool}/invites/${made.id}`, world.as(owner));
        if (fate === "used") expect((await world.call("POST", "/v1/pools/join", world.as(joiners.pop()!), { code: made.code })).status).toBe(200);
        (role === "member" && fate === "works" ? good : bad).push(made.code);
      }
      world.now += 2 * 3_600_000;
      const html = await page(world, `/pools/${world.poolId}`, owner);
      const banner = html.slice(html.indexOf("Invite People"), html.indexOf("Invite People") + 1_500);
      const shown = /\/join\/([A-Za-z0-9_-]+)/.exec(banner)?.[1] ?? null;
      const story = JSON.stringify({ seed, good, bad, shown });
      if (good.length === 0) expect(shown, story).toBeNull();
      else expect(good, story).toContain(shown);
    } finally {
      close();
    }
  });

  it.each(SEEDS)("someone who is no longer in the pool is out of its training too (seed %i)", async (seed) => {
    const random = seeded(seed);
    const { world, close } = await open(kind, seed, 3);
    try {
      const [owner, friend, other] = world.people as [Person, Person, Person];
      for (const person of [friend, other]) expect((await world.call("POST", "/v1/pools/join", world.as(person), { code: world.invite })).status).toBe(200);
      const starter = random() < 0.5 ? owner : friend;
      const training = { id: `training-${seed}`, account_id: starter.id, pool_id: world.poolId, name: "Ours", method: "sft", base_name: "base", plan_json: "{}", goal_json: "{}", status: "running", progress: 0, error: null, result_json: null, model_id: null, created_at: world.now, updated_at: world.now, finished_at: null };
      await world.store.createTraining(training as never);
      for (const person of world.people) await world.store.addTrainingComputer({ training_id: training.id, host_id: person.computer, account_id: person.id, added_at: world.now });
      const leaves = random() < 0.5;
      const gone = await world.call("DELETE", `/v1/pools/${world.poolId}/members/${friend.id}`, world.as(leaves ? friend : owner));
      expect(gone.status).toBe(200);
      const left = (await world.store.listTrainingComputers(training.id)).map((row) => row.account_id).sort();
      const story = JSON.stringify({ seed, leaves, starter: starter === owner ? "owner" : "friend", left });
      expect(left, story).toEqual((starter === friend ? [friend.id] : [owner.id, other.id]).sort());
      const files = await world.call("GET", `/v1/trainings/${training.id}/files/examples.jsonl`, world.as(friend));
      expect(files.body.error, story).toBe(starter === friend ? "file_not_found" : "unknown_training");
      await world.store.addTrainingComputer({ training_id: training.id, host_id: friend.computer, account_id: friend.id, added_at: world.now });
      expect((await world.call("POST", `/v1/trainings/${training.id}/computers/remove`, world.as(friend), { computer: friend.computer })).status, story).toBe(200);
    } finally {
      close();
    }
  });

  it.each(SEEDS)("Computer Added shows only once that computer is signed in (seed %i)", async (seed) => {
    const random = seeded(seed);
    const { world, close } = await open(kind, seed, 1);
    try {
      const [person] = world.people as [Person];
      const asked = (await world.call("POST", "/v1/device/code", {}, {})).body;
      const code = (asked.user_code as string).replace("-", "");
      const look = async () => {
        const res = await world.app.request(`/device?user_code=${code}`, { headers: world.as(person) }, world.env);
        return { title: /<h1[^>]*>([^<]*)</.exec(await res.text())?.[1], again: res.headers.get("Refresh") };
      };
      const poll = () => world.call("POST", "/v1/device/token", {}, { grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: asked.device_code });
      const polls = Math.floor(random() * 4);
      for (let at = 0; at < polls; at += 1) {
        world.now += 5_000;
        expect((await poll()).body.error).toBe("authorization_pending");
      }
      const stops = random() < 0.5;
      expect((await look()).title).toBe("Confirm Computer");
      world.now += 1_000 + Math.floor(random() * 3_000);
      await world.app.request("/device/approve", { method: "POST", headers: { ...world.as(person), "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ user_code: code }).toString() }, world.env);
      expect(await look()).toEqual({ title: "Finishing Sign-In", again: "3" });
      if (stops) {
        world.now += 20_000;
        expect(await look()).toEqual({ title: "Sign-In Stopped", again: null });
        world.now += 900_000;
        expect(await look()).toEqual({ title: "Invalid Code", again: null });
      } else {
        world.now += 5_000;
        expect((await poll()).body.access_token).toBeTruthy();
        expect(await look()).toEqual({ title: "Computer Added", again: null });
        world.now += 900_000;
        expect((await look()).title).toBe("Computer Added");
      }
    } finally {
      close();
    }
  });

  it.each(SEEDS)("a sign-in someone turned down ends at once and can never be approved (seed %i)", async (seed) => {
    const random = seeded(seed);
    const { world, close } = await open(kind, seed, 2);
    try {
      const [person, other] = world.people as [Person, Person];
      const asked = (await world.call("POST", "/v1/device/code", {}, {})).body;
      const code = (asked.user_code as string).replace("-", "");
      const poll = () => world.call("POST", "/v1/device/token", {}, { grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: asked.device_code });
      const send = (path: string, who: Person) => world.app.request(path, { method: "POST", headers: { ...world.as(who), "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ user_code: code }).toString() }, world.env);
      let state: "pending" | "denied" | "approved" = "pending";
      for (let turn = 0; turn < 8; turn += 1) {
        world.now += 6_000;
        const who = random() < 0.5 ? person : other;
        const does = random();
        if (does < 0.3) {
          await send("/device/deny", who);
          if (state === "pending") state = "denied";
        } else if (does < 0.5) {
          await send("/device/approve", who);
          if (state === "pending") state = "approved";
          if (state === "approved") await send("/device/deny", other);
        } else {
          const { body } = await poll();
          expect(body.access_token ? "approved" : body.error, `seed ${seed}`).toBe({ pending: "authorization_pending", denied: "access_denied", approved: "approved" }[state]);
          if (state === "approved") return;
        }
        if (state === "denied") expect(await page(world, `/device?user_code=${code}`, who)).toContain("Computer Refused");
      }
    } finally {
      close();
    }
  });

  it.each(SEEDS)("a computer added on the site joins the pools picked there, once, and no others (seed %i)", async (seed) => {
    const random = seeded(seed);
    const { world, close } = await open(kind, seed, 2);
    try {
      const [person, stranger] = world.people as [Person, Person];
      const pools = [world.poolId];
      for (let at = 0; at < Math.floor(random() * 3); at += 1) pools.push((await world.call("POST", "/v1/pools", world.as(person), { name: `Pool ${at}` })).body.pool.id);
      const foreign = (await world.call("POST", "/v1/pools", world.as(stranger), { name: "Not theirs" })).body.pool.id as string;
      const asked = await world.call("POST", "/v1/device/code", {}, {});
      const code = (asked.body.user_code as string).replace("-", "");
      const html = await page(world, `/device?user_code=${code}`, person);
      for (const id of pools) expect(html).toContain(`pool:${id}`);
      expect(html).not.toContain(foreign);
      const picked = pools.filter(() => random() < 0.6);
      const form = new URLSearchParams({ user_code: code, [`pool:${foreign}`]: "on", ...Object.fromEntries(picked.map((id) => [`pool:${id}`, "on"])) });
      const approved = await world.app.request("/device/approve", { method: "POST", headers: { ...world.as(person), "Content-Type": "application/x-www-form-urlencoded" }, body: form.toString() }, world.env);
      expect(approved.status).toBe(302);
      world.now += 6_000;
      const token = (await world.call("POST", "/v1/device/token", {}, { grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: asked.body.device_code })).body.access_token as string;
      const register = (id?: string) => world.app.request("/v1/host/register", { method: "POST", headers: { ...JSON_TYPE, Authorization: `Bearer ${token}` }, body: JSON.stringify({ host_id: id, os: "linux", hostname: "new", runner: "llamacpp", models: [MODEL] }) }, world.env);
      const dropped = picked.length > 0 && random() < 0.3 ? picked[0]! : null;
      if (dropped) await world.store.removePoolMember(dropped, person.id, world.now);
      const id = ((await (await register()).json()) as { host: { id: string } }).host.id;
      const inside = async () => (await Promise.all([...pools, foreign].map(async (pool) => ((await world.store.listPoolHosts(pool)).includes(id) ? pool : null)))).filter(Boolean);
      const story = JSON.stringify({ seed, pools, picked, dropped });
      expect(await inside(), story).toEqual(picked.filter((pool) => pool !== dropped));
      for (const pool of picked) await world.store.removePoolHost(pool, id);
      expect((await register(id)).status).toBe(200);
      expect(await inside(), story).toEqual([]);
    } finally {
      close();
    }
  });

  it.each(SEEDS)("a company's pool holds only its people: strangers are turned away, and whoever leaves the company leaves the pool (seed %i)", async (seed) => {
    const random = seeded(seed);
    const { world, close } = await open(kind, seed, 6);
    try {
      const [boss, second, worker, watcher, stranger] = world.people as [Person, Person, Person, Person, Person];
      const { store } = world;
      const org = (await world.call("POST", "/v1/orgs", world.as(boss), { name: "Northwind" })).body.org.id as string;
      const roles = [[second, "owner"], [worker, "member"], [watcher, "auditor"]] as const;
      for (const [person, role] of roles) await store.addOrgMember({ org_id: org, account_id: person.id, role, created_at: world.now + 1 });
      const pool = (await world.call("POST", "/v1/pools", world.as(boss), { name: "Company", org_id: org })).body.pool.id as string;
      const code = (await world.call("POST", `/v1/pools/${pool}/invites`, world.as(boss), { role: "member" })).body.invite.code as string;
      const join = async (person: Person) => {
        const shown = await world.app.request(`/join/${code}`, { headers: { ...world.as(person), Accept: "text/html" } }, world.env);
        const joined = await world.call("POST", "/v1/pools/join", world.as(person), { code });
        expect(shown.status).toBe(joined.status);
        return joined.status;
      };
      expect(await join(stranger)).toBe(403);
      expect(await join(watcher)).toBe(403);
      expect(await join(worker)).toBe(200);
      expect((await store.listPoolInvites(pool))[0]!.uses).toBe(1);
      for (const person of [boss, worker]) expect((await world.call("POST", `/v1/pools/${pool}/hosts`, world.as(person), { host_id: person.computer })).status).toBeLessThan(300);
      const gone = random() < 0.5 ? boss : worker;
      const demoted = random() < 0.5;
      const path = `/v1/orgs/${org}/members/${gone.id}`;
      const ended = demoted ? await world.call("PATCH", path, world.as(second), { role: "auditor" }) : await world.call("DELETE", path, world.as(random() < 0.5 ? gone : second));
      const story = JSON.stringify({ seed, gone: gone === boss ? "boss" : "worker", demoted, ended });
      expect(ended.status, story).toBe(200);
      expect(await store.getPoolMembership(pool, gone.id), story).toBeNull();
      expect(await store.listPoolHosts(pool), story).toEqual([gone === boss ? worker.computer : boss.computer]);
      const keeper = gone === boss ? second : boss;
      expect((await store.getPool(pool))!.owner_account_id, story).toBe(keeper.id);
      expect((await store.listPoolMembers(pool)).filter((member) => member.role === "owner").map((member) => member.account_id), story).toEqual([keeper.id]);
      expect(await store.getPoolMembership(world.poolId, boss.id), story).not.toBeNull();
    } finally {
      close();
    }
  });

  it.each(SEEDS)("a pool always has one owner, or is gone (seed %i)", async (seed) => {
    const random = seeded(seed);
    const { world, close } = await open(kind, seed, 4);
    try {
      const { store } = world;
      const inside = [world.people[0]!];
      for (const person of world.people.slice(1)) {
        if (random() < 0.4) continue;
        world.now += 1;
        expect((await world.call("POST", "/v1/pools/join", world.as(person), { code: world.invite })).status).toBe(200);
        inside.push(person);
      }
      let owner = inside[0]!;
      if (inside.length > 1 && random() < 0.6) {
        const next = inside[1]!;
        expect((await world.call("PATCH", `/v1/pools/${world.poolId}/members/${next.id}`, world.as(owner), { role: "owner" })).status).toBe(200);
        expect((await store.getPoolMembership(world.poolId, owner.id))!.role).toBe("admin");
        owner = next;
      }
      while (inside.length > 0) {
        const owners = (await store.listPoolMembers(world.poolId)).filter((member) => member.role === "owner");
        const kept = (await store.getPool(world.poolId))!;
        expect(owners.map((member) => member.account_id), `seed ${seed}`).toEqual([kept.owner_account_id]);
        const leaving = inside.splice(inside.findIndex((person) => person.id === kept.owner_account_id), 1)[0]!;
        await store.updateAccount(leaving.id, { deletion_requested_at: world.now, deletion_finalize_at: world.now }, world.now);
        expect(await finalizeAccountDeletion(store, leaving.id, world.now)).toBe(true);
      }
      expect(await store.getPool(world.poolId)).toBeNull();
    } finally {
      close();
    }
  });
});
