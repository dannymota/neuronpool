import { describe, expect, it } from "vitest";
import { collectNvidiaAttestation, parseNvidiaEvidence } from "./nvidia";
import type { ExecFn } from "../hardware";

const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJpc3MiOiJucmFzIn0.sig";

function fakeExec(table: Record<string, { status?: number | null; stdout?: string; error?: unknown }>): ExecFn {
  return (cmd, args) => {
    const key = [cmd, ...args].join(" ");
    const hit = table[key] ?? table[cmd];
    if (!hit) return { status: null, stdout: "", stderr: "not found", error: new Error("ENOENT") };
    return { status: hit.status ?? 0, stdout: hit.stdout ?? "", error: hit.error };
  };
}

describe("parseNvidiaEvidence", () => {
  it("parses a JSON token blob", () => {
    expect(parseNvidiaEvidence(JSON.stringify({ token: JWT, evidence: "raw" }))).toEqual({
      token: JWT,
      evidence: "raw",
    });
  });

  it("accepts a bare JWT", () => {
    expect(parseNvidiaEvidence(JWT)).toEqual({ token: JWT });
  });

  it("returns null on empty or garbage", () => {
    expect(parseNvidiaEvidence(null)).toBeNull();
    expect(parseNvidiaEvidence("not-a-token")).toBeNull();
  });
});

describe("collectNvidiaAttestation", () => {
  it("reads a stubbed nvattest token", () => {
    const exec = fakeExec({ "nvattest --format json": { stdout: JSON.stringify({ token: JWT }) } });
    expect(collectNvidiaAttestation({ exec })).toEqual({ token: JWT });
  });

  it("returns null when nvattest is missing (no throw)", () => {
    expect(collectNvidiaAttestation({ exec: fakeExec({}) })).toBeNull();
  });
});
