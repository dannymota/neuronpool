import { fromB64 } from "@neuronpool/shared";
import type { EdrSecretConfig } from "./types";

const enc = new TextEncoder();
const dec = new TextDecoder();
const IV_BYTES = 12;

function toB64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

async function importKey(keyB64: string): Promise<CryptoKey | null> {
  try {
    const raw = fromB64(keyB64);
    if (raw.length !== 32) return null;
    return await crypto.subtle.importKey("raw", raw as BufferSource, "AES-GCM", false, ["encrypt", "decrypt"]);
  } catch {
    return null;
  }
}

export async function sealEdrConfig(
  plaintext: EdrSecretConfig,
  keyB64: string | undefined | null,
): Promise<string | null> {
  if (!keyB64) return null;
  const key = await importKey(keyB64);
  if (!key) return null;
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const data = enc.encode(JSON.stringify(plaintext));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, data));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv, 0);
  out.set(ct, iv.length);
  return toB64(out);
}

export async function openEdrConfig(
  configEnc: string,
  keyB64: string | undefined | null,
): Promise<EdrSecretConfig | null> {
  if (!keyB64) return null;
  const key = await importKey(keyB64);
  if (!key) return null;
  try {
    const buf = fromB64(configEnc);
    if (buf.length <= IV_BYTES) return null;
    const iv = buf.slice(0, IV_BYTES);
    const ct = buf.slice(IV_BYTES);
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, ct as BufferSource);
    return JSON.parse(dec.decode(new Uint8Array(pt))) as EdrSecretConfig;
  } catch {
    return null;
  }
}
