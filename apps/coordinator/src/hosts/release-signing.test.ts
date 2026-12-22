import { ed25519 } from "@noble/curves/ed25519.js";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { deriveReleaseKeypair, signManifest } from "../../../../scripts/release/sign-manifest.mjs";
import { ingestManifest, verifyEd25519 } from "./blessed";
import { MemoryNeuronpoolStore } from "../storage/memory-store";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const signSh = path.join(repoRoot, "scripts/release/sign-manifest.sh");

function seedB64(): string {
  return Buffer.from(ed25519.utils.randomSecretKey()).toString("base64");
}

describe("release manifest signer (scripts/release/sign-manifest.mjs)", () => {
  it("derives a stable public key from the seed", () => {
    const seed = seedB64();
    expect(deriveReleaseKeypair(seed).publicKeyB64).toBe(deriveReleaseKeypair(seed).publicKeyB64);
  });

  it("rejects a seed that is not 32 bytes", () => {
    expect(() => deriveReleaseKeypair(Buffer.from("short").toString("base64"))).toThrow();
  });

  it("produces a signature the coordinator ingests against the derived pubkey", async () => {
    const seed = seedB64();
    const manifest = JSON.stringify({
      version: "0.2.0",
      min_agent_version: "0.2.0",
      builds: [
        { platform: "linux-x64", sha256: "hash-linux", rekor_uuid: "r1" },
        { platform: "darwin-arm64", sha256: "hash-mac" },
      ],
    });
    const { publicKeyB64, signatureB64 } = signManifest(seed, manifest);

    expect(verifyEd25519(publicKeyB64, new TextEncoder().encode(manifest), signatureB64)).toBe(true);

    const store = new MemoryNeuronpoolStore();
    const res = await ingestManifest(store, manifest, signatureB64, publicKeyB64, 1_000);
    expect(res).toEqual({ ok: true, version: "0.2.0", blessed: 2, revoked: 0 });
    expect(await store.getBlessedBuild("hash-linux")).toMatchObject({ platform: "linux-x64", rekor_uuid: "r1" });
  });
});

describe("offline sign-manifest.sh", () => {
  it("generates a keypair from a cwd outside the repo", () => {
    const res = spawnSync("bash", [signSh, "--generate"], {
      encoding: "utf8",
      cwd: os.tmpdir(),
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toMatch(/^RELEASE_SIGNING_KEY=[A-Za-z0-9+/=]+\nRELEASE_PUBKEY=[A-Za-z0-9+/=]+\n$/);
  });

  it("exists and exits 2 when RELEASE_SIGNING_KEY is unset", () => {
    expect(fs.existsSync(signSh)).toBe(true);
    const res = spawnSync("bash", [signSh, "--pubkey"], {
      encoding: "utf8",
      env: { ...process.env, RELEASE_SIGNING_KEY: "" },
    });
    expect(res.status).toBe(2);
    expect(res.stderr).toMatch(/RELEASE_SIGNING_KEY is unset/);
  });

  it("signs via the mjs; coordinator rejects a wrong key (Verify)", async () => {
    const seed = seedB64();
    const other = seedB64();
    const manifest = JSON.stringify({
      version: "0.2.1",
      min_agent_version: "0.2.1",
      builds: [{ platform: "linux-x64", sha256: "hash-wrong-key" }],
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "np-sign-"));
    const file = path.join(dir, "manifest.json");
    fs.writeFileSync(file, manifest);

    const signed = spawnSync("bash", [signSh, file], {
      encoding: "utf8",
      env: { ...process.env, RELEASE_SIGNING_KEY: seed },
    });
    expect(signed.status, signed.stderr).toBe(0);
    const signatureB64 = signed.stdout.trim();
    expect(signatureB64.length).toBeGreaterThan(20);

    const store = new MemoryNeuronpoolStore();
    const pub = deriveReleaseKeypair(seed).publicKeyB64;
    const ok = await ingestManifest(store, manifest, signatureB64, pub, 1_000);
    expect(ok).toEqual({ ok: true, version: "0.2.1", blessed: 1, revoked: 0 });

    const wrong = await ingestManifest(store, manifest, signatureB64, deriveReleaseKeypair(other).publicKeyB64, 1_000);
    expect(wrong).toEqual({ ok: false, error: "invalid_signature", status: 400 });

    fs.rmSync(dir, { recursive: true, force: true });
  });
});
