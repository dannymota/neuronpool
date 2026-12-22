import { execFile } from "node:child_process";
import type { HostConfig } from "./config";

export type IdleExecResult = {
  status: number | null;
  stdout: string;
  stderr?: string;
  error?: unknown;
};

export type IdleExec = (cmd: string, args: string[]) => IdleExecResult | Promise<IdleExecResult>;

export type IdleOptions = {
  platform?: string;
  exec?: IdleExec;
  nowMs?: number;
  env?: NodeJS.Dict<string>;
};

const LONGEST_LOOK_MS = 10_000;

const defaultExec: IdleExec = (cmd, args) =>
  new Promise((resolve) => {
    execFile(cmd, args, { encoding: "utf8", timeout: LONGEST_LOOK_MS, windowsHide: true }, (error, stdout, stderr) => resolve({ status: error ? 1 : 0, stdout, stderr, ...(error ? { error } : {}) }));
  });

function ok(res: IdleExecResult | undefined): res is IdleExecResult {
  return Boolean(res) && !res!.error && res!.status === 0 && typeof res!.stdout === "string";
}

async function run(exec: IdleExec, cmd: string, args: string[]): Promise<IdleExecResult> {
  try {
    return await exec(cmd, args);
  } catch (error) {
    return { status: null, stdout: "", error };
  }
}

export function parseMacIdleSeconds(stdout: string): number | null {
  const match = stdout.match(/"HIDIdleTime"\s*=\s*(\d+)/);
  if (!match) return null;
  const ns = Number(match[1]);
  if (!Number.isFinite(ns) || ns < 0) return null;
  return Math.floor(ns / 1e9);
}

export function parseXprintidleSeconds(stdout: string): number | null {
  const ms = Number.parseInt(stdout.trim(), 10);
  if (!Number.isFinite(ms) || ms < 0) return null;
  return Math.floor(ms / 1000);
}

export function parseLogindIdleSeconds(stdout: string, nowMs: number): number | null {
  const hint = /IdleHint=(yes|no|1|0|true|false)/i.exec(stdout);
  const since = /IdleSinceHint=(\d+)/.exec(stdout);
  if (!hint) return null;
  const idle = /^(yes|1|true)$/i.test(hint[1]!);
  if (!idle) return 0;
  if (!since) return null;
  const sinceUs = Number(since[1]);
  if (!Number.isFinite(sinceUs) || sinceUs <= 0) return null;
  const idleMs = nowMs - sinceUs / 1000;
  if (!Number.isFinite(idleMs) || idleMs < 0) return 0;
  return Math.floor(idleMs / 1000);
}

export function parseWindowsIdleSeconds(stdout: string): number | null {
  const ms = Number.parseInt(stdout.trim(), 10);
  if (!Number.isFinite(ms) || ms < 0) return null;
  return Math.floor(ms / 1000);
}

function firstSessionId(stdout: string): string | null {
  for (const line of stdout.split(/\r?\n/)) {
    const id = line.trim().split(/\s+/)[0];
    if (id && !/^session$/i.test(id)) return id;
  }
  return null;
}

async function linuxIdleSeconds(exec: IdleExec, nowMs: number, env: NodeJS.Dict<string>): Promise<number | null> {
  const xprint = await run(exec, "xprintidle", []);
  if (ok(xprint)) {
    const secs = parseXprintidleSeconds(xprint.stdout);
    if (secs !== null) return secs;
  }
  const sessionId = env.XDG_SESSION_ID?.trim() || firstSessionId((await run(exec, "loginctl", ["list-sessions", "--no-legend"])).stdout);
  if (!sessionId) return null;
  const shown = await run(exec, "loginctl", ["show-session", sessionId, "-p", "IdleHint", "-p", "IdleSinceHint"]);
  if (!ok(shown)) return null;
  return parseLogindIdleSeconds(shown.stdout, nowMs);
}

const WINDOWS_IDLE_PS =
  "Add-Type @'\n" +
  "using System;\n" +
  "using System.Runtime.InteropServices;\n" +
  "public static class NPIdle {\n" +
  "  [DllImport(\"user32.dll\")] static extern bool GetLastInputInfo(ref LASTINPUTINFO p);\n" +
  "  [StructLayout(LayoutKind.Sequential)] struct LASTINPUTINFO { public uint cbSize; public uint dwTime; }\n" +
  "  public static uint Ms() {\n" +
  "    LASTINPUTINFO l = new LASTINPUTINFO();\n" +
  "    l.cbSize = (uint)Marshal.SizeOf(l);\n" +
  "    if (!GetLastInputInfo(ref l)) return 0;\n" +
  "    return (uint)Environment.TickCount - l.dwTime;\n" +
  "  }\n" +
  "}\n" +
  "'@; [NPIdle]::Ms()";

async function windowsIdleSeconds(exec: IdleExec): Promise<number | null> {
  for (const cmd of ["powershell", "pwsh"] as const) {
    const res = await run(exec, cmd, ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_IDLE_PS]);
    if (!ok(res)) continue;
    const secs = parseWindowsIdleSeconds(res.stdout);
    if (secs !== null) return secs;
  }
  return null;
}

export async function idleSeconds(opts: IdleOptions = {}): Promise<number | null> {
  try {
    const platform = opts.platform ?? process.platform;
    const exec = opts.exec ?? defaultExec;
    const nowMs = opts.nowMs ?? Date.now();
    const env = opts.env ?? process.env;
    if (platform === "darwin") {
      const res = await run(exec, "ioreg", ["-c", "IOHIDSystem"]);
      if (!ok(res)) return null;
      return parseMacIdleSeconds(res.stdout);
    }
    if (platform === "linux") return await linuxIdleSeconds(exec, nowMs, env);
    if (platform === "win32") return await windowsIdleSeconds(exec);
    return null;
  } catch {
    return null;
  }
}

export function isIdleEnough(
  idleSecs: number | null,
  pauseAfterMinutes: number,
  assumeIdleWhenUnknown: boolean,
): boolean {
  if (idleSecs == null) return assumeIdleWhenUnknown;
  return idleSecs >= pauseAfterMinutes * 60;
}

const LOOK_EVERY_MS = 5_000;
const LOOK_EVERY_WINDOWS_MS = 15_000;

export class IdleWatch {
  private seen: { at: number; seconds: number | null } | null = null;
  private looking: Promise<void> | null = null;

  constructor(
    private readonly look: () => Promise<number | null> = () => idleSeconds(),
    private readonly everyMs = process.platform === "win32" ? LOOK_EVERY_WINDOWS_MS : LOOK_EVERY_MS,
    private readonly clock: () => number = () => performance.now(),
  ) {}

  read(cfg: HostConfig): number | null {
    if (!this.wanted(cfg)) return null;
    void this.fresh();
    return this.seen?.seconds ?? null;
  }

  async now(cfg: HostConfig): Promise<number | null> {
    if (!this.wanted(cfg)) return null;
    await this.fresh();
    return this.seen?.seconds ?? null;
  }

  private wanted(cfg: HostConfig): boolean {
    return (cfg.idle?.pause_after_minutes ?? 0) > 0 && cfg.schedule?.paused !== true;
  }

  private fresh(): Promise<void> {
    if (this.seen && this.clock() - this.seen.at < this.everyMs) return Promise.resolve();
    this.looking ??= this.look()
      .catch(() => null)
      .then((seconds) => {
        this.seen = { at: this.clock(), seconds };
        this.looking = null;
      });
    return this.looking;
  }
}
