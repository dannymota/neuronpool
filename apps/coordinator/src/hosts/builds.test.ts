import { ed25519 } from "@noble/curves/ed25519.js";
import { describe, expect, it } from "vitest";
import { createApp } from "../app";
import { hostCohortBucket, type RekorClient, type RekorEntry } from "./blessed";
import { MemoryJobHub } from "../jobs/job-hub";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import { json, makeApp } from "../test-helpers";
import { testEnv } from "../test-helpers";

function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function releaseKeypair() {
  const priv = ed25519.utils.randomSecretKey();
  return { priv, pubB64: b64(ed25519.getPublicKey(priv)) };
}

function signManifest(payload: object, priv: Uint8Array) {
  const manifest = JSON.stringify(payload);
  return { manifest, signature: b64(ed25519.sign(new TextEncoder().encode(manifest), priv)) };
}

describe("POST /v1/releases/manifest (signed ingestion)", () => {
  it("ingests a validly signed manifest and lists the blessed builds", async () => {
    const { app, store } = makeApp();
    const { priv, pubB64 } = releaseKeypair();
    const env = testEnv({ RELEASE_PUBKEY: pubB64 });
    const { manifest, signature } = signManifest(
      {
        version: "0.2.0",
        builds: [
          { platform: "linux-x64", sha256: "hash-linux", rekor_uuid: "r1" },
          { platform: "darwin-arm64", sha256: "hash-mac" },
        ],
      },
      priv,
    );

    const res = await app.request(
      "/v1/releases/manifest",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ manifest, signature }) },
      env,
    );
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ ok: true, version: "0.2.0", blessed: 2, revoked: 0 });
    const ingested = await store.listAuditLog({ action: "release.manifest" });
    expect(ingested).toHaveLength(1);
    expect(ingested[0]).toMatchObject({
      actor_type: "release",
      actor_id: "release_key",
      target_type: "release",
      target_id: "0.2.0",
      org_id: null,
    });
    expect(JSON.stringify(ingested)).not.toContain(signature);

    const listed = await app.request("/v1/blessed-builds", {}, env);
    const body = await json<{ builds: Array<{ sha256: string; platform: string }> }>(listed);
    expect(body.builds.map((b) => b.sha256).sort()).toEqual(["hash-linux", "hash-mac"]);
    expect(listed.headers.get("Cache-Control")).toContain("max-age=60");

    const manifests = await app.request("/v1/releases/manifest", {}, env);
    expect((await json<{ manifests: Array<{ version: string }> }>(manifests)).manifests[0]?.version).toBe("0.2.0");
  });

  it("rejects a manifest signed by the wrong key (no bearer-secret path)", async () => {
    const { app, store } = makeApp();
    const { pubB64 } = releaseKeypair();
    const attacker = releaseKeypair();
    const env = testEnv({ RELEASE_PUBKEY: pubB64 });
    const { manifest, signature } = signManifest(
      { version: "9.9.9", builds: [{ platform: "linux-x64", sha256: "evil" }] },
      attacker.priv,
    );

    const res = await app.request(
      "/v1/releases/manifest",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ manifest, signature }) },
      env,
    );
    expect(res.status).toBe(400);
    expect(await json(res)).toMatchObject({ error: "invalid_signature" });
    expect(await store.getBlessedBuild("evil")).toBeNull();
    expect(await store.listAuditLog({ action: "release.manifest" })).toEqual([]);
  });

  it("returns 503 when the release key is unconfigured", async () => {
    const { app } = makeApp();
    const { priv } = releaseKeypair();
    const env = testEnv({});
    const { manifest, signature } = signManifest({ version: "0.2.0", builds: [] }, priv);
    const res = await app.request(
      "/v1/releases/manifest",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ manifest, signature }) },
      env,
    );
    expect(res.status).toBe(503);
    expect(await json(res)).toMatchObject({ error: "release_key_unconfigured" });
  });

  it("400s when manifest or signature is missing", async () => {
    const { app } = makeApp();
    const env = testEnv({ RELEASE_PUBKEY: releaseKeypair().pubB64 });
    const res = await app.request(
      "/v1/releases/manifest",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ manifest: "{}" }) },
      env,
    );
    expect(res.status).toBe(400);
    expect(await json(res)).toMatchObject({ error: "missing_manifest_or_signature" });
  });

  it("applies a revocation manifest through the endpoint", async () => {
    const { app, store } = makeApp();
    const { priv, pubB64 } = releaseKeypair();
    const env = testEnv({ RELEASE_PUBKEY: pubB64 });
    const bless = signManifest({ version: "0.2.0", builds: [{ platform: "linux-x64", sha256: "bad" }] }, priv);
    await app.request(
      "/v1/releases/manifest",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(bless) },
      env,
    );
    const revoke = signManifest({ version: "0.2.1", revoke: ["bad"] }, priv);
    const res = await app.request(
      "/v1/releases/manifest",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(revoke) },
      env,
    );
    expect(await json(res)).toMatchObject({ ok: true, revoked: 1 });
    expect((await store.getBlessedBuild("bad"))?.revoked_at).toBeTruthy();
  });
});

const HOUR = 60 * 60 * 1000;

describe("GET /v1/releases/latest (staged rollout + revocation)", () => {
  function setup(releaseAt = 10_000) {
    let clock = releaseAt;
    const { priv, pubB64 } = releaseKeypair();
    const store = new MemoryNeuronpoolStore();
    const app = createApp({ store, jobs: new MemoryJobHub(), now: () => clock });
    const env = testEnv({ RELEASE_PUBKEY: pubB64 });
    const setClock = (t: number) => {
      clock = t;
    };
    async function bless(payload: object) {
      const { manifest, signature } = signManifest(payload, priv);
      const res = await app.request(
        "/v1/releases/manifest",
        { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ manifest, signature }) },
        env,
      );
      expect(res.status).toBe(200);
    }
    return { priv, pubB64, store, app, env, releaseAt, setClock, bless };
  }

  function hostOutsideCohort(version: string, percent: number): string {
    for (let i = 0; i < 10_000; i++) {
      const id = `host_out_${i}`;
      if (hostCohortBucket(id, version) >= percent) return id;
    }
    throw new Error("no out-of-cohort host found");
  }

  it("400s without a platform and 404s when no build exists for one", async () => {
    const { app, env } = setup();
    expect((await app.request("/v1/releases/latest", {}, env)).status).toBe(400);
    const res = await app.request("/v1/releases/latest?platform=linux-x64", {}, env);
    expect(res.status).toBe(404);
    expect(await json(res)).toMatchObject({ error: "no_release", platform: "linux-x64" });
  });

  it("returns the signed manifest + download URLs for an in-cohort host", async () => {
    const { app, env, releaseAt, setClock, bless } = setup();
    await bless({ version: "0.3.0", builds: [{ platform: "linux-x64", sha256: "h-linux", rekor_uuid: "r1" }] });
    setClock(releaseAt + 48 * HOUR);
    const res = await app.request("/v1/releases/latest?platform=linux-x64&host=any-host", {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toContain("max-age=60");
    const body = await json<Record<string, unknown>>(res);
    expect(body).toMatchObject({
      version: "0.3.0",
      platform: "linux-x64",
      channel: "stable",
      sha256: "h-linux",
      rekor_uuid: "r1",
      url: "https://github.com/dannymota/neuronpool/releases/download/v0.3.0/neuronpool-linux-x64",
      sig_url: "https://github.com/dannymota/neuronpool/releases/download/v0.3.0/neuronpool-linux-x64.sig",
      cert_url: "https://github.com/dannymota/neuronpool/releases/download/v0.3.0/neuronpool-linux-x64.pem",
      update_available: true,
      rollout: { percent: 100, in_cohort: true },
    });
    expect(typeof body.manifest).toBe("string");
    expect(typeof body.signature).toBe("string");
  });

  it("withholds the installable payload from an out-of-cohort host", async () => {
    const { app, env, bless } = setup();
    await bless({ version: "0.3.0", builds: [{ platform: "linux-x64", sha256: "h-linux", rekor_uuid: "r1" }] });
    const host = hostOutsideCohort("0.3.0", 5);
    const res = await app.request(`/v1/releases/latest?platform=linux-x64&host=${host}`, {}, env);
    expect(res.status).toBe(200);
    const body = await json<Record<string, unknown>>(res);
    expect(body).toMatchObject({ version: "0.3.0", update_available: false, rollout: { percent: 5, in_cohort: false } });
    expect(body.manifest).toBeUndefined();
    expect(body.url).toBeUndefined();
  });

  it("offers the release with no host param (in_cohort defaults true)", async () => {
    const { app, env, bless } = setup();
    await bless({ version: "0.3.0", builds: [{ platform: "linux-x64", sha256: "h", rekor_uuid: "r" }] });
    const res = await app.request("/v1/releases/latest?platform=linux-x64", {}, env);
    const body = await json<Record<string, unknown>>(res);
    expect(body).toMatchObject({ update_available: true, rollout: { percent: 5, in_cohort: true } });
  });

  it("never offers a revoked build; falls back to the previous good one", async () => {
    const { app, env, releaseAt, setClock, bless } = setup();
    await bless({ version: "0.2.0", builds: [{ platform: "linux-x64", sha256: "good-old", rekor_uuid: "r0" }] });
    setClock(releaseAt + HOUR);
    await bless({ version: "0.3.0", builds: [{ platform: "linux-x64", sha256: "bad-new", rekor_uuid: "r1" }] });
    let res = await app.request("/v1/releases/latest?platform=linux-x64", {}, env);
    expect(await json<{ version: string }>(res)).toMatchObject({ version: "0.3.0" });
    setClock(releaseAt + 2 * HOUR);
    await bless({ version: "0.3.1", revoke: ["bad-new"] });
    res = await app.request("/v1/releases/latest?platform=linux-x64", {}, env);
    expect(await json<{ version: string; sha256: string }>(res)).toMatchObject({ version: "0.2.0", sha256: "good-old" });
  });
});

function fakeRekor(entries: Record<string, RekorEntry | "throw">): RekorClient {
  return {
    async getEntry(uuid: string) {
      const entry = entries[uuid];
      if (entry === "throw") throw new Error("rekor down");
      return entry ?? null;
    },
  };
}

function offlineRekor(calls: string[]): RekorClient {
  return {
    async getEntry(uuid: string) {
      calls.push(uuid);
      throw new Error("rekor egress attempted");
    },
  };
}

function appWithRekor(rekor?: RekorClient) {
  const store = new MemoryNeuronpoolStore();
  const app = createApp({ store, jobs: new MemoryJobHub(), rekor });
  return { app, store, env: testEnv() };
}

describe("GET /v1/blessed-builds/:sha256 (verification)", () => {
  it("404s for an unknown hash", async () => {
    const { app, env } = appWithRekor(fakeRekor({}));
    const res = await app.request("/v1/blessed-builds/ca3704aa0b06f5954c79ee837faa152d84d6b2d42838f0637a15eda8337dbdce", {}, env);
    expect(res.status).toBe(404);
    expect(await json(res)).toMatchObject({ error: "not_found", sha256: "ca3704aa0b06f5954c79ee837faa152d84d6b2d42838f0637a15eda8337dbdce" });
  });

  it("verifies a blessed build against the transparency log", async () => {
    const rekor = fakeRekor({ "uuid-1": { uuid: "uuid-1", logIndex: 7, integratedTime: 42, sha256: "73a370509b33f7d64369bf097335b57c4021bd28e33a3f12c1b622fd62222374" } });
    const { app, store, env } = appWithRekor(rekor);
    await store.upsertBlessedBuild({
      sha256: "73a370509b33f7d64369bf097335b57c4021bd28e33a3f12c1b622fd62222374",
      version: "0.2.0",
      platform: "linux-x64",
      rekor_uuid: "uuid-1",
      released_at: 1_000,
      revoked_at: null,
    });
    const res = await app.request("/v1/blessed-builds/73a370509b33f7d64369bf097335b57c4021bd28e33a3f12c1b622fd62222374", {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get("Cache-Control")).toContain("max-age=60");
    expect(await json(res)).toMatchObject({
      build: { sha256: "73a370509b33f7d64369bf097335b57c4021bd28e33a3f12c1b622fd62222374", version: "0.2.0", platform: "linux-x64", rekor_uuid: "uuid-1" },
      blessed: true,
      rekor: { status: "verified", uuid: "uuid-1", log_index: 7, integrated_time: 42 },
    });
  });

  it("flags a hash mismatch between the log entry and the blessed build", async () => {
    const rekor = fakeRekor({ "uuid-2": { uuid: "uuid-2", logIndex: 1, integratedTime: 1, sha256: "different" } });
    const { app, store, env } = appWithRekor(rekor);
    await store.upsertBlessedBuild({
      sha256: "68240addda41562dabc703d040452cbd977e8e52035a4addb58a447b3468caad",
      version: "0.2.0",
      platform: "darwin-arm64",
      rekor_uuid: "uuid-2",
      released_at: 1_000,
      revoked_at: null,
    });
    const res = await app.request("/v1/blessed-builds/68240addda41562dabc703d040452cbd977e8e52035a4addb58a447b3468caad", {}, env);
    expect(await json(res)).toMatchObject({ rekor: { status: "mismatch", entry_sha256: "different" } });
  });

  it("reports a revoked build and an unrecorded transparency entry", async () => {
    const { app, store, env } = appWithRekor(fakeRekor({}));
    await store.upsertBlessedBuild({
      sha256: "39e965107531a43f31280bfd8ecfa354aa4ae7f0fa91892e6757f50540de140f",
      version: "0.1.0",
      platform: "linux-x64",
      rekor_uuid: null,
      released_at: 1_000,
      revoked_at: 2_000,
    });
    const res = await app.request("/v1/blessed-builds/39e965107531a43f31280bfd8ecfa354aa4ae7f0fa91892e6757f50540de140f", {}, env);
    expect(await json(res)).toMatchObject({ blessed: false, rekor: { status: "unrecorded" } });
  });

  it("degrades to unavailable when the log cannot be reached", async () => {
    const { app, store, env } = appWithRekor(fakeRekor({ "uuid-4": "throw" }));
    await store.upsertBlessedBuild({
      sha256: "e95a006bcc269764947254011273a69edd6c43cf878ed3b15f717748089f657a",
      version: "0.2.0",
      platform: "linux-x64",
      rekor_uuid: "uuid-4",
      released_at: 1_000,
      revoked_at: null,
    });
    const res = await app.request("/v1/blessed-builds/e95a006bcc269764947254011273a69edd6c43cf878ed3b15f717748089f657a", {}, env);
    expect(await json(res)).toMatchObject({ rekor: { status: "unavailable", uuid: "uuid-4" } });
  });

  it("air-gapped skips the Rekor re-check — the log is never contacted", async () => {
    const calls: string[] = [];
    const { app, store } = appWithRekor(offlineRekor(calls));
    const env = testEnv({ AIR_GAPPED: "1" });
    await store.upsertBlessedBuild({
      sha256: "d3bfab3dd0864dee27092413b2ee89e6bfeabba2c46d243af3e54f530e110893",
      version: "0.2.0",
      platform: "linux-x64",
      rekor_uuid: "uuid-5",
      released_at: 1_000,
      revoked_at: null,
    });
    const res = await app.request("/v1/blessed-builds/d3bfab3dd0864dee27092413b2ee89e6bfeabba2c46d243af3e54f530e110893", {}, env);
    expect(res.status).toBe(200);
    expect(await json(res)).toMatchObject({ blessed: true, rekor: { status: "recorded", uuid: "uuid-5" } });
    expect(calls).toEqual([]);
  });
});

describe("GET /verify (public verification page)", () => {
  async function html(res: Response): Promise<string> {
    return res.text();
  }

  it("renders the lookup form and lists blessed builds", async () => {
    const { app, store, env } = appWithRekor(fakeRekor({}));
    await store.upsertBlessedBuild({
      sha256: "hash-linux-abcdef0123456789",
      version: "0.2.0",
      platform: "linux-x64",
      rekor_uuid: "uuid-1",
      released_at: 1_000,
      revoked_at: null,
    });
    const res = await app.request("/verify", {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("text/html");
    const body = await html(res);
    expect(body).toContain('name="sha256"');
    expect(body).toContain("0.2.0");
    expect(body).toContain("search.sigstore.dev");
  });

  it("shows a verified result for a blessed hash re-checked against Rekor", async () => {
    const rekor = fakeRekor({ "uuid-1": { uuid: "uuid-1", logIndex: 7, integratedTime: 42, sha256: "d96bd6338561557c5d841e7db299903f1057182f6c647a3b026ca882d484bb8e" } });
    const { app, store, env } = appWithRekor(rekor);
    await store.upsertBlessedBuild({
      sha256: "d96bd6338561557c5d841e7db299903f1057182f6c647a3b026ca882d484bb8e",
      version: "0.2.0",
      platform: "linux-x64",
      rekor_uuid: "uuid-1",
      released_at: 1_000,
      revoked_at: null,
    });
    const res = await app.request("/verify?sha256=d96bd6338561557c5d841e7db299903f1057182f6c647a3b026ca882d484bb8e", {}, env);
    const body = await html(res);
    expect(body).toContain("d96bd6338561557c5d841e7db299903f1057182f6c647a3b026ca882d484bb8e");
  });

  it("shows a not-blessed result for an unknown hash", async () => {
    const { app, env } = appWithRekor(fakeRekor({}));
    const res = await app.request("/verify?sha256=6ae90d10f3d0fd8e9fe1308e5861462b223abd139c5be52992522ba1ad868cdf", {}, env);
    const body = await html(res);
    expect(body).toContain("6ae90d10f3d0fd8e9fe1308e5861462b223abd139c5be52992522ba1ad868cdf");
  });

  it("air-gapped shows the Rekor entry as a reference link without contacting the log", async () => {
    const calls: string[] = [];
    const { app, store } = appWithRekor(offlineRekor(calls));
    const env = testEnv({ AIR_GAPPED: "1" });
    await store.upsertBlessedBuild({
      sha256: "4c5122c9d5ce3c99c2a6980257d3b1a2fef7fc364b89f15a75e858b609e6f492",
      version: "0.2.0",
      platform: "linux-x64",
      rekor_uuid: "uuid-7",
      released_at: 1_000,
      revoked_at: null,
    });
    const res = await app.request("/verify?sha256=4c5122c9d5ce3c99c2a6980257d3b1a2fef7fc364b89f15a75e858b609e6f492", {}, env);
    const body = await html(res);
    expect(body).not.toContain("Log unreachable");
    expect(calls).toEqual([]);
  });
});
