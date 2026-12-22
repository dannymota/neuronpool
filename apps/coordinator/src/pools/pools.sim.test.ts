import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { creditAccount } from "../billing/metering";
import { prepareChatJob } from "../http";
import { publicMinTrustFilter } from "../jobs/routing";
import { loadNetworkStats } from "../network/public-stats";
import { sha256Hex } from "../crypto";
import { coordinatorPubkeyB64 } from "../hosts/coordinator-key";
import { type PoolExportBundle, type PoolExportHost, signPoolExport } from "../integrations/federation/portability";
import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { NeuronpoolStore } from "../storage/store";
import { startSqlite } from "../test-d1";
import { seeded } from "../test-helpers";
import { MODEL, PoolWorld, type Person } from "./pool-world";

async function run(store: NeuronpoolStore, seed: number, name: string, steps: number) {
  const random = seeded(seed);
  const world = new PoolWorld(store, name);
  await world.start(4);
  for (let step = 0; step < steps; step += 1) {
    world.now += 1_000;
    await world.act(world.people[Math.floor(random() * world.people.length)]!, Math.floor(random() * 7));
    await world.check();
    if (step % 4 === 0) await world.ask(`job_${name}_${step}`);
  }
}

describe("who a pool's questions reach", () => {
  let d1: D1Database;
  let close: () => void;
  beforeAll(async () => {
    ({ d1, close } = await startSqlite());
  });
  afterAll(() => close());

  it("tells a computer to stop once nobody is reading an answer, free or paid", async () => {
    const world = new PoolWorld(new MemoryNeuronpoolStore(), "leaver");
    await world.start(1);
    const owner = world.people[0]!;
    await world.act(owner, 3);
    const auth = { Authorization: `Bearer ${owner.token}` };
    for (const [jobId, billable, stop] of [["job_free", 0, true], ["job_paid", 1, true]] as const) {
      await world.queue(jobId, billable);
      expect((await world.call("POST", "/v1/host/lease", auth, { host_id: owner.computer })).body.job?.id).toBe(jobId);
      const reader = new AbortController();
      await world.hub.wait(jobId, true, 60_000, { reader: reader.signal });
      const push = () => world.call("POST", `/v1/host/jobs/${jobId}/push`, auth, { content: "word " });
      expect((await push()).body.stop).toBeUndefined();
      reader.abort();
      expect((await push()).body.stop).toBe(stop);
      await world.hub.complete(jobId, {});
      await world.store.updateJob(jobId, { status: "completed" }, world.now);
    }
  });

  it.each([["in memory", () => new MemoryNeuronpoolStore()], ["in D1", () => new D1Store(d1)]] as const)("never hands one person's computer to another, however its id is sent, %s", async (name, store) => {
    const world = new PoolWorld(store(), `taker-${name.replace(" ", "")}`);
    await world.start(3);
    const [owner, taker, victim] = world.people as [Person, Person, Person];
    await world.act(taker, 0);
    const before = await world.store.getHost(victim.computer);
    const shapes: unknown[] = [[victim.computer], [[victim.computer]], { toString: victim.computer }, [victim.computer, victim.computer], victim.computer, ` ${victim.computer}`, `${victim.computer}\n`, 7, true, "x".repeat(81), "a b", "../x"];
    for (const hostId of shapes) {
      const made = await world.call("POST", "/v1/host/register", { Authorization: `Bearer ${taker.token}` }, { host_id: hostId, os: "linux", hostname: "taken", runner: "llamacpp", pool_id: world.poolId, library: false, models: [MODEL] });
      expect([400, 403], JSON.stringify(hostId)).toContain(made.status);
      expect(await world.store.getHost(victim.computer), JSON.stringify(hostId)).toEqual(before);
      expect(await world.store.listPoolHosts(world.poolId), JSON.stringify(hostId)).not.toContain(victim.computer);
      for (const path of [`/v1/pools/${world.poolId}/hosts`]) expect((await world.call("POST", path, world.as(taker), { host_id: hostId })).status, JSON.stringify(hostId)).toBe(404);
    }
    const long = await world.call("POST", "/v1/host/register", { Authorization: `Bearer ${taker.token}` }, { os: "linux", hostname: ["a", "b"], runner: "llamacpp", models: [MODEL] });
    expect([long.status, long.body.host?.hostname]).toEqual([200, "host"]);
    const named = await world.call("POST", "/v1/host/register", { Authorization: `Bearer ${taker.token}` }, { os: "linux", hostname: `  ${"n".repeat(500)}  `, runner: "llamacpp", models: [MODEL] });
    expect(named.body.host?.hostname).toBe(`${"n".repeat(79)}…`);
    expect((await world.call("POST", `/v1/hosts/${taker.computer}/revoke`, world.as(taker))).status).toBe(200);
    expect((await world.call("POST", `/v1/hosts/${taker.computer}/sell-idle`, world.as(taker), { sell_idle: true })).status).toBe(404);
    expect((await world.call("POST", `/v1/pools/${world.poolId}/hosts`, world.as(taker), { host_id: taker.computer })).status).toBe(404);
    expect(owner.id).not.toBe(taker.id);
  });

  it.each([["in memory", () => new MemoryNeuronpoolStore()], ["in D1", () => new D1Store(d1)]] as const)("brings a pool in only from a site it knows, without another person's computer or say, %s", async (name, store) => {
    const world = new PoolWorld(store(), `mover-${name.replace(" ", "")}`);
    await world.start(3);
    const [owner, taker, victim] = world.people as [Person, Person, Person];
    for (const person of [taker, victim]) await world.act(person, 0);
    for (const person of [owner, taker, victim]) await world.act(person, 3);
    const exported = await world.call("GET", `/v1/pools/${world.poolId}/export`, world.as(owner));
    expect(exported.status).toBe(200);
    const { signature: _signature, ...real } = exported.body as PoolExportBundle;
    const random = seeded(7_704);
    const site = () => ({ COORDINATOR_SIGNING_KEY: btoa(String.fromCharCode(...Array.from({ length: 32 }, () => Math.floor(random() * 256)))) });
    const fresh: PoolExportHost = { id: `host_new_${name.replace(" ", "")}`, sign_pubkey: "sign", seal_pubkey: "seal", os: "linux", hostname: "new", runner: "llamacpp", models: [MODEL], trust_level: "edr", sell_idle: 0 };
    const signedBy = (env: { COORDINATOR_SIGNING_KEY: string }) => signPoolExport({ ...real, hosts: [...real.hosts, fresh], pubkey: coordinatorPubkeyB64(env) }, env);
    const before = await Promise.all([owner, victim].map((person) => world.store.getHost(person.computer)));
    const mine = async () => (await world.store.listPoolsForAccount(taker.id)).map((pool) => pool.id).sort();
    const had = await mine();

    const stranger = await world.call("POST", "/v1/pools/import", world.as(taker), signedBy(site()));
    expect([stranger.status, stranger.body.error]).toEqual([400, "unknown_signer"]);
    const changed = await world.call("POST", "/v1/pools/import", world.as(taker), { ...exported.body, hosts: [...real.hosts, fresh] });
    expect([changed.status, changed.body.error]).toEqual([400, "bad_signature"]);
    expect(await mine()).toEqual(had);
    expect(await world.store.getHost(fresh.id)).toBeNull();

    const partner = site();
    await world.store.upsertFederationPeer({ id: `peer_${name.replace(" ", "")}`, url: "https://partner.example.test", name: "Partner", coordinator_id: "partner", pubkey: coordinatorPubkeyB64(partner), federation_key: null, share_bps: 8_000, last_fetched_at: null, last_error: null, created_at: world.now, updated_at: world.now });
    for (const bundle of [exported.body, signedBy(partner)]) {
      const made = await world.call("POST", "/v1/pools/import", world.as(taker), bundle);
      expect(made.status).toBe(201);
      const poolId = made.body.pool.id as string;
      const listed = (bundle as PoolExportBundle).hosts.map((host) => host.id);
      const kept = listed.filter((id) => id === taker.computer || id === fresh.id);
      expect((await world.store.listPoolHosts(poolId)).sort()).toEqual([...kept].sort());
      expect([...made.body.skipped_hosts].sort()).toEqual([owner.computer, victim.computer].sort());
      expect((await world.store.listPoolMembers(poolId)).map((member) => [member.account_id, member.role])).toEqual([[taker.id, "owner"]]);
      expect(made.body.invites.map((invite: { role: string; max_uses: number }) => [invite.role, invite.max_uses])).toEqual([["admin", 1], ["member", 1]]);
      expect((await world.store.listPoolInvites(poolId)).every((invite) => invite.expires_at != null && invite.expires_at > world.now)).toBe(true);
    }
    expect(await Promise.all([owner, victim].map((person) => world.store.getHost(person.computer)))).toEqual(before);
    const added = await world.store.getHost(fresh.id);
    expect([added?.account_id, added?.trust_level ?? "none"]).toEqual([taker.id, "none"]);
    await world.check();
  });

  it.each([["in memory", () => new MemoryNeuronpoolStore()], ["in D1", () => new D1Store(d1)]] as const)("sends a stranger's paid question only to a computer whose owner said yes, %s", async (name, store) => {
    const world = new PoolWorld(store(), `yes-${name.replace(" ", "")}`);
    await world.start(3);
    const [owner, friend, stranger] = world.people as [Person, Person, Person];
    await world.act(owner, 3);
    const buyer = (await world.store.getAccountById(stranger.id))!;
    await creditAccount(world.store, buyer.id, 10_000_000, "credit_pack", `seed-${world.name}`, world.now);
    await world.store.revokeHost(stranger.computer, stranger.id, world.now);
    const reach = async () => {
      const hosts = (await publicMinTrustFilter(world.store, buyer, MODEL, world.now, "software")).meeting.map((host) => host.id).sort();
      const listed = ((await world.call("GET", "/v1/models", {})).body.data as { id: string }[]).some((model) => model.id === MODEL);
      const counted = (await loadNetworkStats(world.store, world.now)).online_hosts;
      expect([listed, counted], "what the public lists say").toEqual([hosts.length > 0, hosts.length]);
      return hosts;
    };
    const ask = async () => {
      const made = await prepareChatJob(world.store, buyer, { model: MODEL, messages: [{ role: "user", content: "count 5" }] }, world.now);
      return made.ok ? made.jobId : made.error;
    };
    const beat = (person: Person, paused = false) => world.call("POST", "/v1/host/heartbeat", { Authorization: `Bearer ${person.token}` }, { host_id: person.computer, ...(paused ? { paused_reason: "user" } : {}) });
    const takes = async (person: Person) => (await world.call("POST", "/v1/host/lease", { Authorization: `Bearer ${person.token}` }, { host_id: person.computer })).body.job?.id ?? null;
    const done = (jobId: string) => world.store.updateJob(jobId, { status: "completed" }, world.now);
    const share = (person: Person, on: boolean) => world.call("POST", `/v1/hosts/${person.computer}/sell-idle`, world.as(person), { sell_idle: on });

    expect(await reach()).toEqual([]);
    expect(await ask()).toBe("no_hosts");
    await world.store.createJob({ id: `loose-${world.name}`, buyer_account_id: buyer.id, host_id: null, model: MODEL, status: "queued", stream: 0, request_json: "{}", result_json: null, prompt_tokens: null, completion_tokens: null, gross_microusd: null, lease_expires_at: null, error: null, created_at: world.now, updated_at: world.now, completed_at: null, pool_id: null, billable: 1 });
    for (const person of [owner, friend]) expect(await takes(person)).toBeNull();

    expect((await share(owner, true)).status).toBe(200);
    expect(await reach()).toEqual([owner.computer]);
    expect(await takes(friend)).toBeNull();
    expect(await takes(owner)).toBe(`loose-${world.name}`);
    await done(`loose-${world.name}`);
    const asked = await ask();
    expect(await takes(friend)).toBeNull();
    expect(await takes(owner)).toBe(asked);
    await done(asked);

    await world.register(owner);
    expect((await world.store.getHost(owner.computer))?.sell_idle).toBe(1);
    expect(await reach()).toEqual([owner.computer]);

    await beat(owner, true);
    expect(await reach()).toEqual([]);
    expect(await ask()).toBe("no_hosts");
    await beat(owner);
    expect(await reach()).toEqual([owner.computer]);

    expect((await share(friend, true)).status).toBe(200);
    expect(await reach()).toEqual([friend.computer, owner.computer].sort());
    expect((await share(owner, false)).status).toBe(200);
    expect(await reach()).toEqual([friend.computer]);
    expect((await world.call("POST", `/v1/hosts/${friend.computer}/revoke`, world.as(friend))).status).toBe(200);
    expect(await reach()).toEqual([]);
    expect(await ask()).toBe("no_hosts");
  });

  it.each([["in memory", () => new MemoryNeuronpoolStore()], ["in D1", () => new D1Store(d1)]] as const)("signs a person in with their own token only, never the stored copy of it, %s", async (name, store) => {
    const world = new PoolWorld(store(), `copy-${name.replace(" ", "")}`);
    await world.start(1);
    const owner = world.people[0]!;
    const pool = `/v1/pools/${world.poolId}`;
    const stored = { Cookie: `neuronpool_session=${await sha256Hex(owner.cookie)}` };
    expect((await world.call("GET", pool, world.as(owner))).status).toBe(200);
    expect((await world.call("GET", pool, stored)).status).toBe(401);
    await world.call("POST", "/v1/auth/logout", stored);
    expect((await world.call("GET", pool, world.as(owner))).status).toBe(200);
    await world.call("POST", "/v1/auth/logout", world.as(owner));
    expect((await world.call("GET", pool, world.as(owner))).status).toBe(401);
  });

  it.each([["in memory", () => new MemoryNeuronpoolStore()], ["in D1", () => new D1Store(d1)]] as const)("keeps a computer's token to the computer it signed in, and money to the person, %s", async (name, store) => {
    const world = new PoolWorld(store(), `own-${name.replace(" ", "")}`);
    await world.start(2);
    const [owner, friend] = world.people as [Person, Person];
    const second: Person = { ...owner, computer: "", token: (await world.call("POST", "/v1/host-tokens", world.as(owner), {})).body.token };
    await world.register(second);
    const [first, other] = [{ Authorization: `Bearer ${owner.token}` }, { Authorization: `Bearer ${second.token}` }];
    const pool = `/v1/pools/${world.poolId}`;
    const before = await world.store.getHost(second.computer);
    const refused: [string, string, unknown, number][] = [
      ["POST", `/v1/hosts/${second.computer}/sell-idle`, { sell_idle: 0 }, 401],
      ["POST", `/v1/hosts/${second.computer}/revoke`, {}, 401],
      ["POST", `/v1/hosts/${second.computer}/models`, { repo: "a/b" }, 404],
      ["POST", `/v1/hosts/${second.computer}/models/remove`, { model: "a/b" }, 404],
      ["POST", `/v1/hosts/${second.computer}/models/retry`, { model: "a/b" }, 404],
      ["POST", `${pool}/hosts`, { host_id: second.computer }, 404],
      ["POST", "/v1/trainings", { name: "t" }, 401],
      ["GET", `${pool}/export`, undefined, 401],
      ["POST", "/v1/pools/import", {}, 401],
    ];
    for (const [method, path, body, status] of refused) expect((await world.call(method, path, first, body)).status, `${method} ${path}`).toBe(status);
    expect({ ...(await world.store.getHost(second.computer)), token_id: null }).toEqual({ ...before, token_id: null });
    expect((await world.call("POST", `/v1/hosts/${owner.computer}/models`, first, { repo: "a/b" })).body.error).toBe("host_needs_update");
    expect((await world.call("POST", `${pool}/hosts`, other, { host_id: second.computer })).status).toBe(200);
    expect((await world.call("DELETE", `${pool}/hosts/${second.computer}`, first)).status).toBe(404);
    expect(await world.store.listPoolHosts(world.poolId)).toContain(second.computer);
    expect((await world.call("DELETE", `${pool}/hosts/${second.computer}`, other)).status).toBe(200);

    const moved = (await world.call("POST", "/v1/host-tokens", world.as(owner), {})).body.token as string;
    expect((await world.call("POST", "/v1/host/register", { Authorization: `Bearer ${moved}` }, { host_id: second.computer, os: "linux", hostname: "again", runner: "llamacpp", models: [MODEL] })).status).toBe(200);
    expect((await world.call("POST", `${pool}/hosts`, other, { host_id: second.computer })).status).toBe(404);
    expect((await world.call("POST", `${pool}/hosts`, { Authorization: `Bearer ${moved}` }, { host_id: second.computer })).status).toBe(200);
    expect((await world.call("DELETE", `${pool}/hosts/${second.computer}`, world.as(owner))).status).toBe(200);

    const key = async (person: Person, manage: boolean) => ({ Authorization: `Bearer ${(await world.call("POST", "/v1/api-keys", world.as(person), { name: "k", manage })).body.key}` });
    const code = (await world.call("POST", "/v1/referral/register", world.as(friend))).body.code as string;
    for (const auth of [await key(owner, false), first]) {
      expect((await world.call("POST", "/v1/billing/invoice", auth, { amount_usd: 9_999 })).status).toBe(401);
      expect((await world.call("GET", "/v1/billing/invoices", auth)).status).toBe(401);
      expect((await world.call("POST", "/v1/referral/apply", auth, { code })).status).toBe(401);
    }
    expect((await world.call("GET", "/v1/billing/invoices", await key(owner, true))).status).toBe(200);
    expect((await world.call("POST", "/v1/referral/apply", await key(owner, true), { code })).body.applied).toBe(true);

    const who = async (auth: Record<string, string>) => {
      const seen = await world.call("GET", "/v1/auth/me", auth);
      return [seen.status, seen.body.account?.id ?? null, seen.body.signed_in_with ?? seen.body.error ?? null];
    };
    expect(await who({})).toEqual([200, null, null]);
    expect(await who(world.as(owner))).toEqual([200, owner.id, "browser"]);
    expect(await who(await key(owner, false))).toEqual([200, owner.id, "key"]);
    expect(await who(first)).toEqual([200, owner.id, "computer"]);
    expect(await who({ Authorization: "Bearer sk-neuronpool-made-up-key-that-nobody-has" })).toEqual([401, null, "invalid_key"]);
  });

  it("lets an ordinary key and a computer's token do only what they are for", async () => {
    const world = new PoolWorld(new MemoryNeuronpoolStore(), "rights");
    await world.start(3);
    const [owner, admin, friend] = world.people as [Person, Person, Person];
    for (const person of [admin, friend]) await world.act(person, 0);
    for (const person of [owner, admin, friend]) await world.act(person, 3);
    expect((await world.call("PATCH", `/v1/pools/${world.poolId}/members/${admin.id}`, world.as(owner), { role: "admin" })).status).toBe(200);
    const key = async (person: Person, manage: boolean) => ({ Authorization: `Bearer ${(await world.call("POST", "/v1/api-keys", world.as(person), { name: "k", manage })).body.key}` });
    const pool = `/v1/pools/${world.poolId}`;
    const org = (await world.call("POST", "/v1/orgs", world.as(owner), { name: "Rights Co" })).body.org.id as string;
    const managing: [string, string, unknown?][] = [
      ["PATCH", pool, { name: "Renamed" }],
      ["POST", `${pool}/invites`, { role: "member" }],
      ["POST", `${pool}/split-mode`, { mode: "by_work" }],
      ["PATCH", `${pool}/members/${friend.id}`, { role: "admin" }],
      ["DELETE", `${pool}/members/${friend.id}`],
      ["DELETE", `${pool}/hosts/${friend.computer}`],
      ["POST", "/v1/pools", { name: "Another" }],
      ["POST", "/v1/orgs", { name: "Another Co" }],
      ["PATCH", `/v1/orgs/${org}`, { name: "Changed" }],
      ["GET", `/v1/orgs/${org}/audit`],
      ["POST", `/v1/orgs/${org}/scim/token`, {}],
      ["DELETE", pool],
    ];
    for (const who of [owner, admin]) {
      for (const auth of [await key(who, false), { Authorization: `Bearer ${who.token}` }]) {
        for (const [method, path, body] of managing) expect([401, 403, 404], `${method} ${path}`).toContain((await world.call(method, path, auth, body)).status);
      }
    }
    await world.check();
    expect((await world.call("GET", pool, world.as(owner))).body.pool.name).toBe("Simulated");
    const token = { Authorization: `Bearer ${friend.token}` };
    expect((await world.call("GET", pool, token)).status).toBe(200);
    expect((await world.call("DELETE", `${pool}/hosts/${friend.computer}`, token)).status).toBe(200);
    expect((await world.call("POST", `${pool}/hosts`, token, { host_id: friend.computer })).status).toBe(200);
    expect((await world.call("DELETE", `${pool}/members/${friend.id}`, token)).status).toBe(200);
    world.members.delete(friend.id);
    world.sharing.delete(friend.computer);
    await world.check();
    const manager = await key(owner, true);
    expect((await world.call("PATCH", pool, manager, { name: "By Key" })).status).toBe(200);
    expect((await world.call("GET", "/v1/trainings", manager)).status).toBe(200);
    expect((await world.call("GET", "/v1/library", manager)).status).toBe(200);
    expect((await world.call("GET", "/v1/trainings", await key(owner, false))).status).toBe(401);
    expect((await world.call("POST", "/v1/api-keys", manager, { name: "more", manage: true })).status).toBe(403);
  });

  it("opens the pool page and pool details with the same number of lookups for a small pool and a large one", async () => {
    const lookups = async (people: number, seed: number) => {
      const random = seeded(seed);
      const store = new MemoryNeuronpoolStore();
      let calls = 0;
      const counted = new Proxy(store, {
        get(target, name, receiver) {
          const value = Reflect.get(target, name, receiver);
          if (typeof value !== "function") return value;
          return (...given: unknown[]) => {
            calls += 1;
            return value.apply(target, given);
          };
        },
      });
      const world = new PoolWorld(counted, `size-${people}-${seed}`);
      await world.start(people);
      for (const person of world.people.slice(1)) await world.act(person, 0);
      for (const person of world.people) await world.act(person, 3);
      for (const person of world.people) {
        for (let asked = 0; asked < 1 + Math.floor(random() * 4); asked += 1) {
          await store.insertPoolUsage({ id: `use-${world.name}-${person.id}-${asked}`, pool_id: world.poolId, account_id: person.id, host_id: person.computer, model: MODEL, prompt_tokens: 3, completion_tokens: 5, created_at: world.now - asked });
        }
      }
      const owner = world.people[0]!;
      calls = 0;
      const page = await world.app.request(`/pools/${world.poolId}`, { headers: { ...world.as(owner), Accept: "text/html" } }, world.env);
      expect(page.status).toBe(200);
      const html = await page.text();
      for (const person of world.people) expect(html).toContain(`${world.name}-${world.people.indexOf(person)}@example.com`);
      const forPage = calls;
      calls = 0;
      const detail = await world.call("GET", `/v1/pools/${world.poolId}`, world.as(owner));
      expect(detail.body.hosts.length).toBe(people);
      expect(detail.body.usage.members.length).toBe(people);
      return { forPage, forDetail: calls };
    };
    const small = await lookups(3, 21);
    const large = await lookups(40, 22);
    expect(large).toEqual(small);
    expect(small.forPage).toBeLessThan(40);
  }, 60_000);

  it.each([1, 2, 3, 4, 5, 6, 7, 8])("seed %i, in memory", (seed) => run(new MemoryNeuronpoolStore(), seed, `m${seed}`, 60), 30_000);
  it.each([1])("seed %i, in D1", (seed) => run(new D1Store(d1), seed, `d${seed}`, 24), 60_000);
});
