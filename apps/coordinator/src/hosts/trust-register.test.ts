import { buildAttestationMessage } from "@neuronpool/shared";
import { ed25519 } from "@noble/curves/ed25519.js";
import { describe, expect, it } from "vitest";
import { json, makeApp, signup, testEnv } from "../test-helpers";

function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function keypair() {
  const priv = ed25519.utils.randomSecretKey();
  return { priv, pubB64: b64(ed25519.getPublicKey(priv)) };
}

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

function registerBody(host: { priv: Uint8Array; pubB64: string }, buildHash: string, opts: { badSig?: boolean } = {}) {
  const nonce = "reg-nonce-1";
  const signedHash = opts.badSig ? "tampered" : buildHash;
  const sig = b64(ed25519.sign(buildAttestationMessage(nonce, signedHash), host.priv));
  return {
    os: "linux",
    hostname: "gpu1",
    runner: "llamacpp",
    sign_pubkey: host.pubB64,
    seal_pubkey: b64(ed25519.getPublicKey(ed25519.utils.randomSecretKey())),
    build_hash: buildHash,
    build_nonce: nonce,
    build_sig: sig,
  };
}

describe("register trust_level", () => {
  it("grants software for a blessed build with a valid attestation signature", async () => {
    const { app, store } = makeApp();
    const release = keypair();
    const env = testEnv({ RELEASE_PUBKEY: release.pubB64, STRIPE_WEBHOOK_SECRET: "whsec_test" });
    const { cookie } = await signup(app, env, "trust-sw@example.com");
    const token = await hostToken(app, env, cookie);
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const host = keypair();
    const buildHash = "blessed-linux-hash";
    await blessBuild(app, env, release.priv, buildHash);

    const reg = await app.request(
      "/v1/host/register",
      { method: "POST", headers: auth, body: JSON.stringify(registerBody(host, buildHash)) },
      env,
    );
    expect(reg.status).toBe(200);
    const { host: registered } = await json<{ host: { id: string; trust_level: string } }>(reg);
    expect(registered.trust_level).toBe("software");
    expect((await store.getHost(registered.id))?.trust_level).toBe("software");
  });

  it("stays none for an unknown (unblessed) build hash", async () => {
    const { app } = makeApp();
    const release = keypair();
    const env = testEnv({ RELEASE_PUBKEY: release.pubB64, STRIPE_WEBHOOK_SECRET: "whsec_test" });
    const { cookie } = await signup(app, env, "trust-unknown@example.com");
    const token = await hostToken(app, env, cookie);
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const host = keypair();

    const reg = await app.request(
      "/v1/host/register",
      { method: "POST", headers: auth, body: JSON.stringify(registerBody(host, "not-blessed")) },
      env,
    );
    expect((await json<{ host: { trust_level: string } }>(reg)).host.trust_level).toBe("none");
  });

  it("stays none for a blessed build with a bad attestation signature", async () => {
    const { app } = makeApp();
    const release = keypair();
    const env = testEnv({ RELEASE_PUBKEY: release.pubB64, STRIPE_WEBHOOK_SECRET: "whsec_test" });
    const { cookie } = await signup(app, env, "trust-badsig@example.com");
    const token = await hostToken(app, env, cookie);
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const host = keypair();
    const buildHash = "blessed-linux-hash";
    await blessBuild(app, env, release.priv, buildHash);

    const reg = await app.request(
      "/v1/host/register",
      { method: "POST", headers: auth, body: JSON.stringify(registerBody(host, buildHash, { badSig: true })) },
      env,
    );
    expect((await json<{ host: { trust_level: string } }>(reg)).host.trust_level).toBe("none");
  });

  it("demotes a host to none when it re-registers with a dev build", async () => {
    const { app, store } = makeApp();
    const release = keypair();
    const env = testEnv({ RELEASE_PUBKEY: release.pubB64, STRIPE_WEBHOOK_SECRET: "whsec_test" });
    const { cookie } = await signup(app, env, "trust-demote@example.com");
    const token = await hostToken(app, env, cookie);
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const host = keypair();
    const buildHash = "blessed-linux-hash";
    await blessBuild(app, env, release.priv, buildHash);

    const known = registerBody(host, buildHash);
    const first = await app.request(
      "/v1/host/register",
      { method: "POST", headers: auth, body: JSON.stringify(known) },
      env,
    );
    const hostId = (await json<{ host: { id: string } }>(first)).host.id;

    const devNonce = "reg-nonce-2";
    const devBody = {
      host_id: hostId,
      os: "linux",
      hostname: "gpu1",
      runner: "llamacpp",
      sign_pubkey: host.pubB64,
      seal_pubkey: known.seal_pubkey,
      build_hash: "dev",
      build_nonce: devNonce,
      build_sig: b64(ed25519.sign(buildAttestationMessage(devNonce, "dev"), host.priv)),
    };
    const second = await app.request(
      "/v1/host/register",
      { method: "POST", headers: auth, body: JSON.stringify(devBody) },
      env,
    );
    expect((await json<{ host: { trust_level: string } }>(second)).host.trust_level).toBe("none");
    expect((await store.getHost(hostId))?.trust_level).toBe("none");
  });
});
