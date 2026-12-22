import { createHash } from "node:crypto";
import fs from "node:fs";

export const AGENT_VERSION = "0.1.0";

export const DEV_BUILD = "dev";

export type BuildHashOptions = {
  env?: Record<string, string | undefined>;
  execPath?: string;
  argv?: string[];
  readFile?: (path: string) => Uint8Array;
};

export function computeBuildHash(opts: BuildHashOptions = {}): string {
  const env = opts.env ?? (process.env as Record<string, string | undefined>);
  const injected = env.NEURONPOOL_BUILD_HASH?.trim();
  if (injected) return injected;

  const execPath = opts.execPath ?? process.execPath;
  const argv = opts.argv ?? process.argv;
  if (!isPackaged(execPath, argv)) return DEV_BUILD;

  try {
    const readFile = opts.readFile ?? ((p: string) => new Uint8Array(fs.readFileSync(p)));
    return sha256Hex(readFile(execPath));
  } catch {
    return DEV_BUILD;
  }
}

export function versionLine(opts: BuildHashOptions = {}): string {
  return `neuronpool ${AGENT_VERSION} build=${computeBuildHash(opts)}`;
}

const PACKED_ENTRY = /^(\/\$bunfs\/|[A-Z]:[\\/]~BUN[\\/])/i;

export function isPackaged(execPath = process.execPath, argv = process.argv): boolean {
  const entry = argv[1] ?? "";
  if (PACKED_ENTRY.test(entry)) return true;
  if (!entry) return true;
  if (/\.(ts|mts|cts|mjs|cjs|js)$/i.test(entry)) return false;
  return entry === execPath;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
