import { describe, expect, it } from "vitest";
import { openEdrConfig, sealEdrConfig } from "./crypto";
import type { EdrSecretConfig } from "./types";

function keyB64(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
}

const SECRET: EdrSecretConfig = {
  base_url: "https://api.crowdstrike.com",
  client_id: "cid-123",
  client_secret: "super-secret-value",
  extra: { cid: "member-cid" },
};

describe("edr config crypto", () => {
  it("round-trips a sealed config with the same key", async () => {
    const key = keyB64();
    const enc = await sealEdrConfig(SECRET, key);
    expect(typeof enc).toBe("string");
    expect(enc!).not.toContain("super-secret-value");
    expect(await openEdrConfig(enc!, key)).toEqual(SECRET);
  });

  it("returns null when sealing/opening without a key", async () => {
    expect(await sealEdrConfig(SECRET, undefined)).toBeNull();
    expect(await sealEdrConfig(SECRET, "")).toBeNull();
    const enc = await sealEdrConfig(SECRET, keyB64());
    expect(await openEdrConfig(enc!, undefined)).toBeNull();
  });

  it("returns null for a malformed key or a wrong key", async () => {
    const enc = await sealEdrConfig(SECRET, keyB64());
    expect(await sealEdrConfig(SECRET, "not-32-bytes")).toBeNull();
    expect(await openEdrConfig(enc!, keyB64())).toBeNull();
  });

  it("returns null for a tampered ciphertext", async () => {
    const key = keyB64();
    const enc = await sealEdrConfig(SECRET, key);
    const tampered = enc!.slice(0, -4) + (enc!.endsWith("A") ? "BBBB" : "AAAA");
    expect(await openEdrConfig(tampered, key)).toBeNull();
    expect(await openEdrConfig("short", key)).toBeNull();
  });
});
