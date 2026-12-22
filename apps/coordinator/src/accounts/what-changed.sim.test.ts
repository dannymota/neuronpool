import { beforeEach, describe, expect, it, vi } from "vitest";
import { PoolWorld } from "../pools/pool-world";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import { seeded } from "../test-helpers";

const SEEDS = Array.from({ length: Number(process.env.SIM_SEEDS ?? 10) }, (_, at) => 9601 + at);
const ROLE = { owner: "Owner", admin: "Admin", member: "Member", auditor: "Auditor" } as const;

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("an organization's activity", () => {
  it.each(SEEDS)("says what each change was, and never repeats a secret (seed %i)", async (seed) => {
    const random = seeded(seed);
    const world = new PoolWorld(new MemoryNeuronpoolStore(), `changed-${seed}`);
    await world.start(3);
    const [owner, second, third] = world.people as [(typeof world.people)[0], (typeof world.people)[0], (typeof world.people)[0]];
    const { org } = (await world.call("POST", "/v1/orgs", world.as(owner), { name: "Acme" })).body as { org: { id: string } };
    const company = `/v1/orgs/${org.id}`;
    const pool = (await world.call("POST", "/v1/pools", world.as(owner), { name: "Work", org_id: org.id })).body.pool.id as string;
    const code = (await world.call("POST", `/v1/pools/${pool}/invites`, world.as(owner), { role: "member" })).body.invite.code as string;
    const roles = new Map<string, keyof typeof ROLE>();
    for (const person of [second, third]) {
      await world.call("POST", `${company}/members`, world.as(owner), { account_id: person.id, role: "member" });
      await world.call("POST", "/v1/pools/join", world.as(person), { code });
      roles.set(`org ${person.id}`, "member").set(`pool ${person.id}`, "member");
    }
    const latest = async (action: string) => (await world.store.listAuditLog({ orgId: org.id, action, limit: 500 })).at(-1)!;
    const page = async () => (await (await world.app.request(`/org/audit?org=${org.id}`, { headers: world.as(owner) }, world.env)).text()).replaceAll("<!-- -->", "");
    let version = 0;
    let poolName = "Work";
    let spending = false;
    const total = async () => (await world.store.listAuditLog({ limit: 500 })).length;
    const start = await total();
    for (const person of [owner, second]) {
      expect((await world.call("POST", "/v1/pools/join", world.as(person), { code })).body.joined).toBe(false);
      expect((await world.app.request(`/join/${code}`, { method: "POST", headers: { ...world.as(person), Origin: world.env.APP_URL! } }, world.env)).status).toBe(302);
    }
    expect(await total()).toBe(start);
    expect((await world.call("POST", `/v1/pools/${pool}/hosts`, world.as(second), { host_id: second.computer })).body.attached).toBe(true);
    expect(await total()).toBe(start + 1);
    expect((await world.call("POST", `/v1/pools/${pool}/hosts`, world.as(second), { host_id: second.computer })).body.attached).toBe(false);
    expect((await world.call("POST", `/v1/hosts/${second.computer}/sell-idle`, world.as(second), { sell_idle: false })).status).toBe(200);
    expect(await total()).toBe(start + 1);
    expect((await world.call("POST", `/v1/hosts/${second.computer}/sell-idle`, world.as(second), { sell_idle: true })).status).toBe(200);
    expect((await world.call("PATCH", `/v1/hosts/${second.computer}`, world.as(second), { name: "Desk" })).status).toBe(200);
    expect((await world.call("PATCH", `/v1/hosts/${second.computer}`, world.as(second), { name: "Desk" })).status).toBe(200);
    expect(await total()).toBe(start + 3);
    for (let step = 0; step < 16; step += 1) {
      world.now += 1000;
      const said = `seed ${seed} step ${step}`;
      const person = random() < 0.5 ? second : third;
      const choice = Math.floor(random() * 4);
      if (choice < 2) {
        const place = choice === 0 ? "org" : "pool";
        const role = (["admin", "member"] as const)[Math.floor(random() * 2)]!;
        const was = roles.get(`${place} ${person.id}`)!;
        const path = place === "org" ? `${company}/members/${person.id}` : `/v1/pools/${pool}/members/${person.id}`;
        const action = place === "org" ? "org.member.update" : "pool.member.update";
        const rows = async () => (await world.store.listAuditLog({ orgId: org.id, action, limit: 500 })).length;
        const before = await rows();
        expect((await world.call("PATCH", path, world.as(owner), { role })).status, said).toBe(200);
        expect(await rows(), said).toBe(before + (was === role ? 0 : 1));
        roles.set(`${place} ${person.id}`, role);
        if (was === role) continue;
        const row = await latest(action);
        expect(row, said).toMatchObject({ target_id: person.id });
        expect(JSON.parse(row.meta_json), said).toMatchObject({ was, role });
        expect(await page(), said).toContain(`${place === "org" ? "Changed a role" : "Changed a pool role"}: ${ROLE[was]} to ${ROLE[role]}`);
      } else if (choice === 2) {
        const spends = random() < 0.5;
        const did = [...(random() < 0.7 ? ["name"] : []), ...(spends === spending ? [] : ["network use"])];
        if (did[0] === "name") poolName = `Work ${step}`;
        spending = spends;
        const rows = async () => (await world.store.listAuditLog({ orgId: org.id, action: "pool.update", limit: 500 })).length;
        const before = await rows();
        expect((await world.call("PATCH", `/v1/pools/${pool}`, world.as(owner), { name: poolName, allow_public_spend: spends })).status, said).toBe(200);
        expect(await rows(), said).toBe(before + (did.length > 0 ? 1 : 0));
        if (did.length > 0) expect(await page(), said).toMatch(new RegExp(`Changed a pool: ${did.join(", ")}`));
      } else {
        version = ((await world.call("PUT", `${company}/policy`, world.as(owner), { max_tokens: 100 + step })).body.policy as { version: number }).version;
        expect(await page(), said).toContain(`Changed the rules: version ${version}`);
      }
    }
    const made = await world.app.request("/api-keys", { method: "POST", headers: { ...world.as(owner), "Content-Type": "application/x-www-form-urlencoded", Origin: world.env.APP_URL! }, body: new URLSearchParams({ name: "Site key", org_id: org.id }) }, world.env);
    expect(made.status).toBe(302);
    const key = (await world.store.listApiKeys(owner.id)).find((row) => row.name === "Site key")!;
    expect(await latest("key.create")).toMatchObject({ target_id: key.id });
    const all = JSON.stringify(await world.store.listAuditLog({ limit: 500 }));
    expect(all).not.toMatch(/sk-neuronpool-|ht-neuronpool-/);
  });
});
