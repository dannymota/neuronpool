import fs from "node:fs";
import path from "node:path";
import type { StdioOptions } from "node:child_process";
import { configDir } from "./config";

export const engineLogPath = (): string => path.join(configDir(), "engine.log");

export function engineOutput(file = engineLogPath()): StdioOptions {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const out = fs.openSync(file, "w", 0o600);
    return ["ignore", out, out];
  } catch {
    return "ignore";
  }
}
