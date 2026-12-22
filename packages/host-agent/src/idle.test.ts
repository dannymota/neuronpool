import { describe, expect, it } from "vitest";
import {
  idleSeconds,
  isIdleEnough,
  parseLogindIdleSeconds,
  parseMacIdleSeconds,
  parseWindowsIdleSeconds,
  parseXprintidleSeconds,
  type IdleExec,
} from "./idle";

function fakeExec(map: Record<string, { stdout?: string; status?: number | null; error?: boolean }>): IdleExec {
  return (cmd, args) => {
    const key = [cmd, ...args].join(" ");
    const hit = map[key] ?? map[cmd];
    if (!hit || hit.error) return { status: null, stdout: "", stderr: "not found", error: new Error("ENOENT") };
    return { status: hit.status ?? 0, stdout: hit.stdout ?? "" };
  };
}

describe("parseMacIdleSeconds", () => {
  it("parses HIDIdleTime nanoseconds from ioreg output", () => {
    const stdout = `+-o IOHIDSystem  <class IOHIDSystem>
    {
      "HIDIdleTime" = 154321000000
    }`;
    expect(parseMacIdleSeconds(stdout)).toBe(154);
  });

  it("returns null on missing HIDIdleTime", () => {
    expect(parseMacIdleSeconds("nope")).toBeNull();
  });
});

describe("parseXprintidleSeconds", () => {
  it("parses milliseconds printed by xprintidle", () => {
    expect(parseXprintidleSeconds("12345\n")).toBe(12);
    expect(parseXprintidleSeconds("500\n")).toBe(0);
  });

  it("returns null on empty or non-numeric output", () => {
    expect(parseXprintidleSeconds("")).toBeNull();
    expect(parseXprintidleSeconds("err")).toBeNull();
  });
});

describe("parseLogindIdleSeconds", () => {
  const nowMs = 1_700_000_000_000;

  it("returns 0 when IdleHint=no (owner active)", () => {
    expect(parseLogindIdleSeconds("IdleHint=no\nIdleSinceHint=0\n", nowMs)).toBe(0);
  });

  it("computes seconds from IdleSinceHint microseconds when idle", () => {
    const sinceUs = (nowMs - 90_000) * 1000;
    expect(parseLogindIdleSeconds(`IdleHint=yes\nIdleSinceHint=${sinceUs}\n`, nowMs)).toBe(90);
  });

  it("returns null when the show-session payload is unusable", () => {
    expect(parseLogindIdleSeconds("", nowMs)).toBeNull();
    expect(parseLogindIdleSeconds("IdleHint=yes\nIdleSinceHint=0\n", nowMs)).toBeNull();
  });
});

describe("parseWindowsIdleSeconds", () => {
  it("parses GetLastInputInfo milliseconds from PowerShell", () => {
    expect(parseWindowsIdleSeconds("45000\r\n")).toBe(45);
  });

  it("returns null on garbage", () => {
    expect(parseWindowsIdleSeconds("Exception: boom")).toBeNull();
  });
});

describe("idleSeconds (stubbed exec, no throw)", () => {
  it("parses macOS ioreg HIDIdleTime", async () => {
    const exec = fakeExec({
      ioreg: { stdout: '"HIDIdleTime" = 5000000000\n' },
    });
    expect(await idleSeconds({ platform: "darwin", exec })).toBe(5);
  });

  it("prefers xprintidle on Linux", async () => {
    const exec = fakeExec({
      xprintidle: { stdout: "8000\n" },
      loginctl: { stdout: "should not be used" },
    });
    expect(await idleSeconds({ platform: "linux", exec })).toBe(8);
  });

  it("falls back to loginctl IdleHint/IdleSinceHint when xprintidle is missing", async () => {
    const nowMs = 1_700_000_000_000;
    const sinceUs = (nowMs - 30_000) * 1000;
    const exec = fakeExec({
      xprintidle: { error: true },
      "loginctl list-sessions --no-legend": { stdout: "2 1000 danny seat0 tty2\n" },
      "loginctl show-session 2 -p IdleHint -p IdleSinceHint": {
        stdout: `IdleHint=yes\nIdleSinceHint=${sinceUs}\n`,
      },
    });
    expect(await idleSeconds({ platform: "linux", exec, nowMs, env: {} })).toBe(30);
  });

  it("uses XDG_SESSION_ID when set so list-sessions is skipped", async () => {
    const nowMs = 1_700_000_000_000;
    const exec = fakeExec({
      xprintidle: { error: true },
      "loginctl show-session c2 -p IdleHint -p IdleSinceHint": {
        stdout: "IdleHint=no\nIdleSinceHint=0\n",
      },
    });
    expect(await idleSeconds({ platform: "linux", exec, nowMs, env: { XDG_SESSION_ID: "c2" } })).toBe(0);
  });

  it("parses Windows PowerShell GetLastInputInfo output", async () => {
    const exec = fakeExec({
      powershell: { stdout: "12000\n" },
    });
    expect(await idleSeconds({ platform: "win32", exec })).toBe(12);
  });

  it("falls back to pwsh when powershell is missing", async () => {
    const exec = fakeExec({
      powershell: { error: true },
      pwsh: { stdout: "3000\n" },
    });
    expect(await idleSeconds({ platform: "win32", exec })).toBe(3);
  });

  it("returns null (no throw) when tools are missing", async () => {
    const exec = fakeExec({});
    expect(await idleSeconds({ platform: "darwin", exec })).toBeNull();
    expect(await idleSeconds({ platform: "linux", exec, env: {} })).toBeNull();
    expect(await idleSeconds({ platform: "win32", exec })).toBeNull();
  });

  it("returns null (no throw) on unsupported OSes", async () => {
    const exec: IdleExec = () => {
      throw new Error("should not exec");
    };
    expect(await idleSeconds({ platform: "aix", exec })).toBeNull();
    expect(await idleSeconds({ platform: "freebsd", exec })).toBeNull();
  });

  it("returns null when exec throws", async () => {
    const exec: IdleExec = () => {
      throw new Error("spawn exploded");
    };
    expect(await idleSeconds({ platform: "linux", exec })).toBeNull();
  });
});

describe("isIdleEnough", () => {
  it("treats unknown as idle only when assume_idle_when_unknown is set", () => {
    expect(isIdleEnough(null, 5, false)).toBe(false);
    expect(isIdleEnough(null, 5, true)).toBe(true);
  });

  it("compares idle seconds against pause_after_minutes", () => {
    expect(isIdleEnough(60, 5, false)).toBe(false);
    expect(isIdleEnough(300, 5, false)).toBe(true);
    expect(isIdleEnough(299, 5, false)).toBe(false);
  });
});
