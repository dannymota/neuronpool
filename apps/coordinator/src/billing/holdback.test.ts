import {
  CASHOUT_MIN_MICROUSD,
  EARNINGS_HOLDBACK_MS,
  HOST_EARN_HELD_REASON,
  HOST_EARN_RELEASE_REASON,
  HOST_FORFEIT_REASON,
  PLATFORM_ACCOUNT_ID,
} from "@neuronpool/shared";
import { describe, expect, it } from "vitest";
import {
  forfeitHeldEarnings,
  releaseMaturedEarnings,
} from "./holdback";
import { cashOut, hostBalance, hostHeldBalance, settleJob } from "./metering";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import { applyShadowVerdict, completeShadowProbe, dispatchCanary, shadowBuyerAccount } from "../jobs/shadow";
import type { Host, Job } from "../types";

const T0 = 1_700_000_000_000;

function hostRow(overrides: Partial<Host> = {}): Host {
  return {
    id: "host-1",
    account_id: "host-acc",
    os: "linux",
    hostname: "box",
    runner: "llamacpp",
    models_json: "[]",
    last_heartbeat_at: T0,
    created_at: T0,
    updated_at: T0,
    reputation: 50,
    probation: 0,
    quarantined: 0,
    canary_passes: 20,
    success_count: 0,
    ...overrides,
  };
}

function jobRow(overrides: Partial<Job> = {}): Job {
  return {
    id: "job-1",
    buyer_account_id: "buyer",
    host_id: "host-1",
    status: "completed",
    model: "llamacpp",
    stream: 0,
    request_json: "{}",
    result_json: "{}",
    error: null,
    prompt_tokens: 10,
    completion_tokens: 20,
    gross_microusd: null,
    lease_expires_at: null,
    created_at: T0,
    updated_at: T0,
    completed_at: T0,
    pool_id: null,
    billable: 1,
    assigned_host_id: null,
    ...overrides,
  };
}

async function settleHost(store: MemoryNeuronpoolStore, now = T0, jobId = "job-1") {
  await store.upsertHost(hostRow());
  return settleJob(store, jobRow({ id: jobId, created_at: now, updated_at: now, completed_at: now }), now);
}

describe("earnings holdback", () => {
  it("credits settle as host_earn_held, with the full price going to the owner", async () => {
    const store = new MemoryNeuronpoolStore();
    const settled = await settleHost(store);
    expect(settled.charged).toBe(true);
    expect(settled.host).toBeGreaterThan(0);

    const heldRow = await store.getLedgerByKey("job:job-1:host");
    expect(heldRow).toMatchObject({
      reason: HOST_EARN_HELD_REASON,
      amount_microusd: settled.host,
      account_id: "host-acc",
    });
    expect(await hostHeldBalance(store, "host-acc")).toBe(settled.host);
    expect(await hostBalance(store, "host-acc")).toBe(0);

    const buyerRow = await store.getLedgerByKey("job:job-1:buyer");
    expect(buyerRow).toMatchObject({ reason: "inference", amount_microusd: -settled.gross });
    expect(await store.getLedgerByKey("job:job-1:platform")).toBeNull();
    expect(await store.getBalance(PLATFORM_ACCOUNT_ID)).toBe(0);
  });

  it("does not release held earnings before 7 days", async () => {
    const store = new MemoryNeuronpoolStore();
    const settled = await settleHost(store, T0);
    const released = await releaseMaturedEarnings({
      store,
      now: T0 + EARNINGS_HOLDBACK_MS - 1,
    });
    expect(released).toBe(0);
    expect(await hostHeldBalance(store, "host-acc")).toBe(settled.host);
    expect(await hostBalance(store, "host-acc")).toBe(0);
  });

  it("releases held earnings into cashable host_earn after 7 days", async () => {
    const store = new MemoryNeuronpoolStore();
    const settled = await settleHost(store, T0);
    const heldRow = await store.getLedgerByKey("job:job-1:host");
    expect(heldRow).toBeTruthy();

    const released = await releaseMaturedEarnings({ store, now: T0 + EARNINGS_HOLDBACK_MS });
    expect(released).toBe(1);
    expect(await hostHeldBalance(store, "host-acc")).toBe(0);
    expect(await hostBalance(store, "host-acc")).toBe(settled.host);

    const debit = await store.getLedgerByKey(`held:${heldRow!.id}:release`);
    expect(debit).toMatchObject({
      reason: HOST_EARN_RELEASE_REASON,
      amount_microusd: -settled.host,
    });
    const credit = await store.getLedgerByKey(`held:${heldRow!.id}:earn`);
    expect(credit).toMatchObject({ reason: "host_earn", amount_microusd: settled.host });

    expect(await releaseMaturedEarnings({ store, now: T0 + EARNINGS_HOLDBACK_MS + 1 })).toBe(0);
    expect(await hostBalance(store, "host-acc")).toBe(settled.host);
    expect(await hostHeldBalance(store, "host-acc")).toBe(0);
  });

  it("releases only matured rows; recent held stays slashable", async () => {
    const store = new MemoryNeuronpoolStore();
    await store.upsertHost(hostRow());
    const oldSettle = await settleJob(store, jobRow({ id: "old" }), T0);
    const freshAt = T0 + EARNINGS_HOLDBACK_MS;
    const freshSettle = await settleJob(store, jobRow({ id: "fresh", created_at: freshAt, updated_at: freshAt, completed_at: freshAt }), freshAt);

    const released = await releaseMaturedEarnings({ store, now: freshAt });
    expect(released).toBe(1);
    expect(await hostBalance(store, "host-acc")).toBe(oldSettle.host);
    expect(await hostHeldBalance(store, "host-acc")).toBe(freshSettle.host);
  });

  it("cash-out pays only released earnings, not held", async () => {
    const store = new MemoryNeuronpoolStore();
    await settleHost(store, T0);
    const tooSoon = await cashOut(store, "host-acc", CASHOUT_MIN_MICROUSD, CASHOUT_MIN_MICROUSD, T0, "c-held");
    expect(tooSoon).toEqual({ ok: false, error: "insufficient_balance" });

    await releaseMaturedEarnings({ store, now: T0 + EARNINGS_HOLDBACK_MS });
    const available = await hostBalance(store, "host-acc");
    if (available < CASHOUT_MIN_MICROUSD) {
      await store.insertLedger({
        id: "seed-min",
        account_id: "host-acc",
        amount_microusd: CASHOUT_MIN_MICROUSD - available,
        reason: "host_earn",
        job_id: null,
        idempotency_key: "seed-min",
        created_at: T0 + EARNINGS_HOLDBACK_MS,
      });
    }
    const ok = await cashOut(
      store,
      "host-acc",
      CASHOUT_MIN_MICROUSD,
      CASHOUT_MIN_MICROUSD,
      T0 + EARNINGS_HOLDBACK_MS,
      "c-ok",
    );
    expect(ok).toEqual({ ok: true });
    expect(await hostBalance(store, "host-acc")).toBe(0);
  });



});
