import { hmac } from "@noble/hashes/hmac.js";
import { sha256 } from "@noble/hashes/sha2.js";
import type { TrustLevel } from "@neuronpool/shared";
import { NRAS_FIXTURE_HMAC_KEY, NRAS_FIXTURE_ISS } from "./roots/nvidia";

export type NvidiaVerifyReason = "ok" | "expired" | "invalid" | "not_cc";

export type NvidiaVerifyResult = {
  ok: boolean;
  tier: TrustLevel;
  reason: NvidiaVerifyReason;
  gpu_type?: string;
};

export type NrasPayload = {
  iss?: string;
  sub?: string;
  exp?: number;
  iat?: number;
  nbf?: number;
  "x-nvidia-gpu-attestation"?: {
    measres?: string;
    "x-nvidia-gpu-cc-mode"?: boolean;
    "x-nvidia-gpu-type"?: string;
  };
};

function utf8(s: string): Uint8Array {
  return new TextEncoder().encode(s);
}

function b64url(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromB64url(value: string): Uint8Array {
  const pad = value.replace(/-/g, "+").replace(/_/g, "/");
  const padded = pad + "=".repeat((4 - (pad.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

export function encodeNrasJwt(payload: NrasPayload, key = NRAS_FIXTURE_HMAC_KEY): string {
  const header = b64url(utf8(JSON.stringify({ alg: "HS256", typ: "JWT", kid: "nras-fixture" })));
  const body = b64url(utf8(JSON.stringify(payload)));
  const sig = b64url(hmac(sha256, utf8(key), utf8(`${header}.${body}`)));
  return `${header}.${body}.${sig}`;
}

export function parseNrasJwt(token: string): { header: Record<string, unknown>; payload: NrasPayload } | null {
  const parts = token.trim().split(".");
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(new TextDecoder().decode(fromB64url(parts[0]!))) as Record<string, unknown>;
    const payload = JSON.parse(new TextDecoder().decode(fromB64url(parts[1]!))) as NrasPayload;
    return { header, payload };
  } catch {
    return null;
  }
}

function verifyHs256(token: string, key: string): boolean {
  const parts = token.trim().split(".");
  if (parts.length !== 3) return false;
  const expected = hmac(sha256, utf8(key), utf8(`${parts[0]}.${parts[1]}`));
  let sig: Uint8Array;
  try {
    sig = fromB64url(parts[2]!);
  } catch {
    return false;
  }
  return timingSafeEqual(expected, sig);
}

function ccMode(payload: NrasPayload): { on: boolean; gpu?: string } {
  const att = payload["x-nvidia-gpu-attestation"];
  const on = att?.["x-nvidia-gpu-cc-mode"] === true && att.measres === "success";
  const gpu = typeof att?.["x-nvidia-gpu-type"] === "string" ? att["x-nvidia-gpu-type"] : undefined;
  return { on, gpu };
}

export function verifyNvidiaToken(
  token: string,
  opts: { nowSec?: number; key?: string } = {},
): NvidiaVerifyResult {
  if (!token || !token.trim()) return { ok: false, tier: "software", reason: "invalid" };
  const parsed = parseNrasJwt(token);
  if (!parsed) return { ok: false, tier: "software", reason: "invalid" };
  if (parsed.payload.iss !== NRAS_FIXTURE_ISS) return { ok: false, tier: "software", reason: "invalid" };
  if (!verifyHs256(token, opts.key ?? NRAS_FIXTURE_HMAC_KEY)) {
    return { ok: false, tier: "software", reason: "invalid" };
  }
  const now = opts.nowSec ?? Math.floor(Date.now() / 1000);
  if (typeof parsed.payload.exp === "number" && parsed.payload.exp <= now) {
    return { ok: false, tier: "software", reason: "expired" };
  }
  if (typeof parsed.payload.nbf === "number" && parsed.payload.nbf > now) {
    return { ok: false, tier: "software", reason: "invalid" };
  }
  const cc = ccMode(parsed.payload);
  if (!cc.on) return { ok: false, tier: "software", reason: "not_cc" };
  return { ok: true, tier: "hardware", reason: "ok", gpu_type: cc.gpu };
}
