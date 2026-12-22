import { isSealedEnvelope, openFrom, openString, sealString, sealTo, type SealedEnvelope } from "@neuronpool/shared";
import { x25519 } from "@noble/curves/ed25519.js";
import { describe, expect, it } from "vitest";
import { createCoordinatorChannel, dropCoordinatorChannel, hasCoordinatorChannel, openWithCoordinatorChannel } from "./seal";

function b64(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function recipient() {
  const priv = x25519.utils.randomSecretKey();
  return { priv, pub: b64(x25519.getPublicKey(priv)) };
}

describe("seal.ts round-trip", () => {
  it("seals a request to a recipient pubkey and opens it with the private key", () => {
    const { priv, pub } = recipient();
    const plaintext = JSON.stringify({ messages: [{ role: "user", content: "secret prompt" }] });

    const sealed = sealTo(pub, new TextEncoder().encode(plaintext));
    expect(isSealedEnvelope(sealed)).toBe(true);
    expect(sealed.ct).not.toContain("secret prompt");
    expect(JSON.stringify(sealed)).not.toContain("secret prompt");

    expect(new TextDecoder().decode(openFrom(priv, sealed))).toBe(plaintext);
  });

  it("uses a fresh ephemeral key per seal (distinct epk + ciphertext)", () => {
    const { pub } = recipient();
    const a = sealString(pub, "same message");
    const b = sealString(pub, "same message");
    expect(a.epk).not.toBe(b.epk);
    expect(a.ct).not.toBe(b.ct);
  });

  it("round-trips a UTF-8 string via sealString/openString", () => {
    const { priv, pub } = recipient();
    const sealed = sealString(pub, "héllo 🌍 unïcode");
    expect(openString(priv, sealed)).toBe("héllo 🌍 unïcode");
  });
});

describe("seal.ts tamper detection", () => {
  it("throws when the ciphertext is tampered with", () => {
    const { priv, pub } = recipient();
    const sealed = sealString(pub, "authentic payload");
    const bytes = Uint8Array.from(atob(sealed.ct), (ch) => ch.charCodeAt(0));
    bytes[0] ^= 0xff;
    const tampered: SealedEnvelope = { ...sealed, ct: btoa(String.fromCharCode(...bytes)) };
    expect(() => openFrom(priv, tampered)).toThrow();
  });

  it("throws when the nonce is tampered with", () => {
    const { priv, pub } = recipient();
    const sealed = sealString(pub, "authentic payload");
    const bytes = Uint8Array.from(atob(sealed.nonce), (ch) => ch.charCodeAt(0));
    bytes[0] ^= 0xff;
    const tampered: SealedEnvelope = { ...sealed, nonce: btoa(String.fromCharCode(...bytes)) };
    expect(() => openFrom(priv, tampered)).toThrow();
  });

  it("fails to open with the wrong recipient key", () => {
    const { pub } = recipient();
    const wrong = recipient();
    const sealed = sealString(pub, "authentic payload");
    expect(() => openFrom(wrong.priv, sealed)).toThrow();
  });

  it("isSealedEnvelope rejects non-envelopes", () => {
    expect(isSealedEnvelope(null)).toBe(false);
    expect(isSealedEnvelope({ messages: [] })).toBe(false);
    expect(isSealedEnvelope({ epk: "a", nonce: "b" })).toBe(false);
    expect(isSealedEnvelope({ epk: "a", nonce: "b", ct: "c" })).toBe(true);
  });
});

describe("coordinator response channel", () => {
  it("opens a host-sealed reply with the per-job in-memory channel key", () => {
    const jobId = "job-channel-1";
    const epk = createCoordinatorChannel(jobId);
    expect(hasCoordinatorChannel(jobId)).toBe(true);

    const sealed = sealString(epk, "assistant reply token");
    expect(openWithCoordinatorChannel(jobId, sealed)).toBe("assistant reply token");

    dropCoordinatorChannel(jobId);
    expect(hasCoordinatorChannel(jobId)).toBe(false);
    expect(openWithCoordinatorChannel(jobId, sealed)).toBeNull();
  });

  it("returns null when the sealed reply is tampered with", () => {
    const jobId = "job-channel-2";
    const epk = createCoordinatorChannel(jobId);
    const sealed = sealString(epk, "reply");
    const bytes = Uint8Array.from(atob(sealed.ct), (ch) => ch.charCodeAt(0));
    bytes[0] ^= 0xff;
    const tampered: SealedEnvelope = { ...sealed, ct: btoa(String.fromCharCode(...bytes)) };
    expect(openWithCoordinatorChannel(jobId, tampered)).toBeNull();
    dropCoordinatorChannel(jobId);
  });
});
