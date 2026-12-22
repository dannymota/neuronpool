import { randomToken, sha256Hex } from "../crypto";

export const DEVICE_CODE_EXPIRES_SEC = 900;
export const DEVICE_CODE_INTERVAL_SEC = 5;
export const USER_CODE_LENGTH = 8;
export const USER_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

const AMBIGUOUS = /[01IOL]/i;

export function normalizeUserCode(raw: string): string {
  return raw.slice(0, 200).normalize("NFKC").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export function formatUserCode(code: string): string {
  const n = normalizeUserCode(code);
  if (n.length === USER_CODE_LENGTH) return `${n.slice(0, 4)}-${n.slice(4)}`;
  return n;
}

export function generateUserCode(bytes: Uint8Array = crypto.getRandomValues(new Uint8Array(USER_CODE_LENGTH))): string {
  let out = "";
  for (let i = 0; i < USER_CODE_LENGTH; i++) {
    out += USER_CODE_ALPHABET[(bytes[i] ?? 0) % USER_CODE_ALPHABET.length];
  }
  return out;
}

export function userCodeHasAmbiguousGlyphs(code: string): boolean {
  return AMBIGUOUS.test(normalizeUserCode(code));
}

export function generateDeviceCode(): string {
  return randomToken("");
}

export function hashDeviceCode(deviceCode: string): Promise<string> {
  return sha256Hex(deviceCode);
}
