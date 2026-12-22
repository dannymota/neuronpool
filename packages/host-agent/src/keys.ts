import fs from "node:fs";
import path from "node:path";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { configDir } from "./config";
import { createKeystore, KeystoreUnreadable, type Keystore, type KeystoreKind } from "./keystore";

export type HostKeys = {
  signPub: string;
  signPriv: Uint8Array;
  sealPub: string;
  sealPriv: Uint8Array;
};

const SIGN_SECRET_FILE = "sign.ed25519.key";
const SIGN_PUBLIC_FILE = "sign.ed25519.pub";
const SEAL_SECRET_FILE = "seal.x25519.key";
const SEAL_PUBLIC_FILE = "seal.x25519.pub";

export function keysDir(platform: string = process.platform): string {
  return process.env.NEURONPOOL_KEYS_DIR ?? path.join(configDir(platform), "keys");
}

function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function fromB64(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text.trim(), "base64"));
}

const UNREADABLE: Record<KeystoreKind, string> = {
  macos: "NeuronPool can't read this computer's keys from the Keychain. Unlock the Keychain and try again. To replace the keys, run neuronpool keys new --force.",
  windows: "NeuronPool can't read this computer's keys from Windows. Try again in a moment. To replace the keys, run neuronpool keys new --force.",
  linux: "NeuronPool can't read this computer's keys from the keyring. Unlock the keyring and try again. To replace the keys, run neuronpool keys new --force.",
  file: "NeuronPool can't read this computer's key files. Check that you own them, then try again. To replace the keys, run neuronpool keys new --force.",
};

const DAMAGED = "This computer's keys are damaged. To replace them, run neuronpool keys new --force, then start NeuronPool again.";
const KEY_BYTES = 32;

export class KeysProblem extends Error {
  constructor(
    readonly problem: "unreadable" | "missing" | "damaged",
    message: string,
  ) {
    super(message);
  }
}

const missingKeys = () => new KeysProblem("missing", "This computer's keys are gone. Run neuronpool keys new to make new ones, then start NeuronPool again.");

let held: { dir: string; stamp: string; keys: HostKeys } | null = null;

function stampOf(dir: string): string {
  return [SIGN_PUBLIC_FILE, SEAL_PUBLIC_FILE]
    .map((name) => {
      try {
        return String(fs.statSync(path.join(dir, name)).mtimeMs);
      } catch {
        return "none";
      }
    })
    .join(":");
}

export function hadKeys(dir: string = keysDir()): boolean {
  return fs.existsSync(path.join(dir, SIGN_PUBLIC_FILE)) || fs.existsSync(path.join(dir, SEAL_PUBLIC_FILE));
}

function publicKeyIn(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch {
    return null;
  }
}

function readKeys(dir: string, store: Keystore, prefix = "", publicFile = SIGN_PUBLIC_FILE): HostKeys | null {
  const own = keysFrom((name) => store.get(name), prefix);
  if (own || !store.shared) return own;
  const mine = publicKeyIn(path.join(dir, publicFile));
  if (!mine) return null;
  const older = keysFrom((name) => store.shared!(name), prefix);
  if (older?.signPub !== mine) return null;
  store.set(`${prefix}${SIGN_SECRET_FILE}`, b64(older.signPriv));
  store.set(`${prefix}${SEAL_SECRET_FILE}`, b64(older.sealPriv));
  return older;
}

function keysFrom(get: (name: string) => string | null, prefix: string): HostKeys | null {
  let signPrivB64: string | null;
  let sealPrivB64: string | null;
  try {
    signPrivB64 = get(`${prefix}${SIGN_SECRET_FILE}`);
    sealPrivB64 = get(`${prefix}${SEAL_SECRET_FILE}`);
  } catch (error) {
    throw new KeysProblem("unreadable", UNREADABLE[error instanceof KeystoreUnreadable ? error.kind : "file"]);
  }
  if (!signPrivB64 || !sealPrivB64) return null;
  const signPriv = fromB64(signPrivB64);
  const sealPriv = fromB64(sealPrivB64);
  if (signPriv.length !== KEY_BYTES || sealPriv.length !== KEY_BYTES) throw new KeysProblem("damaged", DAMAGED);
  return { signPriv, signPub: b64(ed25519.getPublicKey(signPriv)), sealPriv, sealPub: b64(x25519.getPublicKey(sealPriv)) };
}

export function loadKeys(dir: string = keysDir(), keystore?: Keystore): HostKeys | null {
  if (keystore) return readKeys(dir, keystore);
  const stamp = stampOf(dir);
  if (held && held.dir === dir && held.stamp === stamp) return held.keys;
  const keys = readKeys(dir, createKeystore({ dir }));
  held = keys ? { dir, stamp, keys } : null;
  return keys;
}

export function forgetHeldKeys(): void {
  held = null;
}

export function loadOrCreateKeys(dir: string = keysDir(), keystore?: Keystore): HostKeys {
  const existing = loadKeys(dir, keystore);
  if (existing) return existing;
  if (hadKeys(dir)) throw missingKeys();
  const keys = generateHostKeys();
  persistKeys(keys, dir, keystore);
  return keys;
}

export function generateHostKeys(): HostKeys {
  const signPriv = ed25519.utils.randomSecretKey();
  const signPub = ed25519.getPublicKey(signPriv);
  const sealPriv = x25519.utils.randomSecretKey();
  const sealPub = x25519.getPublicKey(sealPriv);
  return { signPub: b64(signPub), signPriv, sealPub: b64(sealPub), sealPriv };
}

export function persistKeys(keys: HostKeys, dir: string = keysDir(), keystore?: Keystore): void {
  const store = keystore ?? createKeystore({ dir });
  held = null;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  store.set(SIGN_SECRET_FILE, b64(keys.signPriv));
  store.set(SEAL_SECRET_FILE, b64(keys.sealPriv));
  writeSecret(path.join(dir, SIGN_PUBLIC_FILE), keys.signPub);
  writeSecret(path.join(dir, SEAL_PUBLIC_FILE), keys.sealPub);
}

const NEXT_FILE = "next.pub";

export function saveNextKeys(keys: HostKeys, dir: string = keysDir(), keystore?: Keystore): void {
  const store = keystore ?? createKeystore({ dir });
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  store.set(`next.${SIGN_SECRET_FILE}`, b64(keys.signPriv));
  store.set(`next.${SEAL_SECRET_FILE}`, b64(keys.sealPriv));
  writeSecret(path.join(dir, NEXT_FILE), keys.signPub);
}

export function loadNextKeys(dir: string = keysDir(), keystore?: Keystore): HostKeys | null {
  const file = path.join(dir, NEXT_FILE);
  if (!fs.existsSync(file)) return null;
  const keys = readKeys(dir, keystore ?? createKeystore({ dir }), "next.", NEXT_FILE);
  return keys && keys.signPub === fs.readFileSync(file, "utf8").trim() ? keys : null;
}

export function forgetNextKeys(dir: string = keysDir()): void {
  fs.rmSync(path.join(dir, NEXT_FILE), { force: true });
}

function writeSecret(file: string, contents: string): void {
  const fresh = `${file}.${process.pid}.new`;
  fs.writeFileSync(fresh, contents, { mode: 0o600 });
  fs.chmodSync(fresh, 0o600);
  fs.renameSync(fresh, file);
}

export function sign(signPriv: Uint8Array, message: Uint8Array): Uint8Array {
  return ed25519.sign(message, signPriv);
}

export function verify(signPub: string, message: Uint8Array, signature: Uint8Array): boolean {
  try {
    return ed25519.verify(signature, message, fromB64(signPub));
  } catch {
    return false;
  }
}
