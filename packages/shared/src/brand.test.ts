import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const OLD = new RegExp("(?<![\\w-])" + "Neuron" + "pool" + "(?!\\w)");
const SCAN = ["README.md", "wrangler.jsonc", "apps/coordinator/src", "packages", "apps/web/src", "apps/tray", "deploy"];
const SKIP_DIRS = new Set(["node_modules", "dist", ".wrangler"]);
const TEXT = /\.(ts|tsx|mjs|js|json|jsonc|md|mdx|html|css|txt|ya?ml|toml|sh|ps1|rs)$/;

function walk(rel: string, out: string[]): void {
  const abs = path.join(ROOT, rel);
  if (!fs.existsSync(abs)) return;
  const stat = fs.statSync(abs);
  if (stat.isFile()) {
    if (TEXT.test(rel) || !rel.includes(".")) out.push(rel);
    return;
  }
  for (const entry of fs.readdirSync(abs)) {
    if (SKIP_DIRS.has(entry)) continue;
    walk(path.join(rel, entry), out);
  }
}

describe("brand spelling", () => {
  it("uses NeuronPool everywhere users read the name", () => {
    const files: string[] = [];
    for (const rel of SCAN) walk(rel, files);
    expect(files.length).toBeGreaterThan(100);
    const offenders: string[] = [];
    for (const rel of files) {
      const lines = fs.readFileSync(path.join(ROOT, rel), "utf8").split("\n");
      lines.forEach((line, i) => {
        if (OLD.test(line)) offenders.push(`${rel}:${i + 1}: ${line.trim().slice(0, 120)}`);
      });
    }
    expect(offenders).toEqual([]);
  });
});
