import { describe, expect, it } from "vitest";
import { createApp } from "../../app";
import { MemoryJobHub } from "../../jobs/job-hub";
import { MemoryNeuronpoolStore } from "../../storage/memory-store";
import { testEnv } from "../../test-helpers";
import type { Job } from "../../types";
import { receiptDayBounds, receiptDayId, receiptLeafHex, verifyMerkleProof } from "./merkle";
import { jobReceiptProof, runDailyReceipts } from "./receipts";
import type { ReceiptsRpc } from "./rpc";

type FakeReceiptsRpc = ReceiptsRpc & { calls: Array<{ root: string; day: number }> };

function fakeReceiptsRpc(txHash = `0x${"11".repeat(32)}`): FakeReceiptsRpc {
  const calls: Array<{ root: string; day: number }> = [];
  return {
    calls,
    async store(rootHex, day) {
      calls.push({ root: rootHex, day });
      return { txHash };
    },
  };
}

const NOW = Date.UTC(2026, 8, 3, 12, 0, 0);

function job(overrides: Partial<Job> & Pick<Job, "id">): Job {
  return {
    buyer_account_id: "acct_1",
    host_id: "host_1",
    status: "completed",
    model: "neuronpool-tiny-chat",
    stream: 0,
    request_json: "{}",
    result_json: "{}",
    error: null,
    prompt_tokens: 1,
    completion_tokens: 1,
    gross_microusd: 100,
    lease_expires_at: null,
    created_at: Date.UTC(2026, 8, 2, 10, 0, 0),
    updated_at: Date.UTC(2026, 8, 2, 10, 0, 0),
    completed_at: Date.UTC(2026, 8, 2, 10, 0, 0),
    commitment: "commit",
    ...overrides,
  };
}

async function seed(store: MemoryNeuronpoolStore, rows: Job[]) {
  const acct = await store.createAccount("buyer@example.com", "pw", NOW);
  for (const row of rows) {
    await store.createJob({ ...row, buyer_account_id: acct.id });
  }
  return acct;
}

describe("daily receipt Merkle tree", () => {
  it("posts a root via fake RPC and a proof verifies against that root", async () => {
    const store = new MemoryNeuronpoolStore();
    await seed(store, [
      job({ id: "job_b", commitment: "sig-b", gross_microusd: 200 }),
      job({ id: "job_a", commitment: "sig-a", gross_microusd: 100 }),
    ]);
    const rpc = fakeReceiptsRpc(`0x${"ab".repeat(32)}`);

    const first = await runDailyReceipts({ store, now: NOW, rpc });
    expect(first.posted).toBe(true);
    expect(first.skipped).toBe(false);
    expect(first.day).toBe("2026-09-02");
    expect(first.leaf_count).toBe(2);
    expect(first.tx_hash).toBe(`0x${"ab".repeat(32)}`);
    expect(rpc.calls).toHaveLength(1);
    expect(rpc.calls[0]?.day).toBe(20260902);
    expect(first.root).toBeTruthy();

    const proof = await jobReceiptProof(store, "job_a");
    expect(proof).not.toBeNull();
    expect(proof!.root).toBe(first.root);
    expect(proof!.tx_hash).toBe(first.tx_hash);
    expect(proof!.leaf_hash).toBe(receiptLeafHex("job_a", "sig-a", 100));
    expect(verifyMerkleProof(proof!.leaf_hash, proof!.proof, proof!.root)).toBe(true);
    expect(verifyMerkleProof(receiptLeafHex("job_a", "sig-a", 999), proof!.proof, proof!.root)).toBe(false);
  });

  it("is idempotent per day — a second tick does not post again", async () => {
    const store = new MemoryNeuronpoolStore();
    await seed(store, [job({ id: "job_1" })]);
    const rpc = fakeReceiptsRpc();

    const first = await runDailyReceipts({ store, now: NOW, rpc });
    const second = await runDailyReceipts({ store, now: NOW + 60_000, rpc });
    expect(first.posted).toBe(true);
    expect(second.posted).toBe(false);
    expect(second.skipped).toBe(true);
    expect(second.root).toBe(first.root);
    expect(rpc.calls).toHaveLength(1);
  });

  it("skips RPC when AIR_GAPPED and still persists the tree", async () => {
    const store = new MemoryNeuronpoolStore();
    await seed(store, [job({ id: "job_gapped" })]);
    const rpc = fakeReceiptsRpc();
    const result = await runDailyReceipts({
      store,
      now: NOW,
      env: { AIR_GAPPED: "1" },
    });
    expect(result.posted).toBe(true);
    expect(result.tx_hash).toBeNull();
    expect(rpc.calls).toHaveLength(0);
    expect(await store.getReceiptDay(receiptDayId(NOW))).toMatchObject({ leaf_count: 1, tx_hash: null });
  });

  it("does not invent a tx hash when no Base RPC is configured", async () => {
    const store = new MemoryNeuronpoolStore();
    await seed(store, [job({ id: "job_norpc" })]);
    const result = await runDailyReceipts({ store, now: NOW, env: {} });
    expect(result.posted).toBe(true);
    expect(result.tx_hash).toBeNull();
    expect(await store.getReceiptDay(receiptDayId(NOW))).toMatchObject({ leaf_count: 1, tx_hash: null });
    const proof = await jobReceiptProof(store, "job_norpc");
    expect(proof?.tx_hash).toBeNull();
  });

  it("GET /v1/jobs/:id/proof returns a path that verifies", async () => {
    const store = new MemoryNeuronpoolStore();
    await seed(store, [
      job({ id: "job_a", commitment: "sig-a", gross_microusd: 100 }),
      job({ id: "job_b", commitment: "sig-b", gross_microusd: 200 }),
    ]);
    const rpc = fakeReceiptsRpc();
    const posted = await runDailyReceipts({ store, now: NOW, rpc });
    const app = createApp({ store, jobs: new MemoryJobHub() });
    const env = testEnv();
    const res = await app.request("/v1/jobs/job_a/proof", {}, env);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      leaf_hash: string;
      proof: Array<{ sibling: string; position: "left" | "right" }>;
      root: string;
      tx_hash: string;
    };
    expect(body.root).toBe(posted.root);
    expect(verifyMerkleProof(body.leaf_hash, body.proof, body.root)).toBe(true);
    const missing = await app.request("/v1/jobs/unknown/proof", {}, env);
    expect(missing.status).toBe(404);
  });

  it("targets the previous UTC day window", () => {
    expect(receiptDayId(NOW)).toBe("2026-09-02");
    const { from, to } = receiptDayBounds("2026-09-02");
    expect(from).toBe(Date.UTC(2026, 8, 2));
    expect(to).toBe(Date.UTC(2026, 8, 3));
  });
});
