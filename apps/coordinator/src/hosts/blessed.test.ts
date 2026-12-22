import { buildAttestationMessage } from "@neuronpool/shared";
import { ed25519 } from "@noble/curves/ed25519.js";
import { describe, expect, it } from "vitest";
import { defaultRekorClient, evaluateTrust, hostCohortBucket, hostInRolloutCohort, ingestManifest, latestBlessedBuildForPlatform, parseManifest, parseRekorEntry, rekorApiUrl, rekorSearchUrl, releaseAssetUrl, rolloutPercent, verifyEd25519, verifyRekor, type RekorClient, type RekorEntry } from "./blessed";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { BlessedBuild } from "../types";

function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function releaseKeypair() {
  const priv = ed25519.utils.randomSecretKey();
  const pub = ed25519.getPublicKey(priv);
  return { priv, pubB64: b64(pub) };
}

function signManifest(payload: object, priv: Uint8Array) {
  const manifest = JSON.stringify(payload);
  const sig = ed25519.sign(new TextEncoder().encode(manifest), priv);
  return { manifest, signature: b64(sig) };
}

describe("verifyEd25519", () => {
  it("accepts a valid signature and rejects tampering / wrong key", () => {
    const { priv, pubB64 } = releaseKeypair();
    const msg = new TextEncoder().encode("hello-release");
    const sig = b64(ed25519.sign(msg, priv));

    expect(verifyEd25519(pubB64, msg, sig)).toBe(true);
    expect(verifyEd25519(pubB64, new TextEncoder().encode("tampered"), sig)).toBe(false);
    expect(verifyEd25519(releaseKeypair().pubB64, msg, sig)).toBe(false);
    expect(verifyEd25519("not-base64!!", msg, sig)).toBe(false);
  });
});

describe("parseManifest", () => {
  it("parses builds and revocations", () => {
    const payload = parseManifest(
      JSON.stringify({
        version: "0.2.0",
        builds: [{ platform: "linux-x64", sha256: "abc", rekor_uuid: "r1" }],
        revoke: ["old"],
        min_agent_version: "0.2.0",
      }),
    );
    expect(payload).toMatchObject({
      version: "0.2.0",
      builds: [{ platform: "linux-x64", sha256: "abc", rekor_uuid: "r1" }],
      revoke: ["old"],
      min_agent_version: "0.2.0",
    });
  });

  it("rejects malformed manifests", () => {
    expect(parseManifest("{not json")).toBeNull();
    expect(parseManifest(JSON.stringify({ builds: [] }))).toBeNull();
    expect(parseManifest(JSON.stringify({ version: "", builds: [] }))).toBeNull();
    expect(parseManifest(JSON.stringify({ version: "1", builds: [{ platform: "x" }] }))).toBeNull();
    expect(parseManifest(JSON.stringify({ version: "1", revoke: [""] }))).toBeNull();
  });
});

describe("ingestManifest (F2 offline release key)", () => {
  it("fails closed when the release key is unconfigured", async () => {
    const store = new MemoryNeuronpoolStore();
    const { manifest, signature } = signManifest({ version: "0.2.0", builds: [] }, releaseKeypair().priv);
    const res = await ingestManifest(store, manifest, signature, undefined, 1_000);
    expect(res).toEqual({ ok: false, error: "release_key_unconfigured", status: 503 });
    expect(await store.listBlessedBuilds()).toEqual([]);
  });

  it("rejects an unsigned / wrong-key manifest without writing anything", async () => {
    const store = new MemoryNeuronpoolStore();
    const { pubB64 } = releaseKeypair();
    const attacker = releaseKeypair();
    const { manifest, signature } = signManifest(
      { version: "0.2.0", builds: [{ platform: "linux-x64", sha256: "deadbeef" }] },
      attacker.priv,
    );
    const res = await ingestManifest(store, manifest, signature, pubB64, 1_000);
    expect(res).toMatchObject({ ok: false, error: "invalid_signature", status: 400 });
    expect(await store.getBlessedBuild("deadbeef")).toBeNull();
    expect(await store.listReleaseManifests()).toEqual([]);
  });

  it("blesses builds from a validly signed manifest and records it", async () => {
    const store = new MemoryNeuronpoolStore();
    const { priv, pubB64 } = releaseKeypair();
    const { manifest, signature } = signManifest(
      {
        version: "0.2.0",
        builds: [
          { platform: "linux-x64", sha256: "hash-linux", rekor_uuid: "r-linux" },
          { platform: "darwin-arm64", sha256: "hash-mac" },
        ],
      },
      priv,
    );
    const res = await ingestManifest(store, manifest, signature, pubB64, 1_000);
    expect(res).toEqual({ ok: true, version: "0.2.0", blessed: 2, revoked: 0 });
    expect(await store.getBlessedBuild("hash-linux")).toMatchObject({
      version: "0.2.0",
      platform: "linux-x64",
      rekor_uuid: "r-linux",
      released_at: 1_000,
      revoked_at: null,
    });
    expect(await store.getReleaseManifest("0.2.0")).toMatchObject({ signature });
  });

  it("applies a revocation manifest that demotes a previously blessed hash", async () => {
    const store = new MemoryNeuronpoolStore();
    const { priv, pubB64 } = releaseKeypair();
    const bless = signManifest(
      { version: "0.2.0", builds: [{ platform: "linux-x64", sha256: "bad-build" }] },
      priv,
    );
    await ingestManifest(store, bless.manifest, bless.signature, pubB64, 1_000);

    const revoke = signManifest({ version: "0.2.1", revoke: ["bad-build"] }, priv);
    const res = await ingestManifest(store, revoke.manifest, revoke.signature, pubB64, 2_000);
    expect(res).toEqual({ ok: true, version: "0.2.1", blessed: 0, revoked: 1 });
    expect((await store.getBlessedBuild("bad-build"))?.revoked_at).toBe(2_000);
  });
});

describe("evaluateTrust (register tier)", () => {
  const host = () => {
    const priv = ed25519.utils.randomSecretKey();
    const pub = ed25519.getPublicKey(priv);
    return { priv, pubB64: b64(pub) };
  };

  async function blessBuild(store: MemoryNeuronpoolStore, sha256: string) {
    await store.upsertBlessedBuild({
      sha256,
      version: "0.2.0",
      platform: "linux-x64",
      rekor_uuid: null,
      released_at: 1_000,
      revoked_at: null,
    });
  }

  function hostSig(priv: Uint8Array, nonce: string, buildHash: string) {
    return b64(ed25519.sign(buildAttestationMessage(nonce, buildHash), priv));
  }

  it("grants software for a blessed hash with a valid host signature", async () => {
    const store = new MemoryNeuronpoolStore();
    const h = host();
    await blessBuild(store, "blessed-hash");
    const level = await evaluateTrust(store, {
      buildHash: "blessed-hash",
      nonce: "n1",
      signature: hostSig(h.priv, "n1", "blessed-hash"),
      signPubkey: h.pubB64,
    });
    expect(level).toBe("software");
  });

  it("returns none for an unknown hash, a dev build, and a revoked build", async () => {
    const store = new MemoryNeuronpoolStore();
    const h = host();
    expect(
      await evaluateTrust(store, {
        buildHash: "unknown",
        nonce: "n1",
        signature: hostSig(h.priv, "n1", "unknown"),
        signPubkey: h.pubB64,
      }),
    ).toBe("none");
    expect(await evaluateTrust(store, { buildHash: "dev", nonce: "n1", signature: "x", signPubkey: h.pubB64 })).toBe(
      "none",
    );

    await blessBuild(store, "revoked-hash");
    await store.revokeBlessedBuild("revoked-hash", 2_000);
    expect(
      await evaluateTrust(store, {
        buildHash: "revoked-hash",
        nonce: "n1",
        signature: hostSig(h.priv, "n1", "revoked-hash"),
        signPubkey: h.pubB64,
      }),
    ).toBe("none");
  });

  it("returns none for a blessed hash with a bad or missing signature", async () => {
    const store = new MemoryNeuronpoolStore();
    const h = host();
    await blessBuild(store, "blessed-hash");

    expect(
      await evaluateTrust(store, {
        buildHash: "blessed-hash",
        nonce: "n2",
        signature: hostSig(h.priv, "different", "blessed-hash"),
        signPubkey: h.pubB64,
      }),
    ).toBe("none");

    expect(
      await evaluateTrust(store, { buildHash: "blessed-hash", nonce: "n2", signature: null, signPubkey: h.pubB64 }),
    ).toBe("none");
    expect(
      await evaluateTrust(store, { buildHash: "blessed-hash", nonce: "n2", signature: "x", signPubkey: null }),
    ).toBe("none");
  });
});

describe("rekor URLs", () => {
  it("builds human search + API URLs and escapes the uuid", () => {
    expect(rekorSearchUrl("abc 123")).toBe("https://search.sigstore.dev/?uuid=abc%20123");
    expect(rekorApiUrl("abc123")).toBe("https://rekor.sigstore.dev/api/v1/log/entries/abc123");
    expect(rekorApiUrl("abc123", "https://rekor.example.test/")).toBe(
      "https://rekor.example.test/api/v1/log/entries/abc123",
    );
  });
});

describe("parseRekorEntry", () => {
  function entryBody(sha256: string): string {
    const body = JSON.stringify({
      apiVersion: "0.0.1",
      kind: "hashedrekord",
      spec: { data: { hash: { algorithm: "sha256", value: sha256 } } },
    });
    return Buffer.from(body).toString("base64");
  }

  it("extracts the attested sha256, log index, and integrated time", () => {
    const entry = parseRekorEntry("uuid-1", {
      body: entryBody("deadbeef"),
      logIndex: 42,
      integratedTime: 1_700_000_000,
    });
    expect(entry).toEqual({ uuid: "uuid-1", logIndex: 42, integratedTime: 1_700_000_000, sha256: "deadbeef" });
  });

  it("returns null sha256 when the body is missing or unparseable", () => {
    expect(parseRekorEntry("uuid-1", { logIndex: 1 })).toEqual({
      uuid: "uuid-1",
      logIndex: 1,
      integratedTime: null,
      sha256: null,
    });
    expect(parseRekorEntry("uuid-1", { body: "not-base64-json!!" })?.sha256).toBeNull();
  });

  it("returns null for a non-object entry", () => {
    expect(parseRekorEntry("uuid-1", null)).toBeNull();
    expect(parseRekorEntry("uuid-1", "nope")).toBeNull();
  });
});

describe("verifyRekor", () => {
  const build = (over: Partial<BlessedBuild> = {}): BlessedBuild => ({
    sha256: "hash-linux",
    version: "0.2.0",
    platform: "linux-x64",
    rekor_uuid: "uuid-1",
    released_at: 1_000,
    revoked_at: null,
    ...over,
  });

  const fakeClient = (entry: RekorEntry | null, throws = false): RekorClient => ({
    async getEntry() {
      if (throws) throw new Error("network down");
      return entry;
    },
  });

  it("is unrecorded when no uuid is stored", async () => {
    expect(await verifyRekor(build({ rekor_uuid: null }), fakeClient(null))).toEqual({ status: "unrecorded" });
    expect(await verifyRekor(build({ rekor_uuid: "  " }), fakeClient(null))).toEqual({ status: "unrecorded" });
  });

  it("is recorded (reference only) when no client is available", async () => {
    expect(await verifyRekor(build(), null)).toEqual({
      status: "recorded",
      uuid: "uuid-1",
      url: rekorSearchUrl("uuid-1"),
    });
  });

  it("verifies when the entry attests to the same hash (case-insensitive)", async () => {
    const res = await verifyRekor(
      build({ sha256: "ABCDEF" }),
      fakeClient({ uuid: "uuid-1", logIndex: 7, integratedTime: 123, sha256: "abcdef" }),
    );
    expect(res).toEqual({
      status: "verified",
      uuid: "uuid-1",
      url: rekorSearchUrl("uuid-1"),
      log_index: 7,
      integrated_time: 123,
    });
  });

  it("reports a mismatch when the entry attests to a different hash", async () => {
    const res = await verifyRekor(
      build({ sha256: "hash-linux" }),
      fakeClient({ uuid: "uuid-1", logIndex: 7, integratedTime: 123, sha256: "other" }),
    );
    expect(res).toMatchObject({ status: "mismatch", recorded_sha256: "hash-linux", entry_sha256: "other" });
  });

  it("is not_found when the uuid is absent from the log", async () => {
    expect(await verifyRekor(build(), fakeClient(null))).toMatchObject({ status: "not_found", uuid: "uuid-1" });
  });

  it("is unavailable when the entry has no parseable hash or the fetch throws", async () => {
    expect(
      await verifyRekor(build(), fakeClient({ uuid: "uuid-1", logIndex: null, integratedTime: null, sha256: null })),
    ).toMatchObject({ status: "unavailable", uuid: "uuid-1" });
    expect(await verifyRekor(build(), fakeClient(null, true))).toMatchObject({
      status: "unavailable",
      uuid: "uuid-1",
    });
  });
});

describe("defaultRekorClient", () => {
  function entryResponse(uuid: string, sha256: string) {
    const body = Buffer.from(
      JSON.stringify({ kind: "hashedrekord", spec: { data: { hash: { algorithm: "sha256", value: sha256 } } } }),
    ).toString("base64");
    return { [uuid]: { body, logIndex: 5, integratedTime: 99 } };
  }

  it("fetches + parses a log entry keyed by uuid", async () => {
    const fetchImpl = (async (url: string | URL) => {
      expect(String(url)).toBe("https://rekor.example.test/api/v1/log/entries/uuid-1");
      return new Response(JSON.stringify(entryResponse("uuid-1", "hash-1")), { status: 200 });
    }) as unknown as typeof fetch;
    const client = defaultRekorClient(fetchImpl, "https://rekor.example.test");
    expect(await client.getEntry("uuid-1")).toEqual({
      uuid: "uuid-1",
      logIndex: 5,
      integratedTime: 99,
      sha256: "hash-1",
    });
  });

  it("returns null on 404 and throws on other errors", async () => {
    const notFound = (async () => new Response("", { status: 404 })) as unknown as typeof fetch;
    expect(await defaultRekorClient(notFound).getEntry("uuid-x")).toBeNull();

    const boom = (async () => new Response("", { status: 500 })) as unknown as typeof fetch;
    await expect(defaultRekorClient(boom).getEntry("uuid-x")).rejects.toThrow();
  });
});

describe("staged rollout", () => {
  const H = 60 * 60 * 1000;

  it("ramps 5% (first 24h) → 50% (24-48h) → 100% after 48h", () => {
    expect(rolloutPercent(0)).toBe(5);
    expect(rolloutPercent(23 * H)).toBe(5);
    expect(rolloutPercent(24 * H)).toBe(50);
    expect(rolloutPercent(47 * H)).toBe(50);
    expect(rolloutPercent(48 * H)).toBe(100);
    expect(rolloutPercent(1000 * H)).toBe(100);
  });

  it("buckets a host+version deterministically into 0-99", () => {
    const a = hostCohortBucket("host_abc", "0.3.0");
    expect(a).toBe(hostCohortBucket("host_abc", "0.3.0"));
    expect(a).toBeGreaterThanOrEqual(0);
    expect(a).toBeLessThan(100);
    expect(hostCohortBucket("host_abc", "0.4.0")).toBe(hostCohortBucket("host_abc", "0.4.0"));
  });

  it("cohort math: 0% excludes everyone, 100% includes everyone", () => {
    expect(hostInRolloutCohort("host_1", "0.3.0", 0)).toBe(false);
    expect(hostInRolloutCohort("host_1", "0.3.0", 100)).toBe(true);
  });

  it("a host's cohort membership matches its bucket vs the percent", () => {
    const host = "host_deterministic";
    const version = "0.3.0";
    const bucket = hostCohortBucket(host, version);
    expect(hostInRolloutCohort(host, version, bucket)).toBe(false);
    expect(hostInRolloutCohort(host, version, bucket + 1)).toBe(true);
  });

  it("cohort inclusion is monotonic: once in at percent p, in for all p' > p", () => {
    const host = "host_monotone";
    const version = "1.2.3";
    let firstIn = -1;
    for (let p = 1; p <= 100; p++) {
      if (hostInRolloutCohort(host, version, p)) {
        firstIn = p;
        break;
      }
    }
    expect(firstIn).toBeGreaterThan(0);
    for (let p = firstIn; p <= 100; p++) {
      expect(hostInRolloutCohort(host, version, p)).toBe(true);
    }
  });

  it("roughly N% of hosts fall in the cohort at percent N", () => {
    const version = "0.3.0";
    let inCohort = 0;
    const total = 2000;
    for (let i = 0; i < total; i++) {
      if (hostInRolloutCohort(`host_${i}`, version, 50)) inCohort++;
    }
    const ratio = inCohort / total;
    expect(ratio).toBeGreaterThan(0.4);
    expect(ratio).toBeLessThan(0.6);
  });
});

describe("latestBlessedBuildForPlatform + releaseAssetUrl", () => {
  function build(overrides: Partial<BlessedBuild>): BlessedBuild {
    return {
      sha256: "s",
      version: "0.1.0",
      platform: "linux-x64",
      rekor_uuid: null,
      released_at: 1_000,
      revoked_at: null,
      ...overrides,
    };
  }

  it("returns the newest non-revoked build for a platform (revoked skipped)", () => {
    const builds = [
      build({ sha256: "new-revoked", version: "0.3.0", released_at: 3_000, revoked_at: 3_500 }),
      build({ sha256: "good", version: "0.2.0", released_at: 2_000 }),
      build({ sha256: "mac", version: "0.2.0", platform: "darwin-arm64", released_at: 2_000 }),
    ];
    expect(latestBlessedBuildForPlatform(builds, "linux-x64")?.sha256).toBe("good");
    expect(latestBlessedBuildForPlatform(builds, "darwin-arm64")?.sha256).toBe("mac");
    expect(latestBlessedBuildForPlatform(builds, "windows-x64")).toBeNull();
  });

  it("builds GitHub release asset URLs, adding .exe for windows", () => {
    expect(releaseAssetUrl("0.3.0", "linux-x64")).toBe(
      "https://github.com/dannymota/neuronpool/releases/download/v0.3.0/neuronpool-linux-x64",
    );
    expect(releaseAssetUrl("0.3.0", "windows-x64")).toBe(
      "https://github.com/dannymota/neuronpool/releases/download/v0.3.0/neuronpool-windows-x64.exe",
    );
  });
});
