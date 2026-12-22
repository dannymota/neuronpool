import { HOST_KEY_ROTATION_GRACE_MS, hostKeyRotateMessage, challengeMessage, buildAttestationMessage } from "@neuronpool/shared";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { describe, expect, it } from "vitest";
import type { ChallengePosture } from "../types";
import { json, makeApp, signup, testEnv } from "../test-helpers";

function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function signPair() {
  const priv = ed25519.utils.randomSecretKey();
  return { priv, pubB64: b64(ed25519.getPublicKey(priv)) };
}

function sealPub(): string {
  return b64(x25519.getPublicKey(x25519.utils.randomSecretKey()));
}

const OK_POSTURE: ChallengePosture = { sip: true, secure_boot: true, lockdown: null, debugger_blocked: null };

async function hostToken(app: ReturnType<typeof makeApp>["app"], env: ReturnType<typeof makeApp>["env"], cookie: string) {
  const res = await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
  return (await json<{ token: string }>(res)).token;
}

async function blessBuild(
  app: ReturnType<typeof makeApp>["app"],
  env: ReturnType<typeof makeApp>["env"],
  releasePriv: Uint8Array,
  sha256: string,
) {
  const manifest = JSON.stringify({ version: "0.2.0", builds: [{ platform: "linux-x64", sha256 }] });
  const signature = b64(ed25519.sign(new TextEncoder().encode(manifest), releasePriv));
  const res = await app.request(
    "/v1/releases/manifest",
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ manifest, signature }) },
    env,
  );
  expect(res.status).toBe(200);
}

async function registerSoftwareHost(now: () => number) {
  const { app, store } = makeApp({ now });
  const release = signPair();
  const env = testEnv({ RELEASE_PUBKEY: release.pubB64, STRIPE_WEBHOOK_SECRET: "whsec_test" });
  const { cookie } = await signup(app, env, `rot-${Math.random().toString(36).slice(2)}@example.com`);
  const token = await hostToken(app, env, cookie);
  const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const host = signPair();
  const seal = sealPub();
  const buildHash = "blessed-rotate-hash";
  await blessBuild(app, env, release.priv, buildHash);
  const regNonce = "reg-nonce-rot";
  const reg = await app.request(
    "/v1/host/register",
    {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        os: "linux",
        hostname: "gpu1",
        runner: "llamacpp",
        sign_pubkey: host.pubB64,
        seal_pubkey: seal,
        build_hash: buildHash,
        build_nonce: regNonce,
        build_sig: b64(ed25519.sign(buildAttestationMessage(regNonce, buildHash), host.priv)),
      }),
    },
    env,
  );
  const registered = (await json<{ host: { id: string } }>(reg)).host;
  return { app, store, env, auth, cookie, hostId: registered.id, oldSign: host, oldSeal: seal, buildHash };
}

function rotateBody(hostId: string, oldPriv: Uint8Array, nextSign: string, nextSeal: string, opts: { wrongKey?: Uint8Array } = {}) {
  const priv = opts.wrongKey ?? oldPriv;
  const handover_sig = b64(ed25519.sign(hostKeyRotateMessage(hostId, nextSign, nextSeal), priv));
  return { host_id: hostId, sign_pubkey: nextSign, seal_pubkey: nextSeal, handover_sig };
}

describe("POST /v1/host/keys/rotate", () => {
  it("accepts a handover signed by the current key and stores a 24 h grace", async () => {
    let t = 5_000_000;
    const { app, store, env, auth, hostId, oldSign } = await registerSoftwareHost(() => t);
    const next = signPair();
    const nextSeal = sealPub();
    const res = await app.request(
      "/v1/host/keys/rotate",
      { method: "POST", headers: auth, body: JSON.stringify(rotateBody(hostId, oldSign.priv, next.pubB64, nextSeal)) },
      env,
    );
    expect(res.status).toBe(200);
    const body = await json<{ ok: boolean; host: { sign_pubkey: string; prev_key_valid_until: number } }>(res);
    expect(body.ok).toBe(true);
    expect(body.host.sign_pubkey).toBe(next.pubB64);
    expect(body.host.prev_key_valid_until).toBe(t + HOST_KEY_ROTATION_GRACE_MS);
    const stored = await store.getHost(hostId);
    expect(stored).toMatchObject({
      sign_pubkey: next.pubB64,
      seal_pubkey: nextSeal,
      prev_sign_pubkey: oldSign.pubB64,
      prev_key_valid_until: t + HOST_KEY_ROTATION_GRACE_MS,
    });
  });

  it("rejects a handover not signed by the current key", async () => {
    let t = 5_000_000;
    const { app, env, auth, hostId, oldSign } = await registerSoftwareHost(() => t);
    const next = signPair();
    const stranger = signPair();
    const res = await app.request(
      "/v1/host/keys/rotate",
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify(rotateBody(hostId, oldSign.priv, next.pubB64, sealPub(), { wrongKey: stranger.priv })),
      },
      env,
    );
    expect(res.status).toBe(400);
    expect(await json(res)).toMatchObject({ error: "bad_signature" });
  });

  it("rejects rotation after the host is revoked", async () => {
    let t = 5_000_000;
    const { app, env, auth, cookie, hostId, oldSign } = await registerSoftwareHost(() => t);
    await app.request(`/v1/hosts/${hostId}/revoke`, { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    const res = await app.request(
      "/v1/host/keys/rotate",
      { method: "POST", headers: auth, body: JSON.stringify(rotateBody(hostId, oldSign.priv, signPair().pubB64, sealPub())) },
      env,
    );
    expect(res.status).toBe(401);
  });

  it("returns 404 for a host owned by another account", async () => {
    let t = 5_000_000;
    const owner = await registerSoftwareHost(() => t);
    const attacker = await signup(owner.app, owner.env, "rot-attacker@example.com");
    const attackerToken = await hostToken(owner.app, owner.env, attacker.cookie);
    const next = signPair();
    const res = await owner.app.request(
      "/v1/host/keys/rotate",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${attackerToken}`, "Content-Type": "application/json" },
        body: JSON.stringify(rotateBody(owner.hostId, owner.oldSign.priv, next.pubB64, sealPub())),
      },
      owner.env,
    );
    expect(res.status).toBe(404);
    expect(await json(res)).toMatchObject({ error: "unknown_host" });
  });
});

describe("challenge answers after key rotation (grace)", () => {
  async function heartbeat(
    app: ReturnType<typeof makeApp>["app"],
    env: ReturnType<typeof makeApp>["env"],
    auth: Record<string, string>,
    hostId: string,
  ) {
    const res = await app.request("/v1/host/heartbeat", { method: "POST", headers: auth, body: JSON.stringify({ host_id: hostId }) }, env);
    return json<{ challenge: { id: string; nonce: string } | null }>(res);
  }

  async function answer(
    app: ReturnType<typeof makeApp>["app"],
    env: ReturnType<typeof makeApp>["env"],
    auth: Record<string, string>,
    hostId: string,
    challenge: { id: string; nonce: string },
    buildHash: string,
    signPriv: Uint8Array,
  ) {
    const signature = b64(ed25519.sign(challengeMessage(challenge.nonce, buildHash, OK_POSTURE), signPriv));
    const res = await app.request(
      "/v1/host/challenge",
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          host_id: hostId,
          challenge_id: challenge.id,
          build_hash: buildHash,
          posture: OK_POSTURE,
          signature,
        }),
      },
      env,
    );
    return { status: res.status, body: await json<{ ok: boolean; trust_level: string }>(res) };
  }

  it("accepts the old key during grace and the new key immediately; rejects the old key after 24 h", async () => {
    let t = 8_000_000;
    const fx = await registerSoftwareHost(() => t);
    const next = signPair();
    const nextSeal = sealPub();
    const rotate = await fx.app.request(
      "/v1/host/keys/rotate",
      { method: "POST", headers: fx.auth, body: JSON.stringify(rotateBody(fx.hostId, fx.oldSign.priv, next.pubB64, nextSeal)) },
      fx.env,
    );
    expect(rotate.status).toBe(200);

    const first = await heartbeat(fx.app, fx.env, fx.auth, fx.hostId);
    expect(first.challenge).not.toBeNull();
    const oldAnswer = await answer(fx.app, fx.env, fx.auth, fx.hostId, first.challenge!, fx.buildHash, fx.oldSign.priv);
    expect(oldAnswer.body).toMatchObject({ ok: true, trust_level: "software" });

    t += 60_000;
    const second = await heartbeat(fx.app, fx.env, fx.auth, fx.hostId);
    t += 300_000;
    const third = await heartbeat(fx.app, fx.env, fx.auth, fx.hostId);
    expect(third.challenge).not.toBeNull();
    const newAnswer = await answer(fx.app, fx.env, fx.auth, fx.hostId, third.challenge!, fx.buildHash, next.priv);
    expect(newAnswer.body).toMatchObject({ ok: true, trust_level: "software" });

    t = 8_000_000 + HOST_KEY_ROTATION_GRACE_MS + 1;
    const afterGrace = await heartbeat(fx.app, fx.env, fx.auth, fx.hostId);
    expect(afterGrace.challenge).not.toBeNull();
    const staleOld = await answer(fx.app, fx.env, fx.auth, fx.hostId, afterGrace.challenge!, fx.buildHash, fx.oldSign.priv);
    expect(staleOld.body).toMatchObject({ ok: false, trust_level: "none" });
  });

  it("revokes both current and previous keys so the old key cannot answer", async () => {
    let t = 9_000_000;
    const fx = await registerSoftwareHost(() => t);
    const next = signPair();
    await fx.app.request(
      "/v1/host/keys/rotate",
      { method: "POST", headers: fx.auth, body: JSON.stringify(rotateBody(fx.hostId, fx.oldSign.priv, next.pubB64, sealPub())) },
      fx.env,
    );
    await fx.app.request(
      `/v1/hosts/${fx.hostId}/revoke`,
      { method: "POST", headers: { Cookie: `neuronpool_session=${fx.cookie}` } },
      fx.env,
    );
    const stored = await fx.store.getHost(fx.hostId);
    expect(stored?.prev_sign_pubkey ?? null).toBeNull();
    expect(stored?.prev_key_valid_until ?? null).toBeNull();
    expect(stored?.revoked_at).toBe(t);

    const beat = await fx.app.request(
      "/v1/host/heartbeat",
      { method: "POST", headers: fx.auth, body: JSON.stringify({ host_id: fx.hostId }) },
      fx.env,
    );
    expect(beat.status).toBe(401);
  });
});
