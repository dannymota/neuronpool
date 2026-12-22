import { buildAttestationMessage } from "@neuronpool/shared";
import { ed25519 } from "@noble/curves/ed25519.js";
import { describe, expect, it } from "vitest";
import { sealEdrConfig } from "./edr/crypto";
import type { EdrHttpClient, EdrHttpRequest, EdrHttpResponse } from "./edr/types";
import { json, makeApp, signup, testEnv } from "../test-helpers";

const AID = "0c4b1f3e5d6a7b8c9d0e1f2a3b4c5d6e";

function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function keypair() {
  const priv = ed25519.utils.randomSecretKey();
  return { priv, pubB64: b64(ed25519.getPublicKey(priv)) };
}

function kmsKey(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
}

function fakeFalcon(state: { online: boolean; overall: number }): EdrHttpClient {
  return async (req: EdrHttpRequest): Promise<EdrHttpResponse> => {
    if (req.url.includes("/oauth2/token")) return { status: 200, ok: true, body: { access_token: "tok" } };
    if (req.url.includes("/devices/entities/devices/v2")) {
      const ageMs = state.online ? 60_000 : 60 * 60_000;
      return {
        status: 200,
        ok: true,
        body: {
          resources: [
            { device_id: AID, hostname: "gpu1", platform_name: "Linux", agent_version: "7.14", last_seen: new Date(Date.now() - ageMs).toISOString(), status: "normal" },
          ],
        },
      };
    }
    if (req.url.includes("/zero-trust-assessment")) {
      return { status: 200, ok: true, body: { resources: [{ aid: AID, assessment: { overall: state.overall } }] } };
    }
    return { status: 404, ok: false, body: null };
  };
}

async function hostToken(app: ReturnType<typeof makeApp>["app"], env: ReturnType<typeof makeApp>["env"], cookie: string) {
  const res = await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
  return (await json<{ token: string }>(res)).token;
}

async function blessBuild(app: ReturnType<typeof makeApp>["app"], env: ReturnType<typeof makeApp>["env"], releasePriv: Uint8Array, sha256: string) {
  const manifest = JSON.stringify({ version: "0.2.0", builds: [{ platform: "linux-x64", sha256 }] });
  const signature = b64(ed25519.sign(new TextEncoder().encode(manifest), releasePriv));
  const res = await app.request(
    "/v1/releases/manifest",
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ manifest, signature }) },
    env,
  );
  expect(res.status).toBe(200);
}

const SEAL_PUBKEY = b64(ed25519.getPublicKey(ed25519.utils.randomSecretKey()));

function registerBody(host: { priv: Uint8Array; pubB64: string }, buildHash: string, hostId?: string, withEdr = true) {
  const nonce = `reg-${Math.random()}`;
  const sig = b64(ed25519.sign(buildAttestationMessage(nonce, buildHash), host.priv));
  return {
    ...(hostId ? { host_id: hostId } : {}),
    os: "linux",
    hostname: "gpu1",
    runner: "llamacpp",
    sign_pubkey: host.pubB64,
    seal_pubkey: SEAL_PUBKEY,
    build_hash: buildHash,
    build_nonce: nonce,
    build_sig: sig,
    ...(withEdr ? { edr: { provider: "falcon", device_id: AID } } : {}),
  };
}

describe("EDR-attested trust tier", () => {
  it("grants edr for a verified device, then demotes to software when it fails re-verification", async () => {
    const state = { online: true, overall: 90 };
    const { app, store } = makeApp({ edrHttp: fakeFalcon(state) });
    const release = keypair();
    const key = kmsKey();
    const env = testEnv({ RELEASE_PUBKEY: release.pubB64, STRIPE_WEBHOOK_SECRET: "whsec_test", EDR_KMS_KEY: key });
    const { cookie, body } = await signup(app, env, "edr-grant@example.com");
    const token = await hostToken(app, env, cookie);
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const host = keypair();
    const buildHash = "blessed-linux-hash";
    await blessBuild(app, env, release.priv, buildHash);

    const reg1 = await app.request("/v1/host/register", { method: "POST", headers: auth, body: JSON.stringify(registerBody(host, buildHash)) }, env);
    const hostId = (await json<{ host: { id: string; trust_level: string } }>(reg1)).host.id;
    expect((await store.getHost(hostId))?.trust_level).toBe("software");

    store.hosts.get(hostId)!.org_id = "org_1";
    await store.createOrg({ id: "org_1", slug: "acme", name: "Acme", plan: "enterprise", region: null, created_at: 1_000 });
    void body;
    const config_enc = (await sealEdrConfig({ base_url: "https://api.crowdstrike.com", client_id: "cid", client_secret: "sec" }, key))!;
    await store.upsertOrgEdrConfig({ org_id: "org_1", provider: "falcon", config_enc, min_score: 70, min_trust: "edr", enabled: 1, created_at: 1_000, updated_at: 1_000 });

    const reg2 = await app.request("/v1/host/register", { method: "POST", headers: auth, body: JSON.stringify(registerBody(host, buildHash, hostId)) }, env);
    expect((await json<{ host: { trust_level: string } }>(reg2)).host.trust_level).toBe("edr");
    const promoted = await store.getHost(hostId);
    expect(promoted?.trust_level).toBe("edr");
    expect(promoted?.edr_score).toBe(90);
    expect(promoted?.edr_verified_at).not.toBeNull();

    state.online = false;
    const reg3 = await app.request("/v1/host/register", { method: "POST", headers: auth, body: JSON.stringify(registerBody(host, buildHash, hostId)) }, env);
    expect((await json<{ host: { trust_level: string } }>(reg3)).host.trust_level).toBe("software");
    const demoted = await store.getHost(hostId);
    expect(demoted?.trust_level).toBe("software");
    expect(demoted?.edr_verified_at ?? null).toBeNull();
  });

  it("leaves a host at software when its org has no EDR config (no key needed)", async () => {
    const { app, store } = makeApp({ edrHttp: fakeFalcon({ online: true, overall: 90 }) });
    const release = keypair();
    const env = testEnv({ RELEASE_PUBKEY: release.pubB64, STRIPE_WEBHOOK_SECRET: "whsec_test", EDR_KMS_KEY: kmsKey() });
    const { cookie } = await signup(app, env, "edr-noconfig@example.com");
    const token = await hostToken(app, env, cookie);
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const host = keypair();
    const buildHash = "blessed-linux-hash";
    await blessBuild(app, env, release.priv, buildHash);

    const reg = await app.request("/v1/host/register", { method: "POST", headers: auth, body: JSON.stringify(registerBody(host, buildHash)) }, env);
    const hostId = (await json<{ host: { id: string; trust_level: string } }>(reg)).host.id;
    expect((await store.getHost(hostId))?.trust_level).toBe("software");
    expect((await store.getHost(hostId))?.edr_device_id).toBe(AID);
  });
});
