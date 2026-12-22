import { expect } from "vitest";

import { createApp } from "../app";
import { MemoryJobHub } from "../jobs/job-hub";
import type { NeuronpoolStore } from "../storage/store";
import { signup, testEnv } from "../test-helpers";

export const START = Date.UTC(2026, 11, 17, 9);
export const MODEL = "neuronpool-tiny-chat";
export const JSON_TYPE = { "Content-Type": "application/json" };

export type Person = { id: string; cookie: string; computer: string; token: string };

export class PoolWorld {
  now = START;
  env = testEnv({ POOL_LIMITS: "off" });
  hub = new MemoryJobHub();
  app: ReturnType<typeof createApp>;
  poolId = "";
  invite = "";
  people: Person[] = [];
  members = new Set<string>();
  sharing = new Set<string>();
  left = new Set<string>();

  constructor(
    readonly store: NeuronpoolStore,
    readonly name: string,
  ) {
    this.app = createApp({ store, jobs: this.hub, now: () => this.now });
  }

  async call(method: string, path: string, auth: Record<string, string>, body?: unknown): Promise<{ status: number; body: Record<string, any> }> {
    const res = await this.app.request(path, { method, headers: { ...JSON_TYPE, ...auth }, body: body === undefined ? undefined : JSON.stringify(body) }, this.env);
    const text = await res.text();
    return { status: res.status, body: text.startsWith("{") ? JSON.parse(text) : {} };
  }

  as(person: Person) {
    return { Cookie: `neuronpool_session=${person.cookie}` };
  }

  async register(person: Person, poolId?: string) {
    const made = await this.call("POST", "/v1/host/register", { Authorization: `Bearer ${person.token}` }, { host_id: person.computer || undefined, os: "linux", hostname: person.id, runner: "llamacpp", models: [MODEL], pool_id: poolId });
    expect(made.status).toBe(200);
    person.computer = made.body.host.id;
  }

  async start(count: number) {
    for (let index = 0; index < count; index += 1) {
      const { cookie, body } = await signup(this.app, this.env, `${this.name}-${index}@example.com`);
      const person: Person = { id: body.account.id, cookie, computer: "", token: "" };
      person.token = (await this.call("POST", "/v1/host-tokens", this.as(person), {})).body.token;
      this.people.push(person);
      await this.register(person);
    }
    const owner = this.people[0]!;
    this.poolId = (await this.call("POST", "/v1/pools", this.as(owner), { name: "Simulated" })).body.pool.id;
    await this.link();
    this.members.add(owner.id);
  }

  async link() {
    this.invite = (await this.call("POST", `/v1/pools/${this.poolId}/invites`, this.as(this.people[0]!), { role: "member" })).body.invite.code;
  }

  async act(person: Person, choice: number) {
    const owner = this.people[0]!;
    const member = this.members.has(person.id);
    const pool = `/v1/pools/${this.poolId}`;
    if (choice === 0) {
      if (this.left.has(person.id)) {
        expect((await this.call("POST", "/v1/pools/join", this.as(person), { code: this.invite })).status).toBe(410);
        this.now += 1;
        await this.link();
        this.left.clear();
      }
      expect((await this.call("POST", "/v1/pools/join", this.as(person), { code: this.invite })).status).toBe(200);
      this.members.add(person.id);
    } else if (choice === 1 && person !== owner) {
      expect((await this.call("DELETE", `${pool}/members/${person.id}`, this.as(person))).status).toBe(member ? 200 : 404);
      this.drop(person);
    } else if (choice === 2 && person !== owner) {
      expect((await this.call("DELETE", `${pool}/members/${person.id}`, this.as(owner))).status).toBe(member ? 200 : 404);
      this.drop(person);
    } else if (choice === 3) {
      expect((await this.call("POST", `${pool}/hosts`, this.as(person), { host_id: person.computer })).status).toBe(member ? 200 : 404);
      if (member) this.sharing.add(person.computer);
    } else if (choice === 4) {
      const shared = this.sharing.has(person.computer);
      expect((await this.call("DELETE", `${pool}/hosts/${person.computer}`, this.as(person))).status).toBe(member && shared ? 200 : 404);
      if (member) this.sharing.delete(person.computer);
    } else if (choice === 5) {
      const shared = this.sharing.has(person.computer);
      expect((await this.call("DELETE", `${pool}/hosts/${person.computer}`, this.as(owner))).status).toBe(shared ? 200 : 404);
      this.sharing.delete(person.computer);
    } else if (choice === 6) {
      await this.register(person, this.poolId);
    }
  }

  private drop(person: Person) {
    if (this.members.has(person.id)) this.left.add(person.id);
    this.members.delete(person.id);
    this.sharing.delete(person.computer);
  }

  async check() {
    const detail = await this.call("GET", `/v1/pools/${this.poolId}`, this.as(this.people[0]!));
    expect(detail.body.members.map((row: { account_id: string }) => row.account_id).sort()).toEqual([...this.members].sort());
    expect(detail.body.hosts.map((row: { id: string }) => row.id).sort()).toEqual([...this.sharing].sort());
  }

  async queue(jobId: string, billable: 0 | 1 = 0) {
    await this.store.createJob({
      id: jobId,
      buyer_account_id: this.people[0]!.id,
      host_id: null,
      model: MODEL,
      status: "queued",
      stream: 0,
      request_json: "{}",
      result_json: null,
      prompt_tokens: null,
      completion_tokens: null,
      gross_microusd: null,
      lease_expires_at: null,
      error: null,
      created_at: this.now,
      updated_at: this.now,
      completed_at: null,
      pool_id: this.poolId,
      billable,
    });
  }

  async ask(jobId: string) {
    await this.queue(jobId);
    for (const person of this.people) {
      await this.call("POST", "/v1/host/heartbeat", { Authorization: `Bearer ${person.token}` }, { host_id: person.computer });
      const lease = await this.call("POST", "/v1/host/lease", { Authorization: `Bearer ${person.token}` }, { host_id: person.computer });
      if (lease.body.job?.id === jobId) {
        expect(this.sharing.has(person.computer)).toBe(true);
        await this.store.updateJob(jobId, { status: "completed" }, this.now);
        return;
      }
    }
    expect(this.sharing.size).toBe(0);
    await this.store.updateJob(jobId, { status: "expired" }, this.now);
  }
}
