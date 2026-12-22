import type { TrustLevel } from "@neuronpool/shared";
import { APPLE_ENTERPRISE_ATTESTATION_ROOT } from "./roots/apple";

export type AppleCert = {
  subject: string;
  issuer: string;
  spki: string;
  not_after?: number;
};

export type AppleAttestationBlob = {
  format: "neuronpool-apple-attest-v1";
  nonce: string;
  pubkey: string;
  device_id?: string;
  expires_at?: number;
  chain: AppleCert[];
};

export type AppleVerifyReason = "ok" | "bad_nonce" | "bad_root" | "expired" | "malformed";

export type AppleVerifyResult = {
  ok: boolean;
  tier: TrustLevel;
  reason: AppleVerifyReason;
};

function asCert(raw: unknown): AppleCert | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.subject !== "string" || typeof o.issuer !== "string" || typeof o.spki !== "string") return null;
  const cert: AppleCert = { subject: o.subject, issuer: o.issuer, spki: o.spki };
  if (typeof o.not_after === "number") cert.not_after = o.not_after;
  return cert;
}

export function parseAppleAttestation(input: unknown): AppleAttestationBlob | null {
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
  if (o.format !== "neuronpool-apple-attest-v1") return null;
  if (typeof o.nonce !== "string" || typeof o.pubkey !== "string") return null;
  if (!Array.isArray(o.chain) || o.chain.length === 0) return null;
  const chain: AppleCert[] = [];
  for (const c of o.chain) {
    const cert = asCert(c);
    if (!cert) return null;
    chain.push(cert);
  }
  const blob: AppleAttestationBlob = {
    format: "neuronpool-apple-attest-v1",
    nonce: o.nonce,
    pubkey: o.pubkey,
    chain,
  };
  if (typeof o.device_id === "string") blob.device_id = o.device_id;
  if (typeof o.expires_at === "number") blob.expires_at = o.expires_at;
  return blob;
}

function chainLinksOk(chain: AppleCert[]): boolean {
  for (let i = 0; i < chain.length - 1; i++) {
    if (chain[i]!.issuer !== chain[i + 1]!.subject) return false;
  }
  return true;
}

function rootMatches(chain: AppleCert[]): boolean {
  const root = chain[chain.length - 1];
  if (!root) return false;
  return (
    root.subject === APPLE_ENTERPRISE_ATTESTATION_ROOT.subject &&
    root.spki === APPLE_ENTERPRISE_ATTESTATION_ROOT.spki
  );
}

export function verifyAppleAttestation(
  input: unknown,
  expectedNonce: string,
  now = Date.now(),
): AppleVerifyResult {
  const blob = parseAppleAttestation(input);
  if (!blob) return { ok: false, tier: "software", reason: "malformed" };
  if (blob.nonce !== expectedNonce) return { ok: false, tier: "software", reason: "bad_nonce" };
  if (!chainLinksOk(blob.chain) || !rootMatches(blob.chain)) {
    return { ok: false, tier: "software", reason: "bad_root" };
  }
  if (blob.expires_at != null && blob.expires_at <= now) {
    return { ok: false, tier: "software", reason: "expired" };
  }
  return { ok: true, tier: "hardware", reason: "ok" };
}
