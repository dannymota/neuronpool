import { CHALLENGE_INTERVAL_MS, challengeMessage, canonicalPosture, buildAttestationMessage } from "@neuronpool/shared";
import { ed25519 } from "@noble/curves/ed25519.js";
import { describe, expect, it } from "vitest";
import { coercePosture, postureMeetsTier, verifyChallengeAnswer } from "./challenge";
import type { ChallengePosture } from "../types";
import { json, makeApp, signup, testEnv } from "../test-helpers";

function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function keypair() {
  const priv = ed25519.utils.randomSecretKey();
  return { priv, pubB64: b64(ed25519.getPublicKey(priv)) };
}

const OK_POSTURE: ChallengePosture = { sip: true, secure_boot: true, lockdown: null, debugger_blocked: null };

async function hostToken(app: ReturnType<typeof makeApp>["app"], env: ReturnType<typeof makeApp>["env"], cookie: string) {
  const res = await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
  return (await json<{ token: string }>(res)).token;
}

async function registerHost(now: () => number) {
  const { app, store } = makeApp({ now });
  const env = testEnv({ STRIPE_WEBHOOK_SECRET: "whsec_test" });
  const { cookie } = await signup(app, env, `chal-${Math.random().toString(36).slice(2)}@example.com`);
  const token = await hostToken(app, env, cookie);
  const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const signPriv = ed25519.utils.randomSecretKey();
  const signPub = b64(ed25519.getPublicKey(signPriv));
  const reg = await app.request(
    "/v1/host/register",
    { method: "POST", headers: auth, body: JSON.stringify({ os: "linux", hostname: "gpu1", runner: "llamacpp", sign_pubkey: signPub }) },
    env,
  );
  const hostId = (await json<{ host: { id: string } }>(reg)).host.id;
  return { app, store, env, auth, hostId, signPriv };
}

async function heartbeat(
  app: ReturnType<typeof makeApp>["app"],
  env: ReturnType<typeof makeApp>["env"],
  auth: Record<string, string>,
  hostId: string,
) {
  const res = await app.request("/v1/host/heartbeat", { method: "POST", headers: auth, body: JSON.stringify({ host_id: hostId }) }, env);
  return json<{ challenge: { id: string; nonce: string } | null }>(res);
}

describe("challenge issuance on heartbeat", () => {
  it("issues a challenge on the first heartbeat", async () => {
    let t = 1_000_000;
    const { app, env, auth, hostId } = await registerHost(() => t);
    const { challenge } = await heartbeat(app, env, auth, hostId);
    expect(challenge).not.toBeNull();
    expect(typeof challenge!.id).toBe("string");
    expect(typeof challenge!.nonce).toBe("string");
    expect(challenge!.nonce.length).toBeGreaterThan(0);
  });

  it("does not re-issue within the 5-minute cadence", async () => {
    let t = 1_000_000;
    const { app, env, auth, hostId } = await registerHost(() => t);
    const first = await heartbeat(app, env, auth, hostId);
    expect(first.challenge).not.toBeNull();

    t += CHALLENGE_INTERVAL_MS - 1;
    const within = await heartbeat(app, env, auth, hostId);
    expect(within.challenge).toBeNull();
  });

  it("issues a fresh challenge once the previous one is stale", async () => {
    let t = 1_000_000;
    const { app, env, auth, hostId } = await registerHost(() => t);
    const first = await heartbeat(app, env, auth, hostId);
    expect(first.challenge).not.toBeNull();

    t += CHALLENGE_INTERVAL_MS + 1;
    const stale = await heartbeat(app, env, auth, hostId);
    expect(stale.challenge).not.toBeNull();
    expect(stale.challenge!.id).not.toBe(first.challenge!.id);
    expect(stale.challenge!.nonce).not.toBe(first.challenge!.nonce);
  });
});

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

async function makeSoftwareHost(now: () => number) {
  const { app, store } = makeApp({ now });
  const release = keypair();
  const env = testEnv({ RELEASE_PUBKEY: release.pubB64, STRIPE_WEBHOOK_SECRET: "whsec_test" });
  const { cookie } = await signup(app, env, `sw-${Math.random().toString(36).slice(2)}@example.com`);
  const token = await hostToken(app, env, cookie);
  const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const host = keypair();
  const buildHash = "blessed-linux-hash";
  await blessBuild(app, env, release.priv, buildHash);

  const regNonce = "reg-nonce-1";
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
        build_hash: buildHash,
        build_nonce: regNonce,
        build_sig: b64(ed25519.sign(buildAttestationMessage(regNonce, buildHash), host.priv)),
      }),
    },
    env,
  );
  const registered = (await json<{ host: { id: string; trust_level: string } }>(reg)).host;
  expect(registered.trust_level).toBe("software");
  return { app, store, env, auth, hostId: registered.id, signPriv: host.priv, buildHash };
}

function answerBody(
  challenge: { id: string; nonce: string },
  hostId: string,
  buildHash: string,
  signPriv: Uint8Array,
  posture: ChallengePosture,
  opts: { badSig?: boolean } = {},
) {
  const msg = challengeMessage(challenge.nonce, buildHash, posture);
  const sig = opts.badSig
    ? b64(ed25519.sign(challengeMessage("wrong-nonce", buildHash, posture), signPriv))
    : b64(ed25519.sign(msg, signPriv));
  return { host_id: hostId, challenge_id: challenge.id, build_hash: buildHash, posture, signature: sig };
}

async function postAnswer(
  app: ReturnType<typeof makeApp>["app"],
  env: ReturnType<typeof makeApp>["env"],
  auth: Record<string, string>,
  body: unknown,
) {
  const res = await app.request("/v1/host/challenge", { method: "POST", headers: auth, body: JSON.stringify(body) }, env);
  return { status: res.status, body: await json<{ ok: boolean; trust_level: string; error?: string }>(res) };
}

describe("challenge answer verification", () => {
  it("keeps software for a valid, fresh answer", async () => {
    let t = 2_000_000;
    const { app, store, env, auth, hostId, signPriv, buildHash } = await makeSoftwareHost(() => t);
    const { challenge } = await heartbeat(app, env, auth, hostId);
    expect(challenge).not.toBeNull();

    const res = await postAnswer(app, env, auth, answerBody(challenge!, hostId, buildHash, signPriv, OK_POSTURE));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, trust_level: "software" });
    expect((await store.getHost(hostId))?.trust_level).toBe("software");
    expect((await store.getHostChallenge(challenge!.id))?.ok).toBe(1);
  });

  it("demotes to none on a bad signature", async () => {
    let t = 2_000_000;
    const { app, store, env, auth, hostId, signPriv, buildHash } = await makeSoftwareHost(() => t);
    const { challenge } = await heartbeat(app, env, auth, hostId);

    const res = await postAnswer(
      app,
      env,
      auth,
      answerBody(challenge!, hostId, buildHash, signPriv, OK_POSTURE, { badSig: true }),
    );
    expect(res.body).toMatchObject({ ok: false, trust_level: "none" });
    expect((await store.getHost(hostId))?.trust_level).toBe("none");
    expect((await store.getHostChallenge(challenge!.id))?.ok).toBe(0);
  });

  it("demotes to none for a stale answer", async () => {
    let t = 2_000_000;
    const { app, store, env, auth, hostId, signPriv, buildHash } = await makeSoftwareHost(() => t);
    const { challenge } = await heartbeat(app, env, auth, hostId);

    t += CHALLENGE_INTERVAL_MS + 1;
    const res = await postAnswer(app, env, auth, answerBody(challenge!, hostId, buildHash, signPriv, OK_POSTURE));
    expect(res.body).toMatchObject({ ok: false, trust_level: "none" });
    expect((await store.getHost(hostId))?.trust_level).toBe("none");
  });

  it("demotes to none when the reported posture reports Secure Boot disabled", async () => {
    let t = 2_000_000;
    const { app, store, env, auth, hostId, signPriv, buildHash } = await makeSoftwareHost(() => t);
    const { challenge } = await heartbeat(app, env, auth, hostId);

    const posture: ChallengePosture = { sip: true, secure_boot: false, lockdown: null, debugger_blocked: null };
    const res = await postAnswer(app, env, auth, answerBody(challenge!, hostId, buildHash, signPriv, posture));
    expect(res.body).toMatchObject({ ok: false, trust_level: "none" });
    expect((await store.getHost(hostId))?.trust_level).toBe("none");
  });

  it("demotes to none when the answered build is not (or no longer) blessed", async () => {
    let t = 2_000_000;
    const { app, store, env, auth, hostId, signPriv } = await makeSoftwareHost(() => t);
    const { challenge } = await heartbeat(app, env, auth, hostId);

    const res = await postAnswer(app, env, auth, answerBody(challenge!, hostId, "not-blessed", signPriv, OK_POSTURE));
    expect(res.body).toMatchObject({ ok: false, trust_level: "none" });
    expect((await store.getHost(hostId))?.trust_level).toBe("none");
  });

  it("rejects answering an unknown or already-answered challenge", async () => {
    let t = 2_000_000;
    const { app, env, auth, hostId, signPriv, buildHash } = await makeSoftwareHost(() => t);
    const { challenge } = await heartbeat(app, env, auth, hostId);

    const unknown = await postAnswer(
      app,
      env,
      auth,
      answerBody({ id: "nope", nonce: challenge!.nonce }, hostId, buildHash, signPriv, OK_POSTURE),
    );
    expect(unknown.status).toBe(404);

    await postAnswer(app, env, auth, answerBody(challenge!, hostId, buildHash, signPriv, OK_POSTURE));
    const replay = await postAnswer(app, env, auth, answerBody(challenge!, hostId, buildHash, signPriv, OK_POSTURE));
    expect(replay.status).toBe(409);
  });

  it("demotes a host to none when it stops answering (stale heartbeat)", async () => {
    let t = 2_000_000;
    const { app, store, env, auth, hostId } = await makeSoftwareHost(() => t);
    const first = await heartbeat(app, env, auth, hostId);
    expect(first.challenge).not.toBeNull();
    expect((await store.getHost(hostId))?.trust_level).toBe("software");

    t += CHALLENGE_INTERVAL_MS + 1;
    const stale = await heartbeat(app, env, auth, hostId);
    expect(stale.challenge).not.toBeNull();
    expect((await store.getHost(hostId))?.trust_level).toBe("none");
  });
});

describe("posture policy + verify helper (units)", () => {
  it("allows unknown posture but rejects explicit Secure Boot off for software", () => {
    expect(postureMeetsTier({ sip: null, secure_boot: null, lockdown: null, debugger_blocked: null }, "software")).toBe(
      true,
    );
    expect(postureMeetsTier({ sip: true, secure_boot: true, lockdown: null, debugger_blocked: null }, "software")).toBe(
      true,
    );
    expect(
      postureMeetsTier({ sip: true, secure_boot: false, lockdown: null, debugger_blocked: null }, "software"),
    ).toBe(false);
    expect(postureMeetsTier({ sip: false, secure_boot: false, lockdown: false, debugger_blocked: false }, "none")).toBe(
      true,
    );
  });

  it("coerces arbitrary JSON into a canonical posture", () => {
    expect(coercePosture({ sip: true, extra: "x", secure_boot: "nope" })).toEqual({
      sip: true,
      secure_boot: null,
      lockdown: null,
      debugger_blocked: null,
    });
    expect(canonicalPosture(coercePosture(null))).toBe(
      '{"sip":null,"secure_boot":null,"lockdown":null,"debugger_blocked":null}',
    );
  });

  it("fails closed on stale, missing, bad-signature, and unblessed inputs", () => {
    const host = keypair();
    const posture = OK_POSTURE;
    const sig = b64(ed25519.sign(challengeMessage("n", "h", posture), host.priv));
    const base = {
      nonce: "n",
      issuedAt: 1_000,
      now: 1_000,
      buildHash: "h",
      posture,
      signature: sig,
      signPubkey: host.pubB64,
      buildBlessed: true,
    };
    expect(verifyChallengeAnswer(base)).toMatchObject({ ok: true, tier: "software" });
    expect(verifyChallengeAnswer({ ...base, now: 1_000 + CHALLENGE_INTERVAL_MS + 1 })).toMatchObject({
      ok: false,
      reason: "stale",
    });
    expect(verifyChallengeAnswer({ ...base, signature: null })).toMatchObject({ reason: "missing_fields" });
    expect(verifyChallengeAnswer({ ...base, signPubkey: keypair().pubB64 })).toMatchObject({ reason: "bad_signature" });
    expect(verifyChallengeAnswer({ ...base, buildBlessed: false })).toMatchObject({ reason: "unblessed_build" });
  });

  it("accepts a previous sign key only while the grace window is open", () => {
    const current = keypair();
    const previous = keypair();
    const posture = OK_POSTURE;
    const sig = b64(ed25519.sign(challengeMessage("n", "h", posture), previous.priv));
    const base = {
      nonce: "n",
      issuedAt: 1_000,
      now: 1_000,
      buildHash: "h",
      posture,
      signature: sig,
      signPubkey: current.pubB64,
      prevSignPubkey: previous.pubB64,
      prevKeyValidUntil: 2_000,
      buildBlessed: true,
    };
    expect(verifyChallengeAnswer(base)).toMatchObject({ ok: true, tier: "software" });
    expect(verifyChallengeAnswer({ ...base, now: 2_000 })).toMatchObject({ ok: false, reason: "bad_signature" });
    expect(verifyChallengeAnswer({ ...base, prevSignPubkey: null })).toMatchObject({
      ok: false,
      reason: "bad_signature",
    });
  });
});
