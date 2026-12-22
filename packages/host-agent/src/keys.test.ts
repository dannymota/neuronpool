import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { keysDir, loadKeys, loadOrCreateKeys, generateHostKeys, persistKeys, sign, verify } from "./keys";
import type { Keystore } from "./keystore";

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "np-keys-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe("loadOrCreateKeys", () => {
  it("generates an Ed25519 signing keypair and an X25519 sealing keypair", () => {
    const keys = loadOrCreateKeys(dir);
    expect(Buffer.from(keys.signPub, "base64").length).toBe(32);
    expect(Buffer.from(keys.sealPub, "base64").length).toBe(32);
    expect(keys.signPriv).toBeInstanceOf(Uint8Array);
    expect(keys.signPriv.length).toBe(32);
    expect(keys.sealPriv).toBeInstanceOf(Uint8Array);
    expect(keys.sealPriv.length).toBe(32);
    expect(keys.signPub).not.toBe(keys.sealPub);
  });

  it("persists keys so a second call reloads the same identity", () => {
    const created = loadOrCreateKeys(dir);
    const reloaded = loadOrCreateKeys(dir);
    expect(reloaded.signPub).toBe(created.signPub);
    expect(reloaded.sealPub).toBe(created.sealPub);
    expect(Buffer.from(reloaded.signPriv).toString("base64")).toBe(
      Buffer.from(created.signPriv).toString("base64"),
    );
    expect(Buffer.from(reloaded.sealPriv).toString("base64")).toBe(
      Buffer.from(created.sealPriv).toString("base64"),
    );
  });

  it("writes every key file with 0600 permissions", () => {
    loadOrCreateKeys(dir);
    const files = fs.readdirSync(dir);
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const mode = fs.statSync(path.join(dir, file)).mode & 0o777;
      expect(mode).toBe(0o600);
    }
  });
});

describe("loadKeys", () => {
  it("returns null when no identity has been created yet", () => {
    expect(loadKeys(dir)).toBeNull();
  });

  it("loads a previously created identity", () => {
    const created = loadOrCreateKeys(dir);
    const loaded = loadKeys(dir);
    expect(loaded?.signPub).toBe(created.signPub);
    expect(loaded?.sealPub).toBe(created.sealPub);
  });
});

describe("generateHostKeys / persistKeys", () => {
  it("generates a fresh identity without writing until persistKeys", () => {
    const keys = generateHostKeys();
    expect(loadKeys(dir)).toBeNull();
    expect(Buffer.from(keys.signPub, "base64").length).toBe(32);
    persistKeys(keys, dir);
    const loaded = loadKeys(dir);
    expect(loaded?.signPub).toBe(keys.signPub);
    expect(loaded?.sealPub).toBe(keys.sealPub);
  });

  it("overwrites a previous identity on persist", () => {
    const first = loadOrCreateKeys(dir);
    const next = generateHostKeys();
    persistKeys(next, dir);
    const loaded = loadKeys(dir);
    expect(loaded?.signPub).toBe(next.signPub);
    expect(loaded?.signPub).not.toBe(first.signPub);
  });
});

describe("sign / verify", () => {
  it("round-trips a signature with the generated Ed25519 key", () => {
    const keys = loadOrCreateKeys(dir);
    const message = new TextEncoder().encode("neuronpool-challenge");
    const signature = sign(keys.signPriv, message);
    expect(signature.length).toBe(64);
    expect(verify(keys.signPub, message, signature)).toBe(true);
  });

  it("rejects a tampered message", () => {
    const keys = loadOrCreateKeys(dir);
    const signature = sign(keys.signPriv, new TextEncoder().encode("original"));
    expect(verify(keys.signPub, new TextEncoder().encode("tampered"), signature)).toBe(false);
  });

  it("rejects a signature from a different key", () => {
    const a = loadOrCreateKeys(dir);
    const other = fs.mkdtempSync(path.join(os.tmpdir(), "np-keys-other-"));
    try {
      const b = loadOrCreateKeys(other);
      const message = new TextEncoder().encode("hello");
      const signature = sign(b.signPriv, message);
      expect(verify(a.signPub, message, signature)).toBe(false);
    } finally {
      fs.rmSync(other, { recursive: true, force: true });
    }
  });
});

describe("keysDir", () => {
  const KEY = "NEURONPOOL_KEYS_DIR";

  it("honours the NEURONPOOL_KEYS_DIR override", () => {
    const prev = process.env[KEY];
    process.env[KEY] = "/tmp/custom-neuronpool-keys";
    try {
      expect(keysDir()).toBe("/tmp/custom-neuronpool-keys");
    } finally {
      if (prev === undefined) delete process.env[KEY];
      else process.env[KEY] = prev;
    }
  });

  it("defaults to a keys directory under the config dir", () => {
    const prev = process.env[KEY];
    delete process.env[KEY];
    try {
      expect(keysDir("linux").endsWith(path.join(".neuronpool", "keys"))).toBe(true);
    } finally {
      if (prev !== undefined) process.env[KEY] = prev;
    }
  });
});

describe("keystore integration", () => {
  it("stores private keys in an injected OS keystore and public keys on disk", () => {
    const data = new Map<string, string>();
    const store: Keystore = {
      kind: "macos",
      get: (name) => data.get(name) ?? null,
      set: (name, value) => {
        data.set(name, value);
      },
    };
    const created = loadOrCreateKeys(dir, store);
    expect(data.has("sign.ed25519.key")).toBe(true);
    expect(data.has("seal.x25519.key")).toBe(true);
    expect(fs.existsSync(path.join(dir, "sign.ed25519.key"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "seal.x25519.key"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "sign.ed25519.pub"))).toBe(true);
    expect(fs.existsSync(path.join(dir, "seal.x25519.pub"))).toBe(true);
    const reloaded = loadKeys(dir, store);
    expect(reloaded?.signPub).toBe(created.signPub);
    expect(reloaded?.sealPub).toBe(created.sealPub);
    expect(Buffer.from(reloaded!.signPriv).toString("base64")).toBe(Buffer.from(created.signPriv).toString("base64"));
  });

  it("still persists private keys as 0600 files when no OS keystore is injected", () => {
    const created = loadOrCreateKeys(dir);
    expect(fs.statSync(path.join(dir, "sign.ed25519.key")).mode & 0o777).toBe(0o600);
    expect(fs.statSync(path.join(dir, "seal.x25519.key")).mode & 0o777).toBe(0o600);
    const reloaded = loadKeys(dir);
    expect(reloaded?.signPub).toBe(created.signPub);
  });
});
