import { describe, expect, it } from "vitest";
import { collectEdrDeviceId, parseFalconAid } from "./edr";
import type { ExecFn, ExecResult } from "./hardware";

function fakeExec(table: Record<string, Partial<ExecResult>>): ExecFn {
  return (cmd, args) => {
    const key = [cmd, ...args].join(" ");
    const hit = table[key] ?? table[cmd];
    if (!hit) return { status: 1, stdout: "", stderr: "not found" };
    return { status: hit.status ?? 0, stdout: hit.stdout ?? "", stderr: hit.stderr ?? "" };
  };
}

const AID = "0c4b1f3e5d6a7b8c9d0e1f2a3b4c5d6e";

describe("parseFalconAid", () => {
  it("normalizes a dashed UUID to a 32-char lowercase hex AID", () => {
    expect(parseFalconAid("agentID: 0C4B1F3E-5D6A-7B8C-9D0E-1F2A3B4C5D6E")).toBe(AID);
  });

  it("extracts a quoted 32-hex AID", () => {
    expect(parseFalconAid(`aid="${AID}".`)).toBe(AID);
  });

  it("extracts a REG_BINARY hex blob", () => {
    expect(parseFalconAid(`    AG    REG_BINARY    ${AID.toUpperCase()}`)).toBe(AID);
  });

  it("returns null for missing or malformed input", () => {
    expect(parseFalconAid(null)).toBeNull();
    expect(parseFalconAid("")).toBeNull();
    expect(parseFalconAid("no id here")).toBeNull();
    expect(parseFalconAid("deadbeef")).toBeNull();
  });
});

describe("collectEdrDeviceId (Falcon)", () => {
  it("reads the AID from falconctl stats on macOS", () => {
    const exec = fakeExec({ "falconctl stats": { stdout: `Sensor operational.\nagentID: ${AID}\n` } });
    expect(collectEdrDeviceId({ platform: "darwin", exec })).toEqual({ provider: "falcon", device_id: AID });
  });

  it("reads the AID from falconctl -g --aid on Linux", () => {
    const exec = fakeExec({ "falconctl -g --aid": { stdout: `aid="${AID}".\n` } });
    expect(collectEdrDeviceId({ platform: "linux", exec })).toEqual({ provider: "falcon", device_id: AID });
  });

  it("falls back to the canonical /opt/CrowdStrike path on Linux", () => {
    const exec = fakeExec({ "/opt/CrowdStrike/falconctl -g --aid": { stdout: `aid="${AID}".\n` } });
    expect(collectEdrDeviceId({ platform: "linux", exec })).toEqual({ provider: "falcon", device_id: AID });
  });

  it("reads the AID from the registry on Windows", () => {
    const exec = fakeExec({
      reg: { stdout: `\nHKLM\\SYSTEM\\CrowdStrike\\...\\Default\n    AG    REG_BINARY    ${AID.toUpperCase()}\n` },
    });
    expect(collectEdrDeviceId({ platform: "win32", exec })).toEqual({ provider: "falcon", device_id: AID });
  });

  it("returns null when no Falcon sensor is present (no throw)", () => {
    expect(collectEdrDeviceId({ platform: "linux", exec: fakeExec({}) })).toBeNull();
  });
});

describe("collectEdrDeviceId (Defender + SentinelOne)", () => {
  it("reads the Defender sense id from the ATP registry on Windows", () => {
    const exec = fakeExec({ reg: { stdout: "    senseId    REG_SZ    ABCDEF0123456789ABCDEF0123456789\n" } });
    expect(collectEdrDeviceId({ platform: "win32", exec, provider: "defender" })).toEqual({
      provider: "defender",
      device_id: "ABCDEF0123456789ABCDEF0123456789",
    });
  });

  it("returns null for Defender off Windows", () => {
    expect(collectEdrDeviceId({ platform: "linux", exec: fakeExec({}), provider: "defender" })).toBeNull();
  });

  it("reads the SentinelOne agent id from sentinelctl", () => {
    const exec = fakeExec({ "sentinelctl agent_id": { stdout: "1234567890abcdef\n" } });
    expect(collectEdrDeviceId({ platform: "linux", exec, provider: "sentinelone" })).toEqual({
      provider: "sentinelone",
      device_id: "1234567890abcdef",
    });
  });

  it("returns null for an unknown provider", () => {
    expect(collectEdrDeviceId({ platform: "linux", exec: fakeExec({}), provider: "bogus" })).toBeNull();
  });
});
