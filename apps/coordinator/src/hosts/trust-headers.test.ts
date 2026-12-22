import { COORDINATOR_ID } from "@neuronpool/shared";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { describe, expect, it } from "vitest";
import { sha256Hex } from "../crypto";
import { MemoryJobHub } from "../jobs/job-hub";
import { creditAccount } from "../billing/metering";
import { json, makeApp, signup } from "../test-helpers";

function sealPubkey(): string {
  return Buffer.from(x25519.getPublicKey(x25519.utils.randomSecretKey())).toString("base64");
}

async function hostPseudonym(hostId: string): Promise<string> {
  return (await sha256Hex(hostId)).slice(0, 12);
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

function attestationMessage(jobId: string, content: string): Uint8Array {
  const id = new TextEncoder().encode(jobId);
  const hash = sha256(new TextEncoder().encode(content));
  const out = new Uint8Array(id.length + hash.length);
  out.set(id, 0);
  out.set(hash, id.length);
  return out;
}

function signAttestation(priv: Uint8Array, jobId: string, content: string): string {
  return Buffer.from(ed25519.sign(attestationMessage(jobId, content), priv)).toString("base64");
}

async function completeJob(
  app: ReturnType<typeof makeApp>["app"],
  env: ReturnType<typeof makeApp>["env"],
  auth: Record<string, string>,
  jobId: string,
  content = "hello",
  extra: Record<string, unknown> = {},
) {
  return app.request(
    `/v1/host/jobs/${jobId}/complete`,
    {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        result: { id: jobId, choices: [{ message: { role: "assistant", content } }], ...extra },
        usage: { prompt_tokens: 4, completion_tokens: 2 },
      }),
    },
    env,
  );
}

describe("trust headers", () => {
  it("sets X-NeuronPool-Coordinator on a non-streaming hub wait", async () => {
    const hub = new MemoryJobHub();
    const pending = hub.wait("job-coord-json", false, 5_000);
    await hub.complete("job-coord-json", { id: "job-coord-json", choices: [{ message: { content: "ok" } }] });
    const res = await pending;
    expect(res.headers.get("Inference-Id")).toBe("job-coord-json");
    expect(res.headers.get("X-NeuronPool-Coordinator")).toBe(COORDINATOR_ID);
  });

  it("sets X-NeuronPool-Coordinator on a streaming hub wait", async () => {
    const hub = new MemoryJobHub();
    const pending = hub.wait("job-coord-sse", true, 5_000);
    await hub.push("job-coord-sse", "hi");
    await hub.complete("job-coord-sse", { id: "job-coord-sse" });
    const res = await pending;
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(res.headers.get("Inference-Id")).toBe("job-coord-sse");
    expect(res.headers.get("X-NeuronPool-Coordinator")).toBe(COORDINATOR_ID);
    await res.text();
  });

  it("sets Host/Trust/Coordinator on a non-streaming /v1/chat/completions response", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "trust-json@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-trust-json", Date.now());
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
    await completeJob(app, env, auth, jobId);
    const res = await pending;
    expect(res.status).toBe(200);
    expect(res.headers.get("Inference-Id")).toBe(jobId);
    expect(res.headers.get("X-NeuronPool-Coordinator")).toBe(COORDINATOR_ID);
    expect(res.headers.get("X-NeuronPool-Host")).toBe(await hostPseudonym(host.id));
    expect(res.headers.get("X-NeuronPool-Trust")).toBe(host.trust_level ?? "none");
    expect(res.headers.get("X-NeuronPool-Pool")).toBeNull();
    const exposed = res.headers.get("Access-Control-Expose-Headers") ?? "";
    expect(exposed).toContain("X-NeuronPool-Host");
    expect(exposed).toContain("X-NeuronPool-Trust");
    expect(exposed).toContain("X-NeuronPool-Coordinator");
    expect(exposed).toContain("Inference-Id");
  });

  it("sets Host/Trust/Coordinator on a streaming /v1/chat/completions response", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "trust-sse@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-trust-sse", Date.now());
    const { token, host } = await linuxHost(app, env, cookie, { seal_pubkey: sealPubkey() });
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
        body: JSON.stringify({ model: "neuronpool-tiny-chat", stream: true, messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    const jobId = await leaseJob(app, env, auth, host.id);
    await app.request(`/v1/host/jobs/${jobId}/push`, { method: "POST", headers: auth, body: JSON.stringify({ content: "hel" }) }, env);
    await completeJob(app, env, auth, jobId);
    const res = await pending;
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(res.headers.get("Inference-Id")).toBe(jobId);
    expect(res.headers.get("X-NeuronPool-Coordinator")).toBe(COORDINATOR_ID);
    expect(res.headers.get("X-NeuronPool-Host")).toBe(await hostPseudonym(host.id));
    expect(res.headers.get("X-NeuronPool-Trust")).toBe(host.trust_level ?? "none");
    expect(await res.text()).toContain("[DONE]");
  });

  it("sets X-NeuronPool-Pool on stream and non-stream pool-routed responses", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "trust-pool@example.com");
    const pool = (
      await json<{ pool: { id: string } }>(
        await app.request(
          "/v1/pools",
          {
            method: "POST",
            headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" },
            body: JSON.stringify({ name: "Squad" }),
          },
          env,
        ),
      )
    ).pool;
    const token = (
      await json<{ token: string }>(await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env))
    ).token;
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const reg = await app.request(
      "/v1/host/register",
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ sell_idle: true, os: "linux",
          hostname: "box",
          runner: "llamacpp",
          models: ["neuronpool-tiny-chat"],
          pool_id: pool.id,
          seal_pubkey: sealPubkey(),
        }),
      },
      env,
    );
    const host = (await json<{ host: { id: string } }>(reg)).host;
    const apiKey = (
      await json<{ key: string }>(
        await app.request(
          "/v1/api-keys",
          {
            method: "POST",
            headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" },
            body: JSON.stringify({ pool_id: pool.id }),
          },
          env,
        ),
      )
    ).key;

    const pendingJson = app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "X-NeuronPool-Route": "pool" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    const jsonJobId = await leaseJob(app, env, auth, host.id);
    await completeJob(app, env, auth, jsonJobId, "ok");
    const jsonRes = await pendingJson;
    expect(jsonRes.headers.get("X-NeuronPool-Pool")).toBe(pool.id);
    expect(jsonRes.headers.get("X-NeuronPool-Coordinator")).toBe(COORDINATOR_ID);
    expect(jsonRes.headers.get("X-NeuronPool-Host")).toBe(await hostPseudonym(host.id));

    const pendingSse = app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "X-NeuronPool-Route": "pool" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", stream: true, messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    const sseJobId = await leaseJob(app, env, auth, host.id);
    await app.request(`/v1/host/jobs/${sseJobId}/push`, { method: "POST", headers: auth, body: JSON.stringify({ content: "ok" }) }, env);
    await completeJob(app, env, auth, sseJobId, "ok");
    const sseRes = await pendingSse;
    expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
    expect(sseRes.headers.get("X-NeuronPool-Pool")).toBe(pool.id);
    expect(sseRes.headers.get("X-NeuronPool-Coordinator")).toBe(COORDINATOR_ID);
    expect(sseRes.headers.get("X-NeuronPool-Host")).toBe(await hostPseudonym(host.id));
    await sseRes.text();
  });
});

describe("response attestation", () => {
  it("surfaces X-NeuronPool-Attestation on hub wait and strips it from the JSON body", async () => {
    const hub = new MemoryJobHub();
    const pending = hub.wait("job-attest-hub", false, 5_000);
    await hub.complete("job-attest-hub", {
      id: "job-attest-hub",
      choices: [{ message: { content: "ok" } }],
      attestation: "dGVzdC1zaWc=",
    });
    const res = await pending;
    expect(res.headers.get("X-NeuronPool-Attestation")).toBe("dGVzdC1zaWc=");
    const body = await json<{ attestation?: string; choices?: unknown }>(res);
    expect(body.attestation).toBeUndefined();
    expect(body.choices).toBeTruthy();
  });

  it("verifies X-NeuronPool-Attestation against the host sign_pubkey over job_id || sha256(content)", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "attest-json@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-attest-json", Date.now());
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
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", Origin: "https://buyer.example" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    const jobId = await leaseJob(app, env, auth, host.id);
    const content = "attested-hello";
    await completeJob(app, env, auth, jobId, content, { attestation: signAttestation(priv, jobId, content) });
    const res = await pending;
    expect(res.status).toBe(200);
    const header = res.headers.get("X-NeuronPool-Attestation");
    expect(header).toEqual(expect.any(String));
    const exposed = res.headers.get("Access-Control-Expose-Headers") ?? "";
    expect(exposed).toContain("X-NeuronPool-Attestation");
    const payload = await json<{ attestation?: string; choices?: Array<{ message?: { content?: string } }> }>(res);
    expect(payload.attestation).toBeUndefined();
    expect(payload.choices?.[0]?.message?.content).toBe(content);

    const sig = new Uint8Array(Buffer.from(header!, "base64"));
    expect(ed25519.verify(sig, attestationMessage(jobId, content), ed25519.getPublicKey(priv))).toBe(true);
    expect(ed25519.verify(sig, attestationMessage(jobId, `${content}x`), ed25519.getPublicKey(priv))).toBe(false);
  });
});
