import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startSqlite } from "../test-d1";
import { seeded } from "../test-helpers";
import type { Host, Job } from "../types";
import { D1Store } from "./d1-store";
import { MemoryNeuronpoolStore } from "./memory-store";
import type { NeuronpoolStore } from "./store";

const NOW = Date.UTC(2026, 11, 22, 9);
const SEEDS = Array.from({ length: Number(process.env.SIM_SEEDS ?? 12) }, (_, at) => 8_801 + at);

let d1: D1Database;
let close: () => void;
beforeAll(async () => {
  ({ d1, close } = await startSqlite());
});
afterAll(() => close());

describe("rows made in the same millisecond", () => {
  it.each(SEEDS)("come back in the same order from both stores (seed %i)", async (seed) => {
    const random = seeded(seed);
    const stores: NeuronpoolStore[] = [new MemoryNeuronpoolStore(), new D1Store(d1)];
    const shuffled = <T,>(rows: T[]) => rows.map((row) => ({ row, at: random() })).sort((a, b) => a.at - b.at).map(({ row }) => row);
    const name = (kind: string, at: number) => `${kind}-${seed}-${at}`;
    const pools = shuffled([0, 1, 2, 3].map((at) => name("pool", at)));
    const hosts = shuffled([0, 1, 2, 3, 4].map((at) => name("host", at)));
    const jobs = shuffled([0, 1, 2, 3, 4, 5].map((at) => ({ id: name("job", at), status: random() < 0.5 ? "queued" : "leased" })));
    const uses = shuffled([0, 1, 2, 3].map((at) => name("use", at)));
    const seen = [];
    for (const [at, store] of stores.entries()) {
      const account = await store.createAccount(`ties-${seed}-${at}@example.com`, "hash", NOW);
      for (const id of pools) await store.createPool({ id, name: id, owner_account_id: account.id, routing_mode: "pool", allow_public_spend: 0, created_at: NOW, updated_at: NOW });
      for (const id of hosts) {
        await store.upsertHost({ id, account_id: account.id, os: "linux", hostname: id, runner: "llamacpp", models_json: "[]", last_heartbeat_at: NOW, created_at: NOW, updated_at: NOW } as Host);
        await store.addPoolHost(pools[0]!, id, NOW);
      }
      for (const { id, status } of jobs) {
        await store.createJob({ id, buyer_account_id: account.id, host_id: null, status, model: "m", stream: 0, request_json: "{}", result_json: null, error: null, prompt_tokens: null, completion_tokens: null, gross_microusd: null, lease_expires_at: null, created_at: NOW, updated_at: NOW, completed_at: null } as Job);
        await store.insertLedger({ id: `entry-${id}`, account_id: account.id, amount_microusd: 1, reason: "adjustment", job_id: null, idempotency_key: `entry-${id}`, created_at: NOW });
      }
      for (const id of uses) await store.insertPoolUsage({ id, pool_id: pools[0]!, account_id: account.id, host_id: null, model: "m", prompt_tokens: 1, completion_tokens: 1, created_at: NOW });
      const ids = (rows: { id: string }[]) => rows.map((row) => row.id);
      seen.push({
        pools: ids(await store.listPoolsForAccount(account.id)),
        hosts: ids(await store.listHosts(account.id)),
        online: ids(await store.listHostsOnline(NOW, account.id)),
        shared: await store.listPoolHosts(pools[0]!),
        uses: ids(await store.listPoolUsage(pools[0]!, 0)),
        ledger: ids(await store.listLedger(account.id, 3)),
      });
    }
    expect(seen[1], `seed ${seed}`).toEqual(seen[0]);
  });
});
