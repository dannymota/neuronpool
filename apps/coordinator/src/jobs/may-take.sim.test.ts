import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { NeuronpoolStore } from "../storage/store";
import { startSqlite } from "../test-d1";
import { seeded } from "../test-helpers";
import type { Host, Job } from "../types";

const NOW = 1_800_000_000_000;
const LEASE_MS = 60_000;
const OFFLINE_MS = 90_000;
const MODEL = "llama-3.2-1b-instruct";

type Case = { host: Partial<Host>; job: Partial<Job>; hostInPool: boolean; hostRole: "member" | "auditor" | null; buyerInOrg: boolean; orgHasModel: boolean; probe: boolean; removed: boolean };

function caseFor(random: () => number): Case {
  const often = () => random() < 0.8;
  const sort = Math.floor(random() * 4);
  return {
    host: { account_id: random() < 0.5 ? "buyer" : "seller", sell_idle: often() ? 1 : 0, quarantined: often() ? 0 : 1, org_id: often() ? "org" : null, last_heartbeat_at: often() ? NOW - 1_000 : NOW - 200_000 },
    job: { billable: sort === 0 || (sort === 3 && random() < 0.5) ? 1 : 0, pool_id: sort === 1 ? "pool" : null, org_id: sort === 3 ? "org" : null },
    hostInPool: often(),
    hostRole: often() ? "member" : random() < 0.5 ? "auditor" : null,
    buyerInOrg: often(),
    orgHasModel: often(),
    probe: random() < 0.2,
    removed: random() < 0.1,
  };
}

function mayTake({ host, job, hostInPool, hostRole, buyerInOrg, orgHasModel, probe, removed }: Case): boolean {
  if (removed || host.last_heartbeat_at! < NOW - OFFLINE_MS) return false;
  const roleOf = host.account_id === "buyer" ? (hostRole ?? (buyerInOrg ? "member" : null)) : hostRole;
  const buyerBelongs = buyerInOrg || (host.account_id === "buyer" && hostRole !== null);
  if (job.org_id) return host.org_id === "org" && orgHasModel && buyerBelongs && roleOf === "member" && (job.billable === 0 || host.quarantined === 0);
  if (job.pool_id) return hostInPool;
  return job.billable === 1 ? host.sell_idle === 1 && host.quarantined === 0 && host.account_id !== "buyer" : host.account_id === "buyer" || probe;
}

async function play(store: NeuronpoolStore, at: string, one: Case): Promise<{ listed: boolean; listedAmongAll: boolean; leased: boolean }> {
  const [host, job, org, pool, buyer, seller] = [`host-${at}`, `job-${at}`, `org-${at}`, `pool-${at}`, `buyer-${at}`, `seller-${at}`];
  const owner = one.host.account_id === "buyer" ? buyer : seller;
  await store.createOrg({ id: org, slug: org, name: org, plan: "community", region: null, created_at: 1 });
  await store.createPool({ id: pool, owner_account_id: buyer, name: pool, routing_mode: "pool", allow_public_spend: 0, created_at: 1, updated_at: 1 });
  if (one.hostRole) await store.addOrgMember({ org_id: org, account_id: owner, role: one.hostRole, created_at: 1 });
  if (one.buyerInOrg) await store.addOrgMember({ org_id: org, account_id: buyer, role: "member", created_at: 1 });
  if (one.orgHasModel) await store.upsertOrgModel({ org_id: org, model_id: MODEL, artifacts_json: "{}", context_length: 4096, visibility: "private" });
  await store.upsertHost({ id: host, account_id: owner, os: "linux", hostname: host, runner: "llamacpp", models_json: JSON.stringify([MODEL]), sell_idle: one.host.sell_idle, max_concurrency: 1, org_id: one.host.org_id ? org : null, last_heartbeat_at: one.host.last_heartbeat_at!, created_at: 1, updated_at: 1 });
  if (one.host.quarantined) await store.updateHostReputation(host, { quarantined: 1 }, NOW);
  if (one.hostInPool) await store.addPoolHost(pool, host, 1);
  await store.createJob({
    id: job, buyer_account_id: buyer, host_id: null, status: "queued", model: MODEL, stream: 0, request_json: "{}", result_json: null, error: null, prompt_tokens: null, completion_tokens: null, gross_microusd: null,
    lease_expires_at: null, created_at: NOW, updated_at: NOW, completed_at: null, assigned_host_id: host, billable: one.job.billable, pool_id: one.job.pool_id ? pool : null, org_id: one.job.org_id ? org : null,
  });
  if (one.probe) await store.createShadowJob({ id: `shadow-${at}`, source_job_id: job, host_id: host, kind: "canary", verdict: null, created_at: NOW, resolved_at: null, probe_job_id: job });
  if (one.removed) await store.revokeHost(host, owner, NOW);
  const since = NOW - OFFLINE_MS;
  const listed = (await store.hostsThatMayTake(job, [host, host, "nobody"], since)).map((row) => row.id);
  const all = (await store.hostsThatMayTake(job, null, since)).map((row) => row.id);
  expect(listed.length).toBeLessThanOrEqual(1);
  expect(await store.hostsThatMayTake(job, [], since)).toEqual([]);
  return { listed: listed.includes(host), listedAmongAll: all.includes(host), leased: (await store.leaseNextJob(host, NOW, LEASE_MS, OFFLINE_MS))?.id === job };
}

describe.each(["memory", "D1"])("who may answer a question, in %s", (kind) => {
  let store: NeuronpoolStore;
  let close = () => {};
  let account = async (_id: string) => {};
  beforeAll(async () => {
    if (kind === "memory") {
      store = new MemoryNeuronpoolStore();
      return;
    }
    const database = await startSqlite();
    store = new D1Store(database.d1);
    close = database.close;
    account = async (id) => void (await database.d1.prepare("INSERT INTO accounts (id, email, password_hash, created_at, updated_at) VALUES (?, ?, 'x', 0, 0)").bind(id, `${id}@example.test`).run());
  });
  afterAll(() => close());

  it.each(Array.from({ length: 10 }, (_, at) => 9_401 + at))("is the same when it is handed out and while it waits (seed %i)", async (seed) => {
    const random = seeded(seed);
    let allowed = 0;
    for (let turn = 0; turn < 30; turn++) {
      const one = caseFor(random);
      const at = `${seed}-${turn}`;
      for (const who of ["buyer", "seller"]) await account(`${who}-${at}`);
      const expected = mayTake(one);
      allowed += expected ? 1 : 0;
      expect(await play(store, at, one), JSON.stringify({ seed, turn, one })).toEqual({ listed: expected, listedAmongAll: expected, leased: expected });
    }
    expect(allowed).toBeGreaterThan(5);
    expect(allowed).toBeLessThan(28);
  });
});
