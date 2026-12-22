import { x25519 } from "@noble/curves/ed25519.js";
import { OVERLOAD_RETRY_AFTER_SEC, STALL_BACKOFF_BASE_MS, STALL_TIMEOUTS_BEFORE_BACKOFF, openString, sealString, type SealedEnvelope } from "@neuronpool/shared";
import { afterEach, describe, expect, it } from "vitest";
import {
  hostBackoffUntil,
  isHostBackingOff,
  isQueueOverloaded,
  recordStallTimeout,
  resetStallStateForTests,
  waitWithFailover,
} from "./failover";
import type { FirstEvent, JobHub, JobWaitOptions } from "./job-hub";
import { creditAccount } from "../billing/metering";
import { json, makeApp, signup } from "../test-helpers";

afterEach(() => resetStallStateForTests());

function b64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

async function apiKeyFor(
  app: ReturnType<typeof makeApp>["app"],
  env: ReturnType<typeof makeApp>["env"],
  cookie: string,
) {
  const res = await app.request(
    "/v1/api-keys",
    { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: "{}" },
    env,
  );
  return (await json<{ key: string }>(res)).key;
}

async function sealedHost(
  app: ReturnType<typeof makeApp>["app"],
  env: ReturnType<typeof makeApp>["env"],
  cookie: string,
  hostname: string,
) {
  const sealPriv = x25519.utils.randomSecretKey();
  const sealPub = b64(x25519.getPublicKey(sealPriv));
  const token = (await json<{ token: string }>(
    await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env),
  )).token;
  const reg = await app.request(
    "/v1/host/register",
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ sell_idle: true, os: "linux",
        hostname,
        runner: "llamacpp",
        models: ["neuronpool-tiny-chat"],
        seal_pubkey: sealPub,
      }),
    },
    env,
  );
  const host = (await json<{ host: { id: string } }>(reg)).host;
  return { token, host, sealPriv, auth: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" } };
}

async function waitForJob(
  store: ReturnType<typeof makeApp>["store"],
  pred: (job: NonNullable<Awaited<ReturnType<ReturnType<typeof makeApp>["store"]["getJob"]>>>) => boolean,
) {
  for (let i = 0; i < 80; i++) {
    const job = [...store.jobs.values()].at(-1);
    if (job && pred(job)) return job;
    await new Promise((r) => setTimeout(r, 15));
  }
  return null;
}

async function leaseJob(
  app: ReturnType<typeof makeApp>["app"],
  env: ReturnType<typeof makeApp>["env"],
  auth: Record<string, string>,
  hostId: string,
) {
  for (let i = 0; i < 80; i++) {
    const leased = await json<{ job: { id: string; request: unknown } | null }>(
      await app.request("/v1/host/lease", { method: "POST", headers: auth, body: JSON.stringify({ host_id: hostId }) }, env),
    );
    if (leased.job?.id) return leased.job;
    await new Promise((r) => setTimeout(r, 15));
  }
  return null;
}

describe("failover helpers", () => {
  it("treats depth at/above 2× capacity as overloaded", () => {
    expect(isQueueOverloaded(0, 1)).toBe(false);
    expect(isQueueOverloaded(1, 1)).toBe(false);
    expect(isQueueOverloaded(2, 1)).toBe(true);
    expect(isQueueOverloaded(4, 2)).toBe(true);
    expect(isQueueOverloaded(3, 2)).toBe(false);
    expect(isQueueOverloaded(1, 0)).toBe(false);
  });

  it("arms exponential lease backoff after two timeouts in 10 min", () => {
    const now = 1_000_000;
    expect(recordStallTimeout("h1", now)).toBe(0);
    expect(hostBackoffUntil("h1")).toBe(0);
    const until = recordStallTimeout("h1", now + 10_000);
    expect(until).toBe(now + 10_000 + STALL_BACKOFF_BASE_MS);
    expect(isHostBackingOff("h1", now + 10_000 + 1)).toBe(true);
    expect(isHostBackingOff("h2", now + 10_000 + 1)).toBe(false);
    expect(STALL_TIMEOUTS_BEFORE_BACKOFF).toBe(2);
  });
});

describe("waitWithFailover hub wait options", () => {
  function settledHub() {
    const waits: Array<{ jobId: string; stream: boolean; opts: JobWaitOptions | undefined }> = [];
    const hub: JobHub = {
      async wait(jobId, stream, _timeoutMs, opts) {
        waits.push({ jobId, stream, opts });
        return Response.json({ id: jobId });
      },
      async push() {
        return { unread: false, first: false };
      },
      async complete() {},
      async fail() {},
      async watchFirst(): Promise<FirstEvent> {
        return "completed";
      },
      async watchEnd() {
        return "done";
      },
      async said() {
        return null;
      },
      async letGo() {
        return true;
      },
    };
    return { hub, waits };
  }

  it("passes locationHint (with includeUsage / model) through to the hub wait", async () => {
    const { store } = makeApp();
    const { hub, waits } = settledHub();
    const res = await waitWithFailover({
      store,
      jobs: hub,
      jobId: "job_eu",
      stream: false,
      includeUsage: true,
      model: "m",
      locationHint: "weur",
      now: () => Date.now(),
    });
    expect(res.status).toBe(200);
    expect(waits).toMatchObject([{ jobId: "job_eu", stream: false, opts: { includeUsage: true, model: "m", locationHint: "weur" } }]);
  });

  it("leaves the wait unhinted when the route resolved no region pin", async () => {
    const { store } = makeApp();
    const { hub, waits } = settledHub();
    await waitWithFailover({ store, jobs: hub, jobId: "job_auto", stream: true, now: () => Date.now() });
    expect(waits).toHaveLength(1);
    expect(waits[0].opts?.locationHint).toBeUndefined();
  });
});

describe("transparent failover", () => {
  it("re-assigns + re-seals when the first host fails before a token; buyer still 200", async () => {
    const { app, env, store } = makeApp({ firstTokenDeadlineMs: 200 });
    const { cookie, body } = await signup(app, env, "failover-pre@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-fo", Date.now());
    const computers = (await signup(app, env, "computers@example.com")).cookie;
    const a = await sealedHost(app, env, computers, "host-a");
    const b = await sealedHost(app, env, computers, "host-b");
    await store.updateHostReputation(a.host.id, { reputation: 90, probation: 0 }, Date.now());
    await store.updateHostReputation(b.host.id, { reputation: 70, probation: 0 }, Date.now());
    const apiKey = await apiKeyFor(app, env, cookie);

    const pending = app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "X-NeuronPool-Route": "public" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "secret-failover" }] }),
      },
      env,
    );

    const created = await waitForJob(store, (j) => j.status === "queued" && j.assigned_host_id === a.host.id);
    expect(created?.assigned_host_id).toBe(a.host.id);
    const leasedA = await leaseJob(app, env, a.auth, a.host.id);
    expect(leasedA?.id).toBe(created!.id);

    const failRes = await app.request(
      `/v1/host/jobs/${created!.id}/fail`,
      { method: "POST", headers: a.auth, body: JSON.stringify({ error: "boom" }) },
      env,
    );
    expect(failRes.status).toBe(200);

    const reassigned = await waitForJob(store, (j) => j.id === created!.id && j.assigned_host_id === b.host.id && j.status === "queued");
    expect(reassigned?.assigned_host_id).toBe(b.host.id);
    expect(reassigned?.request_json).not.toContain("secret-failover");

    const leasedB = await leaseJob(app, env, b.auth, b.host.id);
    expect(leasedB?.id).toBe(created!.id);
    const req = leasedB!.request as { sealed: SealedEnvelope; coordinator_epk: string };
    expect(openString(b.sealPriv, req.sealed)).toContain("secret-failover");

    const result = {
      id: created!.id,
      object: "chat.completion",
      choices: [{ message: { role: "assistant", content: "failover-ok" } }],
    };
    await app.request(
      `/v1/host/jobs/${created!.id}/complete`,
      {
        method: "POST",
        headers: b.auth,
        body: JSON.stringify({
          sealed: sealString(req.coordinator_epk, JSON.stringify(result)),
          usage: { prompt_tokens: 2, completion_tokens: 2 },
        }),
      },
      env,
    );

    const res = await pending;
    expect(res.status).toBe(200);
    expect((await json<{ choices: Array<{ message: { content: string } }> }>(res)).choices[0]?.message.content).toBe(
      "failover-ok",
    );

    const hostA = await store.getHost(a.host.id);
    expect(hostA?.reputation).toBe(85);
    const ledger = await store.listLedger(body.account.id, 20);
    const jobRows = ledger.filter((r) => r.job_id === created!.id);
    expect(jobRows.filter((r) => r.reason === "reserve")).toHaveLength(1);
    expect(jobRows.filter((r) => r.reason === "inference")).toHaveLength(1);
  });

  it("re-assigns when the assigned host never claims within the TTFT deadline", async () => {
    const { app, env, store } = makeApp({ firstTokenDeadlineMs: 40 });
    const { cookie, body } = await signup(app, env, "failover-ttft@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-ttft", Date.now());
    const computers = (await signup(app, env, "computers@example.com")).cookie;
    const a = await sealedHost(app, env, computers, "slow-a");
    const b = await sealedHost(app, env, computers, "fast-b");
    await store.updateHostReputation(a.host.id, { reputation: 90, probation: 0 }, Date.now());
    await store.updateHostReputation(b.host.id, { reputation: 70, probation: 0 }, Date.now());
    const apiKey = await apiKeyFor(app, env, cookie);

    const pending = app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "X-NeuronPool-Route": "public" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "ttft-secret" }] }),
      },
      env,
    );

    const created = await waitForJob(store, (j) => j.assigned_host_id === a.host.id);
    expect(created).toBeTruthy();
    const reassigned = await waitForJob(store, (j) => j.id === created!.id && j.assigned_host_id === b.host.id);
    expect(reassigned?.assigned_host_id).toBe(b.host.id);

    const leasedB = await leaseJob(app, env, b.auth, b.host.id);
    const req = leasedB!.request as { sealed: SealedEnvelope; coordinator_epk: string };
    expect(openString(b.sealPriv, req.sealed)).toContain("ttft-secret");
    const result = { id: created!.id, choices: [{ message: { role: "assistant", content: "ttft-ok" } }] };
    await app.request(
      `/v1/host/jobs/${created!.id}/complete`,
      {
        method: "POST",
        headers: b.auth,
        body: JSON.stringify({
          sealed: sealString(req.coordinator_epk, JSON.stringify(result)),
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
      },
      env,
    );
    expect((await pending).status).toBe(200);
  });

  it("keeps the sole host after TTFT instead of failing no_failover_host", async () => {
    const { app, env, store } = makeApp({ firstTokenDeadlineMs: 40 });
    const { cookie, body } = await signup(app, env, "failover-sole@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-sole", Date.now());
    const a = await sealedHost(app, env, cookie, "only-box");
    await store.updateHostReputation(a.host.id, { reputation: 90, probation: 0 }, Date.now());
    const apiKey = await apiKeyFor(app, env, cookie);

    const pending = app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "sole-secret" }] }),
      },
      env,
    );

    const created = await waitForJob(store, (j) => j.assigned_host_id === a.host.id);
    expect(created).toBeTruthy();
    await new Promise((r) => setTimeout(r, 80));
    const stillAlive = await store.getJob(created!.id);
    expect(stillAlive?.status).not.toBe("failed");
    expect(stillAlive?.error).toBeNull();
    expect(stillAlive?.assigned_host_id).toBe(a.host.id);

    const leased = await leaseJob(app, env, a.auth, a.host.id);
    expect(leased?.id).toBe(created!.id);
    const req = leased!.request as { sealed: SealedEnvelope; coordinator_epk: string };
    expect(openString(a.sealPriv, req.sealed)).toContain("sole-secret");
    const result = { id: created!.id, choices: [{ message: { role: "assistant", content: "sole-ok" } }] };
    await app.request(
      `/v1/host/jobs/${created!.id}/complete`,
      {
        method: "POST",
        headers: a.auth,
        body: JSON.stringify({
          sealed: sealString(req.coordinator_epk, JSON.stringify(result)),
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
      },
      env,
    );
    const res = await pending;
    expect(res.status).toBe(200);
    expect((await json<{ choices: Array<{ message: { content: string } }> }>(res)).choices[0]?.message.content).toBe(
      "sole-ok",
    );
    const hostA = await store.getHost(a.host.id);
    expect(hostA?.reputation).toBe(90);
  });

  it("lets another computer answer when the first one fails partway", async () => {
    const { app, env, store } = makeApp({ firstTokenDeadlineMs: 500 });
    const { cookie, body } = await signup(app, env, "failover-post@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-post", Date.now());
    const a = await sealedHost(app, env, cookie, "post-a");
    const b = await sealedHost(app, env, cookie, "post-b");
    await store.updateHostReputation(a.host.id, { reputation: 90, probation: 0 }, Date.now());
    const apiKey = await apiKeyFor(app, env, cookie);

    const pending = app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "post" }] }),
      },
      env,
    );
    const created = await waitForJob(store, (j) => j.assigned_host_id === a.host.id);
    const leased = await leaseJob(app, env, a.auth, a.host.id);
    const req = leased!.request as { sealed: SealedEnvelope; coordinator_epk: string };
    await app.request(
      `/v1/host/jobs/${created!.id}/push`,
      { method: "POST", headers: a.auth, body: JSON.stringify({ sealed: sealString(req.coordinator_epk, "tok") }) },
      env,
    );
    await app.request(
      `/v1/host/jobs/${created!.id}/fail`,
      { method: "POST", headers: a.auth, body: JSON.stringify({ error: "late_fail" }) },
      env,
    );
    await waitForJob(store, (j) => j.assigned_host_id === b.host.id);
    const again = (await leaseJob(app, env, b.auth, b.host.id))!.request as { sealed: SealedEnvelope; coordinator_epk: string };
    const answer = { choices: [{ message: { role: "assistant", content: "from b" } }] };
    await app.request(
      `/v1/host/jobs/${created!.id}/complete`,
      { method: "POST", headers: b.auth, body: JSON.stringify({ sealed: sealString(again.coordinator_epk, JSON.stringify(answer)), usage: { prompt_tokens: 1, completion_tokens: 2 } }) },
      env,
    );
    const res = await pending;
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject(answer);
  });
});

describe("early 429", () => {
  it("returns 429 + Retry-After when the only slot is already taken", async () => {
    const { app, env, store } = makeApp({ firstTokenDeadlineMs: 5_000 });
    const { cookie, body } = await signup(app, env, "overload@example.com");
    await creditAccount(store, body.account.id, 100_000_000, "credit_pack", "seed-ol", Date.now());
    const computers = (await signup(app, env, "computers@example.com")).cookie;
    const a = await sealedHost(app, env, computers, "only-box");
    await store.updateHostReputation(a.host.id, { reputation: 80, probation: 0 }, Date.now());
    const apiKey = await apiKeyFor(app, env, cookie);
    const chat = () =>
      app.request(
        "/v1/chat/completions",
        {
          method: "POST",
          headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "X-NeuronPool-Route": "public" },
          body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "hi" }] }),
        },
        env,
      );

    const pending = chat();
    const first = await waitForJob(store, (j) => j.status === "queued");
    expect(first).toBeTruthy();

    const second = await chat();
    expect(second.status).toBe(429);
    expect(second.headers.get("Retry-After")).toBe(String(OVERLOAD_RETRY_AFTER_SEC));
    expect(await json(second)).toMatchObject({ error: { message: "Every computer is busy. Try again in 10 seconds.", type: "server_error", code: "overloaded" } });

    const leased = await leaseJob(app, env, a.auth, a.host.id);
    const req = leased!.request as { sealed: SealedEnvelope; coordinator_epk: string };
    const result = { id: first!.id, choices: [{ message: { role: "assistant", content: "ok" } }] };
    await app.request(
      `/v1/host/jobs/${first!.id}/complete`,
      {
        method: "POST",
        headers: a.auth,
        body: JSON.stringify({
          sealed: sealString(req.coordinator_epk, JSON.stringify(result)),
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
      },
      env,
    );
    expect((await pending).status).toBe(200);
  });
});
