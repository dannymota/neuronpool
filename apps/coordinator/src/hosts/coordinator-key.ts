import { b64, fromB64 } from "@neuronpool/shared";
import { ed25519 } from "@noble/curves/ed25519.js";

let fallback: { seed: Uint8Array; pubB64: string } | null = null;

function parseSeed(raw: string | null | undefined): Uint8Array | null {
  if (raw == null || raw.trim() === "") return null;
  try {
    const bytes = fromB64(raw.trim());
    return bytes.length === 32 ? bytes : null;
  } catch {
    return null;
  }
}

export type CoordinatorKeyEnv = { COORDINATOR_SIGNING_KEY?: string | null };

export function signingKeyState(env?: CoordinatorKeyEnv | null): "ok" | "missing" | "invalid" {
  const raw = env?.COORDINATOR_SIGNING_KEY?.trim();
  return !raw ? "missing" : parseSeed(raw) ? "ok" : "invalid";
}

export function coordinatorKeypair(env?: CoordinatorKeyEnv | null): { seed: Uint8Array; pubB64: string } {
  const seed = parseSeed(env?.COORDINATOR_SIGNING_KEY);
  if (seed) return { seed, pubB64: b64(ed25519.getPublicKey(seed)) };
  if (!fallback) {
    const generated = ed25519.utils.randomSecretKey();
    fallback = { seed: generated, pubB64: b64(ed25519.getPublicKey(generated)) };
  }
  return fallback;
}

export function coordinatorPubkeyB64(env?: CoordinatorKeyEnv | null): string {
  return coordinatorKeypair(env).pubB64;
}

export function signCoordinator(message: Uint8Array, env?: CoordinatorKeyEnv | null): string {
  return b64(ed25519.sign(message, coordinatorKeypair(env).seed));
}

export function verifyCoordinator(pubkeyB64: string, message: Uint8Array, signatureB64: string): boolean {
  try {
    return ed25519.verify(fromB64(signatureB64), message, fromB64(pubkeyB64));
  } catch {
    return false;
  }
}
