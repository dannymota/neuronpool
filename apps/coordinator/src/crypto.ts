import { b64, fromB64 } from "@neuronpool/shared";
import { pbkdf2Async } from "@noble/hashes/pbkdf2.js";
import { sha256 } from "@noble/hashes/sha2.js";

const encoder = new TextEncoder();

export function randomId(): string {
  return crypto.randomUUID();
}

export function randomToken(prefix: string, bytes = 24): string {
  const raw = crypto.getRandomValues(new Uint8Array(bytes));
  return prefix + toHex(raw);
}

export function toHex(bytes: Uint8Array): string {
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function fromHex(hex: string): Uint8Array {
  const clean = hex.trim().toLowerCase();
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

const HEX_RE = /^(?:[0-9a-fA-F]{2})*$/;

export function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length || !HEX_RE.test(a) || !HEX_RE.test(b)) return false;
  return timingSafeEqual(fromHex(a), fromHex(b));
}

export const WEBCYPTO_PBKDF2_MAX_ITERATIONS = 100_000;

async function pbkdf2WebCrypto(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: salt.buffer as ArrayBuffer, iterations },
    key,
    256,
  );
  return new Uint8Array(bits);
}

function pbkdf2Noble(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  return pbkdf2Async(sha256, password, salt, { c: iterations, dkLen: 32 });
}

async function pbkdf2(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  if (iterations <= WEBCYPTO_PBKDF2_MAX_ITERATIONS) {
    return pbkdf2WebCrypto(password, salt, iterations);
  }
  try {
    return await pbkdf2WebCrypto(password, salt, iterations);
  } catch {
    return pbkdf2Noble(password, salt, iterations);
  }
}

export const PBKDF2_ITERATIONS = 600_000;

export const PASSWORD_MIN_LENGTH = 12;

export async function hashPassword(password: string, iterations = PBKDF2_ITERATIONS): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await pbkdf2(password, salt, iterations);
  return `pbkdf2$${iterations}$${b64(salt)}$${b64(hash)}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [algo, iterS, saltB64, hashB64] = stored.split("$");
  if (algo !== "pbkdf2" || !iterS || !saltB64 || !hashB64) return false;
  const iterations = Number(iterS);
  const actual = await pbkdf2(password, fromB64(saltB64), iterations);
  return timingSafeEqual(actual, fromB64(hashB64));
}

export function needsRehash(stored: string): boolean {
  const [algo, iterS] = stored.split("$");
  if (algo !== "pbkdf2" || !iterS) return false;
  const iterations = Number(iterS);
  return Number.isFinite(iterations) && iterations < PBKDF2_ITERATIONS;
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(input));
  return toHex(new Uint8Array(digest));
}

export async function hmacSha256Hex(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(payload));
  return toHex(new Uint8Array(sig));
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const EMAIL_LONGEST = 254;
const UNSEEN = /[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Zl}\p{Zp}]/u;

export function normalizeEmail(raw: string): { ok: true; email: string } | { ok: false; error: string } {
  const email = raw.trim().normalize("NFC").toLowerCase();
  if (!email) return { ok: false, error: "email_required" };
  if (email.length > EMAIL_LONGEST || UNSEEN.test(email) || !EMAIL_RE.test(email)) return { ok: false, error: "email_invalid" };
  return { ok: true, email };
}

export function parseCookie(header: string | null, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k === name) return rest.join("=");
  }
  return null;
}

export function sessionCookieHeader(name: string, value: string, maxAgeSec: number, secure: boolean): string {
  const bits = [
    `${name}=${value}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAgeSec}`,
  ];
  if (secure) bits.push("Secure");
  return bits.join("; ");
}

export function clearCookieHeader(name: string, secure: boolean): string {
  const bits = [`${name}=`, "Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=0"];
  if (secure) bits.push("Secure");
  return bits.join("; ");
}

export async function verifyStripeSignature(
  payload: string,
  header: string,
  secret: string,
  nowMs = Date.now(),
): Promise<boolean> {
  const fields: Record<string, string[]> = {};
  for (const part of header.split(",")) {
    const [k, ...rest] = part.trim().split("=");
    if (!k) continue;
    (fields[k] ??= []).push(rest.join("="));
  }
  const t = Number(fields.t?.[0]);
  const v1 = fields.v1 ?? [];
  if (!t || v1.length === 0) return false;
  if (Math.abs(nowMs / 1000 - t) > 300) return false;
  const expected = await hmacSha256Hex(secret, `${t}.${payload}`);
  return v1.some((sig) => timingSafeEqualHex(sig, expected));
}
