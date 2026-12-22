import { describe, expect, it } from "vitest";
import { createApp } from "../app";
import { MemoryJobHub } from "../jobs/job-hub";
import { rollupOrgPilot } from "../network/stats-rollup";
import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { NeuronpoolStore } from "../storage/store";
import { startSqlite } from "../test-d1";
import { seeded, signup, testEnv } from "../test-helpers";
import type { Job } from "../types";
import { accountExport, EXPORT_PAGE } from "./account-deletion";

const cookieHeaders = (cookie: string) => ({ Cookie: `neuronpool_session=${cookie}` });
const NOW = Date.UTC(2026, 11, 21, 14, 0);
const DAY = 86_400_000;
const SEEDS = Array.from({ length: Number(process.env.SIM_SEEDS ?? 6) }, (_, at) => 8_801 + at);
const MODELS = ["small", "large", "odd"];

async function inBoth<T>(work: (store: NeuronpoolStore) => Promise<T>): Promise<[T, T]> {
  const { d1, close } = await startSqlite();
  try {
    return [await work(new D1Store(d1)), await work(new MemoryNeuronpoolStore())];
  } finally {
    close();
  }
}

const question = (id: string, asker: string, at: number, more: Partial<Job> = {}): Job => ({
  id,
  buyer_account_id: asker,
  host_id: null,
  status: "completed",
  model: "small",
  kind: "chat",
  stream: 0,
  request_json: '{"messages":[{"role":"user","content":"private words"}]}',
  result_json: '{"choices":[{"message":{"content":"private answer"}}]}',
  error: null,
  prompt_tokens: 3,
  completion_tokens: 7,
  gross_microusd: 11,
  lease_expires_at: null,
  created_at: at,
  updated_at: at,
  completed_at: at,
  pool_id: null,
  billable: 1,
  ...more,
});

describe("lists that reach every row, simulated", () => {
  it.each(SEEDS)("pages through questions, earnings and invoices without missing or repeating one, however many share a moment (seed %i)", async (seed) => {
    const [first, second] = await inBoth(async (store) => {
      const random = seeded(seed);
      const app = createApp({ store, jobs: new MemoryJobHub(), now: () => NOW });
      const env = testEnv();
      const [asker, owner] = [await signup(app, env, "asker@example.com"), await signup(app, env, "owner@example.com")];
      await store.upsertHost({ id: "box", account_id: owner.body.account.id, os: "linux", hostname: "box", runner: "llamacpp", models_json: "[]", last_heartbeat_at: NOW, created_at: 1, updated_at: 1 });
      const count = 40 + Math.floor(random() * 60);
      const wanted = [];
      for (let at = 0; at < count; at++) {
        const id = `q${Math.floor(random() * 1e9).toString(36)}-${at}`;
        const moment = NOW - Math.floor(random() * 12) * 60_000;
        await store.createJob(question(id, asker.body.account.id, moment, { host_id: "box" }));
        await store.createInvoice({ id: `i-${id}`, account_id: asker.body.account.id, stripe_invoice_id: null, amount_microusd: 5, currency: "usd", status: "open", description: null, hosted_invoice_url: null, created_at: moment, updated_at: moment, paid_at: null });
        wanted.push({ id, moment });
      }
      wanted.sort((a, b) => b.moment - a.moment || (a.id < b.id ? 1 : -1));
      const walk = async (path: string, list: string, cookie: string) => {
        const ids: string[] = [];
        for (let last = ""; ; ) {
          const res = await app.request(`${path}${path.includes("?") ? "&" : "?"}${last ? `starting_after=${last}` : ""}`, { headers: cookieHeaders(cookie) }, env);
          expect(res.status).toBe(200);
          const body = (await res.json()) as Record<string, Array<{ id: string }>> & { has_more: boolean };
          ids.push(...body[list]!.map((row) => row.id));
          if (!body.has_more) return ids;
          last = ids.at(-1)!;
        }
      };
      const size = 1 + Math.floor(random() * 17);
      const all = wanted.map(({ id }) => id);
      expect(await walk(`/v1/usage?limit=${size}`, "jobs", asker.cookie)).toEqual(all);
      expect(await walk(`/v1/host/earnings?limit=${size}`, "jobs", owner.cookie)).toEqual(all);
      const full = await app.request(`/v1/usage?limit=${count}`, { headers: cookieHeaders(asker.cookie) }, env);
      expect(await full.json()).toMatchObject({ has_more: false });
      expect(await walk("/v1/billing/invoices", "invoices", asker.cookie)).toEqual(all.map((id) => `i-${id}`));
      const home = async (path: string) => (await app.request(path, { headers: { ...cookieHeaders(asker.cookie), Accept: "text/html" } }, env)).text();
      const older = /\/dashboard\/usage\?invoices_after=([\w-]+)/.exec(await home("/dashboard/usage"))?.[1];
      expect(older).toBe(count > 50 ? `i-${all[49]}` : undefined);
      if (older) expect(await home(`/dashboard/usage?invoices_after=${older}`)).not.toContain("invoices_after=");
      for (const path of [`/v1/usage?starting_after=${all[0]}`, `/v1/billing/invoices?starting_after=i-${all[0]}`]) {
        expect((await app.request(path, { headers: cookieHeaders(owner.cookie) }, env)).status, path).toBe(400);
      }
      expect((await app.request(`/v1/host/earnings?starting_after=${all[0]}`, { headers: cookieHeaders(asker.cookie) }, env)).status).toBe(400);
      return all;
    });
    expect(second).toEqual(first);
  });

  it("exports every question and every money row at any volume, without a single word asked or answered", async () => {
    const outcomes = await inBoth(async (store) => {
      const account = await store.createAccount("busy@example.com", "x", 1);
      const other = await store.createAccount("other@example.com", "x", 1);
      const questions = 2 * EXPORT_PAGE + 137;
      const money = 3 * EXPORT_PAGE;
      for (let at = 0; at < questions; at++) await store.createJob(question(`q${at}`, account.id, NOW - Math.floor(at / 9)));
      for (let at = 0; at < money; at++) {
        for (const who of at % 10 === 0 ? [account, other] : [account]) await store.insertLedger({ id: `l${at}-${who.email}`, account_id: who.id, amount_microusd: at, reason: "adjustment", job_id: null, idempotency_key: `l${at}-${who.email}`, created_at: NOW - at, note: null });
      }
      const text = await new Response(accountExport(store, account, NOW)).text();
      const made = JSON.parse(text) as { usage: { jobs: number }; jobs: Array<{ id: string }>; ledger: Array<{ id: string }> };
      expect([new Set(made.jobs.map((row) => row.id)).size, made.jobs.length, made.usage.jobs]).toEqual([questions, questions, questions]);
      expect([new Set(made.ledger.map((row) => row.id)).size, made.ledger.length]).toEqual([money, money]);
      expect(text).not.toMatch(/private words|private answer|other@example.com/);
      return Object.keys(made).sort();
    });
    expect(outcomes[1]).toEqual(outcomes[0]);
  });

  it.each(SEEDS)("adds up a company's use and savings exactly, and tells its own computers from others (seed %i)", async (seed) => {
    const outcomes = await inBoth(async (store) => {
      const random = seeded(seed);
      const pick = <T,>(from: readonly T[]) => from[Math.floor(random() * from.length)]!;
      const [boss, worker, stranger] = [await store.createAccount("boss@example.com", "x", 1), await store.createAccount("worker@example.com", "x", 1), await store.createAccount("stranger@example.com", "x", 1)];
      const people = [boss, worker, stranger];
      await store.createOrg({ id: "org", name: "Org", slug: "org", created_at: 1, updated_at: 1 } as never);
      await store.addOrgMember({ org_id: "org", account_id: boss.id, role: "owner", created_at: 1 });
      await store.addOrgMember({ org_id: "org", account_id: worker.id, role: "member", created_at: 1 });
      const owners: Record<string, string> = { desk: worker.id, rack: boss.id, far: stranger.id };
      for (const [id, owner] of Object.entries(owners)) await store.upsertHost({ id, account_id: owner, os: "linux", hostname: id, runner: "llamacpp", models_json: "[]", last_heartbeat_at: NOW, created_at: 1, updated_at: 1 });
      const jobs = Array.from({ length: 300 }, (_, at) =>
        question(`q${at}`, pick(people).id, NOW - Math.floor(random() * 40 * DAY), {
          host_id: pick(["desk", "rack", "far", null]),
          model: pick(MODELS),
          status: random() < 0.9 ? "completed" : "failed",
          prompt_tokens: Math.floor(random() * 900),
          completion_tokens: random() < 0.1 ? null : Math.floor(random() * 900),
          gross_microusd: Math.floor(random() * 90),
        }),
      );
      for (const job of jobs) await store.createJob(job);
      const rollup = await rollupOrgPilot(store, "org", NOW, { small: 4 });
      const sum = (days: number, inside: boolean) => {
        const rows = jobs.filter((job) => job.buyer_account_id !== stranger.id && job.status === "completed" && job.created_at >= NOW - days * DAY && (!inside || (job.host_id !== null && job.host_id !== "far")));
        const add = (read: (job: Job) => number | null | undefined) => rows.reduce((total, job) => total + (read(job) ?? 0), 0);
        const [prompt, completion] = [add((job) => job.prompt_tokens), add((job) => job.completion_tokens)];
        return { jobs: rows.length, prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion, spend_microusd: add((job) => job.gross_microusd) };
      };
      expect(rollup).toMatchObject({ usage_7d: sum(7, false), usage_30d: sum(30, false), in_tenant_7d: sum(7, true), in_tenant_30d: sum(30, true), zero_egress_jobs_30d: sum(30, true).jobs });
      expect(rollup.savings_30d.spend_microusd).toBe(sum(30, false).spend_microusd);
      expect(rollup.savings_30d.models.map((row) => row.model)).toEqual([...MODELS].sort());
      return rollup;
    });
    expect(outcomes[1]).toEqual(outcomes[0]);
  });

  it("keeps free questions out of the public waiting line, so nobody can make the paid network look full", async () => {
    const outcomes = await inBoth(async (store) => {
      const asker = (await store.createAccount("asker@example.com", "x", 1)).id;
      for (let at = 0; at < 60; at++) await store.createJob(question(`free${at}`, asker, NOW, { billable: 0, status: "queued", completed_at: null }));
      await store.createJob(question("paid", asker, NOW, { status: "queued", completed_at: null }));
      return store.queueDepth("small");
    });
    expect(outcomes).toEqual([1, 1]);
  });

  it("never tells the public about a question that was not public", async () => {
    const outcomes = await inBoth(async (store) => {
      const asker = (await store.createAccount("asker@example.com", "x", 1)).id;
      const app = createApp({ store, jobs: new MemoryJobHub(), now: () => NOW });
      const last = async () => ((await (await app.request("/public/stats", {}, testEnv())).json()) as { last_job: { model: string } | null }).last_job?.model ?? null;
      await store.createJob(question("own", asker, NOW - 5, { billable: 0, model: "secret-own" }));
      const before = await last();
      await store.createJob(question("public", asker, NOW - 9));
      return [before, await last()];
    });
    expect(outcomes).toEqual([[null, "small"], [null, "small"]]);
  });
});
