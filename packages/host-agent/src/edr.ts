import { spawnSync } from "node:child_process";
import type { EdrProvider } from "@neuronpool/shared";
import type { ExecFn, ExecResult } from "./hardware";

export type EdrReport = {
  provider: EdrProvider;
  device_id: string;
};

export type CollectEdrOptions = {
  platform?: string;
  exec?: ExecFn;
  provider?: string;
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

export function parseFalconAid(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const uuid = raw.match(/[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/);
  let hex = uuid ? uuid[0].replace(/-/g, "") : "";
  if (!hex) {
    const runs = raw.match(/[0-9a-fA-F]{32,}/g);
    if (runs) hex = runs.sort((a, b) => b.length - a.length)[0]!;
  }
  hex = hex.toLowerCase();
  return /^[0-9a-f]{32}$/.test(hex) ? hex : null;
}

const FALCON_KEYS = [
  "HKLM\\SYSTEM\\CurrentControlSet\\Services\\CSAgent\\Sim",
  "HKLM\\SYSTEM\\CrowdStrike\\{9b03c1d9-3138-44ed-9fae-d9f4c034b88d}\\{16e0423f-7058-48c9-a204-725362b67639}\\Default",
];

function registryBytes(said: string | null): string | null {
  return /^\s*AG\s+REG_BINARY\s+([0-9a-f]+)\s*$/im.exec(said ?? "")?.[1] ?? null;
}

function collectFalcon(exec: ExecFn, platform: string): string | null {
  if (platform === "darwin") {
    return parseFalconAid(run(exec, "falconctl", ["stats"]));
  }
  if (platform === "linux") {
    return (
      parseFalconAid(run(exec, "falconctl", ["-g", "--aid"])) ??
      parseFalconAid(run(exec, "/opt/CrowdStrike/falconctl", ["-g", "--aid"]))
    );
  }
  if (platform === "win32") {
    for (const key of FALCON_KEYS) {
      const id = parseFalconAid(registryBytes(run(exec, "reg", ["query", key, "/v", "AG"])));
      if (id) return id;
    }
  }
  return null;
}

function lastIdToken(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const line = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop();
  if (!line) return null;
  const tokens = line.split(/[\s=]+/).filter(Boolean);
  const last = tokens[tokens.length - 1];
  return last && last.length >= 8 ? last : null;
}

function collectDefender(exec: ExecFn, platform: string): string | null {
  if (platform !== "win32") return null;
  const key = "HKLM\\SOFTWARE\\Microsoft\\Windows Advanced Threat Protection";
  return lastIdToken(run(exec, "reg", ["query", key, "/v", "senseId"]));
}

function collectSentinelOne(exec: ExecFn): string | null {
  return lastIdToken(run(exec, "sentinelctl", ["agent_id"]));
}

export function collectEdrDeviceId(opts: CollectEdrOptions = {}): EdrReport | null {
  const platform = opts.platform ?? process.platform;
  const exec = opts.exec ?? defaultExec;
  const provider = (opts.provider ?? "falcon").toLowerCase();

  let deviceId: string | null = null;
  let resolved: EdrProvider | null = null;
  if (provider === "falcon") {
    resolved = "falcon";
    deviceId = collectFalcon(exec, platform);
  } else if (provider === "defender") {
    resolved = "defender";
    deviceId = collectDefender(exec, platform);
  } else if (provider === "sentinelone") {
    resolved = "sentinelone";
    deviceId = collectSentinelOne(exec);
  }
  if (!resolved || !deviceId) return null;
  return { provider: resolved, device_id: deviceId };
}
