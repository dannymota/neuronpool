#!/usr/bin/env node

import { ed25519 } from "@noble/curves/ed25519.js";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function deriveReleaseKeypair(seedB64) {
  const seed = new Uint8Array(Buffer.from(String(seedB64).trim(), "base64"));
  if (seed.length !== 32) {
    throw new Error(`release seed must decode to 32 bytes (got ${seed.length})`);
  }
  return { seed, publicKeyB64: Buffer.from(ed25519.getPublicKey(seed)).toString("base64") };
}

export function signManifest(seedB64, manifest) {
  const { seed, publicKeyB64 } = deriveReleaseKeypair(seedB64);
  const bytes = typeof manifest === "string" ? new TextEncoder().encode(manifest) : new Uint8Array(manifest);
  return { publicKeyB64, signatureB64: Buffer.from(ed25519.sign(bytes, seed)).toString("base64") };
}

function main() {
  const seedB64 = process.env.RELEASE_SIGNING_KEY;
  if (!seedB64) {
    console.error("RELEASE_SIGNING_KEY is not set");
    process.exit(1);
  }
  const arg = process.argv[2];
  if (arg === "--pubkey") {
    console.log(deriveReleaseKeypair(seedB64).publicKeyB64);
    return;
  }
  if (!arg) {
    console.error("usage: sign-manifest.mjs <manifest.json> | --pubkey");
    process.exit(1);
  }
  console.log(signManifest(seedB64, readFileSync(arg)).signatureB64);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
