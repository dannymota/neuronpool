import { COORDINATOR_ID } from "@neuronpool/shared";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { describe, expect, it } from "vitest";
import { verifyCoordinator } from "../hosts/coordinator-key";
import { creditAccount } from "../billing/metering";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import { json, makeApp, signup } from "../test-helpers";
import type { Host, Job } from "../types";
import {
  getVerificationReceipt,
  verificationReceiptMessage,
  verifiedHeaderValue,
  VERIFIED_HEADER,
  type VerificationReceipt as SignedReceipt,
} from "./verify";

function hostRow(overrides: Partial<Host> = {}): Host {
  return {
    id: "host_a",
    account_id: "acct_a",
    os: "linux",
    hostname: "secret-hostname",
    runner: "llamacpp",
    models_json: '["neuronpool-tiny-chat"]',
    last_heartbeat_at: 10_000,
    created_at: 1_000,
    updated_at: 1_000,
    reputation: 70,
    probation: 0,
    quarantined: 0,
    ...overrides,
  };
}

function jobRow(overrides: Partial<Job> = {}): Job {
  return {
    id: "job_1",
    buyer_account_id: "acct_buyer",
    host_id: "host_a",
    status: "completed",
    model: "neuronpool-tiny-chat",
    stream: 0,
    request_json: JSON.stringify({ messages: [{ role: "user", content: "PROMPT_SECRET" }] }),
    result_json: JSON.stringify({ choices: [{ message: { content: "RESPONSE_SECRET" } }] }),
    error: null,
    prompt_tokens: 100,
    completion_tokens: 8,
    gross_microusd: 1_000_000,
    lease_expires_at: null,
    created_at: 5_000,
    updated_at: 5_000,
    completed_at: 5_000,
    pool_id: null,
    billable: 1,
    ...overrides,
  };
}

function sealPubkey(): string {
  return Buffer.from(x25519.getPublicKey(x25519.utils.randomSecretKey())).toString("base64");
}

async function linuxHost(
  app: ReturnType<typeof makeApp>["app"],
  env: ReturnType<typeof makeApp>["env"],
  cookie: string,
  extra: Record<string, unknown> = {},
) {
  const tokenRes = await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
  const token = (await json<{ token: string }>(tokenRes)).token;
  const reg = await app.request(
    "/v1/host/register",
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ sell_idle: true, os: "linux", hostname: "box", runner: "llamacpp", models: ["neuronpool-tiny-chat"], ...extra }),
    },
    env,
  );
  const host = (await json<{ host: { id: string; trust_level?: string } }>(reg)).host;
  return { token, host };
}

async function leaseJob(
  app: ReturnType<typeof makeApp>["app"],
  env: ReturnType<typeof makeApp>["env"],
  auth: Record<string, string>,
  hostId: string,
): Promise<string> {
  for (let i = 0; i < 40; i++) {
    const leased = await json<{ job: { id: string } | null }>(
      await app.request("/v1/host/lease", { method: "POST", headers: auth, body: JSON.stringify({ host_id: hostId }) }, env),
    );
    if (leased.job?.id) return leased.job.id;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("job was never leased");
}

describe("verified header value", () => {
  it("says what was checked about the answer, never what is known about the computer", () => {
    expect(verifiedHeaderValue(null)).toBe("unverified");
    expect(verifiedHeaderValue({ verify_status: null, unverifiable: 0, commitment: "sig" })).toBe("committed");
    expect(verifiedHeaderValue({ verify_status: "pass", unverifiable: 0, commitment: "sig" })).toBe("spot-checked");
    expect(verifiedHeaderValue({ verify_status: "mismatch", unverifiable: 0, commitment: "sig" })).toBe("unverified");
    expect(verifiedHeaderValue({ verify_status: "pass", unverifiable: 1, commitment: "sig" })).toBe("unverified");
  });
});

describe("X-NeuronPool-Verified on gateway responses", () => {
  it("sets unverified on stream and non-stream completions without a commitment", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "verified-json@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-verified-json", Date.now());
    const { token, host } = await linuxHost(app, env, cookie);
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const apiKey = (
      await json<{ key: string }>(
        await app.request(
          "/v1/api-keys",
          { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: "{}" },
          env,
        ),
      )
    ).key;

    const pending = app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", Origin: "https://buyer.example" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    const jobId = await leaseJob(app, env, auth, host.id);
    await app.request(
      `/v1/host/jobs/${jobId}/complete`,
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          result: { id: jobId, choices: [{ message: { role: "assistant", content: "hello" } }] },
          usage: { prompt_tokens: 4, completion_tokens: 2 },
        }),
      },
      env,
    );
    const res = await pending;
    expect(res.status).toBe(200);
    expect(res.headers.get(VERIFIED_HEADER)).toBe("unverified");
    const exposed = res.headers.get("Access-Control-Expose-Headers") ?? "";
    expect(exposed).toContain(VERIFIED_HEADER);

    const { token: token2, host: host2 } = await linuxHost(app, env, cookie, { seal_pubkey: sealPubkey() });
    const auth2 = { Authorization: `Bearer ${token2}`, "Content-Type": "application/json" };
    await app.request("/v1/host/heartbeat", { method: "POST", headers: auth, body: JSON.stringify({ host_id: host.id, paused_reason: "manual" }) }, env);
    const pendingSse = app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", stream: true, messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    const sseJob = await leaseJob(app, env, auth2, host2.id);
    await app.request(`/v1/host/jobs/${sseJob}/push`, { method: "POST", headers: auth2, body: JSON.stringify({ content: "hel" }) }, env);
    await app.request(
      `/v1/host/jobs/${sseJob}/complete`,
      {
        method: "POST",
        headers: auth2,
        body: JSON.stringify({
          result: { id: sseJob, choices: [{ message: { role: "assistant", content: "hello" } }] },
          usage: { prompt_tokens: 4, completion_tokens: 2 },
        }),
      },
      env,
    );
    const sse = await pendingSse;
    expect(sse.status).toBe(200);
    expect(sse.headers.get("content-type")).toContain("text/event-stream");
    expect(sse.headers.get(VERIFIED_HEADER)).toBe("unverified");
    await sse.text();
  });

  it("sets committed on a non-stream response when the host stored a commitment", async () => {
    const { app, env, store } = makeApp({ now: () => 9_000 });
    const { cookie, body } = await signup(app, env, "verified-commit@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-verified-commit", 9_000);
    const priv = ed25519.utils.randomSecretKey();
    const signPubkey = Buffer.from(ed25519.getPublicKey(priv)).toString("base64");
    const { token, host } = await linuxHost(app, env, cookie, { sign_pubkey: signPubkey });
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const apiKey = (
      await json<{ key: string }>(
        await app.request(
          "/v1/api-keys",
          { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: "{}" },
          env,
        ),
      )
    ).key;

    const pending = app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    const jobId = await leaseJob(app, env, auth, host.id);
    await app.request(
      `/v1/host/jobs/${jobId}/complete`,
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          result: { id: jobId, choices: [{ message: { role: "assistant", content: "hello" } }] },
          usage: { prompt_tokens: 4, completion_tokens: 2 },
          logprobs: [
            { token: "hel", token_id: 1, logprob: -0.1 },
            { token: "lo", token_id: 2, logprob: -0.2 },
          ],
          commitment: "Y29tbWl0",
        }),
      },
      env,
    );
    const res = await pending;
    expect(res.status).toBe(200);
    expect(res.headers.get(VERIFIED_HEADER)).toBe("committed");
  });

  it("does not call an answer checked because of its computer's security software", async () => {
    const { app, env, store } = makeApp({ now: () => 9_000 });
    const { cookie, body } = await signup(app, env, "verified-edr@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-verified-edr", 9_000);
    const { token, host } = await linuxHost(app, env, cookie, { seal_pubkey: sealPubkey() });
    await store.updateHostEdr(host.id, { trust_level: "edr" }, 9_000);
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const apiKey = (
      await json<{ key: string }>(
        await app.request(
          "/v1/api-keys",
          { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: "{}" },
          env,
        ),
      )
    ).key;

    const pendingSse = app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", stream: true, messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    const sseJob = await leaseJob(app, env, auth, host.id);
    await app.request(`/v1/host/jobs/${sseJob}/push`, { method: "POST", headers: auth, body: JSON.stringify({ content: "hel" }) }, env);
    await app.request(
      `/v1/host/jobs/${sseJob}/complete`,
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          result: { id: sseJob, choices: [{ message: { role: "assistant", content: "hello" } }] },
          usage: { prompt_tokens: 4, completion_tokens: 2 },
        }),
      },
      env,
    );
    const sse = await pendingSse;
    expect(sse.status).toBe(200);
    expect(sse.headers.get("content-type")).toContain("text/event-stream");
    expect(sse.headers.get(VERIFIED_HEADER)).toBe("unverified");
    await sse.text();
  });
});

describe("GET /v1/jobs/:id/verification", () => {
  it("returns a signed receipt for a spot-checked job with no prompt/response PII", async () => {
    const { app, env, store } = makeApp({ now: () => 9_000 });
    const { cookie, body } = await signup(app, env, "receipt-owner@example.com");
    await store.upsertHost(hostRow({ id: "host_recv", account_id: body.account.id, trust_level: "software" }));
    await store.createJob(
      jobRow({
        id: "job_recv",
        buyer_account_id: body.account.id,
        host_id: "host_recv",
        verify_status: "pass",
        commitment: "Y29tbWl0c2ln",
      }),
    );
    await store.createVerifyJob({
      id: "vj_recv",
      job_id: "job_recv",
      host_id: "host_recv",
      verifier_host_id: null,
      model: "neuronpool-tiny-chat",
      verdict: "pass",
      positions_k: 8,
      agreement: 1,
      kl: 0.01,
      created_at: 6_000,
      resolved_at: 8_000,
    });
    const apiKey = (
      await json<{ key: string }>(
        await app.request(
          "/v1/api-keys",
          { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: "{}" },
          env,
        ),
      )
    ).key;

    const res = await app.request(`/v1/jobs/job_recv/verification`, { headers: { Authorization: `Bearer ${apiKey}` } }, env);
    expect(res.status).toBe(200);
    const receipt = await json<SignedReceipt>(res);
    expect(receipt.job_id).toBe("job_recv");
    expect(receipt.coordinator_id).toBe(COORDINATOR_ID);
    expect(receipt.verified).toBe("spot-checked");
    expect(receipt.verdict).toBe("pass");
    expect(receipt.method).toBe("spot-check");
    expect(receipt.trust_tier).toBe("software");
    expect(receipt.commitment).toBe(true);
    expect(receipt.sampled).toEqual({ positions_k: 8, agreement: 1, kl: 0.01 });
    expect(receipt.verified_at).toBe(8_000);
    expect(receipt.pubkey_alg).toBe("ed25519");
    expect(typeof receipt.signature).toBe("string");

    const dumped = JSON.stringify(receipt);
    expect(dumped).not.toMatch(/PROMPT_SECRET|RESPONSE_SECRET|secret-hostname|receipt-owner@example.com/i);
    expect(receipt).not.toHaveProperty("request_json");
    expect(receipt).not.toHaveProperty("result_json");
    expect(receipt).not.toHaveProperty("hostname");
    expect(receipt).not.toHaveProperty("host_id");

    const wellKnown = await json<{ pubkey: string; pubkey_alg: string }>(
      await app.request("/.well-known/neuronpool.json", {}, env),
    );
    expect(wellKnown.pubkey_alg).toBe("ed25519");
    const { signature, ...payload } = receipt;
    expect(verifyCoordinator(wellKnown.pubkey, verificationReceiptMessage(payload), signature)).toBe(true);
  });

  it("enforces auth and 404s unknown or foreign jobs", async () => {
    const { app, env, store } = makeApp({ now: () => 9_000 });
    const owner = await signup(app, env, "receipt-a@example.com");
    const other = await signup(app, env, "receipt-b@example.com");
    await store.upsertHost(hostRow({ id: "host_own", account_id: owner.body.account.id }));
    await store.createJob(jobRow({ id: "job_own", buyer_account_id: owner.body.account.id, host_id: "host_own" }));

    const unauth = await app.request("/v1/jobs/job_own/verification", {}, env);
    expect(unauth.status).toBe(401);

    const otherKey = (
      await json<{ key: string }>(
        await app.request(
          "/v1/api-keys",
          { method: "POST", headers: { Cookie: `neuronpool_session=${other.cookie}`, "Content-Type": "application/json" }, body: "{}" },
          env,
        ),
      )
    ).key;
    const foreign = await app.request(`/v1/jobs/job_own/verification`, { headers: { Authorization: `Bearer ${otherKey}` } }, env);
    expect(foreign.status).toBe(404);
    expect(await json<{ error: string }>(foreign)).toMatchObject({ error: "not_found" });

    const ownerKey = (
      await json<{ key: string }>(
        await app.request(
          "/v1/api-keys",
          { method: "POST", headers: { Cookie: `neuronpool_session=${owner.cookie}`, "Content-Type": "application/json" }, body: "{}" },
          env,
        ),
      )
    ).key;
    const missing = await app.request(`/v1/jobs/does-not-exist/verification`, { headers: { Authorization: `Bearer ${ownerKey}` } }, env);
    expect(missing.status).toBe(404);

    const cookieOk = await app.request(`/v1/jobs/job_own/verification`, { headers: { Cookie: `neuronpool_session=${owner.cookie}` } }, env);
    expect(cookieOk.status).toBe(200);
  });

  it("getVerificationReceipt returns null for an unknown job", async () => {
    const store = new MemoryNeuronpoolStore();
    expect(await getVerificationReceipt(store, "missing")).toBeNull();
  });
});
