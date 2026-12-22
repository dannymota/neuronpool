import { hostOnline } from "@neuronpool/shared";
import { describe, expect, it } from "vitest";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import {
  DEFAULT_CLOUD_USD_PER_MTOK,
  WINDOW_7D_MS,
  cloudCostMicrousd,
  encodeCloudPrices,
  parseCloudPrices,
  parseUsdPerMtok,
  rollupOrgPilot,
  withTotal,
} from "./stats-rollup";
import type { Host, Job, Org } from "../types";

const NOW = 1_700_000_000_000;

function orgRow(id = "org_pilot"): Org {
  return { id, slug: "acme", name: "Acme", plan: "enterprise", region: null, created_at: 1_000 };
}

function hostRow(overrides: Partial<Host> = {}): Host {
  return {
    id: "host_1",
    account_id: "acct_1",
    os: "linux",
    hostname: "gpu1",
    runner: "llamacpp",
    models_json: '["neuronpool-tiny-chat"]',
    last_heartbeat_at: NOW,
    created_at: 1_000,
    updated_at: NOW,
    ...overrides,
  };
}

function jobRow(overrides: Partial<Job> = {}): Job {
  return {
    id: "job_1",
    buyer_account_id: "acct_1",
    host_id: "host_1",
    status: "completed",
    model: "neuronpool-tiny-chat",
    stream: 0,
    request_json: "{}",
    result_json: null,
    error: null,
    prompt_tokens: 10,
    completion_tokens: 20,
    gross_microusd: 100,
    lease_expires_at: null,
    created_at: NOW - 1_000,
    updated_at: NOW,
    completed_at: NOW,
    ...overrides,
  };
}

describe("stats-rollup", () => {
  it("parses cloud $/MTok and encodes a cookie-safe map", () => {
    expect(parseUsdPerMtok("5")).toBe(5);
    expect(parseUsdPerMtok("5.129")).toBe(5.13);
    expect(parseUsdPerMtok("nope")).toBe(DEFAULT_CLOUD_USD_PER_MTOK);
    expect(parseUsdPerMtok(-1)).toBe(DEFAULT_CLOUD_USD_PER_MTOK);
    const encoded = encodeCloudPrices({ "neuronpool-tiny-chat": 12.5 });
    expect(parseCloudPrices(encoded)).toEqual({ "neuronpool-tiny-chat": 12.5 });
    expect(parseCloudPrices("not-json")).toEqual({});
  });

  it("prices cloud cost as tokens/1e6 * $/MTok in micro-USD", () => {
    expect(cloudCostMicrousd(1_000_000, 5)).toBe(5_000_000);
    expect(cloudCostMicrousd(2_000_000, 3)).toBe(6_000_000);
    expect(cloudCostMicrousd(0, 5)).toBe(0);
  });

  it("rolls up enrolled/online/edr, 7d/30d usage, in-tenant tokens, and $ saved", async () => {
    const store = new MemoryNeuronpoolStore();
    const owner = await store.createAccount("owner@acme.test", "pw", 1_000);
    const other = await store.createAccount("stranger@example.com", "pw", 1_000);
    await store.createOrg(orgRow());
    await store.addOrgMember({ org_id: "org_pilot", account_id: owner.id, role: "owner", created_at: 1_000 });

    await store.upsertHost(
      hostRow({ id: "h_online", account_id: owner.id, org_id: "org_pilot", trust_level: "edr", last_heartbeat_at: NOW }),
    );
    await store.upsertHost(
      hostRow({
        id: "h_offline",
        account_id: owner.id,
        org_id: "org_pilot",
        hostname: "gpu2",
        trust_level: "software",
        last_heartbeat_at: NOW - 600_000,
      }),
    );
    await store.upsertHost(hostRow({ id: "h_other", account_id: other.id, hostname: "public", last_heartbeat_at: NOW }));

    await store.createJob(
      jobRow({
        id: "j_7d",
        buyer_account_id: owner.id,
        host_id: "h_online",
        created_at: NOW - 2 * 24 * 60 * 60 * 1000,
        prompt_tokens: 100,
        completion_tokens: 50,
        gross_microusd: 200,
      }),
    );
    await store.createJob(
      jobRow({
        id: "j_30d",
        buyer_account_id: owner.id,
        host_id: "h_online",
        created_at: NOW - 20 * 24 * 60 * 60 * 1000,
        prompt_tokens: 40,
        completion_tokens: 10,
        gross_microusd: 80,
        model: "llama-3.2-1b-instruct",
      }),
    );
    await store.createJob(
      jobRow({
        id: "j_public",
        buyer_account_id: owner.id,
        host_id: "h_other",
        created_at: NOW - 1_000,
        prompt_tokens: 5,
        completion_tokens: 5,
        gross_microusd: 40,
      }),
    );
    await store.createJob(
      jobRow({
        id: "j_stranger",
        buyer_account_id: other.id,
        host_id: "h_other",
        created_at: NOW - 1_000,
        prompt_tokens: 9_999,
        completion_tokens: 9_999,
        gross_microusd: 9_999,
      }),
    );
    await store.createJob(
      jobRow({
        id: "j_queued",
        buyer_account_id: owner.id,
        status: "queued",
        created_at: NOW - 1_000,
        prompt_tokens: 1,
        completion_tokens: 1,
        gross_microusd: 1,
      }),
    );

    const memberUsage = withTotal(await store.usageForAccount(owner.id, NOW - WINDOW_7D_MS));
    const rollup = await rollupOrgPilot(store, "org_pilot", NOW, { "neuronpool-tiny-chat": 10 });

    expect(rollup.endpoints).toEqual({ enrolled: 2, online: 1, edr: 1 });
    expect(hostOnline(NOW - 600_000, NOW)).toBe(false);

    expect(rollup.usage_7d).toEqual(memberUsage);
    expect(rollup.usage_7d).toMatchObject({ jobs: 2, prompt_tokens: 105, completion_tokens: 55, spend_microusd: 240 });
    expect(rollup.usage_30d).toMatchObject({ jobs: 3, prompt_tokens: 145, completion_tokens: 65, spend_microusd: 320 });

    expect(rollup.in_tenant_7d).toMatchObject({ jobs: 1, prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 });
    expect(rollup.zero_egress_jobs_7d).toBe(1);
    expect(rollup.zero_egress_jobs_30d).toBe(2);

    const tiny = rollup.savings_30d.models.find((m) => m.model === "neuronpool-tiny-chat")!;
    expect(tiny.cloud_usd_per_mtok).toBe(10);
    expect(tiny.total_tokens).toBe(160);
    expect(tiny.cloud_microusd).toBe(cloudCostMicrousd(160, 10));
    expect(tiny.saved_microusd).toBe(tiny.cloud_microusd - tiny.spend_microusd);
    expect(JSON.stringify(rollup)).not.toContain("SECRET");
  });
});
