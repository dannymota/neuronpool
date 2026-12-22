import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { verifyAppleAttestation } from "./apple";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const load = (name: string) => JSON.parse(readFileSync(path.join(dir, name), "utf8")) as unknown;

const NONCE = "challenge-hw-1";

describe("verifyAppleAttestation", () => {
  it("recommends hardware for a valid fixture chain + nonce", () => {
    expect(verifyAppleAttestation(load("apple-valid.json"), NONCE)).toEqual({
      ok: true,
      tier: "hardware",
      reason: "ok",
    });
  });

  it("stays software on a bad nonce", () => {
    expect(verifyAppleAttestation(load("apple-bad-nonce.json"), NONCE)).toEqual({
      ok: false,
      tier: "software",
      reason: "bad_nonce",
    });
  });

  it("stays software on an unknown root", () => {
    expect(verifyAppleAttestation(load("apple-bad-root.json"), NONCE)).toEqual({
      ok: false,
      tier: "software",
      reason: "bad_root",
    });
  });

  it("stays software when the blob is expired", () => {
    const expired = { ...(load("apple-valid.json") as Record<string, unknown>), expires_at: 1 };
    expect(verifyAppleAttestation(expired, NONCE, 1_000)).toEqual({
      ok: false,
      tier: "software",
      reason: "expired",
    });
  });
});
