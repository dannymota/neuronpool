import { ed25519 } from "@noble/curves/ed25519.js";
import { describe, expect, it } from "vitest";
import { formatUpdateOutcome } from "./cli";
import { CosignMissing, defaultCosignVerifier, runUpdate, sha256Hex, type UpdateIo } from "./update";

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");

describe("neuronpool update", () => {
  it.each(Array.from({ length: 40 }, (_, index) => 1301 + index))("installs only a release it could check, and says plainly why it can't (seed %i)", async (seed) => {
    const random = seeded(seed);
    const secret = new Uint8Array(Array.from({ length: 32 }, () => Math.floor(random() * 256)));
    const key = b64(ed25519.getPublicKey(secret));
    const binary = new Uint8Array(Array.from({ length: 200 + Math.floor(random() * 300) }, () => Math.floor(random() * 256)));
    const sha256 = sha256Hex(binary);
    const version = `0.${2 + Math.floor(random() * 5)}.${Math.floor(random() * 9)}`;
    const packaged = random() < 0.8;
    const hasKey = random() < 0.8;
    const cosign = (["yes", "yes", "no", "missing"] as const)[Math.floor(random() * 4)]!;
    const tampered = random() < 0.2;
    const forged = random() < 0.15;
    const logged = random() < 0.85;
    const check = random() < 0.15;
    const manifest = JSON.stringify({ version, builds: [{ platform: "linux-x64", sha256, rekor_uuid: "entry" }], revoke: [] });
    const signer = forged ? new Uint8Array(32).fill(7) : secret;
    const signature = b64(ed25519.sign(new TextEncoder().encode(manifest), signer));
    const served = tampered ? binary.map((byte, index) => (index === 3 ? byte ^ 1 : byte)) : binary;
    const installed: Uint8Array[] = [];
    let restarts = 0;
    const io: UpdateIo = {
      fetch: (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes("/v1/releases/latest")) {
          return Response.json({ version, platform: "linux-x64", sha256, rekor_uuid: "entry", url: "https://files.example/app", sig_url: "https://files.example/app.sig", cert_url: "https://files.example/app.pem", manifest, signature });
        }
        if (url.endsWith("/app")) return new Response(new Uint8Array(served));
        return new Response("material");
      }) as typeof fetch,
      cosign:
        cosign === "missing"
          ? defaultCosignVerifier(() => ({ status: null, error: Object.assign(new Error("spawnSync cosign ENOENT"), { code: "ENOENT" }) }))
          : { verifyBlob: async () => cosign === "yes" },
      rekor: { getEntry: async () => (logged ? { uuid: "entry", logIndex: 1, integratedTime: 1, sha256 } : null) },
      releasePubkey: hasKey ? key : "",
      platform: "linux",
      arch: "x64",
      currentVersion: "0.1.0",
      packaged,
      install: async (bytes) => void installed.push(bytes),
      restart: async () => void (restarts += 1),
    };
    const outcome = await runUpdate({ apiUrl: "https://neuronpool.org" }, io, { onDemand: true, check });
    const said = formatUpdateOutcome(outcome);
    const story = JSON.stringify({ packaged, hasKey, cosign, tampered, forged, logged, check, outcome, said });
    const expected = check
      ? "would_update"
      : !packaged
        ? "cannot_update from_source"
        : !hasKey
          ? "cannot_update no_key"
          : tampered
            ? "verify_failed sha256_mismatch"
            : forged
              ? "verify_failed manifest_signature"
              : cosign === "missing"
                ? "cannot_update no_cosign"
                : cosign === "no"
                  ? "verify_failed cosign_identity"
                  : !logged
                    ? "verify_failed rekor"
                    : "updated";
    expect(`${outcome.status}${"reason" in outcome ? ` ${outcome.reason}` : ""}`, story).toBe(expected);
    expect(installed.length, story).toBe(expected === "updated" ? 1 : 0);
    expect(restarts, story).toBe(expected === "updated" ? 1 : 0);
    if (expected === "updated") expect(sha256Hex(installed[0]!), story).toBe(sha256);
    if (outcome.status === "cannot_update") {
      expect(said, story).toContain(`Version ${version} is out.`);
      expect(said, story).not.toMatch(/safety check|did not verify|did not match/);
    }
    if (outcome.status === "verify_failed") expect(said, story).toContain("so it was not installed");
  });

  it("tells a missing cosign program apart from one that says no", async () => {
    const input = { artifact: new Uint8Array([1]), signature: "s", certificate: "c", identityRegexp: ".*", oidcIssuer: "issuer" };
    await expect(defaultCosignVerifier(() => ({ status: null, error: Object.assign(new Error("ENOENT"), { code: "ENOENT" }) })).verifyBlob(input)).rejects.toBeInstanceOf(CosignMissing);
    expect(await defaultCosignVerifier(() => ({ status: 1 })).verifyBlob(input)).toBe(false);
    expect(await defaultCosignVerifier(() => ({ status: 0 })).verifyBlob(input)).toBe(true);
  });
});
