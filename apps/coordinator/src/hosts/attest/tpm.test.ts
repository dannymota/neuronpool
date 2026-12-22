import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { verifyTpmQuote } from "./tpm";

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures");
const load = (name: string) => JSON.parse(readFileSync(path.join(dir, name), "utf8")) as unknown;

const NONCE = "challenge-hw-1";

describe("verifyTpmQuote", () => {
  it("recommends hardware for a good Infineon fixture", () => {
    expect(verifyTpmQuote(load("tpm-good.json"), NONCE)).toEqual({
      ok: true,
      tier: "hardware",
      reason: "ok",
      vendor: "infineon",
    });
  });

  it("stays software when PCR7 means Secure Boot off", () => {
    expect(verifyTpmQuote(load("tpm-pcr7-off.json"), NONCE)).toEqual({
      ok: false,
      tier: "software",
      reason: "secure_boot_off",
    });
  });

  it("rejects an unknown EK root", () => {
    expect(verifyTpmQuote(load("tpm-unknown-root.json"), NONCE)).toEqual({
      ok: false,
      tier: "software",
      reason: "unknown_root",
    });
  });
});
