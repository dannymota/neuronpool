import { JOB_WAIT_MS, LEASE_MS } from "@neuronpool/shared";
import { describe, expect, it } from "vitest";
import { expireStale, MAX_JOB_MS } from "../app";
import { resetStallStateForTests, waitWithFailover } from "./failover";
import { prepareChatJob } from "../http";
import { MemoryJobHub } from "./job-hub";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import { buyerBalance, creditAccount } from "../billing/metering";
import { json, makeApp, signup } from "../test-helpers";

const MODEL = "gemma-3-12b-it";

async function seed(now: number) {
  const store = new MemoryNeuronpoolStore();
  const account = await store.createAccount("buyer@example.com", "x", now - 30 * 24 * 60 * 60 * 1000);
  await store.upsertHost({
    sell_idle: 1,
    id: "host-1",
    account_id: "host-owner",
    os: "linux",
    hostname: "box",
    runner: "llamacpp",
    models_json: JSON.stringify([MODEL]),
    max_concurrency: 4,
    last_heartbeat_at: now,
    created_at: now,
    updated_at: now,
  });
  await creditAccount(store, account.id, 10_000, "credit_pack", "seed", now);
  return { store, account };
}

async function queuedJob(store: MemoryNeuronpoolStore, account: { id: string }, now: number): Promise<string> {
  const full = await store.getAccountById(account.id);
  const res = await prepareChatJob(store, full!, { model: MODEL, messages: [{ role: "user", content: "hi" }] }, now);
  if (!res.ok) throw new Error(res.error);
  return res.jobId;
}

describe("job lifecycle", () => {
  it("fails and refunds a queued job nobody is waiting for, instead of leaving the hold forever", async () => {
    const now = 1_700_000_000_000;
    const { store, account } = await seed(now);
    const jobId = await queuedJob(store, account, now);
    expect(await buyerBalance(store, account.id)).toBeLessThan(10_000);

    expect(await expireStale(store, now + JOB_WAIT_MS - 1)).toBe(0);
    expect((await store.getJob(jobId))?.status).toBe("queued");

    expect(await expireStale(store, now + JOB_WAIT_MS + 1)).toBe(1);
    expect(await store.getJob(jobId)).toMatchObject({ status: "failed", error: "abandoned" });
    expect(await buyerBalance(store, account.id)).toBe(10_000);
    expect(await store.leaseNextJob("host-1", now + JOB_WAIT_MS + 2, LEASE_MS, 60_000)).toBeNull();
  });

  it("re-queues a young lapsed lease but fails an old one, and caps total job age", async () => {
    const now = 1_700_000_000_000;
    const { store, account } = await seed(now);
    const young = await queuedJob(store, account, now);
    await store.leaseNextJob("host-1", now, LEASE_MS, 60_000);
    await store.updateJob(young, { lease_expires_at: now + 1 }, now);
    expect(await expireStale(store, now + 2)).toBe(1);
    expect((await store.getJob(young))?.status).toBe("queued");

    const t = now + 10;
    const old = await queuedJob(store, account, t);
    await store.leaseNextJob("host-1", t, LEASE_MS, 60_000);
    await store.updateJob(young, { status: "running", host_id: "host-1", lease_expires_at: t + MAX_JOB_MS * 2 }, t);
    await store.updateJob(old, { status: "running", host_id: "host-1", lease_expires_at: t + JOB_WAIT_MS }, t);
    expect(await expireStale(store, t + JOB_WAIT_MS + 5)).toBe(1);
    expect((await store.getJob(old))?.status).toBe("queued");
    expect(await expireStale(store, t + 2 * JOB_WAIT_MS + 10)).toBe(1);
    expect(await store.getJob(old)).toMatchObject({ status: "failed", error: "abandoned" });
    expect((await store.getJob(young))?.status).toBe("running");
    expect(await expireStale(store, now + MAX_JOB_MS + 1)).toBe(1);
    expect(await store.getJob(young)).toMatchObject({ status: "failed", error: "job_timeout" });
  });

  it("host heartbeats keep a long-running lease alive", async () => {
    let now = 1_700_000_000_000;
    const { app, env, store } = makeApp({ now: () => now });
    const { cookie } = await signup(app, env, "host@example.com");
    const { token } = await json<{ token: string }>(
      await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env),
    );
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const { host } = await json<{ host: { id: string } }>(
      await app.request(
        "/v1/host/register",
        { method: "POST", headers: auth, body: JSON.stringify({ sell_idle: true, runner: "llamacpp", models: [MODEL] }) },
        env,
      ),
    );
    const buyer = await store.createAccount("b@example.com", "x", now - 30 * 86_400_000);
    await creditAccount(store, buyer.id, 10_000, "credit_pack", "seed", now);
    const jobId = (await prepareChatJob(store, buyer, { model: MODEL, messages: [{ role: "user", content: "hi" }] }, now)) as {
      ok: true;
      jobId: string;
    };
    await app.request("/v1/host/lease", { method: "POST", headers: auth, body: JSON.stringify({ host_id: host.id }) }, env);
    expect((await store.getJob(jobId.jobId))?.status).toBe("leased");

    for (let i = 0; i < 20; i++) {
      now += 15_000;
      await app.request("/v1/host/heartbeat", { method: "POST", headers: auth, body: JSON.stringify({ host_id: host.id }) }, env);
      await expireStale(store, now);
    }
    expect((await store.getJob(jobId.jobId))?.status).toBe("leased");
    expect((await store.getJob(jobId.jobId))?.lease_expires_at).toBe(now + LEASE_MS);
  });

  it("refunds the hold when the buyer-side wait gives up with no failover host", async () => {
    resetStallStateForTests();
    const now = Date.now();
    const { store, account } = await seed(now);
    const jobId = await queuedJob(store, account, now);
    const jobs = new MemoryJobHub();
    const res = await waitWithFailover({
      store,
      jobs,
      jobId,
      stream: false,
      timeoutMs: 60,
      ttftMs: 20,
      now: () => Date.now(),
    });
    expect(res.status).toBeGreaterThanOrEqual(500);
    expect((await store.getJob(jobId))?.status).toBe("failed");
    expect(await buyerBalance(store, account.id)).toBe(10_000);
  });

  it("keeps a stream open while tokens flow and ends an idle one with an error frame", async () => {
    const hub = new MemoryJobHub();
    const res = await hub.wait("job-idle", true, 60);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    for (let i = 0; i < 5; i++) {
      await new Promise((r) => setTimeout(r, 30));
      await hub.push("job-idle", `t${i}`);
    }
    let text = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value);
    }
    for (let i = 0; i < 5; i++) expect(text).toContain(`"t${i}"`);
    expect(text).toContain('"job_timeout"');
  });
});

describe("host-reported usage", () => {
  it("coerces NaN, negative, and junk counts to safe integers", async () => {
    const { reportedCount } = await import("../routes/jobs");
    expect(reportedCount(42)).toBe(42);
    expect(reportedCount("17")).toBe(17);
    expect(reportedCount(3.9)).toBe(3);
    expect(reportedCount(-5)).toBe(0);
    expect(reportedCount(Number.NaN)).toBe(0);
    expect(reportedCount("abc")).toBe(0);
    expect(reportedCount({})).toBe(0);
    expect(reportedCount(Number.POSITIVE_INFINITY)).toBe(0);
    expect(reportedCount(1e12)).toBe(10_000_000);
  });
});

describe("error mapping", () => {
  it("answers a malformed JSON body with 400, not 500", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "json@example.com");
    const { key } = await json<{ key: string }>(
      await app.request(
        "/v1/api-keys",
        { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: "{}" },
        env,
      ),
    );
    const res = await app.request(
      "/v1/chat/completions",
      { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: "{not json" },
      env,
    );
    expect(res.status).toBe(400);
    expect(await json(res)).toMatchObject({ error: { code: "invalid_json" } });
  });
});
