import { OFFLINE_AFTER_MS } from "@neuronpool/shared";
import { describe, expect, it } from "vitest";
import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import { startSqlite } from "../test-d1";
import { makeApp, seeded, signup } from "../test-helpers";
import type { Host, HostModel, Job } from "../types";

const NOW = Date.UTC(2026, 11, 22, 9);
const SEEDS = Array.from({ length: Number(process.env.SIM_SEEDS ?? 8) }, (_, at) => 9_101 + at);
const MODEL = "llama-3.2-1b-instruct";

const viewOf = (page: string) => JSON.parse(/<script[^>]*type="application\/json"[^>]*>([\s\S]*?)<\/script>/.exec(page)![1]!);
const propsOf = (page: string) => {
  const view = viewOf(page);
  return view.props ?? view;
};

describe("the Usage page of someone who asks a lot", () => {
  it.each(SEEDS)("reaches every question of the last 30 days once, page by page (seed %i)", async (seed) => {
    const random = seeded(seed);
    const { app, env, store } = makeApp({ now: () => NOW });
    const { cookie, body } = await signup(app, env, `asks-${seed}@example.com`);
    const other = await signup(app, env, `other-${seed}@example.com`);
    const count = Math.floor(random() * 180);
    const mine: string[] = [];
    for (let at = 0; at < count; at += 1) {
      const age = random() < 0.1 ? 31 * 86_400_000 : Math.floor(random() * 40) * 60_000;
      const asked = random() < 0.1 ? other.body.account.id : body.account.id;
      const id = `job-${seed}-${Math.floor(random() * 1e9)}`;
      await store.createJob({ id, buyer_account_id: asked, host_id: null, status: "completed", model: MODEL, stream: 0, request_json: "{}", result_json: null, error: null, prompt_tokens: 1, completion_tokens: 1, gross_microusd: 0, lease_expires_at: null, created_at: NOW - age, updated_at: NOW - age, completed_at: NOW - age } as Job);
      if (asked === body.account.id && age < 30 * 86_400_000) mine.push(id);
    }
    const seen: string[] = [];
    let next: string | null = "/dashboard/usage";
    for (let page = 0; next && page < 10; page += 1) {
      const res = await app.request(next, { headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
      expect(res.status).toBe(200);
      const props: { jobs: { id: string }[]; older: string | null; paged: boolean } = propsOf(await res.text());
      expect(props.paged).toBe(page > 0);
      seen.push(...props.jobs.map((job) => job.id));
      next = props.older;
    }
    expect(new Set(seen).size).toBe(seen.length);
    expect([...seen].sort()).toEqual([...mine].sort());
  });
});

describe("asking the network with credits", () => {
  it("shows each model's price before anything is sent", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const seller = await signup(app, env, "sells@example.com");
    const buyer = await signup(app, env, "buys@example.com");
    await store.upsertHost({ id: "shop", account_id: seller.body.account.id, os: "linux", hostname: "shop", runner: "llamacpp", models_json: JSON.stringify([MODEL]), resident_models_json: JSON.stringify([MODEL]), sell_idle: 1, probation: 0, reputation: 90, trust_level: "software", last_heartbeat_at: NOW, created_at: NOW, updated_at: NOW } as unknown as Host);
    await store.insertLedger({ id: "pack", account_id: buyer.body.account.id, amount_microusd: 5_000_000, reason: "credit_pack", job_id: null, idempotency_key: "pack", created_at: NOW });
    const res = await app.request("/v1/ask/places", { headers: { Cookie: `neuronpool_session=${buyer.cookie}` } }, env);
    const { places } = (await res.json()) as { places: { kind: string; models: string[]; prices?: Record<string, string> }[] };
    const network = places.find((place) => place.kind === "anyone")!;
    expect(network.models).toContain(MODEL);
    for (const model of network.models) expect(network.prices![model]).toMatch(/^\$\d+\.\d\d$/);
    const page = await (await app.request("/playground", { headers: { Cookie: `neuronpool_session=${buyer.cookie}` } }, env)).text();
    expect(page).toContain(`1,000 Answers for ${network.prices![MODEL]}`);
    expect(page).toContain('id="ask-place"');
  });
});

describe("the size of a version a computer makes itself", () => {
  it("becomes the real one once made, and nobody can change a published one", async () => {
    const { d1, close } = await startSqlite();
    for (const store of [new D1Store(d1), new MemoryNeuronpoolStore()]) {
      const owner = await store.createAccount("makes@example.com", "x", NOW);
      await store.upsertHost({ id: "h", account_id: owner.id, os: "linux", hostname: "h", runner: "llamacpp", models_json: "[]", last_heartbeat_at: NOW, created_at: NOW, updated_at: NOW } as Host);
    const base = { host_id: "h", alias: null, name: "Little", repo: "org/little", quant: "Q4_K_M", kind: "chat", size_bytes: 85, files_json: "[]", state: "making", done_bytes: 0, error: null, attempt: 1, created_at: NOW, updated_at: NOW } as const;
    await store.putHostModel({ ...base, model_id: "org/made", make: "Q4_K_M" } as HostModel);
    await store.putHostModel({ ...base, model_id: "org/published", make: null } as HostModel);
    const ready = (id: string, size?: number) => ({ id, state: "ready" as const, done: 0, error: null, ...(size ? { size } : {}) });
    await store.reportHostModels("h", [ready("org/made", 105), ready("org/published", 1)], NOW + 1);
    await store.reportHostModels("h", [ready("org/made")], NOW + 2);
    expect((await store.listHostModels(["h"])).map((row) => [row.model_id, row.size_bytes]).sort()).toEqual([["org/made", 105], ["org/published", 85]]);
      const order = (seq: number) => ({ run: 1, seq });
      await store.reportHostModels("h", [ready("org/made", 106), { ...ready("org/published", 2), state: "starting" as const }], NOW + 3, order(1));
      await store.reportHostModels("h", [ready("org/made", 1)], NOW + 4, order(0));
      expect((await store.listHostModels(["h"])).map((row) => row.size_bytes).sort()).toEqual([106, 85]);
    }
    close();
  });
});

describe("the daily chart and the pool counts", () => {
  it.each(SEEDS)("count the same in both stores as counting by hand (seed %i)", async (seed) => {
    const random = seeded(seed);
    const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
    const DAY = 86_400_000;
    const { d1, close } = await startSqlite();
    const stores = [new D1Store(d1), new MemoryNeuronpoolStore()];
    const offset = pick([-11, -5, 0, 5.75, 14]) * 3_600_000;
    const since = NOW - 30 * DAY;
    const jobs = Array.from({ length: 120 }, (_, at) => ({
      at,
      mine: random() < 0.8,
      model: pick([MODEL, "org/other", "org/third"]),
      status: pick(["completed", "completed", "completed", "failed"]),
      created_at: NOW - Math.floor(random() * 33 * DAY),
      gross: Math.floor(random() * 5_000),
      refunded: random() < 0.2 ? 1 : 0,
      tokens: Math.floor(random() * 900),
    }));
    const computers = Array.from({ length: 14 }, (_, at) => ({
      id: `h${at}`,
      pool: pick(["a", "b", null]),
      heartbeat: NOW - pick([1_000, OFFLINE_AFTER_MS - 1, OFFLINE_AFTER_MS + 1, 10 * OFFLINE_AFTER_MS]),
      paused: random() < 0.25,
      removed: random() < 0.2,
    }));
    const guests = Math.floor(random() * 4);
    const wanted = new Map<string, { jobs: number; spend: number; prompt: number }>();
    for (const job of jobs) {
      if (!job.mine || job.status !== "completed" || job.created_at < since) continue;
      const key = `${Math.floor((job.created_at + offset) / DAY)} ${job.model}`;
      const row = wanted.get(key) ?? { jobs: 0, spend: 0, prompt: 0 };
      wanted.set(key, { jobs: row.jobs + 1, spend: row.spend + (job.refunded ? 0 : job.gross), prompt: row.prompt + job.tokens });
    }
    for (const store of stores) {
      const me = await store.createAccount("me@example.com", "x", NOW);
      const other = await store.createAccount("other@example.com", "x", NOW);
      for (const job of jobs) {
        await store.createJob({ id: `j${job.at}`, buyer_account_id: job.mine ? me.id : other.id, host_id: null, status: job.status, model: job.model, stream: 0, request_json: "{}", result_json: null, error: null, prompt_tokens: job.tokens, completion_tokens: 1, gross_microusd: job.gross, lease_expires_at: null, created_at: job.created_at, updated_at: job.created_at, completed_at: job.created_at } as Job);
        if (job.refunded) await store.updateJob(`j${job.at}`, { refunded_microusd: job.gross }, job.created_at);
      }
      const rows = await store.usageByDay(me.id, since, offset);
      expect(new Map(rows.map((row) => [`${row.day} ${row.model}`, { jobs: row.jobs, spend: row.spend_microusd, prompt: row.prompt_tokens }]))).toEqual(wanted);
      expect(rows).toHaveLength(wanted.size);

      for (const id of ["a", "b", "theirs"]) {
        await store.createPool({ id, owner_account_id: id === "theirs" ? other.id : me.id, name: id, routing_mode: "pool", allow_public_spend: 0, created_at: NOW, updated_at: NOW });
        await store.addPoolMember({ pool_id: id, account_id: id === "theirs" ? other.id : me.id, role: "owner", created_at: NOW });
      }
      for (let at = 0; at < guests; at += 1) {
        const guest = await store.createAccount(`guest${at}@example.com`, "x", NOW);
        await store.addPoolMember({ pool_id: "a", account_id: guest.id, role: "member", created_at: NOW });
      }
      for (const computer of computers) {
        await store.upsertHost({ id: computer.id, account_id: me.id, os: "linux", hostname: computer.id, runner: "llamacpp", models_json: "[]", last_heartbeat_at: computer.heartbeat, created_at: NOW, updated_at: NOW } as Host);
        if (computer.pool) await store.addPoolHost(computer.pool, computer.id, NOW);
        if (computer.paused) await store.heartbeat(computer.id, computer.heartbeat, undefined, undefined, { reason: "manual", until: null });
        if (computer.removed) await store.revokeHost(computer.id, me.id, NOW);
      }
      const sizes = await store.poolSizesFor(me.id, NOW);
      const sizeOf = (pool: string, people: number) => {
        const shared = computers.filter((computer) => computer.pool === pool && !computer.removed);
        return { people, computers: shared.length, online: shared.filter((computer) => !computer.paused && computer.heartbeat >= NOW - OFFLINE_AFTER_MS).length };
      };
      expect([...sizes].sort()).toEqual([["a", sizeOf("a", 1 + guests)], ["b", sizeOf("b", 1)]]);
    }
    close();
  });

  it.each(SEEDS)("draw a chart that adds up to the figures above it (seed %i)", async (seed) => {
    const random = seeded(seed);
    const { app, env, store } = makeApp({ now: () => NOW });
    const { cookie, body } = await signup(app, env, `chart-${seed}@example.com`);
    const count = 1 + Math.floor(random() * 60);
    for (let at = 0; at < count; at += 1) {
      const when = NOW - Math.floor(random() * 30 * 86_400_000);
      await store.createJob({ id: `c${at}`, buyer_account_id: body.account.id, host_id: null, status: "completed", model: MODEL, stream: 0, request_json: "{}", result_json: null, error: null, prompt_tokens: 1, completion_tokens: 1, gross_microusd: 0, lease_expires_at: null, created_at: when, updated_at: when, completed_at: when } as Job);
    }
    const page = await (await app.request("/dashboard/usage", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env)).text();
    const props: { totals: { jobs: string }; days: { day: string; jobs: number }[]; models: { jobs: string }[] } = propsOf(page);
    expect(props.days).toHaveLength(31);
    expect(new Set(props.days.map((day) => day.day)).size).toBe(31);
    expect(props.days.reduce((sum, day) => sum + day.jobs, 0)).toBe(count);
    expect(props.totals.jobs).toBe(String(count));
    expect(props.models.map((model) => model.jobs)).toEqual([count === 1 ? "1 request" : `${count} requests`]);
  });
});
