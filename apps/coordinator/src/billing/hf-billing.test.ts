import { describe, expect, it } from "vitest";
import { createApp } from "../app";
import { D1Store } from "../storage/d1-store";
import { costNanoUsdForJob, HF_BILLING_MAX_IDS, lookupHfBilling, MICROUSD_TO_NANOUSD } from "./hf-billing";
import { MemoryJobHub } from "../jobs/job-hub";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import { json, makeApp, testEnv } from "../test-helpers";
import type { Job } from "../types";

const TOKEN = "hf-billing-test-token";

function job(overrides: Partial<Job> = {}): Job {
  return {
    id: "job-1",
    buyer_account_id: "acct",
    host_id: "host_1",
    status: "completed",
    model: "neuronpool-tiny-chat",
    stream: 0,
    request_json: "{}",
    result_json: "{}",
    error: null,
    prompt_tokens: 10,
    completion_tokens: 4,
    gross_microusd: 500,
    lease_expires_at: null,
    created_at: 1,
    updated_at: 1,
    completed_at: 1,
    billable: 1,
    ...overrides,
  };
}

class CountingStore extends MemoryNeuronpoolStore {
  listCalls = 0;
  getCalls = 0;
  async listJobsByIds(ids: readonly string[]) {
    this.listCalls += 1;
    return super.listJobsByIds(ids);
  }
  async getJob(id: string) {
    this.getCalls += 1;
    return super.getJob(id);
  }
}

describe("costNanoUsdForJob", () => {
  it("converts settled micro-USD into nano-USD", () => {
    expect(costNanoUsdForJob(job({ gross_microusd: 500 }))).toBe(500 * MICROUSD_TO_NANOUSD);
  });

  it("reports 0 for completed free pool/self jobs", () => {
    expect(costNanoUsdForJob(job({ billable: 0, gross_microusd: null }))).toBe(0);
  });

  it("returns null for in-flight or unsettled billable jobs", () => {
    expect(costNanoUsdForJob(job({ status: "queued", gross_microusd: null }))).toBeNull();
    expect(costNanoUsdForJob(job({ status: "completed", billable: 1, gross_microusd: null }))).toBeNull();
  });
});

describe("POST /partners/hf/billing", () => {
  it("returns costs for known ids, omits unknown, and is idempotent", async () => {
    const store = new MemoryNeuronpoolStore();
    const app = createApp({ store, jobs: new MemoryJobHub() });
    const env = testEnv({ HF_BILLING_TOKEN: TOKEN });
    await store.createJob(job({ id: "deadbeef0", gross_microusd: 250 }));
    await store.createJob(job({ id: "deadbeef1", gross_microusd: 1_000 }));
    await store.createJob(job({ id: "still-running", status: "running", gross_microusd: null }));

    const payload = {
      requestIds: ["deadbeef0", "unknown-id", "deadbeef1", "still-running"],
    };
    const req = {
      method: "POST",
      headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    };
    const first = await json<{ requests: Array<{ requestId: string; costNanoUsd: number }> }>(
      await app.request("/partners/hf/billing", req, env),
    );
    const second = await json<{ requests: Array<{ requestId: string; costNanoUsd: number }> }>(
      await app.request("/partners/hf/billing", req, env),
    );
    expect(first.requests).toEqual([
      { requestId: "deadbeef0", costNanoUsd: 250_000 },
      { requestId: "deadbeef1", costNanoUsd: 1_000_000 },
    ]);
    expect(second).toEqual(first);
  });

  it("resolves 10k ids in ≤ 2 listJobsByIds calls and never N+1 getJob", async () => {
    const store = new CountingStore();
    await store.createJob(job({ id: "known-a", gross_microusd: 10 }));
    await store.createJob(job({ id: "known-b", billable: 0, gross_microusd: null }));
    const ids = Array.from({ length: 10_000 }, (_, i) => `missing-${i}`);
    ids[0] = "known-a";
    ids[50] = "known-b";
    const rows = await lookupHfBilling(store, ids);
    expect(store.listCalls).toBeLessThanOrEqual(2);
    expect(store.getCalls).toBe(0);
    expect(rows).toEqual([
      { requestId: "known-a", costNanoUsd: 10_000 },
      { requestId: "known-b", costNanoUsd: 0 },
    ]);
  });

  it("issues a single D1 json_each query for 10k ids", async () => {
    let prepares = 0;
    const db = {
      prepare(sql: string) {
        prepares += 1;
        expect(sql).toContain("json_each");
        return {
          bind() {
            return this;
          },
          async all() {
            return { results: [] };
          },
        };
      },
    } as unknown as D1Database;
    const store = new D1Store(db);
    const ids = Array.from({ length: 10_000 }, (_, i) => `id-${i}`);
    await lookupHfBilling(store, ids);
    expect(prepares).toBeLessThanOrEqual(2);
    expect(prepares).toBe(1);
  });

  it("fails closed when HF_BILLING_TOKEN is unset", async () => {
    const { app, env } = makeApp();
    const res = await app.request(
      "/partners/hf/billing",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"requestIds":[]}' },
      env,
    );
    expect(res.status).toBe(503);
    expect(await json(res)).toEqual({ error: "hf_billing_unconfigured" });
  });

  it("rejects a missing or wrong bearer token", async () => {
    const app = createApp({ store: new MemoryNeuronpoolStore(), jobs: new MemoryJobHub() });
    const env = testEnv({ HF_BILLING_TOKEN: TOKEN });
    const noAuth = await app.request(
      "/partners/hf/billing",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: '{"requestIds":[]}' },
      env,
    );
    expect(noAuth.status).toBe(401);
    const wrong = await app.request(
      "/partners/hf/billing",
      {
        method: "POST",
        headers: { Authorization: "Bearer nope", "Content-Type": "application/json" },
        body: '{"requestIds":[]}',
      },
      env,
    );
    expect(wrong.status).toBe(401);
    for (const near of [TOKEN.slice(0, -1), `${TOKEN}x`, `${TOKEN.slice(0, -1)}X`]) {
      const res = await app.request(
        "/partners/hf/billing",
        {
          method: "POST",
          headers: { Authorization: `Bearer ${near}`, "Content-Type": "application/json" },
          body: '{"requestIds":[]}',
        },
        env,
      );
      expect(res.status, near).toBe(401);
    }
  });

  it("rejects more than 10k ids", async () => {
    const app = createApp({ store: new MemoryNeuronpoolStore(), jobs: new MemoryJobHub() });
    const env = testEnv({ HF_BILLING_TOKEN: TOKEN });
    const ids = Array.from({ length: HF_BILLING_MAX_IDS + 1 }, (_, i) => `id-${i}`);
    const res = await app.request(
      "/partners/hf/billing",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" },
        body: JSON.stringify({ requestIds: ids }),
      },
      env,
    );
    expect(res.status).toBe(400);
    expect(await json(res)).toEqual({ error: "too_many_ids" });
  });
});
