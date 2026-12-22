import { afterEach, describe, expect, it } from "vitest";

import { API_KEY_PREFIX } from "@neuronpool/shared";
import { creditAccount } from "../billing/metering";
import { randomId, randomToken, sha256Hex } from "../crypto";
import { createApp } from "../app";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import { D1Store } from "../storage/d1-store";
import type { NeuronpoolStore } from "../storage/store";
import { startSqlite } from "../test-d1";
import { seeded, signup, testEnv } from "../test-helpers";
import type { Host, Job } from "../types";
import { EU_COUNTRIES } from "./routing";
import { MemoryJobHub } from "./job-hub";

const START = Date.UTC(2026, 11, 21, 9);
const MODEL = "neuronpool-tiny-chat";
const EMBED = "nomic-embed-text";
const JSON_TYPE = { "Content-Type": "application/json" };

const ASKS = {
  chat: ["/v1/chat/completions", (text: string) => ({ model: MODEL, messages: [{ role: "user", content: text }] })],
  completions: ["/v1/completions", (text: string) => ({ model: MODEL, prompt: text })],
  messages: ["/v1/messages", (text: string) => ({ model: MODEL, max_tokens: 64, messages: [{ role: "user", content: text }] })],
  responses: ["/v1/responses", (text: string) => ({ model: MODEL, input: text })],
  embeddings: ["/v1/embeddings", (text: string) => ({ model: EMBED, input: ["first", text] })],
} as const;
type Door = keyof typeof ASKS;
const DOORS = Object.keys(ASKS) as Door[];

type Person = { id: string; cookie: string };
type Answer = { status: number; text: string; retry: string | null; job: Job | null };

class Company {
  now = START;
  hub = new MemoryJobHub();
  env = testEnv({ POOL_LIMITS: "off" });
  app: ReturnType<typeof createApp>;
  orgId = "";
  count = 0;
  owner!: Person;
  member!: Person;
  outsider!: Person;

  constructor(readonly store: NeuronpoolStore, readonly name: string) {
    this.app = createApp({ store, jobs: this.hub, now: () => this.now });
  }

  async call(method: string, path: string, person: Person, body?: unknown) {
    const res = await this.app.request(path, { method, headers: { ...JSON_TYPE, Cookie: `neuronpool_session=${person.cookie}` }, body: body === undefined ? undefined : JSON.stringify(body) }, this.env);
    const text = await res.text();
    return { status: res.status, body: (text.startsWith("{") ? JSON.parse(text) : {}) as Record<string, any> };
  }

  async start() {
    const people: Person[] = [];
    for (const who of ["owner", "member", "outsider"]) {
      const { cookie, body } = await signup(this.app, this.env, `${who}-${this.name}@example.com`);
      people.push({ id: body.account.id, cookie });
    }
    [this.owner, this.member, this.outsider] = people as [Person, Person, Person];
    await creditAccount(this.store, this.member.id, 50_000_000, "credit_pack", `seed-${this.name}`, START);
    this.orgId = (await this.call("POST", "/v1/orgs", this.owner, { name: `Org ${this.name}` })).body.org.id;
    expect((await this.call("POST", `/v1/orgs/${this.orgId}/members`, this.owner, { account_id: this.member.id, role: "member" })).status).toBeLessThan(300);
  }

  async rules(doc: Record<string, unknown>) {
    expect((await this.call("PUT", `/v1/orgs/${this.orgId}/policy`, this.owner, doc)).status).toBeLessThan(300);
  }

  async places(region: string | null, countries: string[] = []) {
    expect((await this.call("PATCH", `/v1/orgs/${this.orgId}`, this.owner, { region, allowed_countries: countries.join(",") })).status).toBe(200);
  }

  async pool(maker: Person, orgId: string | null, members: Person[] = []): Promise<string> {
    const id = (await this.call("POST", "/v1/pools", maker, { name: `Pool ${this.count++}`, org_id: orgId ?? undefined })).body.pool.id as string;
    for (const person of members) await this.store.addPoolMember({ pool_id: id, account_id: person.id, role: "member", created_at: this.now });
    return id;
  }

  async computer(owner: Person, country: string | null, poolId?: string, sells = false): Promise<Host> {
    const id = `computer-${this.name}-${this.count++}`;
    const host = await this.store.upsertHost({
      id, account_id: owner.id, os: "linux", hostname: id, runner: "llamacpp", models_json: JSON.stringify([MODEL, EMBED]), max_concurrency: 50, trust_level: "software", sell_idle: sells ? 1 : 0,
      probation: 0, quarantined: 0, country_code: country, last_heartbeat_at: this.now, created_at: this.now, updated_at: this.now,
    });
    if (poolId) await this.store.addPoolHost(poolId, id, this.now);
    return host;
  }

  async key(person: Person, scope: { org_id?: string; pool_id?: string }): Promise<string> {
    const made = await this.call("POST", "/v1/api-keys", person, scope);
    expect(made.status).toBe(200);
    return made.body.key;
  }

  async limitedKey(person: Person, limits: { rpm?: number; tpm?: number }): Promise<string> {
    const key = randomToken(API_KEY_PREFIX);
    await this.store.createApiKey({ id: randomId(), account_id: person.id, name: "limited", prefix: key.slice(0, 16), key_hash: await sha256Hex(key), pool_id: null, org_id: null, created_at: this.now, ...limits });
    return key;
  }

  async send(key: string, path: string, body: unknown, route?: string): Promise<Answer> {
    this.now += 1;
    const before = new Set((await this.store.listJobsForAccount(this.member.id, 0, 500)).map((job) => job.id));
    const asked = Promise.resolve(this.app.request(path, { method: "POST", headers: { ...JSON_TYPE, Authorization: `Bearer ${key}`, ...(route ? { "X-NeuronPool-Route": route } : {}) }, body: JSON.stringify(body) }, this.env));
    let res: Response | null = null;
    void asked.then((done) => (res = done));
    let job: { id: string } | null = null;
    for (let turn = 0; turn < 400 && !res && !job; turn += 1) {
      job = (await this.store.listJobsForAccount(this.member.id, 0, 500)).find((row) => !before.has(row.id)) ?? null;
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    if (job) {
      await this.store.updateJob(job.id, { status: "completed" }, this.now);
      await this.hub.complete(job.id, { choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }], data: [{ index: 0, embedding: [1] }] });
    }
    const answer = await asked;
    return { status: answer.status, text: await answer.text(), retry: answer.headers.get("Retry-After"), job: job && (await this.store.getJob(job.id)) };
  }

  ask(key: string, door: Door, text: string, route?: string) {
    const [path, body] = ASKS[door];
    return this.send(key, path, body(text), route);
  }

  async log(action: string) {
    return (await this.store.listAuditLog({ orgId: this.orgId, limit: 500 })).filter((row) => row.action === action);
  }
}

const STORES = [["in memory", 0], ["in D1", 1]] as const;

describe("an organization's rules", () => {
  const closing: (() => void)[] = [];
  afterEach(() => {
    for (const close of closing.splice(0)) close();
  });
  const open = async (kind: number, name: string) => {
    const database = kind === 0 ? null : await startSqlite();
    if (database) closing.push(database.close);
    const world = new Company(database ? new D1Store(database.d1) : new MemoryNeuronpoolStore(), `${name}-${kind}`);
    await world.start();
    return world;
  };

  it.each(STORES)("keep every question inside its own pools when only its computers may answer, %s", async (_, kind) => {
    const world = await open(kind, "inside");
    const theirs = await world.pool(world.outsider, null, [world.member]);
    await world.computer(world.outsider, "US", theirs);
    await world.computer(world.outsider, "US", undefined, true);
    await world.computer(world.member, "US");
    const ours = await world.pool(world.owner, world.orgId, [world.member]);
    await world.store.updatePool(ours, { allow_public_spend: 1 }, world.now);
    await world.rules({ routes: { allow: ["pool"] } });
    const keys = [
      await world.key(world.member, { org_id: world.orgId }),
      await world.key(world.member, { pool_id: ours }),
      await world.key(world.member, { org_id: world.orgId, pool_id: ours }),
      await world.key(world.member, { org_id: world.orgId, pool_id: theirs }),
    ];
    for (const door of DOORS) {
      for (const key of keys) {
        for (const route of [undefined, "pool"]) expect(await world.ask(key, door, "hello", route), `${door} ${keys.indexOf(key)} ${route}`).toMatchObject({ status: 503, job: null });
        for (const route of ["public", "self", "prefer-pool"]) expect(await world.ask(key, door, "hello", route), `${door} ${keys.indexOf(key)} ${route}`).toMatchObject({ status: 400, job: null });
      }
    }
    const own = await world.computer(world.owner, "US", ours);
    for (const door of DOORS) {
      for (const key of keys.slice(0, 3)) expect((await world.ask(key, door, "hello")).job, `${door} ${keys.indexOf(key)}`).toMatchObject({ assigned_host_id: own.id, pool_id: ours, billable: 0 });
      expect(await world.ask(keys[3]!, door, "hello"), door).toMatchObject({ status: 503, job: null });
    }
  }, 60_000);

  it.each(STORES)("answer only in the countries it allows, on every path and by where the computer connects from, %s", async (_, kind) => {
    for (const seed of [31, 32, 33]) {
      const random = seeded(seed);
      const world = await open(kind, `country-${seed}`);
      const ours = await world.pool(world.owner, world.orgId, [world.member]);
      const where = [null, "US", "DE", "FR", "JP"] as const;
      const computers: Host[] = [];
      for (let index = 0; index < 9; index += 1) {
        const kindOf = index % 3;
        computers.push(await world.computer(kindOf === 1 ? world.member : world.outsider, where[Math.floor(random() * where.length)]!, kindOf === 0 ? ours : undefined, kindOf === 2));
      }
      const orgKey = await world.key(world.member, { org_id: world.orgId });
      const poolKey = await world.key(world.member, { pool_id: ours });
      for (const [region, countries] of [[null, []], ["eu", []], ["us", []], [null, ["JP"]], ["eu", ["FR"]], [null, ["NZ"]]] as [string | null, string[]][]) {
        await world.places(region, countries);
        const allowed = countries.length > 0 ? countries : region === "eu" ? [...EU_COUNTRIES] : region === "us" ? ["US"] : null;
        const may = (host: Host) => !allowed || (host.country_code != null && allowed.includes(host.country_code));
        const groups = { pool: computers.filter((_, index) => index % 3 === 0), self: computers.filter((_, index) => index % 3 === 1), public: computers.filter((_, index) => index % 3 === 2) };
        for (const [route, group] of Object.entries(groups)) {
          for (const key of route === "pool" ? [orgKey, poolKey] : [orgKey]) {
            const door = DOORS[Math.floor(random() * DOORS.length)]!;
            const answer = await world.ask(key, door, "hello", route);
            const open = group.filter(may).map((host) => host.id);
            const story = `seed ${seed} ${region} ${countries} ${route} ${door} ${answer.status} ${answer.text}`;
            if (open.length > 0) expect(open, story).toContain(answer.job?.assigned_host_id);
            else {
              expect(answer.job, story).toBeNull();
              expect(answer.status, story).toBe(503);
              expect(answer.text, story).toContain("countries your organization allows");
            }
          }
        }
      }
    }
  }, 60_000);

  it.each(STORES)("follow a computer that moves to another country, %s", async (_, kind) => {
    const world = await open(kind, "moves");
    const token = (await world.call("POST", "/v1/host-tokens", world.member, {})).body.token as string;
    const host = async (path: string, country: string | null, body: unknown) => {
      const res = await world.app.request(path, { method: "POST", headers: { ...JSON_TYPE, Authorization: `Bearer ${token}`, ...(country ? { "CF-IPCountry": country } : {}) }, body: JSON.stringify(body) }, world.env);
      expect(res.status).toBe(200);
      return (await res.json()) as { host: { id: string } };
    };
    const id = (await host("/v1/host/register", "DE", { os: "linux", hostname: "laptop", runner: "llamacpp", models: [MODEL], hardware: { country: "FR" } })).host.id;
    await world.places("eu");
    const key = await world.key(world.member, { org_id: world.orgId });
    expect((await world.ask(key, "chat", "hello", "self")).job?.assigned_host_id).toBe(id);
    await host("/v1/host/heartbeat", "US", { host_id: id });
    expect(await world.ask(key, "chat", "hello", "self")).toMatchObject({ status: 503, job: null });
    await host("/v1/host/heartbeat", null, { host_id: id });
    expect(await world.ask(key, "chat", "hello", "self")).toMatchObject({ status: 503, job: null });
    await host("/v1/host/heartbeat", "IE", { host_id: id });
    expect((await world.ask(key, "chat", "hello", "self")).job?.assigned_host_id).toBe(id);
  });

  it.each(STORES)("hide private details everywhere in a request and write down that it happened, %s", async (_, kind) => {
    const world = await open(kind, "hide");
    const ours = await world.pool(world.owner, world.orgId, [world.member]);
    await world.computer(world.owner, "US", ours);
    await world.rules({ dlp: { builtin_action: "redact", rules: [{ id: "project", pattern: "ORCHID", action: "redact" }] } });
    const keys = [await world.key(world.member, { org_id: world.orgId }), await world.key(world.member, { pool_id: ours })];
    const CARD = "4111 1111 1111 1111";
    for (const key of keys) {
      for (const door of DOORS) {
        const { job, status } = await world.ask(key, door, `card ${CARD} for ORCHID`, "pool");
        expect(status, door).toBe(200);
        expect(job?.request_json, door).toContain("[REDACTED]");
        expect(job?.request_json, door).not.toMatch(/4111|ORCHID/);
      }
      const { job } = await world.send(key, "/v1/chat/completions", {
        model: MODEL, kind: "video", embedding: true, input: "ORCHID", prompt: "ORCHID", metadata: { note: "ORCHID" },
        messages: [
          { role: "user", content: "look it up" },
          { role: "assistant", content: "", tool_calls: [{ id: "call_1", type: "function", function: { name: "find", arguments: JSON.stringify({ card: 4111111111111111, project: "ORCHID", page: 2 }) } }] },
          { role: "tool", tool_call_id: "call_1", content: "ORCHID" },
        ],
        tools: [{ type: "function", function: { name: "find", description: "Finds ORCHID things", parameters: { type: "object", properties: { page: { type: "number" } } } } }],
      }, "pool");
      const sent = JSON.parse(job!.request_json);
      expect(job!.kind).toBe("chat");
      expect(job!.request_json).not.toMatch(/4111|ORCHID/);
      expect(JSON.parse(sent.messages[1].tool_calls[0].function.arguments)).toEqual({ card: "[REDACTED]", project: "[REDACTED]", page: 2 });
      expect(sent.messages[1].tool_calls[0].id).toBe("call_1");
      expect(sent.tools[0].function.parameters).toEqual({ type: "object", properties: { page: { type: "number" } } });
    }
    const rows = await world.log("dlp.hit");
    expect(rows).toHaveLength(2 * (DOORS.length + 1));
    for (const row of rows) {
      expect(JSON.parse(row.meta_json)).toMatchObject({ action: "redact", found: expect.stringContaining("project") });
      expect(row.meta_json).not.toMatch(/4111|ORCHID/);
    }
    await world.rules({ dlp: { builtin_action: "log" } });
    const noted = await world.ask(keys[0]!, "chat", `card ${CARD}`, "pool");
    expect(noted.job?.request_json).toContain(CARD);
    expect(JSON.parse((await world.log("dlp.hit")).at(-1)!.meta_json)).toMatchObject({ action: "log", found: "builtin:pan", job_id: noted.job!.id });
  }, 60_000);

  it.each(STORES)("stop the same requests for a pool key as for an organization key, and write that down once a minute, %s", async (_, kind) => {
    const world = await open(kind, "stop");
    const ours = await world.pool(world.owner, world.orgId, [world.member]);
    await world.computer(world.owner, "US", ours);
    await world.rules({ models: { allow: [MODEL] }, max_tokens: 100, dlp: { builtin_action: "block" } });
    const keys = [await world.key(world.member, { org_id: world.orgId }), await world.key(world.member, { pool_id: ours })];
    for (const key of keys) {
      for (let again = 0; again < 3; again += 1) {
        expect(await world.ask(key, "embeddings", "hello", "pool")).toMatchObject({ status: 403, job: null });
        expect(await world.ask(key, "chat", "my number is 078-05-1120", "pool")).toMatchObject({ status: 403, job: null });
        expect(await world.send(key, "/v1/chat/completions", { model: MODEL, max_tokens: 101, messages: [{ role: "user", content: "hi" }] }, "pool")).toMatchObject({ status: 403, job: null });
      }
      expect(JSON.parse((await world.ask(key, "chat", "hello", "pool")).job!.request_json).max_tokens).toBe(100);
    }
    const rows = await world.log("policy.denied");
    expect(rows.map((row) => JSON.parse(row.meta_json).reason).sort()).toEqual(["dlp", "dlp", "max_tokens", "max_tokens", "model_not_allowed", "model_not_allowed"]);
    world.now += 61_000;
    await world.ask(keys[0]!, "chat", "my number is 078-05-1120", "pool");
    expect(await world.log("policy.denied")).toHaveLength(7);
  }, 60_000);

  it.each(STORES)("count each key's requests a minute across every kind of request, %s", async (_, kind) => {
    const world = await open(kind, "minute");
    const ours = await world.pool(world.owner, world.orgId, [world.member]);
    const home = await world.computer(world.owner, "US", ours);
    await world.rules({ max_rpm: 5 });
    const keys = [await world.key(world.member, { org_id: world.orgId }), await world.key(world.member, { pool_id: ours })];
    for (const key of keys) {
      for (let index = 0; index < 5; index += 1) expect((await world.ask(key, DOORS[index]!, "hello", "pool")).status).toBe(200);
      const over = await world.ask(key, "messages", "hello", "pool");
      expect(over).toMatchObject({ status: 429, job: null });
      expect(Number(over.retry)).toBeGreaterThan(0);
    }
    world.now += 60_000;
    await world.store.heartbeat(home.id, world.now);
    for (const key of keys) expect((await world.ask(key, "chat", "hello", "pool")).status).toBe(200);
  }, 60_000);

  it.each(STORES)("count a key's own limits across every kind of request, %s", async (_, kind) => {
    const world = await open(kind, "keylimits");
    await world.computer(world.member, "US");
    const requests = await world.limitedKey(world.member, { rpm: 4 });
    for (const door of ["embeddings", "responses", "messages", "completions"] as const) expect((await world.ask(requests, door, "hello", "self")).status, door).toBe(200);
    for (const door of DOORS) {
      const over = await world.ask(requests, door, "hello", "self");
      expect(over, door).toMatchObject({ status: 429, job: null });
      expect(Number(over.retry), door).toBeGreaterThan(0);
    }
    const long = "word ".repeat(2_000);
    for (const door of DOORS) {
      const never = await world.limitedKey(world.member, { tpm: 2_000 });
      expect(await world.ask(never, door, long, "self"), door).toMatchObject({ status: 400, job: null });
      const words = await world.limitedKey(world.member, { tpm: 12_000 });
      let asked = await world.ask(words, door, long, "self");
      expect(asked.status, door).toBe(200);
      for (let more = 0; more < 8 && asked.status === 200; more += 1) asked = await world.ask(words, door, long, "self");
      expect(asked, door).toMatchObject({ status: 429, job: null });
    }
    const other = await world.key(world.member, {});
    for (const door of DOORS) expect((await world.ask(other, door, long, "self")).status, door).toBe(200);
  }, 60_000);

  it.each(STORES.flatMap(([where, kind]) => (["edr", "hardware"] as const).map((level) => [level, where, kind] as const)))("leave out computers below the %s level, in its pools and among a person's own, %s", async (level, _, kind) => {
    const world = await open(kind, `checked-${level}`);
    const ours = await world.pool(world.owner, world.orgId, [world.member]);
    await world.computer(world.owner, "US", ours);
    await world.computer(world.member, "US");
    const key = await world.key(world.member, { org_id: world.orgId, pool_id: ours });
    const routes = ["pool", "self"];
    for (const route of routes) expect((await world.ask(key, "chat", "hello", route)).status, route).toBe(200);
    await world.rules({ min_trust: level });
    for (const door of DOORS) for (const route of routes) expect(await world.ask(key, door, "hello", route), `${door} ${route}`).toMatchObject({ status: 503, job: null });
    const checked = { pool: await world.computer(world.owner, "US", ours), self: await world.computer(world.member, "US") };
    for (const host of Object.values(checked)) await world.store.upsertHost({ ...host, trust_level: level });
    for (const door of DOORS) for (const route of ["pool", "self"] as const) expect((await world.ask(key, door, "hello", route)).job, `${door} ${route}`).toMatchObject({ assigned_host_id: checked[route].id });
  }, 60_000);

  it("refuses a model that does not write text before any computer is asked", async () => {
    const world = await open(0, "kind");
    const host = await world.computer(world.member, "US", undefined, true);
    await world.store.upsertHost({ ...host, models_json: JSON.stringify([MODEL, EMBED, "flux-schnell", "whisper-small"]) });
    const key = await world.key(world.member, {});
    for (const model of ["flux-schnell", "whisper-small", EMBED]) {
      for (const door of ["chat", "completions", "messages", "responses"] as const) {
        const [path, body] = ASKS[door];
        const answer = await world.send(key, path, { ...body("hello"), model });
        expect(answer, `${door} ${model}`).toMatchObject({ status: 400, job: null });
        expect(answer.text).toContain("does not write text");
      }
    }
  });

  it("refuses a request whose length or messages make no sense, whoever asks", async () => {
    const world = await open(0, "sense");
    await world.computer(world.member, "US");
    const key = await world.key(world.member, {});
    const hi = [{ role: "user", content: "hi" }];
    for (const max_tokens of ["lots", 0, -5, 1.5, {}]) expect(await world.send(key, "/v1/chat/completions", { model: MODEL, max_tokens, messages: hi }), String(max_tokens)).toMatchObject({ status: 400, job: null });
    for (const messages of [[null], ["hi"]]) expect(await world.send(key, "/v1/chat/completions", { model: MODEL, messages })).toMatchObject({ status: 400, job: null });
    for (const max_tokens of [-1, null, undefined, 20]) expect((await world.send(key, "/v1/chat/completions", { model: MODEL, max_tokens, messages: hi }, "self")).job, String(max_tokens)).toMatchObject({ kind: "chat" });
  });
});
