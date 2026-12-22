import { type Posture } from "@neuronpool/shared";
import { spawnSync } from "node:child_process";
import { applyAntiDebugGuard, type AntiDebugOptions } from "./antidebug";
import type { ExecFn, ExecResult } from "./hardware";

export type PostureBit = boolean | null;

export type CollectPostureOptions = {
  platform?: string;
  exec?: ExecFn;
  env?: NodeJS.Dict<string | undefined>;
};

const defaultExec: ExecFn = (cmd, args) =>
  spawnSync(cmd, args, { encoding: "utf8", timeout: 4000 }) as ExecResult;

function ok(res: ExecResult | undefined): res is ExecResult {
  return Boolean(res) && !res!.error && res!.status === 0 && typeof res!.stdout === "string";
}

function run(exec: ExecFn, cmd: string, args: string[]): string | null {
  let res: ExecResult | undefined;
  try {
    res = exec(cmd, args);
  } catch {
    return null;
  }
  return ok(res) ? res.stdout.trim() : null;
}

const EMPTY: Posture = { sip: null, secure_boot: null, lockdown: null, debugger_blocked: null };

export function collectPosture(opts: CollectPostureOptions = {}): Posture {
  const platform = opts.platform ?? process.platform;
  const exec = opts.exec ?? defaultExec;
  const env = opts.env ?? process.env;
  switch (platform) {
    case "darwin":
      return collectMac(exec, { platform, env });
    case "linux":
      return collectLinux(exec);
    case "win32":
      return collectWindows(exec);
    default:
      return { ...EMPTY };
  }
}

function collectMac(exec: ExecFn, anti: AntiDebugOptions): Posture {
  const out = run(exec, "csrutil", ["status"]);
  let sip: PostureBit = null;
  if (out) {
    const lower = out.toLowerCase();
    if (lower.includes("status: enabled")) sip = true;
    else if (lower.includes("status: disabled")) sip = false;
  }
  const debugger_blocked: PostureBit = applyAntiDebugGuard(anti).active ? true : null;
  return { sip, secure_boot: null, lockdown: null, debugger_blocked };
}

function collectLinux(exec: ExecFn): Posture {
  return {
    sip: null,
    secure_boot: linuxSecureBoot(exec),
    lockdown: linuxLockdown(exec),
    debugger_blocked: linuxDebuggerBlocked(exec),
  };
}

function linuxSecureBoot(exec: ExecFn): PostureBit {
  const out = run(exec, "mokutil", ["--sb-state"]);
  if (!out) return null;
  const lower = out.toLowerCase();
  if (lower.includes("secureboot enabled")) return true;
  if (lower.includes("secureboot disabled")) return false;
  return null;
}

function linuxLockdown(exec: ExecFn): PostureBit {
  const out = run(exec, "cat", ["/sys/kernel/security/lockdown"]);
  if (!out) return null;
  const active = out.match(/\[([a-z]+)\]/i);
  if (!active) return null;
  return active[1]!.toLowerCase() !== "none";
}

function linuxDebuggerBlocked(exec: ExecFn): PostureBit {
  const out = run(exec, "sysctl", ["-n", "kernel.yama.ptrace_scope"]);
  if (out == null) return null;
  const scope = Number.parseInt(out.trim(), 10);
  if (!Number.isFinite(scope)) return null;
  return scope >= 1;
}

const POWERSHELL_FLAGS = ["-NoProfile", "-NonInteractive", "-Command"];

function collectWindows(exec: ExecFn): Posture {
  return {
    sip: null,
    secure_boot: windowsSecureBoot(exec),
    lockdown: null,
    debugger_blocked: windowsDebuggerBlocked(exec),
  };
}

function windowsSecureBoot(exec: ExecFn): PostureBit {
  const out = run(exec, "powershell", [...POWERSHELL_FLAGS, "(Get-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\SecureBoot\\State').UEFISecureBootEnabled"]);
  return out === "1" ? true : out === "0" ? false : null;
}

function windowsDebuggerBlocked(exec: ExecFn): PostureBit {
  const out = run(exec, "bcdedit", ["/enum", "{current}"]);
  if (!out) return null;
  const line = out.split(/\r?\n/).find((l) => /^\s*debug\b/i.test(l));
  if (!line) return null;
  if (/\byes\b/i.test(line)) return false;
  if (/\bno\b/i.test(line)) return true;
  return null;
}
