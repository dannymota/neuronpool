import { describe, expect, it } from "vitest";

import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { NeuronpoolStore } from "../storage/store";
import { startSqlite } from "../test-d1";
import { seeded } from "../test-helpers";
import { MODEL, PoolWorld, type Person } from "../pools/pool-world";

const SEEDS = Array.from({ length: Number(process.env.KEY_SEEDS ?? 8) }, (_, at) => 16_101 + at);
const STEPS = 28;
const GRANT = "urn:ietf:params:oauth:grant-type:device_code";

type Machine = { name: string; secret: string | null; host: string | null; usedBy: string | null };
type Key = { secret: string; live: boolean; named: boolean };

async function open(kind: string, name: string, people: number): Promise<{ world: PoolWorld; close: () => void }> {
  const database = kind === "D1" ? await startSqlite() : null;
  const store: NeuronpoolStore = database ? new D1Store(database.d1) : new MemoryNeuronpoolStore();
  const world = new PoolWorld(store, `${name}-${kind.toLowerCase()}`);
  await world.start(people);
  return { world, close: () => database?.close() };
}

const form = (world: PoolWorld, path: string, person: Person, fields: Record<string, string>) =>
  world.app.request(path, { method: "POST", headers: { ...world.as(person), "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() }, world.env);

const page = async (world: PoolWorld, path: string, person: Person) => (await world.app.request(path, { headers: { ...world.as(person), Accept: "text/html" } }, world.env)).text();

async function signIn(world: PoolWorld, person: Person, hostname: string, old: string | null) {
  const asked = (await world.call("POST", "/v1/device/code", old ? { Authorization: `Bearer ${old}` } : {}, { hostname })).body;
  const shown = await page(world, `/device?user_code=${asked.user_code}`, person);
  expect((await form(world, "/device/approve", person, { user_code: asked.user_code })).status).toBeLessThan(400);
  world.now += 60_000;
  const poll = () => world.call("POST", "/v1/device/token", {}, { grant_type: GRANT, device_code: asked.device_code });
  return { shown, first: await poll(), poll };
}

describe.each(["memory", "D1"])("the keys computers sign in with, in %s", (kind) => {
  it.each(SEEDS)("signing in again ends the old key once no computer uses it, and never anyone else's (seed %i)", async (seed) => {
    const random = seeded(seed);
    const { world, close } = await open(kind, `keys-${seed}`, 2);
    try {
      const [owner, stranger] = world.people as [Person, Person];
      const email = (await world.store.getAccountById(owner.id))!.email;
      const machines: Machine[] = ["Studio", "Laptop", "Rack"].map((name) => ({ name, secret: null, host: null, usedBy: null }));
      const keys: Key[] = [
        { secret: owner.token, live: true, named: false },
        { secret: stranger.token, live: true, named: false },
      ];
      const keyOf = (secret: string | null) => keys.find((key) => key.secret === secret);
      const retire = (secret: string | null) => {
        const key = keyOf(secret);
        if (key?.named && !machines.some((machine) => machine.host && machine.usedBy === secret)) key.live = false;
      };
      for (let step = 0; step < STEPS; step += 1) {
        const machine = machines[Math.floor(random() * machines.length)]!;
        const choice = random();
        const where = `seed ${seed}, step ${step}, ${machine.name}`;
        world.now += 5 * 60_000;
        if (choice < 0.35 || !machine.secret) {
          const old = machine.secret;
          const { shown, first } = await signIn(world, owner, machine.name, old);
          expect(shown, where).toContain(machine.name);
          expect(shown, where).toContain(email);
          expect(first.body.account, where).toBe(email);
          machine.secret = first.body.access_token;
          keys.push({ secret: machine.secret!, live: true, named: true });
          retire(old);
        } else if (choice < 0.75) {
          const live = keyOf(machine.secret)!.live;
          const made = await world.call("POST", "/v1/host/register", { Authorization: `Bearer ${machine.secret}` }, { host_id: machine.host ?? undefined, os: "linux", hostname: machine.name, runner: "llamacpp", models: [MODEL] });
          expect(made.status, where).toBe(live ? 200 : 401);
          if (live) {
            const before = machine.usedBy;
            machine.host = made.body.host.id;
            machine.usedBy = machine.secret;
            if (before !== machine.secret) retire(before);
            expect((await world.call("POST", `/v1/pools/${world.poolId}/hosts`, world.as(owner), { host_id: machine.host })).status, where).toBe(200);
          }
        } else if (machine.host) {
          expect((await world.call("POST", `/v1/hosts/${machine.host}/revoke`, world.as(owner), {})).status, where).toBe(200);
          expect(await world.store.listPoolHosts(world.poolId), where).not.toContain(machine.host);
          const used = machine.usedBy;
          machine.host = null;
          machine.usedBy = null;
          const key = keyOf(used)!;
          if (!machines.some((other) => other.host && other.usedBy === used)) key.live = false;
        }
        for (const key of keys) {
          const seen = await world.call("GET", "/v1/hosts", { Authorization: `bearer ${key.secret}` });
          expect(seen.status, `${where}, key ${keys.indexOf(key)}`).toBe(key.live ? 200 : 401);
        }
      }
      const listed = (await world.call("GET", "/v1/host-tokens", world.as(owner))).body.tokens as Array<{ name: string | null; ending: string | null; revoked_at: number | null }>;
      const mine = keys.filter((key) => key.secret !== stranger.token);
      expect(listed.filter((row) => row.revoked_at === null).map((row) => row.ending).sort()).toEqual(mine.filter((key) => key.live).map((key) => key.secret.slice(-4)).sort());
      expect(JSON.stringify(listed)).not.toContain(owner.token);
    } finally {
      close();
    }
  });

  it("someone else's approval never ends the key a computer showed while asking, unless that computer is gone from it", async () => {
    const { world, close } = await open(kind, "keys-other", 2);
    try {
      const [owner, other] = world.people as [Person, Person];
      const first = await signIn(world, owner, "Studio", null);
      const secret = first.first.body.access_token as string;
      expect((await world.call("POST", "/v1/host/register", { Authorization: `Bearer ${secret}` }, { os: "linux", hostname: "Studio", runner: "llamacpp", models: [MODEL] })).status).toBe(200);
      const moved = await signIn(world, other, "Studio", secret);
      expect(moved.first.body.account).toBe((await world.store.getAccountById(other.id))!.email);
      expect((await world.call("GET", "/v1/hosts", { Authorization: `Bearer ${secret}` })).status).toBe(200);
      const again = await moved.poll();
      if (again.status === 200) expect(again.body.access_token).toBe(moved.first.body.access_token);
    } finally {
      close();
    }
  });

  it("switching accounts on the approval page comes back to the same page, and only ever to this site", async () => {
    const { world, close } = await open(kind, "keys-switch", 1);
    try {
      const person = world.people[0]!;
      const away = await form(world, "/logout", person, { next: "/device?user_code=ABCD-EFGH" });
      expect(away.status).toBe(302);
      expect(away.headers.get("Location")).toBe(`/login?next=${encodeURIComponent("/device?user_code=ABCD-EFGH")}`);
      for (const next of ["https://other.test/", "//other.test", "/\\other.test", "javascript:alert(1)", ""]) {
        const { cookie } = person;
        const res = await world.app.request("/logout", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ next }).toString() }, world.env);
        expect(res.headers.get("Location") ?? "", next).not.toContain("other.test");
        expect(res.headers.get("Location") ?? "", next).not.toContain("javascript");
      }
    } finally {
      close();
    }
  });
});
