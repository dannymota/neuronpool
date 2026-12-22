import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("e2e text loader (install.ps1)", () => {
  it("treats .ps1 and .sh as text modules, matching vitest TEXT_EXTS", () => {
    const src = fs.readFileSync(path.join(ROOT, "packages/redteam/src/md-loader.mjs"), "utf8");
    expect(src).toContain('".md"');
    expect(src).toContain('".sh"');
    expect(src).toContain('".ps1"');
  });
});
