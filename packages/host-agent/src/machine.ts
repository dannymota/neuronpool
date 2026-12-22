import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import type { HostConfig } from "./config";

export type MachineLook = (platform: string) => string | null;

const readId: MachineLook = (platform) => {
  try {
    if (platform === "linux") return fs.readFileSync("/etc/machine-id", "utf8").trim() || null;
    if (platform === "darwin") return /"IOPlatformUUID" = "([^"]+)"/.exec(spawnSync("ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"], { encoding: "utf8", timeout: 10_000 }).stdout ?? "")?.[1] ?? null;
    if (platform === "win32") return /MachineGuid\s+REG_SZ\s+(\S+)/.exec(spawnSync("reg", ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid"], { encoding: "utf8", timeout: 10_000, windowsHide: true }).stdout ?? "")?.[1] ?? null;
  } catch {}
  return null;
};

export function machineMark(platform: string = process.platform, look: MachineLook = readId): string | null {
  const id = look(platform);
  return id && !/^uninitialized$/i.test(id) ? createHash("sha256").update(`neuronpool ${id}`).digest("hex").slice(0, 24) : null;
}

export function cameFromElsewhere(cfg: HostConfig, here: string | null): boolean {
  return Boolean(cfg.hostId && cfg.machine && here && cfg.machine !== here);
}
