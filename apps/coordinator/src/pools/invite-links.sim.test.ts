import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { toHex } from "../crypto";
import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { NeuronpoolStore } from "../storage/store";
import { startSqlite } from "../test-d1";
import { seeded, signDiscordBody } from "../test-helpers";
import type { PoolRole } from "../types";
import { PoolWorld, type Person } from "./pool-world";

type Link = { code: string; id: string; role: "member" | "admin"; maker: Person; madeAt: number; ended: boolean };

class Links {
  readonly roles = new Map<Person, PoolRole>();
  readonly leftAt = new Map<Person, number>();
  readonly links: Link[] = [];

  private constructor(readonly world: PoolWorld) {}

  static async open(store: NeuronpoolStore, name: string, people: number): Promise<Links> {
    const world = new PoolWorld(store, name);
    await world.start(people);
    const links = new Links(world);
    const owner = world.people[0]!;
    links.roles.set(owner, "owner");
    const [first] = await store.listPoolInvites(world.poolId);
    links.links.push({ code: first!.code, id: first!.id, role: "member", maker: owner, madeAt: first!.created_at, ended: false });
    return links;
  }

  get pool(): string {
    return `/v1/pools/${this.world.poolId}`;
  }

  manages(person: Person): boolean {
    return this.roles.get(person) === "owner" || this.roles.get(person) === "admin";
  }

  async make(maker: Person, role: Link["role"]): Promise<Link | null> {
    const made = await this.world.call("POST", `${this.pool}/invites`, this.world.as(maker), { role });
    expect(made.status).toBe(this.manages(maker) ? 201 : this.roles.has(maker) ? 403 : 404);
    if (made.status !== 201) return null;
    const link = { code: made.body.invite.code as string, id: made.body.invite.id as string, role, maker, madeAt: this.world.now, ended: false };
    this.links.push(link);
    return link;
  }

  async join(person: Person, link: Link): Promise<number> {
    const works = !link.ended && !((this.leftAt.get(person) ?? -1) >= link.madeAt);
    const page = await this.world.app.request(`/join/${link.code}`, { headers: { ...this.world.as(person), Accept: "text/html" } }, this.world.env);
    const joined = await this.world.call("POST", "/v1/pools/join", this.world.as(person), { code: link.code });
    const expected = this.roles.has(person) || works ? 200 : 410;
    expect([page.status, joined.status], `${link.role} link`).toEqual([expected, expected]);
    if (expected === 200 && !this.roles.has(person)) this.roles.set(person, link.role);
    return joined.status;
  }

  async setRole(by: Person, person: Person, role: "member" | "admin"): Promise<number> {
    const [mine, theirs] = [this.roles.get(by), this.roles.get(person)];
    const allowed = mine && theirs && theirs !== "owner" && (mine === "owner" || (mine === "admin" && (theirs !== "admin" || by === person)));
    const { status } = await this.world.call("PATCH", `${this.pool}/members/${person.id}`, this.world.as(by), { role });
    expect(status).toBe(allowed ? 200 : mine && theirs ? 403 : 404);
    if (allowed) {
      this.roles.set(person, role);
      if (role === "member") this.end(person);
    }
    return status;
  }

  async remove(by: Person, person: Person): Promise<number> {
    const [mine, theirs] = [this.roles.get(by), this.roles.get(person)];
    const allowed = mine && theirs && theirs !== "owner" && (by === person || mine === "owner" || (mine === "admin" && theirs === "member"));
    const { status } = await this.world.call("DELETE", `${this.pool}/members/${person.id}`, this.world.as(by));
    if (allowed) {
      expect(status).toBe(200);
      this.roles.delete(person);
      this.leftAt.set(person, this.world.now);
      this.end(person);
    } else expect(status).toBeGreaterThanOrEqual(403);
    return status;
  }

  private end(maker: Person): void {
    for (const link of this.links) if (link.maker === maker) link.ended = true;
  }

  async check(): Promise<void> {
    const members = await this.world.store.listPoolMembers(this.world.poolId);
    expect(new Map(members.map((row) => [row.account_id, row.role]))).toEqual(new Map([...this.roles].map(([person, role]) => [person.id, role])));
    const live = (await this.world.store.listPoolInvites(this.world.poolId)).filter((row) => row.revoked_at === null).map((row) => row.code);
    expect(live.sort()).toEqual(this.links.filter((link) => !link.ended).map((link) => link.code).sort());
  }
}

let d1: D1Database;
let close: () => void;
beforeAll(async () => {
  ({ d1, close } = await startSqlite());
});
afterAll(() => close());

const STORES = [["memory", () => new MemoryNeuronpoolStore()], ["d1", () => new D1Store(d1)]] as const;

describe.each(STORES)("who a pool's links let in (%s)", (place, open) => {
  it.each([1, 2, 3, 4, 5, 6])("only people someone in charge still wants, seed %i", async (seed) => {
    const random = seeded(seed);
    const pick = <T,>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
    const links = await Links.open(open(), `links-${place}-${seed}`, 4);
    for (let step = 0; step < 45; step += 1) {
      links.world.now += 1_000;
      const person = pick(links.world.people);
      const roll = random();
      if (roll < 0.2) await links.make(person, pick(["member", "admin"]));
      else if (roll < 0.6) await links.join(person, pick(links.links));
      else if (roll < 0.75) await links.setRole(person, pick(links.world.people), pick(["member", "admin"]));
      else await links.remove(pick([person, links.world.people[0]!]), person);
      await links.check();
    }
  });

  it.each([1, 2, 3, 4])("counts one use a person, however often and however at once they join, in any spelling (seed %i)", async (seed) => {
    const random = seeded(seed);
    const links = await Links.open(open(), `rush-${place}-${seed}`, 5);
    const { world } = links;
    const [owner, ...others] = world.people as [Person, ...Person[]];
    const most = 1 + Math.floor(random() * 5);
    const { code } = (await world.call("POST", `${links.pool}/invites`, world.as(owner), { role: "member", max_uses: most })).body.invite;
    const rush = others.flatMap((person) => Array.from({ length: 1 + Math.floor(random() * 4) }, () => person)).sort(() => random() - 0.5);
    const replies = await Promise.all(rush.map((person) => world.call("POST", "/v1/pools/join", world.as(person), { code: random() < 0.5 ? code.toUpperCase() : ` ${code} ` })));
    const members = (await world.store.listPoolMembers(world.poolId)).filter((row) => row.account_id !== owner.id);
    expect(members.length, `seed ${seed}`).toBe(Math.min(most, others.length));
    expect((await world.store.getPoolInviteByCode(code))?.uses, `seed ${seed}`).toBe(members.length);
    const inside = new Set(members.map((row) => row.account_id));
    for (const person of others) {
      const again = await world.call("POST", "/v1/pools/join", world.as(person), { code });
      expect(again.status, `seed ${seed}`).toBe(inside.has(person.id) ? 200 : 410);
    }
    for (const reply of replies) expect([200, 410], `seed ${seed}: ${JSON.stringify(reply.body)}`).toContain(reply.status);
    expect(replies.filter((reply) => reply.status === 200).length).toBeGreaterThanOrEqual(members.length);
  });

  it("keeps a removed admin out, with their own link and with anyone's older one", async () => {
    const links = await Links.open(open(), `removed-${place}`, 3);
    const [owner, admin, friend] = links.world.people as [Person, Person, Person];
    await links.join(admin, links.links[0]!);
    await links.setRole(owner, admin, "admin");
    links.world.now += 1_000;
    const own = (await links.make(admin, "admin"))!;
    links.world.now += 1_000;
    expect(await links.remove(owner, admin)).toBe(200);
    for (const link of [own, links.links[0]!]) expect(await links.join(admin, link)).toBe(410);
    expect(await links.join(friend, own)).toBe(410);
    expect(await links.join(friend, links.links[0]!)).toBe(200);
    links.world.now += 1_000;
    expect(await links.join(admin, (await links.make(owner, "member"))!)).toBe(200);
    expect(links.roles.get(admin)).toBe("member");
  });

  it("refuses a link whose maker lost the right before links ended by themselves", async () => {
    const links = await Links.open(open(), `older-${place}`, 3);
    const [, maker, friend] = links.world.people as [Person, Person, Person];
    await links.world.store.createPoolInvite({ id: `old-${place}`, pool_id: links.world.poolId, code: `old${place}link`, role: "admin", max_uses: null, uses: 0, expires_at: null, created_by: maker.id, created_at: 1, revoked_at: null });
    expect((await links.world.call("POST", "/v1/pools/join", links.world.as(friend), { code: `old${place}link` })).status).toBe(410);
    expect((await links.world.store.getPoolInviteByCode(`old${place}link`))?.uses).toBe(0);
  });

  it("gives a member the member link from Discord, never the admin one, and logs no code", async () => {
    const links = await Links.open(open(), `discord-${place}`, 3);
    const [owner, member, friend] = links.world.people as [Person, Person, Person];
    await links.join(member, links.links[0]!);
    links.world.now += 1_000;
    const admin = (await links.make(owner, "admin"))!;
    const pair = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
    links.world.env.DISCORD_PUBLIC_KEY = toHex(new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer));
    await links.world.store.upsertDiscordLink({ discord_user_id: `d-${place}`, account_id: member.id, pool_id: links.world.poolId, created_at: links.world.now, updated_at: links.world.now });
    const invite = async () => {
      const body = JSON.stringify({ type: 2, member: { user: { id: `d-${place}` } }, data: { name: "neuronpool", options: [{ name: "invite", type: 1, options: [] }] } });
      const timestamp = String(Math.floor(links.world.now / 1000));
      const signature = await signDiscordBody(pair.privateKey, timestamp, body);
      const res = await links.world.app.request("/discord/interactions", { method: "POST", headers: { "Content-Type": "application/json", "X-Signature-Ed25519": signature, "X-Signature-Timestamp": timestamp }, body }, links.world.env);
      return ((await res.json()) as { data: { content: string } }).data.content;
    };
    expect(await invite()).toContain(links.links[0]!.code);
    expect((await links.world.call("DELETE", `${links.pool}/invites/${links.links[0]!.id}`, links.world.as(owner))).status).toBe(200);
    expect(await invite()).not.toContain(admin.code);

    const joined = await links.world.app.request(`/join/${admin.code}`, { method: "POST", headers: links.world.as(friend) }, links.world.env);
    expect(joined.headers.get("location")).toBe(`/pools/${links.world.poolId}`);
    const log = await links.world.store.listAuditLog({ limit: 500 });
    expect(log.filter((row) => row.action === "pool.join").map((row) => row.target_id)).toContain(links.world.poolId);
    for (const link of links.links) expect(JSON.stringify(log)).not.toContain(link.code);
  });
});
