import { spawnSync } from "node:child_process";
import type { ExecFn, ExecResult } from "../hardware";

export type NvidiaEvidence = {
  token: string;
  evidence?: string;
};

export type NvidiaCollectOptions = {
  exec?: ExecFn;
  platform?: string;
};

const defaultExec: ExecFn = (cmd, args) =>
  spawnSync(cmd, args, { encoding: "utf8", timeout: 8000 }) as ExecResult;

function run(exec: ExecFn, cmd: string, args: string[]): ExecResult | null {
  try {
    return exec(cmd, args);
  } catch {
    return null;
  }
}

function ok(res: ExecResult | null): res is ExecResult {
  return Boolean(res) && !res!.error && res!.status === 0 && typeof res!.stdout === "string";
}

export function parseNvidiaEvidence(stdout: string | null | undefined): NvidiaEvidence | null {
  if (!stdout || !stdout.trim()) return null;
  try {
    const obj = JSON.parse(stdout) as Record<string, unknown>;
    const token = typeof obj.token === "string" ? obj.token.trim() : "";
    if (!token) return null;
    const out: NvidiaEvidence = { token };
    if (typeof obj.evidence === "string" && obj.evidence.trim()) out.evidence = obj.evidence.trim();
    return out;
  } catch {
    const token = stdout.trim();
    if (/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) return { token };
    return null;
  }
}

export function collectNvidiaAttestation(opts: NvidiaCollectOptions = {}): NvidiaEvidence | null {
  const exec = opts.exec ?? defaultExec;
  const nvattest = run(exec, "nvattest", ["--format", "json"]);
  if (ok(nvattest)) {
    const parsed = parseNvidiaEvidence(nvattest.stdout);
    if (parsed) return parsed;
  }
  const alt = run(exec, "nvidia-attest", ["--format", "json"]);
  if (ok(alt)) return parseNvidiaEvidence(alt.stdout);
  return null;
}
