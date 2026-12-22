import { describe, expect, it } from "vitest";
import { PT_DENY_ATTACH_ENV } from "./antidebug";
import type { ExecFn, ExecResult } from "./hardware";
import { canonicalPosture, challengeMessage } from "@neuronpool/shared";
import { collectPosture } from "./posture";

function fakeExec(table: Record<string, Partial<ExecResult>>): ExecFn {
  return (cmd, args) => {
    const key = [cmd, ...args].join(" ");
    const hit = table[key] ?? table[cmd];
    if (!hit) return { status: 1, stdout: "", stderr: "not found" };
    return { status: hit.status ?? 0, stdout: hit.stdout ?? "", stderr: hit.stderr ?? "" };
  };
}

describe("collectPosture (macOS)", () => {
  it("reads SIP from csrutil and leaves unqueryable bits null", () => {
    const exec = fakeExec({
      csrutil: { stdout: "System Integrity Protection status: enabled.\n" },
    });
    const posture = collectPosture({ platform: "darwin", exec });
    expect(posture.sip).toBe(true);
    expect(posture.secure_boot).toBeNull();
    expect(posture.lockdown).toBeNull();
    expect(posture.debugger_blocked).toBeNull();
  });

  it("reports SIP disabled", () => {
    const exec = fakeExec({ csrutil: { stdout: "System Integrity Protection status: disabled.\n" } });
    expect(collectPosture({ platform: "darwin", exec }).sip).toBe(false);
  });

  it("returns null for SIP when csrutil is unavailable", () => {
    const exec = fakeExec({});
    expect(collectPosture({ platform: "darwin", exec }).sip).toBeNull();
  });

  it("reports debugger_blocked=true only when the anti-debug guard is active", () => {
    const exec = fakeExec({
      csrutil: { stdout: "System Integrity Protection status: enabled.\n" },
    });
    expect(collectPosture({ platform: "darwin", exec, env: {} }).debugger_blocked).toBeNull();
    expect(
      collectPosture({ platform: "darwin", exec, env: { [PT_DENY_ATTACH_ENV]: "0" } }).debugger_blocked,
    ).toBeNull();
    expect(
      collectPosture({ platform: "darwin", exec, env: { [PT_DENY_ATTACH_ENV]: "1" } }).debugger_blocked,
    ).toBe(true);
  });

  it("does not hardcode debugger_blocked on a source / unsigned macOS run", () => {
    const posture = collectPosture({ platform: "darwin", exec: fakeExec({}), env: {} });
    expect(posture.debugger_blocked).toBeNull();
  });
});

describe("collectPosture (Linux)", () => {
  it("reads Secure Boot, lockdown, and ptrace scope", () => {
    const exec = fakeExec({
      "mokutil --sb-state": { stdout: "SecureBoot enabled\n" },
      "cat /sys/kernel/security/lockdown": { stdout: "none [integrity] confidentiality\n" },
      "sysctl -n kernel.yama.ptrace_scope": { stdout: "1\n" },
    });
    const posture = collectPosture({ platform: "linux", exec });
    expect(posture.sip).toBeNull();
    expect(posture.secure_boot).toBe(true);
    expect(posture.lockdown).toBe(true);
    expect(posture.debugger_blocked).toBe(true);
  });

  it("reports Secure Boot disabled, lockdown none, and ptrace unrestricted", () => {
    const exec = fakeExec({
      "mokutil --sb-state": { stdout: "SecureBoot disabled\n" },
      "cat /sys/kernel/security/lockdown": { stdout: "[none] integrity confidentiality\n" },
      "sysctl -n kernel.yama.ptrace_scope": { stdout: "0\n" },
    });
    const posture = collectPosture({ platform: "linux", exec });
    expect(posture.secure_boot).toBe(false);
    expect(posture.lockdown).toBe(false);
    expect(posture.debugger_blocked).toBe(false);
  });

  it("returns null bits when the tools are missing", () => {
    const posture = collectPosture({ platform: "linux", exec: fakeExec({}) });
    expect(posture.secure_boot).toBeNull();
    expect(posture.lockdown).toBeNull();
    expect(posture.debugger_blocked).toBeNull();
  });
});

describe("collectPosture (Windows)", () => {
  it("reads Secure Boot and the kernel-debug flag", () => {
    const exec = fakeExec({
      "powershell -NoProfile -NonInteractive -Command (Get-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\SecureBoot\\State').UEFISecureBootEnabled": { stdout: "1\r\n" },
      "bcdedit /enum {current}": { stdout: "identifier   {current}\r\ndebug        No\r\n" },
    });
    const posture = collectPosture({ platform: "win32", exec });
    expect(posture.sip).toBeNull();
    expect(posture.secure_boot).toBe(true);
    expect(posture.debugger_blocked).toBe(true);
  });

  it("reports Secure Boot off and kernel debugging enabled", () => {
    const exec = fakeExec({
      "powershell -NoProfile -NonInteractive -Command (Get-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\SecureBoot\\State').UEFISecureBootEnabled": { stdout: "0\r\n" },
      "bcdedit /enum {current}": { stdout: "debug        Yes\r\n" },
    });
    const posture = collectPosture({ platform: "win32", exec });
    expect(posture.secure_boot).toBe(false);
    expect(posture.debugger_blocked).toBe(false);
  });
});

describe("posture serialization", () => {
  it("canonicalizes to a stable key order regardless of input order", () => {
    const a = canonicalPosture({ debugger_blocked: false, secure_boot: true, sip: null, lockdown: true });
    const b = canonicalPosture({ sip: null, lockdown: true, secure_boot: true, debugger_blocked: false });
    expect(a).toBe(b);
    expect(a).toBe('{"sip":null,"secure_boot":true,"lockdown":true,"debugger_blocked":false}');
  });

  it("coerces missing / non-boolean bits to null", () => {
    expect(canonicalPosture(null)).toBe(
      '{"sip":null,"secure_boot":null,"lockdown":null,"debugger_blocked":null}',
    );
    expect(canonicalPosture({ sip: "yes" as unknown as boolean })).toContain('"sip":null');
  });

  it("binds the signed message to nonce, build hash, and posture", () => {
    const msg = challengeMessage("nonce-1", "hash-1", { secure_boot: true });
    expect(new TextDecoder().decode(msg)).toBe(
      'neuronpool-host-challenge\nnonce-1\nhash-1\n{"sip":null,"secure_boot":true,"lockdown":null,"debugger_blocked":null}',
    );
  });
});
