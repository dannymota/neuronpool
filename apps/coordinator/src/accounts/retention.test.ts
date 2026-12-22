import { describe, expect, it } from "vitest";
import { DEVICE_CODE_EXPIRES_SEC } from "./device";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import {
  DEVICE_CODE_RETENTION_MS,
  JOB_BODY_RETENTION_MS,
  JOB_ROW_RETENTION_MS,
  runRetentionPurge,
} from "./retention";
import type { DeviceCode, Job } from "../types";

function job(id: string, createdAt: number, status: Job["status"] = "completed"): Job {
  return {
    id,
    buyer_account_id: "buyer",
    host_id: null,
    status,
    model: "m",
    stream: 0,
    request_json: JSON.stringify({ messages: [{ role: "user", content: "secret prompt" }] }),
    result_json: JSON.stringify({ choices: [{ message: { content: "secret answer" } }] }),
    error: null,
    prompt_tokens: 1,
    completion_tokens: 1,
    gross_microusd: null,
    lease_expires_at: null,
    created_at: createdAt,
    updated_at: createdAt,
    completed_at: createdAt,
  };
}

describe("retention purge", () => {
  it("erases bodies after 7 days and deletes rows after 30, leaving open and fresh jobs alone", async () => {
    const store = new MemoryNeuronpoolStore();
    const now = Date.UTC(2026, 8, 23, 3, 7);
    await store.createJob(job("fresh", now - 60_000));
    await store.createJob(job("week", now - JOB_BODY_RETENTION_MS - 1));
    await store.createJob(job("month", now - JOB_ROW_RETENTION_MS - 1));
    await store.createJob(job("open", now - JOB_ROW_RETENTION_MS - 1, "queued"));

    expect(await runRetentionPurge({ store, now })).toEqual({ scrubbed: 1, deleted: 1, deviceCodes: 0, audit: 0 });

    expect((await store.getJob("fresh"))?.request_json).toContain("secret prompt");
    expect(await store.getJob("week")).toMatchObject({ request_json: '{"purged":true}', result_json: null });
    expect(await store.getJob("month")).toBeNull();
    expect((await store.getJob("open"))?.request_json).toContain("secret prompt");
    expect(await runRetentionPurge({ store, now, hourly: true })).toEqual({ scrubbed: 0, deleted: 0, deviceCodes: 0, audit: 0 });
  });

  it("drops device codes a day after they expire, whatever their status, and keeps recent ones for late pollers", async () => {
    const store = new MemoryNeuronpoolStore();
    const now = Date.UTC(2026, 8, 23, 3, 7);
    const ttl = DEVICE_CODE_EXPIRES_SEC * 1000;
    const code = (device_code: string, user_code: string, createdAt: number, status: DeviceCode["status"] = "pending"): DeviceCode => ({
      device_code,
      user_code,
      account_id: null,
      status,
      expires_at: createdAt + ttl,
      interval_s: 5,
      last_polled_at: null,
      created_at: createdAt,
    });
    const stale = now - DEVICE_CODE_RETENTION_MS - ttl - 1;
    await store.createDeviceCode(code("dc_pending", "AAAA2345", stale));
    await store.createDeviceCode(code("dc_approved", "BBBB2345", stale, "approved"));
    await store.createDeviceCode(code("dc_expired", "CCCC2345", stale, "expired"));
    await store.createDeviceCode(code("dc_used", "DDDD2345", stale, "used"));
    await store.createDeviceCode(code("dc_recent", "EEEE2345", now - ttl - 10 * 60_000, "expired"));
    await store.createDeviceCode(code("dc_live", "FFFF2345", now - 60_000));

    expect(await runRetentionPurge({ store, now: now + 60_000 })).toEqual({ scrubbed: 0, deleted: 0, deviceCodes: 0, audit: 0 });
    expect(await runRetentionPurge({ store, now, hourly: true })).toEqual({ scrubbed: 0, deleted: 0, deviceCodes: 4, audit: 0 });

    for (const id of ["dc_pending", "dc_approved", "dc_expired", "dc_used"]) expect(await store.getDeviceCode(id)).toBeNull();
    expect(await store.getDeviceCode("dc_recent")).toMatchObject({ status: "expired" });
    expect(await store.getDeviceCode("dc_live")).toMatchObject({ status: "pending" });
    expect(await runRetentionPurge({ store, now, hourly: true })).toEqual({ scrubbed: 0, deleted: 0, deviceCodes: 0, audit: 0 });
  });
});
