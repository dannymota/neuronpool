import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { recommendHardwareTrust } from "./trust";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "attest", "fixtures");
const load = (name: string) => JSON.parse(readFileSync(path.join(dir, name), "utf8")) as unknown;

describe("recommendHardwareTrust (scaffold)", () => {
  it("recommends hardware from a valid Apple fixture without granting it", () => {
    const rec = recommendHardwareTrust({
      baseTier: "software",
      nonce: "challenge-hw-1",
      apple: load("apple-valid.json"),
    });
    expect(rec).toEqual({ recommended: "hardware", granted: false, reason: "ok", source: "apple" });
  });

  it("stays software on a bad Apple nonce", () => {
    const rec = recommendHardwareTrust({
      baseTier: "software",
      nonce: "challenge-hw-1",
      apple: load("apple-bad-nonce.json"),
    });
    expect(rec.recommended).toBe("software");
    expect(rec.granted).toBe(false);
    expect(rec.reason).toBe("bad_nonce");
  });

  it("recommends hardware from a good TPM quote", () => {
    const rec = recommendHardwareTrust({
      baseTier: "software",
      nonce: "challenge-hw-1",
      tpm: load("tpm-good.json"),
    });
    expect(rec).toEqual({ recommended: "hardware", granted: false, reason: "ok", source: "tpm" });
  });

  it("does not promote a host below software", () => {
    const rec = recommendHardwareTrust({
      baseTier: "none",
      nonce: "challenge-hw-1",
      apple: load("apple-valid.json"),
    });
    expect(rec).toEqual({ recommended: "none", granted: false, reason: "base_too_low", source: null });
  });
});
