import { ed25519 } from "@noble/curves/ed25519.js";
import { describe, expect, it } from "vitest";
import {
  buildForPlatform,
  compareVersions,
  decideUpdate,
  defaultCosignVerifier,
  parseReleaseManifest,
  parseRekorEntry,
  releasePlatform,
  runUpdate,
  sha256Hex,
  verifyManifestSignature,
  verifyRelease,
  type CosignVerifier,
  type LatestRelease,
  type ReleaseAssets,
  type ReleaseCandidate,
  type RekorClient,
  type RekorEntry,
  type UpdateDeps,
  type UpdateIo,
} from "./update";
import type { HostConfig } from "./config";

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

describe("verifyManifestSignature (pinned offline release key)", () => {
  it("accepts a manifest signed by the pinned release key", () => {
    const { priv, pubB64 } = releaseKeypair();
    const { manifest, signature } = signManifest(
      { version: "0.2.0", builds: [{ platform: "linux-x64", sha256: "abc" }] },
      priv,
    );
    expect(verifyManifestSignature(manifest, signature, pubB64)).toBe(true);
  });

  it("rejects a manifest signed by a different (attacker) key", () => {
    const { pubB64 } = releaseKeypair();
    const attacker = releaseKeypair();
    const { manifest, signature } = signManifest({ version: "9.9.9", builds: [] }, attacker.priv);
    expect(verifyManifestSignature(manifest, signature, pubB64)).toBe(false);
  });

  it("rejects a manifest whose bytes were tampered after signing", () => {
    const { priv, pubB64 } = releaseKeypair();
    const { manifest, signature } = signManifest(
      { version: "0.2.0", builds: [{ platform: "linux-x64", sha256: "good" }] },
      priv,
    );
    const tampered = manifest.replace("good", "evil");
    expect(verifyManifestSignature(tampered, signature, pubB64)).toBe(false);
  });

  it("fails closed when the pinned key is unset or the signature is blank", () => {
    const { priv } = releaseKeypair();
    const { manifest, signature } = signManifest({ version: "0.2.0", builds: [] }, priv);
    expect(verifyManifestSignature(manifest, signature, "")).toBe(false);
    expect(verifyManifestSignature(manifest, "", releaseKeypair().pubB64)).toBe(false);
  });
});

describe("parseReleaseManifest", () => {
  it("parses builds, revoke, and min_agent_version", () => {
    const m = parseReleaseManifest(
      JSON.stringify({
        version: "0.3.0",
        min_agent_version: "0.2.0",
        builds: [{ platform: "darwin-arm64", sha256: "mac", rekor_uuid: "u1" }],
        revoke: ["old"],
      }),
    );
    expect(m).not.toBeNull();
    expect(m?.version).toBe("0.3.0");
    expect(m?.min_agent_version).toBe("0.2.0");
    expect(m?.builds[0]).toMatchObject({ platform: "darwin-arm64", sha256: "mac", rekor_uuid: "u1" });
    expect(m?.revoke).toEqual(["old"]);
  });

  it("defaults rekor_uuid to null and revoke to []", () => {
    const m = parseReleaseManifest(JSON.stringify({ version: "0.3.0", builds: [{ platform: "linux-x64", sha256: "x" }] }));
    expect(m?.builds[0]?.rekor_uuid).toBeNull();
    expect(m?.revoke).toEqual([]);
  });

  it("rejects malformed manifests", () => {
    expect(parseReleaseManifest("not json")).toBeNull();
    expect(parseReleaseManifest(JSON.stringify({ builds: [] }))).toBeNull();
    expect(parseReleaseManifest(JSON.stringify({ version: "", builds: [] }))).toBeNull();
    expect(parseReleaseManifest(JSON.stringify({ version: "1", builds: [{ platform: "x" }] }))).toBeNull();
  });
});

const PLATFORM = "linux-x64";

function okCosign(): CosignVerifier {
  return { verifyBlob: async () => true };
}
function failCosign(): CosignVerifier {
  return { verifyBlob: async () => false };
}
function fakeRekor(entries: Record<string, RekorEntry | "throw">): RekorClient {
  return {
    async getEntry(uuid) {
      const e = entries[uuid];
      if (e === "throw") throw new Error("rekor down");
      return e ?? null;
    },
  };
}

function validCase(binaryText = "the-real-binary") {
  const { priv, pubB64 } = releaseKeypair();
  const binary = new TextEncoder().encode(binaryText);
  const sha256 = sha256Hex(binary);
  const rekor_uuid = "uuid-good";
  const { manifest, signature } = signManifest(
    {
      version: "0.3.0",
      builds: [{ platform: PLATFORM, sha256, rekor_uuid }],
    },
    priv,
  );
  const candidate: ReleaseCandidate = { version: "0.3.0", platform: PLATFORM, sha256, rekor_uuid, manifest, signature };
  const assets: ReleaseAssets = { binary, cosignSignature: "sig", cosignCertificate: "cert" };
  const deps: UpdateDeps = {
    releasePubkey: pubB64,
    cosign: okCosign(),
    rekor: fakeRekor({ [rekor_uuid]: { uuid: rekor_uuid, logIndex: 1, integratedTime: 2, sha256 } }),
  };
  return { priv, pubB64, binary, sha256, candidate, assets, deps };
}

describe("verifyRelease (all four checks fail-closed)", () => {
  it("passes when sha256 + manifest signature + cosign + Rekor all hold", async () => {
    const { candidate, assets, deps } = validCase();
    expect(await verifyRelease(candidate, assets, deps)).toEqual({ ok: true });
  });

  it("refuses a sha256 mismatch (tampered download)", async () => {
    const { candidate, deps } = validCase();
    const assets: ReleaseAssets = {
      binary: new TextEncoder().encode("swapped-payload"),
      cosignSignature: "sig",
      cosignCertificate: "cert",
    };
    const res = await verifyRelease(candidate, assets, deps);
    expect(res).toMatchObject({ ok: false, reason: "sha256_mismatch" });
  });

  it("refuses a manifest signed by the wrong (attacker) key", async () => {
    const { candidate, assets, deps } = validCase();
    const res = await verifyRelease(candidate, assets, { ...deps, releasePubkey: releaseKeypair().pubB64 });
    expect(res).toMatchObject({ ok: false, reason: "manifest_signature" });
  });

  it("fails closed when the pinned release key is unset", async () => {
    const { candidate, assets, deps } = validCase();
    const res = await verifyRelease(candidate, assets, { ...deps, releasePubkey: "" });
    expect(res).toMatchObject({ ok: false, reason: "manifest_signature" });
  });

  it("refuses when the manifest's platform entry does not match the sha256", async () => {
    const { priv, pubB64, binary, sha256 } = validCase();
    const { manifest, signature } = signManifest(
      { version: "0.3.0", builds: [{ platform: PLATFORM, sha256: "some-other-hash", rekor_uuid: "u" }] },
      priv,
    );
    const candidate: ReleaseCandidate = { version: "0.3.0", platform: PLATFORM, sha256, rekor_uuid: "u", manifest, signature };
    const assets: ReleaseAssets = { binary, cosignSignature: "s", cosignCertificate: "c" };
    const deps: UpdateDeps = { releasePubkey: pubB64, cosign: okCosign(), rekor: fakeRekor({}) };
    const res = await verifyRelease(candidate, assets, deps);
    expect(res).toMatchObject({ ok: false, reason: "manifest_platform_mismatch" });
  });

  it("refuses a build the signed manifest revokes", async () => {
    const { priv, pubB64, binary, sha256, candidate } = validCase();
    const { manifest, signature } = signManifest(
      {
        version: "0.3.1",
        builds: [{ platform: PLATFORM, sha256, rekor_uuid: candidate.rekor_uuid }],
        revoke: [sha256],
      },
      priv,
    );
    const revokedCandidate: ReleaseCandidate = { ...candidate, version: "0.3.1", manifest, signature };
    const assets: ReleaseAssets = { binary, cosignSignature: "s", cosignCertificate: "c" };
    const deps: UpdateDeps = {
      releasePubkey: pubB64,
      cosign: okCosign(),
      rekor: fakeRekor({ [candidate.rekor_uuid!]: { uuid: candidate.rekor_uuid!, logIndex: 1, integratedTime: 2, sha256 } }),
    };
    const res = await verifyRelease(revokedCandidate, assets, deps);
    expect(res).toMatchObject({ ok: false, reason: "revoked" });
  });

  it("refuses when cosign identity verification fails", async () => {
    const { candidate, assets, deps } = validCase();
    const res = await verifyRelease(candidate, assets, { ...deps, cosign: failCosign() });
    expect(res).toMatchObject({ ok: false, reason: "cosign_identity" });
  });

  it("refuses when the cosign verifier throws", async () => {
    const { candidate, assets, deps } = validCase();
    const cosign: CosignVerifier = {
      verifyBlob: async () => {
        throw new Error("cosign missing");
      },
    };
    const res = await verifyRelease(candidate, assets, { ...deps, cosign });
    expect(res).toMatchObject({ ok: false, reason: "cosign_identity" });
  });

  it("refuses when the Rekor entry is missing", async () => {
    const { candidate, assets, deps } = validCase();
    const res = await verifyRelease(candidate, assets, { ...deps, rekor: fakeRekor({}) });
    expect(res).toMatchObject({ ok: false, reason: "rekor", detail: "not_found" });
  });

  it("refuses when the Rekor entry attests to a different hash", async () => {
    const { candidate, assets, deps } = validCase();
    const rekor = fakeRekor({
      [candidate.rekor_uuid!]: { uuid: candidate.rekor_uuid!, logIndex: 1, integratedTime: 2, sha256: "different" },
    });
    const res = await verifyRelease(candidate, assets, { ...deps, rekor });
    expect(res).toMatchObject({ ok: false, reason: "rekor", detail: "hash_mismatch" });
  });

  it("refuses when the candidate has no recorded Rekor UUID", async () => {
    const { candidate, assets, deps } = validCase();
    const res = await verifyRelease({ ...candidate, rekor_uuid: null }, assets, deps);
    expect(res).toMatchObject({ ok: false, reason: "rekor", detail: "unrecorded" });
  });

  it("degrades to a refusal when Rekor is unreachable", async () => {
    const { candidate, assets, deps } = validCase();
    const rekor = fakeRekor({ [candidate.rekor_uuid!]: "throw" });
    const res = await verifyRelease(candidate, assets, { ...deps, rekor });
    expect(res).toMatchObject({ ok: false, reason: "rekor" });
  });
});

describe("parseRekorEntry", () => {
  it("extracts sha256 from a hashedrekord body", () => {
    const body = Buffer.from(
      JSON.stringify({ spec: { data: { hash: { value: "deadbeef" } } } }),
    ).toString("base64");
    const entry = parseRekorEntry("u1", { logIndex: 5, integratedTime: 9, body });
    expect(entry).toMatchObject({ uuid: "u1", logIndex: 5, integratedTime: 9, sha256: "deadbeef" });
  });

  it("returns null sha256 for an unparseable body", () => {
    expect(parseRekorEntry("u1", { body: "%%%" })?.sha256).toBeNull();
    expect(parseRekorEntry("u1", null)).toBeNull();
  });
});

describe("defaultCosignVerifier", () => {
  it("returns false when the signature or certificate is absent", async () => {
    const v = defaultCosignVerifier(() => ({ status: 0 }));
    expect(await v.verifyBlob({ artifact: new Uint8Array([1]), signature: null, certificate: "c", identityRegexp: "x", oidcIssuer: "y" })).toBe(false);
  });

  it("passes the pinned identity + issuer flags to cosign and maps exit 0 to true", async () => {
    let seen: string[] = [];
    const v = defaultCosignVerifier((_cmd, args) => {
      seen = args;
      return { status: 0 };
    });
    const ok = await v.verifyBlob({
      artifact: new Uint8Array([1, 2, 3]),
      signature: "sig",
      certificate: "cert",
      identityRegexp: "the-identity",
      oidcIssuer: "the-issuer",
    });
    expect(ok).toBe(true);
    expect(seen).toContain("verify-blob");
    expect(seen).toContain("--certificate-identity-regexp");
    expect(seen).toContain("the-identity");
    expect(seen).toContain("--certificate-oidc-issuer");
    expect(seen).toContain("the-issuer");
  });

  it("maps a non-zero cosign exit to false, and a spawn error to false", async () => {
    expect(
      await defaultCosignVerifier(() => ({ status: 1 })).verifyBlob({
        artifact: new Uint8Array([1]),
        signature: "s",
        certificate: "c",
        identityRegexp: "x",
        oidcIssuer: "y",
      }),
    ).toBe(false);
    expect(
      await defaultCosignVerifier(() => ({ status: null, error: new Error("ENOENT") })).verifyBlob({
        artifact: new Uint8Array([1]),
        signature: "s",
        certificate: "c",
        identityRegexp: "x",
        oidcIssuer: "y",
      }),
    ).toBe(false);
  });
});

describe("buildForPlatform / sha256Hex", () => {
  it("finds the entry for a platform, or null", () => {
    const m = parseReleaseManifest(
      JSON.stringify({
        version: "1.0.0",
        builds: [
          { platform: "linux-x64", sha256: "l" },
          { platform: "darwin-arm64", sha256: "d" },
        ],
      }),
    )!;
    expect(buildForPlatform(m, "darwin-arm64")?.sha256).toBe("d");
    expect(buildForPlatform(m, "windows-x64")).toBeNull();
  });

  it("hashes bytes to lowercase hex sha256", () => {
    expect(sha256Hex(new TextEncoder().encode("hello"))).toBe(
      "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
    );
  });
});

describe("compareVersions / releasePlatform", () => {
  it("orders dotted versions", () => {
    expect(compareVersions("0.3.0", "0.2.9")).toBe(1);
    expect(compareVersions("0.2.0", "0.2.0")).toBe(0);
    expect(compareVersions("v0.2.0", "0.10.0")).toBe(-1);
    expect(compareVersions("1.0.0", "0.9.9")).toBe(1);
  });

  it("maps OS/arch to a release platform key", () => {
    expect(releasePlatform("darwin", "arm64")).toBe("darwin-arm64");
    expect(releasePlatform("win32", "x64")).toBe("windows-x64");
    expect(releasePlatform("linux", "x64")).toBe("linux-x64");
    expect(releasePlatform("linux", "arm64")).toBe("linux-arm64");
  });
});

function latestFor(version: string, overrides: Partial<LatestRelease> = {}): LatestRelease {
  return {
    version,
    platform: "linux-x64",
    channel: "stable",
    update_available: true,
    sha256: "sha",
    rekor_uuid: "r1",
    url: "https://dl/neuronpool-linux-x64",
    sig_url: "https://dl/neuronpool-linux-x64.sig",
    cert_url: "https://dl/neuronpool-linux-x64.pem",
    manifest: JSON.stringify({ version, builds: [{ platform: "linux-x64", sha256: "sha" }] }),
    signature: "sig",
    rollout: { percent: 100, in_cohort: true },
    ...overrides,
  };
}

describe("decideUpdate (opt-out + pinning + cohort gating)", () => {
  it("updates to a strictly newer, in-cohort version with a full payload", () => {
    const plan = decideUpdate("0.2.0", latestFor("0.3.0"), {});
    expect(plan.action).toBe("update");
    if (plan.action === "update") {
      expect(plan.candidate).toMatchObject({ version: "0.3.0", platform: "linux-x64", sha256: "sha", rekor_uuid: "r1" });
      expect(plan.url).toContain("neuronpool-linux-x64");
    }
  });

  it("skips when already up to date", () => {
    expect(decideUpdate("0.3.0", latestFor("0.3.0"), {})).toMatchObject({ action: "skip", reason: "up_to_date" });
    expect(decideUpdate("0.3.0", latestFor("0.2.0"), {})).toMatchObject({ action: "skip", reason: "up_to_date" });
  });

  it("respects auto_update:false on a background check but not on demand", () => {
    expect(decideUpdate("0.2.0", latestFor("0.3.0"), { autoUpdate: false })).toMatchObject({
      action: "skip",
      reason: "opt_out",
    });
    expect(decideUpdate("0.2.0", latestFor("0.3.0"), { autoUpdate: false }, { onDemand: true }).action).toBe("update");
  });

  it("a pinned host ignores newer manifests", () => {
    expect(decideUpdate("0.2.0", latestFor("0.3.0"), { pinnedVersion: "0.2.0" })).toMatchObject({
      action: "skip",
      reason: "pinned",
    });
    expect(decideUpdate("0.3.0", latestFor("0.3.0"), { pinnedVersion: "0.3.0" })).toMatchObject({
      action: "skip",
      reason: "up_to_date",
    });
  });

  it("does not update an out-of-cohort host", () => {
    const latest = latestFor("0.3.0", { update_available: false, rollout: { percent: 5, in_cohort: false } });
    expect(decideUpdate("0.2.0", latest, {})).toMatchObject({ action: "skip", reason: "not_in_cohort" });
  });

  it("skips when the payload is incomplete (missing signed manifest)", () => {
    const latest = latestFor("0.3.0", { manifest: null, signature: null });
    expect(decideUpdate("0.2.0", latest, {})).toMatchObject({ action: "skip", reason: "no_payload" });
  });
});

function fakeUpdateServer(latest: LatestRelease, binary: Uint8Array): typeof fetch {
  return (async (input: string | URL) => {
    const url = String(input);
    if (url.includes("/v1/releases/latest")) {
      return new Response(JSON.stringify(latest), { status: 200 });
    }
    if (url.endsWith(".sig")) return new Response("cosign-sig", { status: 200 });
    if (url.endsWith(".pem")) return new Response("cosign-cert", { status: 200 });
    return new Response(binary, { status: 200 });
  }) as unknown as typeof fetch;
}

describe("runUpdate end-to-end (verify before install)", () => {
  const cfg: HostConfig = { apiUrl: "https://coord.test", hostId: "host_1" };

  function ioFor(latest: LatestRelease, binary: Uint8Array, overrides: Partial<UpdateIo> = {}) {
    const installed: Uint8Array[] = [];
    const counters = { restarts: 0 };
    const io: UpdateIo = {
      fetch: fakeUpdateServer(latest, binary),
      cosign: { verifyBlob: async () => true },
      rekor: { getEntry: async (uuid) => ({ uuid, logIndex: 1, integratedTime: 2, sha256: sha256Hex(binary) }) },
      releasePubkey: "",
      platform: "linux",
      arch: "x64",
      currentVersion: "0.2.0",
      install: async (bytes) => {
        installed.push(bytes);
      },
      restart: async () => {
        counters.restarts++;
      },
      ...overrides,
    };
    return { io, installed, counters };
  }

  function signedLatest(binary: Uint8Array) {
    const { priv, pubB64 } = releaseKeypair();
    const sha256 = sha256Hex(binary);
    const { manifest, signature } = signManifest(
      { version: "0.3.0", builds: [{ platform: "linux-x64", sha256, rekor_uuid: "r1" }] },
      priv,
    );
    const latest = latestFor("0.3.0", { sha256, manifest, signature });
    return { latest, pubB64, sha256 };
  }

  it("downloads, verifies all four checks, then installs + restarts", async () => {
    const binary = new TextEncoder().encode("brand-new-binary");
    const { latest, pubB64 } = signedLatest(binary);
    const state = ioFor(latest, binary, { releasePubkey: pubB64 });
    const outcome = await runUpdate(cfg, state.io, { onDemand: true });
    expect(outcome).toEqual({ status: "updated", version: "0.3.0" });
    expect(state.installed).toHaveLength(1);
    expect(new TextDecoder().decode(state.installed[0])).toBe("brand-new-binary");
    expect(state.counters.restarts).toBe(1);
  });

  it("does NOT install when verification fails (bad manifest signature)", async () => {
    const binary = new TextEncoder().encode("brand-new-binary");
    const { latest } = signedLatest(binary);
    const state = ioFor(latest, binary, { releasePubkey: releaseKeypair().pubB64 });
    const outcome = await runUpdate(cfg, state.io, { onDemand: true });
    expect(outcome).toMatchObject({ status: "verify_failed", reason: "manifest_signature" });
    expect(state.installed).toHaveLength(0);
    expect(state.counters.restarts).toBe(0);
  });

  it("does NOT install when the downloaded bytes are tampered (sha256 mismatch)", async () => {
    const binary = new TextEncoder().encode("brand-new-binary");
    const { latest, pubB64 } = signedLatest(binary);
    const tampered = new TextEncoder().encode("evil-payload");
    const state = ioFor(latest, tampered, { releasePubkey: pubB64 });
    const outcome = await runUpdate(cfg, state.io, { onDemand: true });
    expect(outcome).toMatchObject({ status: "verify_failed", reason: "sha256_mismatch" });
    expect(state.installed).toHaveLength(0);
  });

  it("--check reports the candidate without installing", async () => {
    const binary = new TextEncoder().encode("brand-new-binary");
    const { latest, pubB64 } = signedLatest(binary);
    const state = ioFor(latest, binary, { releasePubkey: pubB64 });
    const outcome = await runUpdate(cfg, state.io, { onDemand: true, check: true });
    expect(outcome).toEqual({ status: "would_update", version: "0.3.0" });
    expect(state.installed).toHaveLength(0);
  });

  it("reports no_release when the coordinator has none for the platform", async () => {
    const notFound = (async () => new Response("", { status: 404 })) as unknown as typeof fetch;
    const binary = new Uint8Array();
    const state = ioFor(latestFor("0.3.0"), binary);
    const outcome = await runUpdate(cfg, { ...state.io, fetch: notFound }, { onDemand: true });
    expect(outcome).toEqual({ status: "no_release" });
  });

  it("does not update a pinned host even end-to-end", async () => {
    const binary = new TextEncoder().encode("brand-new-binary");
    const { latest, pubB64 } = signedLatest(binary);
    const state = ioFor(latest, binary, { releasePubkey: pubB64 });
    const outcome = await runUpdate({ ...cfg, pinnedVersion: "0.2.0" }, state.io, { onDemand: true });
    expect(outcome).toMatchObject({ status: "skipped", reason: "pinned" });
    expect(state.installed).toHaveLength(0);
  });
});
