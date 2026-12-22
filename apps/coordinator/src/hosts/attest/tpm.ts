import { sha256 } from "@noble/hashes/sha2.js";
import type { TrustLevel } from "@neuronpool/shared";
import { isTpmVendor, PCR7_SECURE_BOOT_ON, TPM_VENDOR_ROOTS } from "./roots/tpm";

export type TpmQuoteBlob = {
  ek_cert: string;
  ak_pub: string;
  quote: string;
  pcrs: Record<string, string>;
  sig: string;
  nonce?: string;
};

export type TpmVerifyReason =
  | "ok"
  | "secure_boot_off"
  | "unknown_root"
  | "bad_signature"
  | "bad_nonce"
  | "malformed";

export type TpmVerifyResult = {
  ok: boolean;
  tier: TrustLevel;
  reason: TpmVerifyReason;
  vendor?: string;
};

const EK_PREFIX = "np-fixture-ek:";

export function parseTpmQuoteBlob(input: unknown): TpmQuoteBlob | null {
  let raw: unknown = input;
  if (typeof input === "string") {
    try {
      raw = JSON.parse(input);
    } catch {
      return null;
    }
  }
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.ek_cert !== "string" || typeof o.ak_pub !== "string") return null;
  if (typeof o.quote !== "string" || typeof o.sig !== "string") return null;
  if (!o.pcrs || typeof o.pcrs !== "object" || Array.isArray(o.pcrs)) return null;
  const pcrs: Record<string, string> = {};
  for (const [k, v] of Object.entries(o.pcrs as Record<string, unknown>)) {
    if (typeof v === "string" && v.trim()) pcrs[k] = v.trim().replace(/^0x/i, "").toLowerCase();
  }
  if (!Object.keys(pcrs).length) return null;
  const blob: TpmQuoteBlob = {
    ek_cert: o.ek_cert,
    ak_pub: o.ak_pub,
    quote: o.quote,
    pcrs,
    sig: o.sig,
  };
  if (typeof o.nonce === "string") blob.nonce = o.nonce;
  return blob;
}

export function parseEkVendor(ekCert: string): string | null {
  if (!ekCert.startsWith(EK_PREFIX)) return null;
  const rest = ekCert.slice(EK_PREFIX.length);
  const vendor = rest.split(":")[0] ?? "";
  return vendor || null;
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function fixtureTpmSig(vendor: string, nonce: string, quote: string): string {
  const msg = new TextEncoder().encode(`neuronpool-tpm-quote-v1\n${vendor}\n${nonce}\n${quote}`);
  return toHex(sha256(msg));
}

function pcr7On(pcrs: Record<string, string>): boolean {
  const pcr7 = (pcrs["7"] ?? "").toLowerCase();
  return pcr7 === PCR7_SECURE_BOOT_ON;
}

export function verifyTpmQuote(input: unknown, expectedNonce: string): TpmVerifyResult {
  const blob = parseTpmQuoteBlob(input);
  if (!blob) return { ok: false, tier: "software", reason: "malformed" };
  if (blob.nonce != null && blob.nonce !== expectedNonce) {
    return { ok: false, tier: "software", reason: "bad_nonce" };
  }
  const vendor = parseEkVendor(blob.ek_cert);
  if (!vendor || !isTpmVendor(vendor) || !TPM_VENDOR_ROOTS[vendor]) {
    return { ok: false, tier: "software", reason: "unknown_root" };
  }
  const expected = fixtureTpmSig(vendor, expectedNonce, blob.quote);
  if (blob.sig.toLowerCase() !== expected) {
    return { ok: false, tier: "software", reason: "bad_signature" };
  }
  if (!pcr7On(blob.pcrs)) {
    return { ok: false, tier: "software", reason: "secure_boot_off" };
  }
  return { ok: true, tier: "hardware", reason: "ok", vendor };
}
