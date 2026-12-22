import { xchacha20poly1305 } from "@noble/ciphers/chacha.js";
import { x25519 } from "@noble/curves/ed25519.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";

export type SealedEnvelope = { epk: string; nonce: string; ct: string };

const NONCE_BYTES = 24;
const KDF_INFO_PREFIX = new TextEncoder().encode("neuronpool-seal-v1");

export function b64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

export function fromB64(value: string): Uint8Array {
  const bin = atob(value.trim());
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function deriveKey(shared: Uint8Array, epkPub: Uint8Array, recipientPub: Uint8Array): Uint8Array {
  return hkdf(sha256, shared, undefined, concat(KDF_INFO_PREFIX, epkPub, recipientPub), 32);
}

export function sealTo(recipientPubB64: string, plaintext: Uint8Array): SealedEnvelope {
  const recipientPub = fromB64(recipientPubB64);
  const epkPriv = x25519.utils.randomSecretKey();
  const epkPub = x25519.getPublicKey(epkPriv);
  const shared = x25519.getSharedSecret(epkPriv, recipientPub);
  const key = deriveKey(shared, epkPub, recipientPub);
  const nonce = crypto.getRandomValues(new Uint8Array(NONCE_BYTES));
  const ct = xchacha20poly1305(key, nonce).encrypt(plaintext);
  return { epk: b64(epkPub), nonce: b64(nonce), ct: b64(ct) };
}

export function openFrom(recipientPriv: Uint8Array, sealed: SealedEnvelope): Uint8Array {
  const epkPub = fromB64(sealed.epk);
  const recipientPub = x25519.getPublicKey(recipientPriv);
  const shared = x25519.getSharedSecret(recipientPriv, epkPub);
  const key = deriveKey(shared, epkPub, recipientPub);
  return xchacha20poly1305(key, fromB64(sealed.nonce)).decrypt(fromB64(sealed.ct));
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

export function isSealKey(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 64) return false;
  try {
    return fromB64(value).length === 32;
  } catch {
    return false;
  }
}

export function usableSealKey(value: unknown): value is string {
  return isSealKey(value) && trySeal(value, "") !== null;
}

export function trySeal(recipientPubB64: string, plaintext: string): SealedEnvelope | null {
  try {
    return sealString(recipientPubB64, plaintext);
  } catch {
    return null;
  }
}

export function sealString(recipientPubB64: string, plaintext: string): SealedEnvelope {
  return sealTo(recipientPubB64, encoder.encode(plaintext));
}

export function openString(recipientPriv: Uint8Array, sealed: SealedEnvelope): string {
  return decoder.decode(openFrom(recipientPriv, sealed));
}

const COUNTED_FROM = 16;
const MOST_PIECES = 2 ** 32;

export function answerSealer(recipientPubB64: string): (plaintext: string) => SealedEnvelope {
  let agreed: { epk: string; key: Uint8Array } | null = null;
  let place = 0;
  const agree = () => {
    const recipientPub = fromB64(recipientPubB64);
    const epkPriv = x25519.utils.randomSecretKey();
    const epkPub = x25519.getPublicKey(epkPriv);
    return { epk: b64(epkPub), key: deriveKey(x25519.getSharedSecret(epkPriv, recipientPub), epkPub, recipientPub) };
  };
  return (plaintext) => {
    if (place >= MOST_PIECES) throw new Error("answer_too_long");
    agreed ??= agree();
    const nonce = new Uint8Array(NONCE_BYTES);
    new DataView(nonce.buffer).setBigUint64(COUNTED_FROM, BigInt(place));
    place += 1;
    return { epk: agreed.epk, nonce: b64(nonce), ct: b64(xchacha20poly1305(agreed.key, nonce).encrypt(encoder.encode(plaintext))) };
  };
}

export function placeOf(sealed: SealedEnvelope): number | null {
  let nonce: Uint8Array;
  try {
    nonce = fromB64(sealed.nonce);
  } catch {
    return null;
  }
  if (nonce.length !== NONCE_BYTES || nonce.subarray(0, COUNTED_FROM).some((byte) => byte !== 0)) return null;
  return Number(new DataView(nonce.buffer).getBigUint64(COUNTED_FROM));
}

export type PlacesTaken = Map<string, number>;

export function takePlace(taken: PlacesTaken, sealed: SealedEnvelope): boolean {
  const place = placeOf(sealed);
  if (place === null) return true;
  if (place !== (taken.get(sealed.epk) ?? 0)) return false;
  taken.set(sealed.epk, place + 1);
  return true;
}

const SENDERS_KEPT = 4;

export function answerOpener(recipientPriv: Uint8Array): (sealed: SealedEnvelope) => string {
  const recipientPub = x25519.getPublicKey(recipientPriv);
  const keys = new Map<string, Uint8Array>();
  const keyFor = (epk: string) => {
    const kept = keys.get(epk);
    if (kept) return kept;
    const epkPub = fromB64(epk);
    const key = deriveKey(x25519.getSharedSecret(recipientPriv, epkPub), epkPub, recipientPub);
    if (keys.size >= SENDERS_KEPT) keys.delete(keys.keys().next().value!);
    keys.set(epk, key);
    return key;
  };
  return (sealed) => decoder.decode(xchacha20poly1305(keyFor(sealed.epk), fromB64(sealed.nonce)).decrypt(fromB64(sealed.ct)));
}

export function isSealedEnvelope(value: unknown): value is SealedEnvelope {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return typeof v.epk === "string" && typeof v.nonce === "string" && typeof v.ct === "string";
}

type Bit = boolean | null;
export type Posture = { sip: Bit; secure_boot: Bit; lockdown: Bit; debugger_blocked: Bit };
export type TokenLogprob = { token: string; token_id?: number; logprob: number; top: Array<{ token: string; token_id?: number; logprob: number }> };

export function canonicalPosture(posture: Partial<Posture> | null | undefined): string {
  const bit = (value: unknown): Bit => (typeof value === "boolean" ? value : null);
  return JSON.stringify({
    sip: bit(posture?.sip),
    secure_boot: bit(posture?.secure_boot),
    lockdown: bit(posture?.lockdown),
    debugger_blocked: bit(posture?.debugger_blocked),
  });
}

export function challengeMessage(nonce: string, buildHash: string, posture: Partial<Posture>): Uint8Array {
  return encoder.encode(`neuronpool-host-challenge\n${nonce}\n${buildHash}\n${canonicalPosture(posture)}`);
}

export function buildAttestationMessage(nonce: string, buildHash: string): Uint8Array {
  return encoder.encode(`neuronpool-build-attestation\n${nonce}\n${buildHash}`);
}

export function hostKeyRotateMessage(hostId: string, signPub: string, sealPub: string): Uint8Array {
  return encoder.encode(`neuronpool-host-key-rotate\n${hostId}\n${signPub}\n${sealPub}`);
}

export function canonicalLogprobsJson(logprobs: TokenLogprob[] | null | undefined): string {
  const idOf = (row: { token_id?: number }) => (typeof row.token_id === "number" ? row.token_id : null);
  return JSON.stringify((Array.isArray(logprobs) ? logprobs : []).map((row) => [idOf(row), row.token, row.logprob, (row.top ?? []).map((one) => [idOf(one), one.token, one.logprob])]));
}

export function commitmentMessage(jobId: string, content: string, logprobs: TokenLogprob[] | null | undefined): Uint8Array {
  return concat(encoder.encode(jobId), sha256(encoder.encode(content)), sha256(encoder.encode(canonicalLogprobsJson(logprobs))));
}
