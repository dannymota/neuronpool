import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../app";
import { sha256Hex } from "../crypto";
import { MemoryJobHub } from "../jobs/job-hub";
import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { NeuronpoolStore } from "../storage/store";
import { startSqlite } from "../test-d1";
import { seeded, signup, testEnv, verifySsoDomain } from "../test-helpers";
import type { OrgRole } from "../types";

const START = Date.UTC(2026, 11, 21, 9);
const SEEDS = [901, 902, 903, 904, 905, 906];
const RANK: Record<OrgRole, number> = { owner: 3, admin: 2, auditor: 1, member: 0 };
const NAMED: Record<string, OrgRole> = { Owners: "owner", Admins: "admin", Auditors: "auditor", Members: "member" };

type Reply = { status: number; body: Record<string, any>; headers: Headers };
type Person = { sync: string; account: string; email: string };

class Company {
  now = START;
  env = testEnv();
  app: ReturnType<typeof createApp>;
  id = "";
  token = "";
  owner = { id: "", cookie: "" };
  domain: string;

  constructor(
    readonly store: NeuronpoolStore,
    readonly name: string,
  ) {
    this.domain = `${name}.test`;
    const samlVerifier = { verifyAssertion: async ({ xml }: { xml: string }) => ({ ok: true as const, assertionId: crypto.randomUUID(), requestId: "asked", email: /<who>(.*)<\/who>/.exec(xml)![1]!, nameId: "", notOnOrAfter: null }) };
    this.app = createApp({ store, jobs: new MemoryJobHub(), now: () => this.now, samlVerifier });
  }

  static async open(store: NeuronpoolStore, name: string): Promise<Company> {
    const company = new Company(store, name);
    company.owner = await company.join(`owner@${company.domain}`);
    company.id = (await company.call("POST", "/v1/orgs", company.owner.cookie, { name })).body.org.id;
    await verifySsoDomain(store, company.id, company.domain);
    company.token = (await company.call("POST", `/v1/orgs/${company.id}/scim/token`, company.owner.cookie)).body.token;
    return company;
  }

  async join(email: string): Promise<{ id: string; cookie: string }> {
    const { cookie, body } = await signup(this.app, this.env, email);
    return { id: body.account.id, cookie };
  }

  async request(method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<Reply> {
    const res = await this.app.request(path, { method, headers: { "Content-Type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }, this.env);
    const text = await res.text();
    return { status: res.status, body: text.startsWith("{") ? JSON.parse(text) : {}, headers: res.headers };
  }

  call(method: string, path: string, cookie: string, body?: unknown): Promise<Reply> {
    return this.request(method, path, { Cookie: `neuronpool_session=${cookie}` }, body);
  }

  sync(method: string, path: string, body?: unknown): Promise<Reply> {
    return this.request(method, `/scim/v2${path}`, { Authorization: `Bearer ${this.token}` }, body);
  }

  async hire(name: string, more: Record<string, unknown> = {}): Promise<Person> {
    const email = `${name}@${this.domain}`;
    const made = await this.sync("POST", "/Users", { userName: email, ...more });
    expect(made.status).toBe(201);
    return { sync: made.body.id, account: (await this.store.getAccountByEmail(email))!.id, email };
  }

  async role(person: { account: string }): Promise<OrgRole | null> {
    return (await this.store.getOrgMembership(this.id, person.account))?.role ?? null;
  }

  async cookieFor(accountId: string): Promise<string> {
    return (await this.store.createSession(accountId, this.now, 3_600_000)).id;
  }

  async key(cookie: string, orgId: string | null): Promise<string> {
    const made = await this.call("POST", "/v1/api-keys", cookie, orgId ? { org_id: orgId } : {});
    expect(made.status).toBe(200);
    return made.body.key;
  }

  async works(key: string): Promise<boolean> {
    const asked = await this.request("POST", "/v1/chat/completions", { Authorization: `Bearer ${key}` }, { model: "nobody-has-this", messages: [{ role: "user", content: "hi" }] });
    return asked.status !== 401;
  }

  async arrive(email: string): Promise<Reply> {
    const answered = await this.app.request(`/sso/${this.id}/saml/acs`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ SAMLResponse: btoa(`<Response><who>${email}</who></Response>`) }) }, this.env);
    return this.request("GET", answered.headers.get("location")!, { Cookie: "neuronpool_sso_asked=first" });
  }
}

let d1: D1Database;
let close: () => void;
beforeAll(async () => {
  ({ d1, close } = await startSqlite());
});
afterAll(() => close());

const STORES = [["memory", () => new MemoryNeuronpoolStore()], ["d1", () => new D1Store(d1)]] as const;
const RUNS = STORES.flatMap(([kind, make]) => SEEDS.map((seed) => [kind, seed, make] as const));

function shuffled<T>(rows: T[], random: () => number): T[] {
  return rows.map((row) => ({ row, at: random() })).sort((a, b) => a.at - b.at).map(({ row }) => row);
}

describe("a company that manages its people from its own directory", () => {
  it.each(RUNS)("gives everyone the role their groups say however a change is written (%s, seed %i)", async (kind, seed, make) => {
    const random = seeded(seed);
    const company = await Company.open(make(), `roles-${kind}-${seed}`);
    const pick = <T>(rows: T[]): T => rows[Math.floor(random() * rows.length)]!;
    const people: Person[] = [];
    for (let made = 0; made < 5; made += 1) people.push(await company.hire(`p${made}`));
    const roles = new Map(people.map((person) => [person.sync, "member" as OrgRole]));
    const groups = new Map<string, { name: string; members: Set<string> }>();
    const free = () => [...Object.keys(NAMED), "Everyone", "Engineering"].filter((name) => ![...groups.values()].some((group) => group.name === name));
    const settle = (touched: Iterable<string>) => {
      for (const id of touched) {
        const held = [...groups.values()].filter((group) => group.members.has(id)).map((group) => NAMED[group.name]).filter((role) => role !== undefined);
        roles.set(id, held.sort((a, b) => RANK[b] - RANK[a])[0] ?? "member");
      }
    };

    for (let step = 0; step < 40; step += 1) {
      const some = shuffled(people, random).slice(0, 1 + Math.floor(random() * 3)).map((person) => person.sync);
      const [id, group] = groups.size > 0 ? pick([...groups.entries()]) : ["", null];
      const choice = Math.floor(random() * 6);
      let said = "";
      if (!group || (choice === 0 && free().length > 0)) {
        const name = pick(free());
        said = `add group ${name}`;
        const made = await company.sync("POST", "/Groups", { displayName: name, members: some.map((value) => ({ value })) });
        expect(made.status, said).toBe(201);
        groups.set(made.body.id, { name, members: new Set(some) });
        if (NAMED[name]) settle(some);
      } else if (choice === 1) {
        said = `set ${group.name}`;
        const before = group.members;
        expect((await company.sync("PUT", `/Groups/${id}`, { displayName: group.name, members: some.map((value) => ({ value })) })).status, said).toBe(200);
        group.members = new Set(some);
        if (NAMED[group.name]) settle([...before, ...some]);
      } else if (choice === 2 && free().length > 0) {
        const name = pick(free());
        said = `rename ${group.name} to ${name}`;
        const op = random() < 0.5 ? { op: "replace", value: { displayName: name } } : { op: "Replace", path: "displayName", value: name };
        expect((await company.sync("PATCH", `/Groups/${id}`, { Operations: [op] })).status, said).toBe(200);
        const mapped = NAMED[group.name] || NAMED[name];
        group.name = name;
        if (mapped) settle(group.members);
      } else if (choice === 3 && random() < 0.3) {
        said = `delete ${group.name}`;
        expect((await company.sync("DELETE", `/Groups/${id}`)).status, said).toBe(204);
        groups.delete(id);
        if (NAMED[group.name]) settle(group.members);
      } else if (choice === 4) {
        const person = pick(people);
        const role = pick<OrgRole>(["admin", "member", "auditor"]);
        said = `the owner makes ${person.email} ${role}`;
        expect((await company.call("PATCH", `/v1/orgs/${company.id}/members/${person.account}`, company.owner.cookie, { role })).status, said).toBe(200);
        roles.set(person.sync, role);
      } else {
        const gone = [...group.members].filter(() => random() < 0.5);
        const added = some.filter((one) => !gone.includes(one));
        said = `patch ${group.name}`;
        const ops = shuffled(
          [
            ...gone.map((value) => (random() < 0.5 ? { op: "remove", path: `members[value eq "${value}"]` } : { op: "Remove", path: "members", value: [{ value }] })),
            ...added.map((value) => (random() < 0.5 ? { op: "Add", path: "members", value: [{ value }] } : { op: "add", value: { members: [{ value }] } })),
          ],
          random,
        );
        expect((await company.sync("PATCH", `/Groups/${id}`, { Operations: ops })).status, said).toBe(200);
        for (const one of gone) group.members.delete(one);
        for (const one of added) group.members.add(one);
        if (NAMED[group.name]) settle([...gone, ...added]);
      }
      for (const person of people) expect(await company.role(person), `seed ${seed} step ${step}: ${said}, ${person.email}`).toBe(roles.get(person.sync));
      expect(await company.role({ account: company.owner.id })).toBe("owner");
      for (const [groupId, { members }] of groups) expect((await company.sync("GET", `/Groups/${groupId}`)).body.members.map((row: { value: string }) => row.value).sort(), said).toEqual([...members].sort());
    }
  });

  it.each(RUNS)("hands ownership over in one push whichever way round it is written (%s, seed %i)", async (kind, seed, make) => {
    const random = seeded(seed);
    const company = await Company.open(make(), `handover-${kind}-${seed}`);
    const founder = await company.hire("owner");
    const [ann, cat] = [await company.hire("ann"), await company.hire("cat")];
    const owners = (await company.sync("POST", "/Groups", { displayName: "Owners", members: [{ value: founder.sync }, { value: ann.sync }] })).body.id as string;
    expect([await company.role(founder), await company.role(ann)]).toEqual(["owner", "owner"]);
    const Operations = shuffled([{ op: "remove", path: "members", value: [{ value: founder.sync }] }, { op: "remove", path: `members[value eq "${ann.sync}"]` }, { op: "add", path: "members", value: [{ value: cat.sync }] }], random);
    expect((await company.sync("PATCH", `/Groups/${owners}`, { Operations })).status).toBe(200);
    expect([await company.role(founder), await company.role(ann), await company.role(cat)], `seed ${seed}: ${Operations.map((one) => one.op).join(", ")}`).toEqual(["member", "member", "owner"]);
  });

  it.each(STORES)("takes only its own people into a group (%s)", async (kind, make) => {
    const store = make();
    const acme = await Company.open(store, `acme-${kind}`);
    const other = await Company.open(store, `other-${kind}`);
    const audrey = await acme.hire("audrey");
    expect((await acme.call("PATCH", `/v1/orgs/${acme.id}/members/${audrey.account}`, acme.owner.cookie, { role: "auditor" })).status).toBe(200);
    const own = (await other.sync("POST", "/Groups", { displayName: "Admins" })).body.id as string;
    for (const value of [audrey.sync, "made-up"]) {
      const members = [{ value }];
      expect((await other.sync("POST", "/Groups", { displayName: "Owners", members })).status).toBe(400);
      expect((await other.sync("PUT", `/Groups/${own}`, { displayName: "Admins", members })).status).toBe(400);
      expect((await other.sync("PATCH", `/Groups/${own}`, { Operations: [{ op: "add", path: "members", value: members }] })).status).toBe(400);
    }
    expect((await other.sync("GET", "/Groups")).body.Resources.map((group: { displayName: string; members: unknown[] }) => [group.displayName, group.members.length])).toEqual([["Admins", 0]]);
    await store.setScimGroupMember(own, audrey.sync);
    expect((await acme.sync("POST", "/Groups", { displayName: "Everyone", members: [{ value: audrey.sync }] })).status).toBe(201);
    expect((await acme.sync("POST", "/Groups", { displayName: "Auditors", members: [{ value: audrey.sync }] })).status).toBe(201);
    expect(await acme.role(audrey)).toBe("auditor");
  });

  it.each(RUNS)("ends a person's company keys the moment they leave or can only look (%s, seed %i)", async (kind, seed, make) => {
    const random = seeded(seed);
    const company = await Company.open(make(), `keys-${kind}-${seed}`);
    const members = `/v1/orgs/${company.id}/members`;
    const ways: Record<string, (person: Person, cookie: string) => Promise<Reply>> = {
      removed: (person) => company.call("DELETE", `${members}/${person.account}`, company.owner.cookie),
      left: (person, cookie) => company.call("DELETE", `${members}/${person.account}`, cookie),
      "made auditor": (person) => company.call("PATCH", `${members}/${person.account}`, company.owner.cookie, { role: "auditor" }),
      "made auditor by a group": (person) => company.sync("POST", "/Groups", { displayName: "Auditors", members: [{ value: person.sync }] }),
      "switched off": (person) => company.sync("PATCH", `/Users/${person.sync}`, { Operations: [{ op: "replace", value: { active: false } }] }),
      deleted: (person) => company.sync("DELETE", `/Users/${person.sync}`),
    };
    for (const [way, go] of shuffled(Object.entries(ways), random)) {
      const person = await company.hire(way.replace(/ /g, "-"));
      const cookie = await company.cookieFor(person.account);
      const [work, own] = [await company.key(cookie, company.id), await company.key(cookie, null)];
      expect([await company.works(work), await company.works(own)], way).toEqual([true, true]);
      expect((await go(person, cookie)).status, way).toBeLessThan(300);
      expect(await company.works(work), `seed ${seed}: ${way}`).toBe(false);
      expect(await company.works(own), `seed ${seed}: ${way}`).toBe(way !== "switched off" && way !== "deleted");
      if (way === "removed" || way === "left") await company.call("POST", members, company.owner.cookie, { account_id: person.account, role: "member" });
      expect(await company.works(work), `seed ${seed}: ${way}, back again`).toBe(false);
    }
    const stranger = await company.join(`stranger-${company.name}@example.com`);
    const old = `sk-neuronpool-${company.name.padEnd(48, "0")}`;
    await company.store.createApiKey({ id: `old-${company.name}`, account_id: stranger.id, name: "left open", prefix: old.slice(0, 16), key_hash: await sha256Hex(old), org_id: company.id, created_at: START });
    expect(await company.works(old)).toBe(false);
  });

  it.each(STORES)("lets only an owner change how people sign in (%s)", async (kind, make) => {
    const company = await Company.open(make(), `signin-${kind}`);
    const admin = await company.join(`admin@${company.domain}`);
    expect((await company.call("POST", `/v1/orgs/${company.id}/members`, company.owner.cookie, { account_id: admin.id, role: "admin" })).status).toBe(201);
    const token = `/v1/orgs/${company.id}/scim/token`;
    const sso = `/v1/orgs/${company.id}/sso`;
    const config = { type: "oidc", issuer: "https://mine.example.test", client_id: "mine" };
    for (const [method, path, body] of [["POST", token, { replace: true }], ["DELETE", token], ["PUT", sso, config], ["POST", `${sso}/verify-domain`, {}]] as const) {
      expect(await company.call(method, path, admin.cookie, body), `${method} ${path}`).toMatchObject({ status: 403, body: { error: "owner_only" } });
    }
    expect((await company.sync("GET", "/Users")).status).toBe(200);
    expect((await company.store.getOrgSsoConfig(company.id))?.issuer).toBe("https://idp.example.test");

    expect(await company.call("POST", token, company.owner.cookie, {})).toMatchObject({ status: 409, body: { error: "token_exists" } });
    expect((await company.sync("GET", "/Users")).status).toBe(200);
    const next = await company.call("POST", token, company.owner.cookie, { replace: true });
    expect(next.status).toBe(200);
    expect((await company.sync("GET", "/Users")).status).toBe(401);
    company.token = next.body.token;
    expect((await company.sync("GET", "/Users")).status).toBe(200);
    expect((await company.call("DELETE", token, company.owner.cookie)).status).toBe(200);
    expect((await company.sync("GET", "/Users")).status).toBe(401);
  });

  it.each(STORES)("keeps one account for a person whose name changes, and keeps a person who is off out (%s)", async (kind, make) => {
    const company = await Company.open(make(), `names-${kind}`);
    await company.store.upsertOrgSsoConfig({ ...(await company.store.getOrgSsoConfig(company.id))!, type: "saml", idp_cert: "cert" });
    const hal = await company.hire("hal.jordan", { externalId: "E1042" });
    const renamed = `hal.stewart@${company.domain}`;
    expect((await company.sync("PATCH", `/Users/${hal.sync}`, { Operations: [{ op: "replace", value: { userName: renamed } }] })).body).toMatchObject({ userName: renamed, externalId: "E1042" });
    expect((await company.arrive(renamed)).status).toBe(302);
    expect((await company.store.getAccountByEmail(renamed))?.id).toBe(hal.account);
    await company.hire("guy");
    expect((await company.sync("PUT", `/Users/${hal.sync}`, { userName: `guy@${company.domain}` })).status).toBe(409);
    expect((await company.sync("PUT", `/Users/${hal.sync}`, { userName: renamed, emails: [{ value: `guy@${company.domain}`, primary: true }] })).status).toBe(409);

    for (const [name, more] of [["by-email", {}], ["by-number", { userName: "E2077", emails: [{ value: "home@example.com" }, { value: `by-number@${company.domain}`, primary: true }] }]] as const) {
      const person = await company.hire(name, more);
      expect((await company.arrive(person.email)).status).toBe(302);
      expect((await company.sync("PATCH", `/Users/${person.sync}`, { Operations: [{ op: "Replace", path: "active", value: "False" }] })).body.active).toBe(false);
      expect((await company.sync("PUT", `/Users/${person.sync}`, { externalId: `new-${name}` })).body, name).toMatchObject({ active: false, externalId: `new-${name}` });
      expect((await company.arrive(person.email)).status, name).toBe(401);
      expect((await company.sync("PUT", `/Users/${person.sync}`, { active: true })).body.active).toBe(true);
      expect((await company.arrive(person.email)).status, name).toBe(302);
    }
  });

  it.each(STORES)("finds people and groups the way directories look them up (%s)", async (kind, make) => {
    const company = await Company.open(make(), `lookup-${kind}`);
    const hal = await company.hire("hal", { externalId: "E1042" });
    for (let made = 0; made < 104; made += 1) await company.hire(`p${made}`);
    for (const displayName of ["Members", "Admins"]) expect((await company.sync("POST", "/Groups", { displayName, members: [{ value: hal.sync }] })).status).toBe(201);
    const find = async (kind: string, filter: string, more = "") => {
      const found = await company.sync("GET", `/${kind}?filter=${encodeURIComponent(filter)}${more}`);
      return found.status === 200 ? found.body.Resources.map((row: { userName?: string; displayName?: string }) => row.userName ?? row.displayName) : found.status;
    };
    expect(await find("Users", `userName eq "HAL@${company.domain.toUpperCase()}"`)).toEqual([hal.email]);
    expect(await find("Users", 'externalId eq "E1042"')).toEqual([hal.email]);
    expect(await find("Users", 'title eq "x"')).toBe(400);
    expect(await find("Groups", 'displayName eq "admins"')).toEqual(["Admins"]);
    expect(await find("Groups", 'displayName eq "Nobody"')).toEqual([]);
    expect(await find("Groups", 'id eq "x"')).toBe(400);
    expect((await company.sync("GET", "/Groups?excludedAttributes=members")).body.Resources.every((group: object) => !("members" in group))).toBe(true);
    const seen = new Set<string>();
    for (let startIndex = 1; ; ) {
      const { body } = await company.sync("GET", `/Users?startIndex=${startIndex}&count=60`);
      expect(body).toMatchObject({ totalResults: 105, startIndex });
      for (const user of body.Resources) seen.add(user.id);
      startIndex += body.itemsPerPage;
      if (startIndex > body.totalResults) break;
    }
    expect(seen.size).toBe(105);
    expect((await company.sync("GET", "/Users")).body).toMatchObject({ totalResults: 105, itemsPerPage: 100 });
  });

  it.each(STORES)("turns passwords off for everyone in the domain but its owners (%s)", async (kind, make) => {
    const company = await Company.open(make(), `passwords-${kind}`);
    const member = await company.join(`in@${company.domain}`);
    await company.call("POST", `/v1/orgs/${company.id}/members`, company.owner.cookie, { account_id: member.id, role: "member" });
    await company.join(`outside@${company.domain}`);
    await company.join(`elsewhere-${kind}@example.com`);
    const config = await company.store.getOrgSsoConfig(company.id);
    await company.store.upsertOrgSsoConfig({ ...config!, enforced: 1 });
    const enter = async (email: string) => (await company.request("POST", "/v1/auth/login", {}, { email, password: "password1234" })).status;
    expect([await enter(`owner@${company.domain}`), await enter(`in@${company.domain}`), await enter(`outside@${company.domain}`), await enter(`elsewhere-${kind}@example.com`)]).toEqual([200, 403, 403, 200]);
  });
});
