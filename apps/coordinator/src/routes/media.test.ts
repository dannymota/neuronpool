import { describe, expect, it } from "vitest";
import { creditAccount } from "../billing/metering";
import { IMAGE_MODEL_ID, STT_MODEL_ID } from "../catalog";
import { imageJobRequest, toImagesResponse, toTranscriptionResponse, transcriptionJobRequest } from "./media";
import { json, makeApp, signup } from "../test-helpers";

async function linuxHost(
  app: ReturnType<typeof makeApp>["app"],
  env: ReturnType<typeof makeApp>["env"],
  cookie: string,
  models: string[],
) {
  const tokenRes = await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
  const token = (await json<{ token: string }>(tokenRes)).token;
  const reg = await app.request(
    "/v1/host/register",
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ sell_idle: true, os: "linux", hostname: `box-${models.join("-")}-${Math.random().toString(16).slice(2, 8)}`, runner: "llamacpp", models }),
    },
    env,
  );
  const host = (await json<{ host: { id: string } }>(reg)).host;
  return { token, host };
}

async function apiKey(app: ReturnType<typeof makeApp>["app"], env: ReturnType<typeof makeApp>["env"], cookie: string) {
  const keyRes = await app.request(
    "/v1/api-keys",
    { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: "{}" },
    env,
  );
  return (await json<{ key: string }>(keyRes)).key;
}

async function leaseJob(
  app: ReturnType<typeof makeApp>["app"],
  env: ReturnType<typeof makeApp>["env"],
  auth: Record<string, string>,
  hostId: string,
) {
  for (let i = 0; i < 40; i++) {
    const leased = await json<{ job: { id: string; request?: unknown } | null }>(
      await app.request("/v1/host/lease", { method: "POST", headers: auth, body: JSON.stringify({ host_id: hostId }) }, env),
    );
    if (leased.job?.id) return leased.job;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("job was never leased");
}

function threeSeconds(): string {
  const wav = Buffer.alloc(44 + 3 * 16_000 * 2);
  wav.write("RIFF", 0);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16_000, 24);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(3 * 16_000 * 2, 40);
  return wav.toString("base64");
}

describe("image/stt request translation", () => {
  it("wraps an OpenAI image body as an image-kind job", () => {
    expect(imageJobRequest({ model: IMAGE_MODEL_ID, prompt: "a lamp", n: 2 })).toMatchObject({
      kind: "image",
      model: IMAGE_MODEL_ID,
      prompt: "a lamp",
      n: 2,
      messages: [{ role: "user", content: "a lamp" }],
    });
    expect(imageJobRequest({ prompt: "  " })).toBeNull();
  });

  it("wraps transcription input as an stt-kind job", () => {
    expect(transcriptionJobRequest({ model: STT_MODEL_ID, audio_b64: "QQ==", duration_seconds: 4 })).toMatchObject({
      kind: "stt",
      model: STT_MODEL_ID,
      audio_b64: "QQ==",
      duration_seconds: 4,
    });
    expect(transcriptionJobRequest({ audio_b64: "" })).toBeNull();
  });

  it("reshapes host results into OpenAI image and transcription payloads", () => {
    expect(toImagesResponse({ data: [{ b64_json: "abc" }], created: 9 }, 1)).toEqual({
      created: 9,
      data: [{ b64_json: "abc" }],
    });
    expect(toTranscriptionResponse({ text: "hello" })).toEqual({ text: "hello" });
  });
});

describe("POST /v1/images/generations", () => {
  it("rejects a non-image catalog model with a clear error", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "img-deny@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-deny", Date.now());
    await linuxHost(app, env, cookie, ["neuronpool-tiny-chat"]);
    const key = await apiKey(app, env, cookie);
    const res = await app.request(
      "/v1/images/generations",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", prompt: "a cube" }),
      },
      env,
    );
    expect(res.status).toBe(400);
    expect(await json(res)).toMatchObject({ error: { code: "model_not_image", type: "invalid_request_error" } });
  });

  it("returns 503 when only chat hosts are online for an image model", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "img-nohost@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-nohost", Date.now());
    await linuxHost(app, env, cookie, ["neuronpool-tiny-chat"]);
    const key = await apiKey(app, env, cookie);
    const res = await app.request(
      "/v1/images/generations",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: IMAGE_MODEL_ID, prompt: "a cube" }),
      },
      env,
    );
    expect(res.status).toBe(503);
    expect(await json(res)).toMatchObject({ error: { code: "no_hosts" } });
  });

  it("routes only to hosts advertising the image model", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "img-ok@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-ok", Date.now());
    const chat = await linuxHost(app, env, cookie, ["neuronpool-tiny-chat"]);
    const image = await linuxHost(app, env, cookie, [IMAGE_MODEL_ID]);
    const chatAuth = { Authorization: `Bearer ${chat.token}`, "Content-Type": "application/json" };
    const imageAuth = { Authorization: `Bearer ${image.token}`, "Content-Type": "application/json" };
    const key = await apiKey(app, env, cookie);

    const pending = app.request(
      "/v1/images/generations",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: IMAGE_MODEL_ID, prompt: "a lamp", n: 1 }),
      },
      env,
    );

    const chatLease = await json<{ job: { id: string } | null }>(
      await app.request("/v1/host/lease", { method: "POST", headers: chatAuth, body: JSON.stringify({ host_id: chat.host.id }) }, env),
    );
    expect(chatLease.job).toBeNull();

    const leased = await leaseJob(app, env, imageAuth, image.host.id);
    const queued = await store.getJob(leased.id);
    const forwarded = JSON.parse(queued!.request_json) as { kind?: string; prompt?: string; model: string };
    expect(queued!.kind).toBe("image");
    expect(forwarded.kind).toBe("image");
    expect(forwarded.model).toBe(IMAGE_MODEL_ID);
    expect(forwarded.prompt).toBe("a lamp");

    await app.request(
      `/v1/host/jobs/${leased.id}/complete`,
      {
        method: "POST",
        headers: imageAuth,
        body: JSON.stringify({
          result: { created: 1, data: [{ b64_json: "aaa" }] },
          usage: { prompt_tokens: 0, completion_tokens: 1, media_units: 1 },
        }),
      },
      env,
    );

    const res = await pending;
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ data: [{ b64_json: "aaa" }] });
    const settled = await store.getJob(leased.id);
    expect(settled?.media_units).toBe(1);
  });

  it("routes a pool-scoped key onto a free pool job and returns X-NeuronPool-Pool", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "img-pool@example.com");
    const pool = (
      await json<{ pool: { id: string } }>(
        await app.request(
          "/v1/pools",
          { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: JSON.stringify({ name: "Media" }) },
          env,
        ),
      )
    ).pool;
    const tokenRes = await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    const token = (await json<{ token: string }>(tokenRes)).token;
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const reg = await app.request(
      "/v1/host/register",
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ sell_idle: true, os: "linux", hostname: "img-pool", runner: "llamacpp", models: [IMAGE_MODEL_ID], pool_id: pool.id }),
      },
      env,
    );
    const host = (await json<{ host: { id: string } }>(reg)).host;
    const key = (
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
    expect(await store.getBalance(body.account.id)).toBe(0);

    const pending = app.request(
      "/v1/images/generations",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "X-NeuronPool-Route": "pool" },
        body: JSON.stringify({ model: IMAGE_MODEL_ID, prompt: "a lamp", n: 1 }),
      },
      env,
    );

    const leased = await leaseJob(app, env, auth, host.id);
    await app.request(
      `/v1/host/jobs/${leased.id}/complete`,
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          result: { created: 1, data: [{ b64_json: "aaa" }] },
          usage: { prompt_tokens: 0, completion_tokens: 1, media_units: 1 },
        }),
      },
      env,
    );

    const res = await pending;
    expect(res.status).toBe(200);
    expect(res.headers.get("X-NeuronPool-Pool")).toBe(pool.id);
    expect(await store.getBalance(body.account.id)).toBe(0);
  });
});

describe("POST /v1/audio/transcriptions", () => {
  it("rejects a non-stt catalog model with a clear error", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "stt-deny@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-stt-deny", Date.now());
    await linuxHost(app, env, cookie, ["neuronpool-tiny-chat"]);
    const key = await apiKey(app, env, cookie);
    const res = await app.request(
      "/v1/audio/transcriptions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", audio_b64: "QQ==", duration_seconds: 2 }),
      },
      env,
    );
    expect(res.status).toBe(400);
    expect(await json(res)).toMatchObject({ error: { code: "model_not_stt", type: "invalid_request_error" } });
  });

  it("routes only to hosts advertising the stt model", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "stt-ok@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-stt-ok", Date.now());
    const chat = await linuxHost(app, env, cookie, ["neuronpool-tiny-chat"]);
    const stt = await linuxHost(app, env, cookie, [STT_MODEL_ID]);
    const chatAuth = { Authorization: `Bearer ${chat.token}`, "Content-Type": "application/json" };
    const sttAuth = { Authorization: `Bearer ${stt.token}`, "Content-Type": "application/json" };
    const key = await apiKey(app, env, cookie);

    const pending = app.request(
      "/v1/audio/transcriptions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: STT_MODEL_ID, audio_b64: threeSeconds(), duration_seconds: 1 }),
      },
      env,
    );

    const chatLease = await json<{ job: { id: string } | null }>(
      await app.request("/v1/host/lease", { method: "POST", headers: chatAuth, body: JSON.stringify({ host_id: chat.host.id }) }, env),
    );
    expect(chatLease.job).toBeNull();

    const leased = await leaseJob(app, env, sttAuth, stt.host.id);
    const queued = await store.getJob(leased.id);
    const forwarded = JSON.parse(queued!.request_json) as { kind?: string; duration_seconds?: number; model: string };
    expect(queued!.kind).toBe("stt");
    expect(forwarded.kind).toBe("stt");
    expect(forwarded.model).toBe(STT_MODEL_ID);
    expect(forwarded.duration_seconds).toBe(3);

    await app.request(
      `/v1/host/jobs/${leased.id}/complete`,
      {
        method: "POST",
        headers: sttAuth,
        body: JSON.stringify({
          result: { text: "hello world" },
          usage: { prompt_tokens: 3, completion_tokens: 0, media_units: 3 },
        }),
      },
      env,
    );

    const res = await pending;
    expect(res.status).toBe(200);
    expect(await json(res)).toEqual({ text: "hello world" });
    expect((await store.getJob(leased.id))?.media_units).toBe(3);
  });

  it("routes a pool-scoped STT key onto a free pool job and returns X-NeuronPool-Pool", async () => {
    const { app, env, store } = makeApp();
    const { cookie, body } = await signup(app, env, "stt-pool@example.com");
    const pool = (
      await json<{ pool: { id: string } }>(
        await app.request(
          "/v1/pools",
          { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: JSON.stringify({ name: "STT" }) },
          env,
        ),
      )
    ).pool;
    const tokenRes = await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    const token = (await json<{ token: string }>(tokenRes)).token;
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const reg = await app.request(
      "/v1/host/register",
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({ sell_idle: true, os: "linux", hostname: "stt-pool", runner: "llamacpp", models: [STT_MODEL_ID], pool_id: pool.id }),
      },
      env,
    );
    const host = (await json<{ host: { id: string } }>(reg)).host;
    const key = (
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
    expect(await store.getBalance(body.account.id)).toBe(0);

    const pending = app.request(
      "/v1/audio/transcriptions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "X-NeuronPool-Route": "pool" },
        body: JSON.stringify({ model: STT_MODEL_ID, audio_b64: "QQ==", duration_seconds: 3 }),
      },
      env,
    );

    const leased = await leaseJob(app, env, auth, host.id);
    await app.request(
      `/v1/host/jobs/${leased.id}/complete`,
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          result: { text: "hello world" },
          usage: { prompt_tokens: 3, completion_tokens: 0, media_units: 3 },
        }),
      },
      env,
    );

    const res = await pending;
    expect(res.status).toBe(200);
    expect(res.headers.get("X-NeuronPool-Pool")).toBe(pool.id);
    expect(await json(res)).toEqual({ text: "hello world" });
    expect(await store.getBalance(body.account.id)).toBe(0);
  });
});
