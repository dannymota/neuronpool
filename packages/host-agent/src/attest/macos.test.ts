import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { collectMacosAttestation, createMacosSeKey, parseMacosAttestation, resolveSeAttestHelper } from "./macos";
import type { ExecFn } from "../hardware";

const stub = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../native/macos/se-attest/se-attest.mjs");

function fakeExec(table: Record<string, { status?: number | null; stdout?: string; error?: unknown }>): ExecFn {
  return (cmd, args) => {
    const key = [cmd, ...args].join(" ");
    const hit = table[key] ?? table[cmd];
    if (!hit) return { status: null, stdout: "", stderr: "not found", error: new Error("ENOENT") };
    return { status: hit.status ?? 0, stdout: hit.stdout ?? "", error: hit.error };
  };
}

describe("parseMacosAttestation", () => {
  it("parses helper JSON", () => {
    const parsed = parseMacosAttestation(
      JSON.stringify({ pubkey: "pk", attestation: "blob", nonce: "n1", device_id: "udid" }),
      "n1",
    );
    expect(parsed).toEqual({ pubkey: "pk", attestation: "blob", nonce: "n1", device_id: "udid" });
  });

  it("returns null on bad JSON or nonce mismatch", () => {
    expect(parseMacosAttestation("not-json")).toBeNull();
    expect(parseMacosAttestation(JSON.stringify({ pubkey: "pk", attestation: "b", nonce: "other" }), "n1")).toBeNull();
  });
});

describe("collectMacosAttestation", () => {
  it("spawns the stub CLI and parses the blob", () => {
    const collected = collectMacosAttestation({ nonce: "challenge-1", helperPath: stub });
    expect(collected).not.toBeNull();
    expect(collected!.nonce).toBe("challenge-1");
    expect(collected!.pubkey).toBe("np-fixture-se-p256-pubkey");
    expect(collected!.attestation).toContain("neuronpool-apple-attest-v1");
    const spawned = spawnSync(process.execPath, [stub, "attest", "challenge-1"], { encoding: "utf8" });
    expect(spawned.status).toBe(0);
  });

  it("returns null when the helper is missing (no throw)", () => {
    expect(resolveSeAttestHelper({ helperPath: "/no/such/se-attest" })).toBeNull();
    expect(collectMacosAttestation({ nonce: "n", helperPath: "/no/such/se-attest" })).toBeNull();
  });

  it("resolves explicit path -> PATH binary, never the bundled stub", () => {
    vi.stubEnv("NEURONPOOL_SE_ATTEST", "");
    try {
      expect(resolveSeAttestHelper()).toBe("se-attest");
      expect(resolveSeAttestHelper({ helperPath: stub })).toBe(stub);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("returns null when spawn fails", () => {
    const exec = fakeExec({ [process.execPath]: { status: null, error: new Error("ENOENT") } });
    expect(collectMacosAttestation({ nonce: "n", helperPath: stub, exec })).toBeNull();
  });
});

describe("createMacosSeKey", () => {
  it("parses create-key from the stub", () => {
    const key = createMacosSeKey({ helperPath: stub });
    expect(key).toEqual({ ok: true, pubkey: "np-fixture-se-p256-pubkey", token_id: "secure-enclave" });
  });
});
