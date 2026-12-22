import { describe, expect, it } from "vitest";
import { collectTpmQuote, parseTpmQuote, probeTpm } from "./tpm";
import type { ExecFn } from "../hardware";

const GOOD = {
  ek_cert: "np-fixture-ek:infineon:MIIB",
  ak_pub: "np-fixture-ak-pub",
  quote: "np-fixture-quote",
  pcrs: {
    "0": "aa".repeat(32),
    "2": "bb".repeat(32),
    "4": "cc".repeat(32),
    "7": "a1b2c3d4e5f60718293a4b5c6d7e8f90112233445566778899aabbccddeeff00",
  },
  sig: "np-fixture-sig",
};

function fakeExec(table: Record<string, { status?: number | null; stdout?: string; error?: unknown }>): ExecFn {
  return (cmd, args) => {
    const key = [cmd, ...args].join(" ");
    const hit = table[key] ?? table[cmd];
    if (!hit) return { status: null, stdout: "", stderr: "not found", error: new Error("ENOENT") };
    return { status: hit.status ?? 0, stdout: hit.stdout ?? "", error: hit.error };
  };
}

describe("parseTpmQuote", () => {
  it("parses stubbed JSON to {ek_cert, ak_pub, quote, pcrs, sig}", () => {
    expect(parseTpmQuote(JSON.stringify(GOOD))).toEqual(GOOD);
  });

  it("parses a text dump", () => {
    const text = [
      "ek_cert: CERT",
      "ak_pub: AK",
      "quote: QUOTE",
      "sig: SIG",
      "pcr: 0=aaaa",
      "pcr: 7=bbbb",
    ].join("\n");
    expect(parseTpmQuote(text)).toEqual({
      ek_cert: "CERT",
      ak_pub: "AK",
      quote: "QUOTE",
      pcrs: { "0": "aaaa", "7": "bbbb" },
      sig: "SIG",
    });
  });

  it("returns null for missing or empty output", () => {
    expect(parseTpmQuote(null)).toBeNull();
    expect(parseTpmQuote("")).toBeNull();
    expect(parseTpmQuote("{")).toBeNull();
    expect(parseTpmQuote(JSON.stringify({ ek_cert: "x" }))).toBeNull();
  });
});

describe("collectTpmQuote", () => {
  it("reads a stubbed tpm2_quote on Linux", () => {
    const exec = fakeExec({
      "tpm2_quote --pcr-list sha256:0,2,4,7 --qualification n1": { stdout: JSON.stringify(GOOD) },
    });
    expect(collectTpmQuote({ platform: "linux", nonce: "n1", exec })).toEqual(GOOD);
  });

  it("returns null when TPM tools are missing (no throw)", () => {
    expect(collectTpmQuote({ platform: "linux", nonce: "n", exec: fakeExec({}) })).toBeNull();
    expect(collectTpmQuote({ platform: "darwin", nonce: "n", exec: fakeExec({}) })).toBeNull();
  });
});

describe("probeTpm", () => {
  it("reports present/enabled from stubbed tpm2_getcap", () => {
    const exec = fakeExec({ "tpm2_getcap properties-fixed": { stdout: "TPM2_PT_MANUFACTURER: IFX\n" } });
    expect(probeTpm({ platform: "linux", exec })).toEqual({ present: true, enabled: true });
  });

  it("reports present/enabled from stubbed Get-Tpm", () => {
    const exec = fakeExec({
      powershell: { stdout: "TpmPresent : True\nTpmEnabled : True\nTpmReady : True\n" },
    });
    expect(probeTpm({ platform: "win32", exec })).toEqual({ present: true, enabled: true });
  });

  it("reports absent when no TPM (no throw)", () => {
    expect(probeTpm({ platform: "linux", exec: fakeExec({}) })).toEqual({ present: false, enabled: false });
  });
});
