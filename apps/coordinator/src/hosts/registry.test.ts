import { APP_NAME, COORDINATOR_ID, OFFLINE_AFTER_MS, PROTOCOL_VERSION } from "@neuronpool/shared";
import { describe, expect, it } from "vitest";
import { creditAccount } from "../billing/metering";
import { json, makeApp, signup } from "../test-helpers";

async function hostToken(app: ReturnType<typeof makeApp>["app"], env: ReturnType<typeof makeApp>["env"], cookie: string) {
  const res = await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
  return (await json<{ token: string }>(res)).token;
}

describe("host registry", () => {
  it("marks a host online on heartbeat and offline after 45s", async () => {
    let now = 1_000_000;
    const { app, env } = makeApp({ now: () => now });
    const { cookie } = await signup(app, env, "host@example.com");
    const token = await hostToken(app, env, cookie);
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const reg = await app.request(
      "/v1/host/register",
      { method: "POST", headers: auth, body: JSON.stringify({ os: "linux", hostname: "gpu1", runner: "llamacpp" }) },
      env,
    );
    const { host } = await json<{ host: { id: string } }>(reg);
    const beat = await app.request(
      "/v1/host/heartbeat",
      { method: "POST", headers: auth, body: JSON.stringify({ host_id: host.id }) },
      env,
    );
    expect(await json(beat)).toMatchObject({ ok: true, online: true });
    const listed = await app.request("/v1/hosts", { headers: { Authorization: `Bearer ${token}` } }, env);
    const body = await json<{ hosts: Array<{ online: boolean; os: string; max_concurrency: number; sell_idle: number; revoked_at: number | null; trust_level: string; reputation: number; probation: number; quarantined: number; unverifiable: number; created_at: number }> }>(listed);
    expect(body.hosts[0]?.online).toBe(true);
    expect(body.hosts[0]?.os).toBe("linux");
    expect(body.hosts[0]?.max_concurrency).toBe(1);
    expect(body.hosts[0]?.sell_idle).toBe(0);
    expect(body.hosts[0]?.revoked_at).toBeNull();
    expect(body.hosts[0]?.trust_level).toBe("none");
    expect(body.hosts[0]?.unverifiable).toBe(0);
    expect(body.hosts[0]?.reputation).toBe(50);
    expect(body.hosts[0]?.probation).toBe(1);
    expect(body.hosts[0]?.quarantined).toBe(0);
    expect(body.hosts[0]?.created_at).toBe(now);
    now += OFFLINE_AFTER_MS + 1;
    const later = await app.request("/v1/hosts", { headers: { Authorization: `Bearer ${token}` } }, env);
    expect((await json<{ hosts: Array<{ online: boolean }> }>(later)).hosts[0]?.online).toBe(false);
  });

  it("returns a persisted max_concurrency from GET /v1/hosts", async () => {
    const { app, env, store } = makeApp();
    const { cookie } = await signup(app, env, "cc-list@example.com");
    const token = await hostToken(app, env, cookie);
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const reg = await app.request(
      "/v1/host/register",
      { method: "POST", headers: auth, body: JSON.stringify({ os: "linux", hostname: "cc-box", runner: "llamacpp" }) },
      env,
    );
    const { host } = await json<{ host: { id: string } }>(reg);
    const stored = await store.getHost(host.id);
    await store.upsertHost({ ...stored!, max_concurrency: 3 });
    const listed = await app.request("/v1/hosts", { headers: { Authorization: `Bearer ${token}` } }, env);
    const body = await json<{ hosts: Array<{ max_concurrency: number }> }>(listed);
    expect(body.hosts[0]?.max_concurrency).toBe(3);
  });

  it("stores CF-IPCountry on register and ignores Cloudflare unknowns", async () => {
    const { app, env, store } = makeApp({ now: () => 2_000_000 });
    const { cookie } = await signup(app, env, "geo@example.com");
    const token = await hostToken(app, env, cookie);
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const us = await app.request(
      "/v1/host/register",
      {
        method: "POST",
        headers: { ...auth, "CF-IPCountry": "us" },
        body: JSON.stringify({ os: "linux", hostname: "us-box", runner: "llamacpp", host_id: "host_us" }),
      },
      env,
    );
    expect(us.status).toBe(200);
    expect((await store.getHost("host_us"))?.country_code).toBe("US");
    const xx = await app.request(
      "/v1/host/register",
      {
        method: "POST",
        headers: { ...auth, "CF-IPCountry": "XX" },
        body: JSON.stringify({ os: "linux", hostname: "anon", runner: "llamacpp", host_id: "host_xx" }),
      },
      env,
    );
    expect(xx.status).toBe(200);
    expect((await store.getHost("host_xx"))?.country_code ?? null).toBeNull();
  });

  it("stores resident models from heartbeat and lists them on /v1/hosts", async () => {
    const now = 1_100_000;
    const { app, env } = makeApp({ now: () => now });
    const { cookie } = await signup(app, env, "resident@example.com");
    const token = await hostToken(app, env, cookie);
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const reg = await app.request(
      "/v1/host/register",
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ os: "linux", hostname: "gpu1", runner: "llamacpp", models: ["gpt-oss-20b"] }),
      },
      env,
    );
    const { host } = await json<{ host: { id: string } }>(reg);
    const beat = await app.request(
      "/v1/host/heartbeat",
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ host_id: host.id, models: ["gpt-oss-20b"], resident: ["gpt-oss-20b"] }),
      },
      env,
    );
    expect(beat.status).toBe(200);
    const listed = await app.request("/v1/hosts", { headers: { Authorization: `Bearer ${token}` } }, env);
    const body = await json<{ hosts: Array<{ models: string[]; resident: string[] }> }>(listed);
    expect(body.hosts[0]?.models).toEqual(["gpt-oss-20b"]);
    expect(body.hosts[0]?.resident).toEqual(["gpt-oss-20b"]);
    const cold = await app.request(
      "/v1/host/heartbeat",
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ host_id: host.id, models: ["gpt-oss-20b"], resident: [] }),
      },
      env,
    );
    expect(cold.status).toBe(200);
    const after = await app.request("/v1/hosts", { headers: { Authorization: `Bearer ${token}` } }, env);
    expect((await json<{ hosts: Array<{ resident: string[] }> }>(after)).hosts[0]?.resident).toEqual([]);
  });

  it("registers macos mlx hosts", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "mlx@example.com");
    const token = await hostToken(app, env, cookie);
    const res = await app.request(
      "/v1/host/register",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ os: "macos", hostname: "mac", runner: "mlx", models: ["mlx", "neuronpool-tiny-chat"] }),
      },
      env,
    );
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ host: { os: "macos", hostname: "mac", runner: "mlx" } });
  });

  it("allows llama.cpp fallback on macos", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "macllama@example.com");
    const token = await hostToken(app, env, cookie);
    const res = await app.request(
      "/v1/host/register",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ os: "macos", hostname: "mac", runner: "llamacpp" }),
      },
      env,
    );
    expect(res.status).toBe(200);
    expect(await json<{ host: { runner: string } }>(res).then((b) => b.host.runner)).toBe("llamacpp");
  });

  it("persists a reported hardware summary and returns it from /v1/hosts", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "hw@example.com");
    const token = await hostToken(app, env, cookie);
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const hardware = {
      arch: "x64",
      cpu: "Intel(R) Core(TM) i9-9900K CPU @ 3.60GHz",
      ram_gb: 32,
      gpus: [{ vendor: "nvidia", model: "NVIDIA GeForce RTX 4090", vram_gb: 24 }],
    };
    const reg = await app.request(
      "/v1/host/register",
      { method: "POST", headers: auth, body: JSON.stringify({ os: "linux", hostname: "gpu1", runner: "llamacpp", hardware }) },
      env,
    );
    expect(reg.status).toBe(200);
    expect(await json<{ host: { arch: string } }>(reg).then((b) => b.host.arch)).toBe("x64");
    const listed = await app.request("/v1/hosts", { headers: { Authorization: `Bearer ${token}` } }, env);
    const body = await json<{ hosts: Array<{ arch: string | null; hardware: typeof hardware | null }> }>(listed);
    expect(body.hosts[0]?.arch).toBe("x64");
    expect(body.hosts[0]?.hardware).toEqual(hardware);
  });

  it("returns null hardware for hosts registered without a summary", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "nohw@example.com");
    const token = await hostToken(app, env, cookie);
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    await app.request(
      "/v1/host/register",
      { method: "POST", headers: auth, body: JSON.stringify({ os: "linux", hostname: "box", runner: "llamacpp" }) },
      env,
    );
    const listed = await app.request("/v1/hosts", { headers: { Authorization: `Bearer ${token}` } }, env);
    const body = await json<{ hosts: Array<{ arch: string | null; hardware: unknown }> }>(listed);
    expect(body.hosts[0]?.arch).toBeNull();
    expect(body.hosts[0]?.hardware).toBeNull();
  });

  it("persists registered identity keys and surfaces sign_pubkey", async () => {
    const { app, env, store } = makeApp();
    const { cookie } = await signup(app, env, "keys@example.com");
    const token = await hostToken(app, env, cookie);
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const signPubkey = "c2lnbi1wdWJsaWMta2V5LWJhc2U2NA==";
    const sealPubkey = "AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA=";
    const reg = await app.request(
      "/v1/host/register",
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          os: "linux",
          hostname: "gpu1",
          runner: "llamacpp",
          sign_pubkey: signPubkey,
          seal_pubkey: sealPubkey,
        }),
      },
      env,
    );
    expect(reg.status).toBe(200);
    const { host } = await json<{ host: { id: string; sign_pubkey: string } }>(reg);
    expect(host.sign_pubkey).toBe(signPubkey);
    const stored = await store.getHost(host.id);
    expect(stored?.sign_pubkey).toBe(signPubkey);
    expect(stored?.seal_pubkey).toBe(sealPubkey);
    const listed = await app.request("/v1/hosts", { headers: { Authorization: `Bearer ${token}` } }, env);
    const body = await json<{ hosts: Array<{ sign_pubkey: string | null }> }>(listed);
    expect(body.hosts[0]?.sign_pubkey).toBe(signPubkey);
  });

  it("registers a legacy host with no identity keys as null", async () => {
    const { app, env, store } = makeApp();
    const { cookie } = await signup(app, env, "legacy@example.com");
    const token = await hostToken(app, env, cookie);
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const reg = await app.request(
      "/v1/host/register",
      { method: "POST", headers: auth, body: JSON.stringify({ os: "linux", hostname: "old", runner: "llamacpp" }) },
      env,
    );
    const { host } = await json<{ host: { id: string; sign_pubkey: string | null } }>(reg);
    expect(host.sign_pubkey).toBeNull();
    const stored = await store.getHost(host.id);
    expect(stored?.sign_pubkey ?? null).toBeNull();
    expect(stored?.seal_pubkey ?? null).toBeNull();
  });

  it("rejects ollama registration", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "ollama@example.com");
    const token = await hostToken(app, env, cookie);
    const res = await app.request(
      "/v1/host/register",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ os: "linux", hostname: "box", runner: "ollama" }),
      },
      env,
    );
    expect(res.status).toBe(400);
    expect(await json(res)).toMatchObject({ error: "invalid_runtime" });
  });
});

describe("host protocol version negotiation", () => {
  it("serves host calls without an X-NeuronPool-Protocol header (defaults to current)", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "proto-default@example.com");
    const token = await hostToken(app, env, cookie);
    const res = await app.request(
      "/v1/host/register",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ os: "linux", hostname: "gpu1", runner: "llamacpp" }),
      },
      env,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("X-NeuronPool-Protocol")).toBe(String(PROTOCOL_VERSION));
  });

  it("accepts a matching major protocol version and echoes the header", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "proto-match@example.com");
    const token = await hostToken(app, env, cookie);
    const res = await app.request(
      "/v1/host/register",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "X-NeuronPool-Protocol": String(PROTOCOL_VERSION),
        },
        body: JSON.stringify({ os: "linux", hostname: "gpu1", runner: "llamacpp" }),
      },
      env,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("X-NeuronPool-Protocol")).toBe(String(PROTOCOL_VERSION));
  });

  it("rejects a major protocol mismatch with 426 upgrade_required", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "proto-mismatch@example.com");
    const token = await hostToken(app, env, cookie);
    const res = await app.request(
      "/v1/host/register",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          "X-NeuronPool-Protocol": String(PROTOCOL_VERSION + 1),
        },
        body: JSON.stringify({ os: "linux", hostname: "gpu1", runner: "llamacpp" }),
      },
      env,
    );
    expect(res.status).toBe(426);
    expect(res.headers.get("X-NeuronPool-Protocol")).toBe(String(PROTOCOL_VERSION));
    expect(await json(res)).toMatchObject({ error: "upgrade_required", protocol_version: PROTOCOL_VERSION });
  });

  it("does not attach the protocol header to non-host routes", async () => {
    const { app, env } = makeApp();
    const res = await app.request("/health", {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get("X-NeuronPool-Protocol")).toBeNull();
  });
});

describe("coordinator identity", () => {
  it("returns coordinator_id on register, heartbeat and lease responses", async () => {
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, "coord-id@example.com");
    const token = await hostToken(app, env, cookie);
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const reg = await app.request(
      "/v1/host/register",
      { method: "POST", headers: auth, body: JSON.stringify({ os: "linux", hostname: "gpu1", runner: "llamacpp" }) },
      env,
    );
    const regBody = await json<{ coordinator_id: string; host: { id: string } }>(reg);
    expect(regBody.coordinator_id).toBe(COORDINATOR_ID);
    const beat = await app.request(
      "/v1/host/heartbeat",
      { method: "POST", headers: auth, body: JSON.stringify({ host_id: regBody.host.id }) },
      env,
    );
    expect((await json<{ coordinator_id: string }>(beat)).coordinator_id).toBe(COORDINATOR_ID);
    const lease = await app.request(
      "/v1/host/lease",
      { method: "POST", headers: auth, body: JSON.stringify({ host_id: regBody.host.id }) },
      env,
    );
    expect((await json<{ coordinator_id: string; job: null }>(lease)).coordinator_id).toBe(COORDINATOR_ID);
  });

  it("returns coordinator_id across the job lifecycle responses", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "coord-jobs@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-coord", Date.now());
    const token = await hostToken(app, env, cookie);
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const reg = await app.request(
      "/v1/host/register",
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ sell_idle: true, os: "linux", hostname: "box", runner: "llamacpp", models: ["neuronpool-tiny-chat"] }),
      },
      env,
    );
    const hostId = (await json<{ host: { id: string } }>(reg)).host.id;
    const keyRes = await app.request(
      "/v1/api-keys",
      { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: "{}" },
      env,
    );
    const apiKey = (await json<{ key: string }>(keyRes)).key;
    const pending = app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    let jobId = "";
    for (let i = 0; i < 40; i++) {
      const leased = await json<{ job: { id: string } | null }>(
        await app.request("/v1/host/lease", { method: "POST", headers: auth, body: JSON.stringify({ host_id: hostId }) }, env),
      );
      if (leased.job?.id) {
        jobId = leased.job.id;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(jobId).toBeTruthy();
    const start = await app.request(`/v1/host/jobs/${jobId}/start`, { method: "POST", headers: auth, body: "{}" }, env);
    expect((await json<{ coordinator_id: string }>(start)).coordinator_id).toBe(COORDINATOR_ID);
    const push = await app.request(
      `/v1/host/jobs/${jobId}/push`,
      { method: "POST", headers: auth, body: JSON.stringify({ content: "hi" }) },
      env,
    );
    expect((await json<{ coordinator_id: string }>(push)).coordinator_id).toBe(COORDINATOR_ID);
    const complete = await app.request(
      `/v1/host/jobs/${jobId}/complete`,
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          result: { id: jobId, choices: [{ message: { role: "assistant", content: "hello" } }] },
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        }),
      },
      env,
    );
    expect((await json<{ coordinator_id: string }>(complete)).coordinator_id).toBe(COORDINATOR_ID);
    expect((await pending).status).toBe(200);
  });

  it("serves GET /.well-known/neuronpool.json advertising protocol, id and endpoints", async () => {
    const { app, env } = makeApp();
    const res = await app.request("/.well-known/neuronpool.json", {}, env);
    expect(res.status).toBe(200);
    const doc = await json<{
      protocol_version: number;
      coordinator_id: string;
      name: string;
      url: string;
      endpoints: Record<string, string>;
    }>(res);
    expect(doc.protocol_version).toBe(PROTOCOL_VERSION);
    expect(doc.coordinator_id).toBe(COORDINATOR_ID);
    expect(doc.name).toBe(APP_NAME);
    expect(doc.url).toMatch(/^https?:\/\//);
    expect(doc.endpoints.register).toBe("/v1/host/register");
    expect(doc.endpoints.heartbeat).toBe("/v1/host/heartbeat");
    expect(doc.endpoints.challenge).toBe("/v1/host/challenge");
    expect(doc.endpoints.rotate_keys).toBe("/v1/host/keys/rotate");
    expect(doc.endpoints.lease).toBe("/v1/host/lease");
    expect(doc.endpoints.chat_completions).toBe("/v1/chat/completions");
    expect(doc.endpoints.completions).toBe("/v1/completions");
    expect(doc.endpoints.messages).toBe("/v1/messages");
    expect(doc.endpoints.responses).toBe("/v1/responses");
    expect(doc.endpoints.embeddings).toBe("/v1/embeddings");
    expect(doc.endpoints.image_generations).toBe("/v1/images/generations");
    expect(doc.endpoints.audio_transcriptions).toBe("/v1/audio/transcriptions");
    expect(doc.endpoints.docs).toBe("/docs");
  });
});
