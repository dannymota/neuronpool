import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { keysCommand } from "../../../../packages/host-agent/src/cli";
import { NeuronpoolClient } from "../../../../packages/host-agent/src/client";
import type { HostConfig } from "../../../../packages/host-agent/src/config";
import { generateHostKeys, type HostKeys } from "../../../../packages/host-agent/src/keys";
import { signUpComputer } from "../../../../packages/host-agent/src/serve";
import { createApp } from "../app";
import { randomToken, sha256Hex } from "../crypto";
import { creditAccount } from "../billing/metering";
import { MemoryJobHub } from "../jobs/job-hub";
import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { NeuronpoolStore } from "../storage/store";
import { startSqlite } from "../test-d1";
import { seeded, signup, testEnv } from "../test-helpers";

const SERVER = "https://server.test";
const MODEL = "neuronpool-tiny-chat";
const SEEDS = [811, 812, 813, 814, 815, 816];

type Reply = { status: number; body: Record<string, any> };
type Before = (name: string, args: unknown[]) => Promise<void> | void;

class Machine {
  keys = generateHostKeys();
  next: HostKeys | null = null;
  readonly cfg: HostConfig;
  readonly client: NeuronpoolClient;

  constructor(
    readonly name: string,
    token: string,
  ) {
    this.cfg = { apiUrl: SERVER, hostToken: token, hostname: name, freshSignIn: true };
    this.client = new NeuronpoolClient(this.cfg);
  }

  get id(): string {
    return this.cfg.hostId!;
  }

  signIn(token: string): void {
    this.cfg.hostToken = token;
    this.cfg.freshSignIn = true;
  }

  async start(): Promise<string> {
    const { host } = await signUpComputer(
      this.cfg,
      { os: "linux", hostname: this.name, runner: "llamacpp", models: [MODEL] },
      {
        register: (body, keys) => this.client.register(body, keys ?? this.keys),
        nextKeys: () => this.next,
        keepKeys: (keys) => {
          this.keys = keys;
          this.next = null;
        },
      },
    );
    this.cfg.hostId = host.id;
    delete this.cfg.freshSignIn;
    return host.id;
  }

  rotate(): Promise<void> {
    return keysCommand(["rotate"], this.cfg, this.client, {
      loadKeys: () => this.keys,
      persistKeys: (keys) => (this.keys = keys),
      nextKeys: () => this.next,
      saveNextKeys: (keys) => (this.next = keys),
      forgetNextKeys: () => (this.next = null),
    });
  }
}

class World {
  now = Date.UTC(2026, 11, 21, 12);
  env = testEnv();
  lost: string | null = null;
  before: Before = () => {};
  readonly app: ReturnType<typeof createApp>;
  owner = { id: "", cookie: "" };
  key = "";

  constructor(
    readonly store: NeuronpoolStore,
    readonly name: string,
  ) {
    const watched = new Proxy(store, {
      get: (target, name) => {
        const real = Reflect.get(target, name) as unknown;
        if (typeof real !== "function") return real;
        return (...args: unknown[]) => {
          const waiting = this.before(String(name), args);
          return waiting ? waiting.then(() => (real as Function).apply(target, args)) : (real as Function).apply(target, args);
        };
      },
    });
    this.app = createApp({ store: watched, jobs: new MemoryJobHub(), now: () => this.now });
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = new URL(String(input));
      const answer = await this.app.request(url.pathname + url.search, init as RequestInit, this.env);
      if (this.lost !== url.pathname) return answer;
      this.lost = null;
      throw new TypeError("fetch failed");
    });
  }

  static async open(store: NeuronpoolStore, name: string): Promise<World> {
    const world = new World(store, name);
    world.owner = await world.join(`owner@${name}.test`);
    await creditAccount(store, world.owner.id, 50_000_000, "credit_pack", `credit-${name}`, world.now);
    world.key = (await world.call("POST", "/v1/api-keys", {})).body.key;
    return world;
  }

  async join(email: string): Promise<{ id: string; cookie: string }> {
    const { cookie, body } = await signup(this.app, this.env, email);
    return { id: body.account.id, cookie };
  }

  async request(method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<Reply> {
    const res = await this.app.request(path, { method, headers: { "Content-Type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) }, this.env);
    const text = await res.text();
    return { status: res.status, body: text.startsWith("{") ? JSON.parse(text) : {} };
  }

  call(method: string, path: string, body?: unknown, cookie = this.owner.cookie): Promise<Reply> {
    return this.request(method, path, { Cookie: `neuronpool_session=${cookie}` }, body);
  }

  as(machine: Machine, method: string, path: string, body?: unknown): Promise<Reply> {
    return this.request(method, path, { Authorization: `Bearer ${machine.cfg.hostToken}` }, body);
  }

  async token(orgId?: string, cookie = this.owner.cookie): Promise<string> {
    return (await this.call("POST", "/v1/host-tokens", orgId ? { org_id: orgId } : {}, cookie)).body.token;
  }

  async machine(name: string, token?: string): Promise<Machine> {
    const machine = new Machine(name, token ?? (await this.token()));
    await machine.start();
    return machine;
  }

  ask(route = "self"): Promise<Reply> {
    return this.request("POST", "/v1/chat/completions", { Authorization: `Bearer ${this.key}`, "X-NeuronPool-Route": route }, { model: MODEL, messages: [{ role: "user", content: "a private question" }], max_tokens: 16 });
  }

  async lease(machine: Machine, tries = 100): Promise<Record<string, any> | null> {
    for (let turn = 0; turn < tries; turn += 1) {
      const { body } = await this.as(machine, "POST", "/v1/host/lease", { host_id: machine.id });
      if (body.job) return body.job;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    return null;
  }

  remove(machine: Machine): Promise<Reply> {
    return this.call("POST", `/v1/hosts/${machine.id}/revoke`);
  }
}

const refusal = (work: Promise<unknown>): Promise<string> => work.then(() => "accepted", (error: Error) => /"error":"(\w+)"/.exec(error.message)?.[1] ?? error.message);

let d1: D1Database;
let close: () => void;
beforeAll(async () => {
  ({ d1, close } = await startSqlite());
});
afterAll(() => close());
beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
});
afterEach(() => {
  vi.restoreAllMocks();
});

const STORES = [["memory", () => new MemoryNeuronpoolStore()], ["d1", () => new D1Store(d1)]] as const;
const RUNS = STORES.flatMap(([kind, make]) => SEEDS.map((seed) => [kind, seed, make] as const));

describe("a computer's keys and sign-in", () => {
  it.each(RUNS)("stay its own through restarts, rotations, lost replies and new sign-ins (%s, seed %i)", async (kind, seed, make) => {
    const random = seeded(seed);
    const world = await World.open(make(), `keys-${kind}-${seed}`);
    const mine = await world.machine("studio");
    const other = await world.machine("laptop");
    const id = mine.id;
    const stored = async () => (await world.store.getHost(id))!;
    for (let step = 0; step < 30; step += 1) {
      world.now += 60_000;
      const choice = Math.floor(random() * 6);
      const said = `seed ${seed} step ${step} choice ${choice}`;
      const before = await stored();
      if (choice === 0) {
        expect(await mine.start(), said).toBe(id);
        expect(await stored(), said).toMatchObject({ sign_pubkey: mine.keys.signPub, seal_pubkey: mine.keys.sealPub });
        expect(mine.next, said).toBeNull();
      } else if (choice === 1) {
        await mine.rotate();
        expect(await stored(), said).toMatchObject({ sign_pubkey: mine.keys.signPub, seal_pubkey: mine.keys.sealPub });
      } else if (choice === 2) {
        world.lost = "/v1/host/keys/rotate";
        await mine.rotate();
        world.lost = null;
        expect([mine.keys.signPub, mine.next?.signPub], said).toContain((await stored()).sign_pubkey);
      } else if (choice === 3) {
        mine.signIn(await world.token());
        expect(await mine.start(), said).toBe(id);
      } else {
        const body = { host_id: id, os: "linux", runner: "llamacpp", models: [MODEL] };
        const stranger = generateHostKeys();
        const tries = [
          {},
          { sign_pubkey: stranger.signPub, seal_pubkey: stranger.sealPub },
          { sign_pubkey: before.sign_pubkey, seal_pubkey: stranger.sealPub },
          { sign_pubkey: before.sign_pubkey, seal_pubkey: before.seal_pubkey },
          { sign_pubkey: before.sign_pubkey, seal_pubkey: before.seal_pubkey, build_hash: "dev", build_nonce: "n", build_sig: Buffer.alloc(64, 7).toString("base64") },
        ];
        const shown = tries[Math.floor(random() * tries.length)]!;
        expect(await world.as(other, "POST", "/v1/host/register", { ...body, ...shown }), said).toMatchObject({ status: 409, body: { error: "keys_changed" } });
        expect(await stored(), said).toEqual(before);
      }
    }
    await mine.start();
    expect(await stored()).toMatchObject({ sign_pubkey: mine.keys.signPub, seal_pubkey: mine.keys.sealPub, account_id: world.owner.id });
  });

  it.each(STORES)("come back as a new computer only after its owner signs in on it again (%s)", async (kind, make) => {
    const world = await World.open(make(), `back-${kind}`);
    const lost = await world.machine("lost-keys");
    const first = lost.id;
    lost.keys = generateHostKeys();
    expect(await refusal(lost.start())).toBe("keys_changed");
    lost.signIn(await world.token());
    expect(await lost.start()).not.toBe(first);

    const removed = await world.machine("removed");
    const old = removed.id;
    expect((await world.remove(removed)).status).toBe(200);
    expect(await refusal(removed.start())).toBe("unauthorized");
    removed.signIn(await world.token());
    expect(await removed.start()).not.toBe(old);

    const moved = await world.machine("sold");
    const theirs = moved.id;
    const buyer = await world.join(`buyer@back-${kind}.test`);
    moved.signIn(await world.token(undefined, buyer.cookie));
    expect(await moved.start()).not.toBe(theirs);
    expect((await world.store.getHost(theirs))!.account_id).toBe(world.owner.id);
    expect((await world.store.getHost(moved.id))!.account_id).toBe(buyer.id);
  });

  it.each(STORES)("end when it is removed, with the answer it was writing (%s)", async (kind, make) => {
    const world = await World.open(make(), `remove-${kind}`);
    const gone = await world.machine("gone");
    const asking = world.ask();
    const job = (await world.lease(gone))!;
    expect((await world.as(gone, "POST", `/v1/host/jobs/${job.id}/push`, { content: "half " })).status).toBe(200);
    const stays = await world.machine("stays");
    expect((await world.remove(gone)).status).toBe(200);
    for (const [path, body] of [
      [`/v1/host/jobs/${job.id}/push`, { content: "more" }],
      [`/v1/host/jobs/${job.id}/complete`, { result: { choices: [{ message: { role: "assistant", content: "from a removed computer" } }] }, usage: { prompt_tokens: 1, completion_tokens: 1 } }],
      ["/v1/host/heartbeat", { host_id: gone.id }],
      ["/v1/host/register", { os: "linux", runner: "llamacpp", models: [MODEL] }],
    ] as const) expect((await world.as(gone, "POST", path, body)).status, path).toBe(401);
    expect((await world.as(stays, "POST", "/v1/host/heartbeat", { host_id: stays.id })).status).toBe(200);
    expect((await world.store.getJob(job.id))?.status).not.toBe("completed");

    const shared = await world.token();
    const [one, two] = [await world.machine("one", shared), await world.machine("two", shared)];
    await world.store.updateJob(job.id, { status: "running", host_id: one.id }, world.now);
    expect((await world.remove(one)).status).toBe(200);
    expect(await world.as(one, "POST", `/v1/host/jobs/${job.id}/push`, { content: "more" })).toMatchObject({ status: 403, body: { error: "host_revoked" } });
    expect((await world.as(two, "POST", "/v1/host/heartbeat", { host_id: two.id })).status).toBe(200);
    expect((await world.remove(two)).status).toBe(200);
    expect((await world.as(two, "GET", "/v1/pools")).status).toBe(401);

    const org = (await world.call("POST", "/v1/orgs", { name: `Fleet ${kind}` })).body.org.id;
    const fleet = await world.token(org);
    const rack = await world.machine("rack", fleet);
    expect((await world.remove(rack)).status).toBe(200);
    expect(await world.machine("next-rack", fleet)).toMatchObject({ name: "next-rack" });
    await world.store.updateJob(job.id, { status: "failed", error: "stopped" }, world.now);
    void asking.catch(() => {});
  });

  it.each(STORES)("are not brought back by a write that began before it was removed (%s)", async (kind, make) => {
    const world = await World.open(make(), `late-${kind}`);
    const slow: Record<string, (machine: Machine) => Promise<unknown>> = {
      upsertHost: (machine) => refusal(machine.start()),
      heartbeat: (machine) => machine.client.heartbeat(machine.id, [MODEL]),
      setHostFields: (machine) => world.call("POST", `/v1/hosts/${machine.id}/sell-idle`, { sell_idle: true }),
    };
    for (const [write, act] of Object.entries(slow)) {
      const machine = await world.machine(write);
      let once = false;
      world.before = async (name) => {
        if (name !== write || once) return;
        once = true;
        await world.store.revokeHost(machine.id, world.owner.id, world.now);
      };
      await act(machine);
      world.before = () => {};
      expect(once, write).toBe(true);
      expect(await world.store.getHost(machine.id), write).toMatchObject({ revoked_at: world.now, last_heartbeat_at: null, sell_idle: 0 });
      expect((await world.ask()).status, write).toBe(503);
    }

    const sharing = await world.machine("sharing");
    await world.call("POST", `/v1/hosts/${sharing.id}/sell-idle`, { sell_idle: true });
    world.before = async (name) => {
      if (name === "upsertHost") await world.store.setHostFields(sharing.id, { sell_idle: 0 }, world.now);
    };
    await sharing.start();
    expect((await world.store.getHost(sharing.id))!.sell_idle).toBe(0);
  });

  it.each(STORES)("decide who reads a question when the chosen computer cannot seal it (%s)", async (kind, make) => {
    const world = await World.open(make(), `plain-${kind}`);
    const token = await world.token(undefined, (await world.join(`maker@plain-${kind}.test`)).cookie);
    const plain = (await world.request("POST", "/v1/host/register", { Authorization: `Bearer ${token}` }, { os: "linux", hostname: "plain", runner: "llamacpp", models: [MODEL], sell_idle: true })).body.host.id as string;
    const asking = world.ask("public");
    let job = null;
    for (let turn = 0; turn < 200 && !job; turn += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      const [line] = await world.store.listJobsForAccount(world.owner.id, 0, 1);
      job = line ? await world.store.getJob(line.id) : null;
    }
    expect(job).toMatchObject({ assigned_host_id: plain, status: "queued" });
    const stranger = await world.join(`stranger@plain-${kind}.test`);
    const nosy = new Machine("nosy", await world.token(undefined, stranger.cookie));
    await nosy.start();
    await world.store.setHostFields(nosy.id, { sell_idle: 1 }, world.now);
    expect(await world.lease(nosy, 5)).toBeNull();
    const auth = { Authorization: `Bearer ${token}` };
    expect((await world.request("POST", "/v1/host/lease", auth, { host_id: plain })).body.job.id).toBe(job!.id);
    expect((await world.request("POST", `/v1/host/jobs/${job!.id}/complete`, auth, { result: { choices: [{ message: { role: "assistant", content: "ok" } }] }, usage: { prompt_tokens: 1, completion_tokens: 1 } })).status).toBe(200);
    expect((await asking).status).toBe(200);
  });

  it.each(STORES)("open only what a computer needs (%s)", async (kind, make) => {
    const world = await World.open(make(), `reach-${kind}`);
    const machine = await world.machine("desk");
    const pool = (await world.call("POST", "/v1/pools", { name: "Desk" })).body.pool.id;
    for (const role of ["admin", "member"]) expect((await world.call("POST", `/v1/pools/${pool}/invites`, { role })).status).toBe(201);
    expect((await world.call("GET", `/v1/pools/${pool}/invites`)).body.invites.map((invite: { role: string }) => invite.role).sort()).toEqual(["admin", "member"]);
    expect((await world.as(machine, "GET", `/v1/pools/${pool}/invites`)).body.invites.map((invite: { role: string }) => invite.role)).toEqual(["member"]);
    for (const [method, path] of [["GET", "/v1/usage"], ["GET", `/v1/pools/${pool}/export`], ["POST", "/v1/pools/import"], ["POST", "/v1/trainings"], ["GET", "/v1/trainings"]] as const) {
      expect((await world.as(machine, method, path, method === "POST" ? {} : undefined)).status, `${method} ${path}`).toBe(401);
    }
    expect((await world.as(machine, "GET", "/v1/host/earnings")).status).toBe(200);
  });
});

describe("a computer asking for work over and over", () => {
  it.each(SEEDS)("is noted at most every ten seconds and never looks away (seed %i)", async (seed) => {
    const random = seeded(seed);
    const env = testEnv();
    const store = new MemoryNeuronpoolStore();
    let now = Date.UTC(2026, 11, 22);
    const app = createApp({ store, jobs: new MemoryJobHub(), now: () => now });
    const { body } = await signup(app, env);
    const token = randomToken("ht-neuronpool-");
    await store.createHostToken({ id: "t", account_id: body.account.id, prefix: token.slice(0, 16), token_hash: await sha256Hex(token), created_at: now });
    await store.upsertHost({ id: "box", account_id: body.account.id, os: "linux", hostname: "box", runner: "llamacpp", models_json: "[]", last_heartbeat_at: now, created_at: now, updated_at: now } as never);
    const noted: number[] = [];
    const heartbeat = store.heartbeat.bind(store);
    store.heartbeat = async (id, at) => {
      noted.push(at);
      return heartbeat(id, at);
    };
    for (let ask = 0; ask < 60; ask += 1) {
      now += random() < 0.05 ? -30_000 : Math.floor(random() * 6_000);
      const res = await app.request("/v1/host/lease", { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ host_id: "box" }) }, env);
      expect(res.status).toBe(200);
      const seen = (await store.getHost("box"))!.last_heartbeat_at!;
      expect(now - seen).toBeLessThan(10_000);
      expect(seen).toBeLessThanOrEqual(now);
    }
    expect(noted.every((at, index) => index === 0 || at < noted[index - 1]! || at - noted[index - 1]! >= 10_000)).toBe(true);
    expect(noted.length).toBeGreaterThan(5);
    expect(noted.length).toBeLessThan(40);
  });
});
