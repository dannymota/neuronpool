import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import { startSqlite } from "../test-d1";
import { seeded } from "../test-helpers";
import { PoolWorld, type Person } from "./pool-world";

describe("a company and its people", () => {
  let d1: D1Database;
  let close: () => void;
  beforeAll(async () => {
    ({ d1, close } = await startSqlite());
  });
  afterAll(() => close());

  it.each([["in memory", () => new MemoryNeuronpoolStore()], ["in D1", () => new D1Store(d1)]] as const)("always leaves a company with an owner when two owners act at the same moment, %s", async (kind, make) => {
    for (const seed of [61, 62, 63, 64, 65, 66, 67, 68]) {
      const random = seeded(seed);
      const world = new PoolWorld(make(), `owners-${kind.replace(/\W/g, "")}-${seed}`);
      await world.start(2);
      const [a, b] = world.people as [Person, Person];
      const orgId = `org-${world.name}`;
      await world.store.createOrg({ id: orgId, slug: orgId, name: "Corp", plan: "team", region: null, created_at: world.now });
      for (const owner of [a, b]) await world.store.addOrgMember({ org_id: orgId, account_id: owner.id, role: "owner", created_at: world.now });
      const moves = (actor: Person, other: Person) => [
        () => world.call("DELETE", `/v1/orgs/${orgId}/members/${other.id}`, world.as(actor)),
        () => world.call("DELETE", `/v1/orgs/${orgId}/members/${actor.id}`, world.as(actor)),
        () => world.call("PATCH", `/v1/orgs/${orgId}/members/${other.id}`, world.as(actor), { role: random() < 0.5 ? "admin" : "member" }),
        () => world.call("PATCH", `/v1/orgs/${orgId}/members/${actor.id}`, world.as(actor), { role: "member" }),
      ];
      const first = moves(a, b)[Math.floor(random() * 4)]!;
      const second = moves(b, a)[Math.floor(random() * 4)]!;
      const answers = await Promise.all([first(), second()]);
      expect(await world.store.countOrgOwners(orgId), `seed ${seed}: ${answers.map((answer) => answer.status).join(", ")}`).toBeGreaterThanOrEqual(1);
      expect(answers.filter((answer) => answer.status === 200).length).toBeLessThanOrEqual(1);
    }
  }, 60_000);

  it.each([["in memory", () => new MemoryNeuronpoolStore()], ["in D1", () => new D1Store(d1)]] as const)("says who is already in and who is already gone, and changes nobody's role by adding them, %s", async (kind, make) => {
    for (const seed of [81, 82, 83, 84]) {
      const random = seeded(seed);
      const world = new PoolWorld(make(), `twice-${kind.replace(/\W/g, "")}-${seed}`);
      await world.start(3);
      const [owner, ...others] = world.people as [Person, ...Person[]];
      const orgId = `org-${world.name}`;
      await world.store.createOrg({ id: orgId, slug: orgId, name: "Corp", plan: "team", region: null, created_at: world.now });
      await world.store.addOrgMember({ org_id: orgId, account_id: owner.id, role: "owner", created_at: world.now });
      const members = `/v1/orgs/${orgId}/members`;
      const roles = new Map<string, string>([[owner.id, "owner"]]);
      for (let step = 0; step < 14; step += 1) {
        const person = others[Math.floor(random() * others.length)]!;
        const held = roles.get(person.id);
        if (random() < 0.6) {
          const role = random() < 0.5 ? "admin" : "member";
          const added = await world.call("POST", members, world.as(owner), { account_id: person.id, role });
          expect([added.status, added.body.error ?? null], `seed ${seed}`).toEqual(held ? [409, "already_member"] : [201, null]);
          if (held) expect(added.body.role).toBe(held);
          else roles.set(person.id, role);
        } else {
          const gone = await world.call("DELETE", `${members}/${person.id}`, world.as(owner));
          expect([gone.status, gone.body.error ?? null], `seed ${seed}`).toEqual(held ? [200, null] : [404, "member_not_found"]);
          roles.delete(person.id);
        }
        for (const { id } of world.people) expect((await world.store.getOrgMembership(orgId, id))?.role, `seed ${seed}`).toBe(roles.get(id));
      }
    }
  }, 60_000);

  it.each([["in memory", () => new MemoryNeuronpoolStore()], ["in D1", () => new D1Store(d1)]] as const)("keeps company computers with the company when the person who added them leaves, %s", async (kind, make) => {
    for (const seed of [71, 72, 73, 74, 75, 76]) {
      const random = seeded(seed);
      const world = new PoolWorld(make(), `racks-${kind.replace(/\W/g, "")}-${seed}`);
      await world.start(2);
      const [owner, it] = world.people as [Person, Person];
      const orgId = `org-${world.name}`;
      await world.store.createOrg({ id: orgId, slug: orgId, name: "Corp", plan: "team", region: null, created_at: world.now });
      await world.store.addOrgMember({ org_id: orgId, account_id: owner.id, role: "owner", created_at: world.now });
      await world.store.addOrgMember({ org_id: orgId, account_id: it.id, role: "admin", created_at: world.now });
      const token = (await world.call("POST", "/v1/host-tokens", world.as(it), { org_id: orgId })).body.token as string;
      const company = { Authorization: `Bearer ${token}` };
      const add = (auth: Record<string, string>, name: string) => world.call("POST", "/v1/host/register", auth, { os: "linux", hostname: name, runner: "llamacpp", models: [] });
      const racks: string[] = [];
      for (let made = 0; made < 1 + Math.floor(random() * 3); made += 1) racks.push((await add(company, `rack-${made}`)).body.host.id);
      const own = (await add({ Authorization: `Bearer ${it.token}` }, "laptop")).body.host.id as string;

      const leaving = [
        () => world.call("DELETE", `/v1/orgs/${orgId}/members/${it.id}`, world.as(owner)),
        () => world.call("DELETE", `/v1/orgs/${orgId}/members/${it.id}`, world.as(it)),
        () => world.call("PATCH", `/v1/orgs/${orgId}/members/${it.id}`, world.as(owner), { role: "auditor" }),
      ][Math.floor(random() * 3)]!;
      expect((await leaving()).status, `seed ${seed}`).toBe(200);

      for (const id of racks) {
        expect(await world.store.getHost(id), `seed ${seed}`).toMatchObject({ org_id: orgId, account_id: owner.id });
        expect((await world.call("POST", "/v1/host/heartbeat", company, { host_id: id })).status).toBe(200);
        expect((await world.call("POST", "/v1/host/register", company, { host_id: id, os: "linux", hostname: "rack-again", runner: "llamacpp", models: [] })).status).toBe(200);
      }
      expect((await add(company, "rack-late")).body).toMatchObject({ error: "token_frozen" });
      expect(await world.store.getHost(own)).toMatchObject({ account_id: it.id });
      expect((await world.store.getHost(own))?.org_id ?? null).toBeNull();
      expect((await world.call("POST", "/v1/host/heartbeat", { Authorization: `Bearer ${it.token}` }, { host_id: own })).status).toBe(200);
    }
  }, 60_000);
});
