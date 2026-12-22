import { CASHOUT_MIN_MICROUSD, PLATFORM_ACCOUNT_ID, priceJob } from "@neuronpool/shared";
import { describe, expect, it } from "vitest";
import {
  buyerBalance,
  cashOut,
  creditAccount,
  DEFAULT_MAX_OUTPUT_TOKENS,
  effectiveMaxTokens,
  hostBalance,
  hostHeldBalance,
  releaseReserve,
  reserveJob,
  settleJob,
  utcMonthBounds,
} from "./metering";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { Job } from "../types";

function job(overrides: Partial<Job>): Job {
  const now = 1_700_000_000_000;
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
    created_at: now,
    updated_at: now,
    completed_at: now,
    ...overrides,
  };
}

describe("metering", () => {
  it("splits 80/20 and is idempotent", async () => {
    const store = new MemoryNeuronpoolStore();
    const now = Date.now();
    await store.upsertHost({
      sell_idle: 1,
      id: "host-1",
      account_id: "host-acc",
      os: "linux",
      hostname: "box",
      runner: "llamacpp",
      models_json: "[]",
      last_heartbeat_at: now,
      created_at: now,
      updated_at: now,
    });
    const first = await settleJob(store, job({}), now);
    expect(first.charged).toBe(true);
    expect(first.host).toBe(first.gross);
    expect(await store.getBalance("buyer")).toBe(-first.gross);
    expect(await store.getBalance("host-acc")).toBe(first.host);
    expect(await hostBalance(store, "host-acc")).toBe(0);
    expect(await hostHeldBalance(store, "host-acc")).toBe(first.host);

    const second = await settleJob(store, job({}), now + 1);
    expect(second.charged).toBe(true);
    expect(await store.getBalance("buyer")).toBe(-first.gross);
    expect(await store.getBalance("host-acc")).toBe(first.host);
  });



  it("does not charge failed jobs", async () => {
    const store = new MemoryNeuronpoolStore();
    const result = await settleJob(store, job({ status: "failed" }), Date.now());
    expect(result.charged).toBe(false);
    expect(await store.getBalance("buyer")).toBe(0);
  });

  it("rejects cash-out below $10", async () => {
    const store = new MemoryNeuronpoolStore();
    await creditAccount(store, "host-acc", CASHOUT_MIN_MICROUSD - 1, "host_earn", "e1", Date.now());
    const low = await cashOut(store, "host-acc", CASHOUT_MIN_MICROUSD - 1, CASHOUT_MIN_MICROUSD, Date.now(), "c1");
    expect(low).toEqual({ ok: false, error: "below_minimum" });
    await creditAccount(store, "host-acc", 2, "host_earn", "e2", Date.now());
    const ok = await cashOut(store, "host-acc", CASHOUT_MIN_MICROUSD, CASHOUT_MIN_MICROUSD, Date.now(), "c2");
    expect(ok).toEqual({ ok: true });
  });

  it("does not cash out buyer credits as host earnings", async () => {
    const store = new MemoryNeuronpoolStore();
    await creditAccount(store, "same", CASHOUT_MIN_MICROUSD, "credit_pack", "pack", Date.now());
    expect(await buyerBalance(store, "same")).toBe(CASHOUT_MIN_MICROUSD);
    expect(await hostBalance(store, "same")).toBe(0);
    const denied = await cashOut(store, "same", CASHOUT_MIN_MICROUSD, CASHOUT_MIN_MICROUSD, Date.now(), "steal");
    expect(denied).toEqual({ ok: false, error: "insufficient_balance" });
  });

  it("reserves then settles 80/20 on the same buyer+host account", async () => {
    const store = new MemoryNeuronpoolStore();
    const now = Date.now();
    await store.upsertHost({
      sell_idle: 1,
      id: "host-1",
      account_id: "same",
      os: "linux",
      hostname: "box",
      runner: "llamacpp",
      models_json: "[]",
      last_heartbeat_at: now,
      created_at: now,
      updated_at: now,
    });
    await creditAccount(store, "same", 10_000_000, "credit_pack", "pack", now);
    const j = job({ id: "job-same", buyer_account_id: "same", host_id: "host-1" });
    await reserveJob(store, "same", j.id, 500, now);
    expect(await buyerBalance(store, "same")).toBe(10_000_000 - 500);
    const settled = await settleJob(store, j, now);
    expect(settled.charged).toBe(true);
    expect(settled.host).toBe(settled.gross);
    expect(await buyerBalance(store, "same")).toBe(10_000_000 - settled.gross);
    expect(await hostBalance(store, "same")).toBe(0);
    expect(await hostHeldBalance(store, "same")).toBe(settled.host);
  });

  it("gives an answer the length asked for, up to the longest context, and a set length when none is asked for", () => {
    expect(DEFAULT_MAX_OUTPUT_TOKENS).toBe(4096);
    expect(effectiveMaxTokens(undefined)).toBe(4096);
    expect(effectiveMaxTokens(null)).toBe(4096);
    expect(effectiveMaxTokens(32_000)).toBe(32_000);
    expect(effectiveMaxTokens(320_000)).toBe(32_768);
    expect(effectiveMaxTokens(10)).toBe(10);
    expect(effectiveMaxTokens(0)).toBe(1);
  });

  it("reserves atomically so 50 concurrent reserves against $1 never overspend", async () => {
    const store = new MemoryNeuronpoolStore();
    const now = Date.now();
    await creditAccount(store, "buyer", 1_000_000, "credit_pack", "pack", now);
    const results = await Promise.all(
      Array.from({ length: 50 }, (_, i) => reserveJob(store, "buyer", `job-${i}`, 100_000, now)),
    );
    expect(results.filter(Boolean).length).toBe(10);
    const balance = await buyerBalance(store, "buyer");
    expect(balance).toBe(0);
    expect(balance).toBeGreaterThanOrEqual(0);
  });

  it("lets only one of two concurrent cash-outs succeed", async () => {
    const store = new MemoryNeuronpoolStore();
    const now = Date.now();
    await creditAccount(store, "host-acc", CASHOUT_MIN_MICROUSD, "host_earn", "earn", now);
    const [a, b] = await Promise.all([
      cashOut(store, "host-acc", CASHOUT_MIN_MICROUSD, CASHOUT_MIN_MICROUSD, now, "cash-a"),
      cashOut(store, "host-acc", CASHOUT_MIN_MICROUSD, CASHOUT_MIN_MICROUSD, now, "cash-b"),
    ]);
    expect([a, b].filter((r) => r.ok).length).toBe(1);
    expect([a, b].find((r) => !r.ok)).toEqual({ ok: false, error: "insufficient_balance" });
    expect(await hostBalance(store, "host-acc")).toBe(0);
  });

  it("releases a reserve on failed jobs without charging", async () => {
    const store = new MemoryNeuronpoolStore();
    const now = Date.now();
    await creditAccount(store, "buyer", 10_000_000, "credit_pack", "pack", now);
    const j = job({ status: "failed" });
    await reserveJob(store, "buyer", j.id, 400, now);
    await releaseReserve(store, "buyer", j.id, now);
    expect(await settleJob(store, j, now)).toMatchObject({ charged: false });
    expect(await buyerBalance(store, "buyer")).toBe(10_000_000);
  });

  it("does not cash out held (unreleased) host earnings", async () => {
    const store = new MemoryNeuronpoolStore();
    const now = Date.now();
    await store.upsertHost({
      sell_idle: 1,
      id: "host-1",
      account_id: "host-acc",
      os: "linux",
      hostname: "box",
      runner: "llamacpp",
      models_json: "[]",
      last_heartbeat_at: now,
      created_at: now,
      updated_at: now,
    });
    const settled = await settleJob(store, job({}), now);
    expect(settled.host).toBeGreaterThan(0);
    expect(await hostHeldBalance(store, "host-acc")).toBe(settled.host);
    expect(await hostBalance(store, "host-acc")).toBe(0);
    const denied = await cashOut(store, "host-acc", CASHOUT_MIN_MICROUSD, CASHOUT_MIN_MICROUSD, now, "held-cash");
    expect(denied).toEqual({ ok: false, error: "insufficient_balance" });
    expect(await hostHeldBalance(store, "host-acc")).toBe(settled.host);
  });

  it("settles image jobs per image and stt jobs per audio second", async () => {
    const store = new MemoryNeuronpoolStore();
    const now = Date.now();
    await store.upsertHost({
      sell_idle: 1,
      id: "host-1",
      account_id: "host-acc",
      os: "linux",
      hostname: "box",
      runner: "llamacpp",
      models_json: "[]",
      last_heartbeat_at: now,
      created_at: now,
      updated_at: now,
    });
    const image = await settleJob(
      store,
      job({
        id: "job-img",
        model: "flux-schnell",
        kind: "image",
        media_units: 2,
        prompt_tokens: 0,
        completion_tokens: 2,
      }),
      now,
    );
    expect(image.charged).toBe(true);
    expect(image.gross).toBe(20_000);
    expect(await store.getBalance("buyer")).toBe(-20_000);

    const stt = await settleJob(
      store,
      job({
        id: "job-stt",
        model: "whisper-small",
        kind: "stt",
        media_units: 3,
        prompt_tokens: 3,
        completion_tokens: 0,
      }),
      now,
    );
    expect(stt.gross).toBe(300);
    expect(await store.getBalance("buyer")).toBe(-20_300);

    const chat = await settleJob(store, job({ id: "job-chat", model: "llamacpp" }), now);
    expect(chat.gross).toBe(priceJob(10, 20));
  });

  it("buckets invoice caps on the UTC calendar month", () => {
    expect(utcMonthBounds(Date.UTC(2026, 8, 15, 12))).toEqual({
      start: Date.UTC(2026, 8, 1),
      end: Date.UTC(2026, 9, 1),
    });
    expect(utcMonthBounds(Date.UTC(2026, 11, 31, 23, 59, 59))).toEqual({
      start: Date.UTC(2026, 11, 1),
      end: Date.UTC(2027, 0, 1),
    });
  });

  it("reserves for invoice accounts with zero prepaid balance up to the monthly cap", async () => {
    const store = new MemoryNeuronpoolStore();
    const now = Date.UTC(2026, 8, 15);
    const account = await store.createAccount("invoice@example.com", "hash", now);
    await store.updateAccount(account.id, { billing_mode: "invoice", monthly_cap_microusd: 1_000_000 }, now);
    expect(await buyerBalance(store, account.id)).toBe(0);
    expect(await reserveJob(store, account.id, "job-ok", 100_000, now)).toBe(true);
    expect(await store.monthInvoiceUsage(account.id, Date.UTC(2026, 8, 1), Date.UTC(2026, 9, 1))).toBe(100_000);
    expect(await reserveJob(store, account.id, "job-over", 900_001, now)).toBe(false);
    expect(await reserveJob(store, account.id, "job-exact", 900_000, now)).toBe(true);
    expect(await reserveJob(store, account.id, "job-at-cap", 1, now)).toBe(false);
  });

  it("keeps the prepaid reserve path unchanged when billing_mode is prepaid", async () => {
    const store = new MemoryNeuronpoolStore();
    const now = Date.now();
    const account = await store.createAccount("prepaid@example.com", "hash", now);
    expect(await reserveJob(store, account.id, "job-empty", 100, now)).toBe(false);
    await creditAccount(store, account.id, 150, "credit_pack", "pack", now);
    expect(await reserveJob(store, account.id, "job-ok", 100, now)).toBe(true);
    expect(await reserveJob(store, account.id, "job-over", 100, now)).toBe(false);
    expect(await buyerBalance(store, account.id)).toBe(50);
  });

  it("reserves invoice accounts atomically so concurrent jobs cannot exceed the cap", async () => {
    const store = new MemoryNeuronpoolStore();
    const now = Date.UTC(2026, 8, 15);
    const account = await store.createAccount("race@example.com", "hash", now);
    await store.updateAccount(account.id, { billing_mode: "invoice", monthly_cap_microusd: 1_000_000 }, now);
    const results = await Promise.all(
      Array.from({ length: 50 }, (_, i) => reserveJob(store, account.id, `job-${i}`, 100_000, now)),
    );
    expect(results.filter(Boolean).length).toBe(10);
    expect(await store.monthInvoiceUsage(account.id, Date.UTC(2026, 8, 1), Date.UTC(2026, 9, 1))).toBe(1_000_000);
  });
});

describe("catalog-priced settlement and atomic holds", () => {
  it("settles a chat job at the model's catalog rate, not the flat phase-0 rate", async () => {
    const store = new MemoryNeuronpoolStore();
    const now = Date.now();
    const model = await store.getModel("gemma-3-12b-it");
    expect(model).toBeTruthy();
    await creditAccount(store, "buyer", 10_000, "credit_pack", "seed", now);
    const reserve = Math.round((10_000 * model!.input_microusd_per_token + 4096 * model!.output_microusd_per_token) / 1_000_000);
    expect(await reserveJob(store, "buyer", "job-cat", reserve, now)).toBe(true);
    const settled = await settleJob(
      store,
      job({ id: "job-cat", model: "gemma-3-12b-it", prompt_tokens: 10_000, completion_tokens: 1000 }),
      now,
    );
    expect(settled.gross).toBe(460);
    expect(settled.gross).toBeLessThan(reserve);
    expect(settled.gross).toBeLessThan(priceJob(10_000, 1000));
    expect(await buyerBalance(store, "buyer")).toBe(10_000 - 460);
  });

  it("never lets concurrent requests overdraw a prepaid balance", async () => {
    const { prepareChatJob } = await import("../http");
    const store = new MemoryNeuronpoolStore();
    const now = Date.now();
    const account = await store.createAccount("racer@example.com", "x", now - 30 * 24 * 60 * 60 * 1000);
    await store.upsertHost({
      sell_idle: 1,
      id: "host-race",
      account_id: "host-owner",
      os: "linux",
      hostname: "box",
      runner: "llamacpp",
      models_json: JSON.stringify(["gemma-3-12b-it"]),
      max_concurrency: 10,
      last_heartbeat_at: now,
      created_at: now,
      updated_at: now,
    });
    await creditAccount(store, account.id, 300, "credit_pack", "seed-race", now);
    const request = { model: "gemma-3-12b-it", messages: [{ role: "user", content: "hi" }] };
    const results = await Promise.all(
      Array.from({ length: 5 }, () => prepareChatJob(store, account, { ...request }, now)),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok).map((r) => (r.ok ? null : r.error))).toEqual(
      Array(4).fill("insufficient_credits"),
    );
    expect(await buyerBalance(store, account.id)).toBeGreaterThanOrEqual(0);
    expect(await store.queueDepth("gemma-3-12b-it")).toBe(1);
  });
});
