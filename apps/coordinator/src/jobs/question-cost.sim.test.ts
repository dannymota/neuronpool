import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Miniflare } from "miniflare";
import { createApp } from "../app";
import { MemoryJobHub } from "./job-hub";
import { D1Store } from "../storage/d1-store";
import { startD1 } from "../test-d1";
import { signup, testEnv } from "../test-helpers";

type Tally = { statements: number; rowsRead: number; rowsWritten: number; bySql: Map<string, number>; order: string[] };

const fresh = (): Tally => ({ statements: 0, rowsRead: 0, rowsWritten: 0, bySql: new Map(), order: [] });

const QUIET_MS = 25;

class Rounds {
  on = false;
  count = 0;
  readonly ran: Array<{ round: number; sql: string }> = [];
  private parked: Array<() => Promise<() => void>> = [];
  private timer: ReturnType<typeof setTimeout> | undefined;

  run<T>(sql: string, call: () => Promise<T>): Promise<T> {
    if (!this.on) return call();
    return new Promise<T>((resolve, reject) => {
      this.parked.push(async () => {
        this.ran.push({ round: this.count, sql });
        return call().then(
          (value) => () => resolve(value),
          (error) => () => reject(error),
        );
      });
      clearTimeout(this.timer);
      this.timer = setTimeout(() => void this.release(), QUIET_MS);
    });
  }

  private async release(): Promise<void> {
    this.count += 1;
    const round = this.parked;
    this.parked = [];
    for (const land of await Promise.all(round.map((call) => call()))) land();
  }

  begin(on: boolean): void {
    this.on = on;
    this.count = 0;
    this.ran.length = 0;
  }

  until(piece: string): number {
    return Math.max(0, ...this.ran.filter(({ sql }) => sql.includes(piece)).map(({ round }) => round));
  }
}

function counted(d1: D1Database, tally: () => Tally, rounds: Rounds): D1Database {
  const real = new WeakMap<object, { stmt: D1PreparedStatement; sql: string }>();
  const note = (sql: string, meta: { rows_read?: number; rows_written?: number } | undefined) => {
    const t = tally();
    t.statements += 1;
    t.rowsRead += meta?.rows_read ?? 0;
    t.rowsWritten += meta?.rows_written ?? 0;
    if (process.env.SIM_TRACE) {
      const from = (new Error().stack ?? "").split("\n").filter((line) => line.includes("/apps/coordinator/src/") && !line.includes("/storage/") && !line.includes(".sim.test.")).slice(0, 3).map((line) => line.replace(/^.*\/apps\/coordinator\/src\//, "").replace(/\)$/, "").replace(/:\d+$/, ""));
      t.order.push(`${sql.replace(/\s+/g, " ").trim().slice(0, 44)}  <-  ${from.join(" < ")}`);
    }
    const key = sql.replace(/\s+/g, " ").trim().slice(0, 70);
    t.bySql.set(key, (t.bySql.get(key) ?? 0) + 1);
  };
  const wrap = (stmt: D1PreparedStatement, sql: string): D1PreparedStatement => {
    const proxy = new Proxy(stmt, {
      get(target, name) {
        if (name === "bind") return (...args: unknown[]) => wrap(target.bind(...args), sql);
        if (name === "first")
          return async (column?: string) => {
            const res = await rounds.run(sql, () => target.all());
            note(sql, res.meta as never);
            const row = (res.results?.[0] ?? null) as Record<string, unknown> | null;
            return column ? (row ? row[column] ?? null : null) : row;
          };
        if (name === "all" || name === "run")
          return async () => {
            const res = await rounds.run(sql, () => (target as never as Record<string, () => Promise<D1Result>>)[name as string]!());
            note(sql, res.meta as never);
            return res;
          };
        if (name === "raw")
          return async (opts?: unknown) => {
            note(sql, undefined);
            return target.raw(opts as never);
          };
        const value = Reflect.get(target, name);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    real.set(proxy, { stmt, sql });
    return proxy;
  };
  return new Proxy(d1, {
    get(target, name) {
      if (name === "prepare") return (sql: string) => wrap(target.prepare(sql), sql);
      if (name === "batch")
        return async (stmts: D1PreparedStatement[]) => {
          const results = await rounds.run(stmts.map((s) => real.get(s)?.sql).join(" ; "), () => target.batch(stmts.map((s) => real.get(s)?.stmt ?? s)));
          for (const res of results) note("(batch)", res.meta as never);
          return results;
        };
      const value = Reflect.get(target, name);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

let mf: Miniflare;
let d1: D1Database;

beforeAll(async () => {
  ({ mf, d1 } = await startD1());
}, 60_000);

afterAll(async () => {
  await mf.dispose();
});

type Waits = { asked: number; handed: number; answered: number };

const EMBED = "nomic-embed-text";

let worlds = 0;

async function world(extraComputers: number) {
  let now = Date.UTC(2026, 11, 17, 12);
  let tally = fresh();
  const rounds = new Rounds();
  const store = new D1Store(counted(d1, () => tally, rounds));
  const plain = new D1Store(d1);
  const env = testEnv({});
  const app = createApp({ store, jobs: new MemoryJobHub(), now: () => now });
  const tag = `w${++worlds}`;
  const buyer = await signup(app, env, `buyer-${tag}@example.com`);
  const owner = await signup(app, env, `owner-${tag}@example.com`);
  await plain.insertLedger({ id: `fund-${tag}`, account_id: buyer.body.account.id, amount_microusd: 50_000_000, reason: "credit_pack", job_id: null, idempotency_key: `fund-${tag}`, created_at: now });
  const keyRes = await app.request("/v1/api-keys", { method: "POST", headers: { "Content-Type": "application/json", Cookie: `neuronpool_session=${buyer.cookie}` }, body: "{}" }, env);
  const { key } = (await keyRes.json()) as { key: string };
  const computer = async (cookie: string, models: string[]) => {
    const made = await app.request("/v1/host-tokens", { method: "POST", headers: { "Content-Type": "application/json", Cookie: `neuronpool_session=${cookie}` }, body: "{}" }, env);
    const { token } = (await made.json()) as { token: string };
    const reg = await app.request("/v1/host/register", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ os: "linux", hostname: "desk", models }) }, env);
    const signedUp = (await reg.json()) as { host: { id: string } };
    expect([made.status, reg.status, signedUp]).toMatchObject([200, 200, { host: { id: expect.any(String) } }]);
    const { host } = signedUp;
    await d1.prepare("UPDATE hosts SET trust_level='software', probation=0, quarantined=0, reputation=80, sell_idle=1 WHERE id=?").bind(host.id).run();
    return { id: host.id, token };
  };
  const answering = await computer(owner.cookie, [EMBED]);
  const mine = await computer(buyer.cookie, [EMBED]);
  const poolId = `pool-${tag}`;
  await plain.createPool({ id: poolId, owner_account_id: buyer.body.account.id, name: "Garage", routing_mode: "pool", allow_public_spend: 0, created_at: now, updated_at: now });
  await plain.addPoolMember({ pool_id: poolId, account_id: buyer.body.account.id, role: "owner", created_at: now });
  await plain.addPoolHost(poolId, mine.id, now);
  for (let index = 0; index < extraComputers; index += 1) await computer(owner.cookie, ["llama-3.1-8b-instruct"]);
  const hostCall = (c: { id: string; token: string }, path: string, body: unknown, extra: Record<string, string> = {}) =>
    app.request(path, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${c.token}`, ...extra }, body: JSON.stringify(body) }, env);

  async function question(route: "public" | "self" | "pool", texts = 1, paced = false): Promise<{ status: number; waits: Waits; tally: Tally; vectors: number; first: unknown; charged: Array<{ reason: string; amount_microusd: number }> }> {
    now += 1_000;
    const c = route === "public" ? answering : mine;
    await plain.hostLeft((route === "public" ? mine : answering).id, now);
    tally = fresh();
    await hostCall(c, "/v1/host/heartbeat", { host_id: c.id });
    tally = fresh();
    rounds.begin(paced);
    const ask = app.request(
      "/v1/embeddings",
      { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}`, "X-NeuronPool-Route": route }, body: JSON.stringify({ model: EMBED, input: texts === 1 ? "the quick brown fox" : Array.from({ length: texts }, (_, i) => `text number ${i}`) }) },
      env,
    );
    let jobId: string | null = null;
    for (let wait = 0; wait < 400 && !jobId; wait += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      const row = await d1.prepare("SELECT id FROM jobs WHERE status='queued' ORDER BY created_at DESC LIMIT 1").first<{ id: string }>();
      jobId = row?.id ?? null;
    }
    expect(jobId).not.toBeNull();
    const asked = rounds.until("INSERT INTO jobs");
    if (process.env.SIM_WAITS && paced) console.log(route, "asking", rounds.ran.map((r) => `${r.round} ${r.sql.replace(/\s+/g, " ").slice(0, 100)}`).join("\n"));
    rounds.begin(paced);
    const lease = await hostCall(c, "/v1/host/lease", { host_id: c.id });
    const leased = await lease.text();
    const handed = rounds.count;
    const { job } = JSON.parse(leased) as { job: { id: string; attempt: number } | null };
    expect(job?.id, `${lease.status} ${leased.slice(0, 300)} ${JSON.stringify(await d1.prepare("SELECT status, host_id, assigned_host_id, substr(request_json, 1, 60) AS r FROM jobs WHERE id = ?").bind(jobId).first())} ${JSON.stringify(await d1.prepare("SELECT models_json, sell_idle, quarantined, unverifiable, revoked_at, max_concurrency, last_heartbeat_at, paused_at FROM hosts WHERE id = ?").bind(c.id).first())} ${now}`).toBe(jobId);
    rounds.begin(paced);
    let answered = 0;
    void Promise.resolve(ask).then(() => (answered = rounds.count));
    const done = await hostCall(
      c,
      `/v1/host/jobs/${job!.id}/complete`,
      { result: { object: "list", data: Array.from({ length: texts }, (_, index) => ({ object: "embedding", embedding: [0.1, 0.2, 0.3], index })), usage: { prompt_tokens: 5 * texts, total_tokens: 5 * texts } }, usage: { prompt_tokens: 5 * texts, completion_tokens: 0 } },
      { "X-NeuronPool-Host-Id": c.id, "X-NeuronPool-Attempt": String(job!.attempt) },
    );
    expect(done.status).toBe(200);
    const res = await ask;
    const waits = { asked, handed, answered };
    if (process.env.SIM_WAITS && paced) console.log(route, JSON.stringify(waits), rounds.ran.map((r) => `${r.round} ${r.sql.replace(/\s+/g, " ").slice(0, 100)}`).join("\n"));
    rounds.begin(false);
    const body = (await res.json()) as { data?: Array<{ embedding: number[] }> };
    const charged = (await d1.prepare("SELECT reason, amount_microusd FROM ledger_entries WHERE job_id = ? ORDER BY created_at, reason").bind(job!.id).all<{ reason: string; amount_microusd: number }>()).results ?? [];
    return { status: res.status, waits, tally, vectors: body.data?.length ?? 0, first: body.data?.[0]?.embedding, charged };
  }
  async function visit(path: string): Promise<{ status: number; statements: number; rounds: number; rowsRead: number }> {
    tally = fresh();
    rounds.begin(true);
    const res = await app.request(path, { headers: { Cookie: `neuronpool_session=${buyer.cookie}`, Accept: "text/html" } }, env);
    await res.text();
    const spent = { status: res.status, statements: tally.statements, rounds: rounds.count, rowsRead: tally.rowsRead };
    if (process.env.SIM_WAITS) console.log(path, JSON.stringify(spent), rounds.ran.map((r) => `${r.round} ${r.sql.replace(/\s+/g, " ").slice(0, 100)}`).join("\n"));
    rounds.begin(false);
    return spent;
  }
  return { question, visit };
}

const BUDGET = {
  paidSmall: { statements: 36, rowsWritten: 45, jobReads: 2 },
  ownSmall: { statements: 25, rowsWritten: 26, jobReads: 2 },
  paidBig: { statements: 36, rowsWritten: 45, jobReads: 2 },
  ownBig: { statements: 25, rowsWritten: 26, jobReads: 2 },
  grouped: { statements: 36, rowsWritten: 45, jobReads: 2 },
};

const WAITS: Record<"paid" | "own" | "pool", Waits> = {
  paid: { asked: 5, handed: 2, answered: 4 },
  own: { asked: 5, handed: 2, answered: 4 },
  pool: { asked: 7, handed: 2, answered: 4 },
};

const PAGES = {
  "/dashboard": { statements: 14, rounds: 4 },
  "/dashboard/machines": { statements: 10, rounds: 3 },
  "/dashboard/earnings": { statements: 6, rounds: 2 },
  "/dashboard/pools": { statements: 7, rounds: 2 },
  "/dashboard/usage": { statements: 9, rounds: 3 },
  "/dashboard/settings": { statements: 9, rounds: 2 },
  "/playground": { statements: 10, rounds: 4 },
};

type Run = Awaited<ReturnType<Awaited<ReturnType<typeof world>>["question"]>>;

function cost(runs: Run[]) {
  const most = (pick: (t: Tally) => number) => Math.max(...runs.map((run) => pick(run.tally)));
  const last = runs.at(-1)!.tally;
  const times = (start: string) => [...last.bySql.entries()].filter(([sql]) => sql.startsWith(start)).reduce((sum, [, count]) => sum + count, 0);
  const breakdown = [...last.bySql.entries()].sort((a, b) => b[1] - a[1]).map(([sql, count]) => `${count}x ${sql}`);
  return { statements: most((t) => t.statements), rowsRead: most((t) => t.rowsRead), rowsWritten: most((t) => t.rowsWritten), times, breakdown };
}

describe("database work for one question", () => {
  beforeEach(() => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("stays within a fixed budget however many computers the network has", async () => {
    const small = await world(0);
    const paidSmall: Run[] = [];
    for (let i = 0; i < 3; i += 1) paidSmall.push(await small.question("public"));
    const ownSmall: Run[] = [];
    for (let i = 0; i < 3; i += 1) ownSmall.push(await small.question("self"));
    const waits = { paid: (await small.question("public", 1, true)).waits, own: (await small.question("self", 1, true)).waits, pool: (await small.question("pool", 1, true)).waits };
    expect(waits).toEqual(WAITS);
    const big = await world(Number(process.env.SIM_COMPUTERS ?? 60));
    const paidBig: Run[] = [];
    for (let i = 0; i < 3; i += 1) paidBig.push(await big.question("public"));
    const ownBig: Run[] = [];
    for (let i = 0; i < 3; i += 1) ownBig.push(await big.question("self"));
    const grouped = [await big.question("public", 256)];
    const all = { paidSmall: cost(paidSmall), ownSmall: cost(ownSmall), paidBig: cost(paidBig), ownBig: cost(ownBig), grouped: cost(grouped) };
    const story = JSON.stringify(all, null, 1);
    if (process.env.SIM_SHOW) console.log(story);
    if (process.env.SIM_TRACE) console.log(`TRACE paid\n${paidBig.at(-1)!.tally.order.join("\n")}\nTRACE own\n${ownBig.at(-1)!.tally.order.join("\n")}\nTRACE end`);
    for (const runs of [paidSmall, ownSmall, paidBig, ownBig, grouped]) expect(runs.map((run) => run.status), story).toEqual(runs.map(() => 200));
    expect(grouped[0]!.vectors, story).toBe(256);
    expect(paidSmall[0]!.charged.length, story).toBeGreaterThan(0);
    expect(ownSmall[0]!.charged, story).toEqual([]);
    for (const [name, budget] of Object.entries(BUDGET) as Array<[keyof typeof BUDGET, (typeof BUDGET)[keyof typeof BUDGET]]>) {
      expect(all[name].statements, `${name} statements\n${story}`).toBeLessThanOrEqual(budget.statements);
      expect(all[name].rowsWritten, `${name} rows written\n${story}`).toBeLessThanOrEqual(budget.rowsWritten);
      expect(all[name].times("SELECT * FROM jobs WHERE id = ?"), `${name} job reads\n${story}`).toBeLessThanOrEqual(budget.jobReads);
    }
    for (const name of Object.keys(BUDGET) as Array<keyof typeof BUDGET>) expect(all[name].times("SELECT * FROM hosts ORDER BY created_at DESC"), `${name}\n${story}`).toBe(0);
    expect(all.paidBig.statements, story).toBeLessThanOrEqual(all.paidSmall.statements + 1);
    expect(all.ownBig.rowsRead, story).toBeLessThanOrEqual(all.ownSmall.rowsRead + 4);
    expect(all.grouped.statements, story).toBeLessThanOrEqual(all.paidBig.statements);
  }, 240_000);

  it("loads each signed-in page with a fixed amount of work however many computers the network has", async () => {
    const pages = ["/dashboard", "/dashboard/machines", "/dashboard/earnings", "/dashboard/pools", "/dashboard/usage", "/dashboard/settings", "/playground"];
    const seen: Record<string, unknown> = {};
    const small = await world(0);
    const big = await world(Number(process.env.SIM_COMPUTERS ?? 60));
    for (const path of pages) {
      const [few, many] = [await small.visit(path), await big.visit(path)];
      expect([path, many.status, many.statements]).toEqual([path, 200, few.statements]);
      seen[path] = { statements: many.statements, rounds: many.rounds };
    }
    if (process.env.SIM_SHOW) for (const [path, work] of Object.entries(seen)) console.log(path, JSON.stringify(work));
    expect(seen).toEqual(PAGES);
  }, 240_000);
});
