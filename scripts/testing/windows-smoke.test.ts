import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const PS1 = path.join(ROOT, "scripts/testing/windows-smoke.ps1");

describe("windows-smoke.ps1", () => {
  const src = fs.readFileSync(PS1, "utf8");

  it("is a pwsh script that gates on real Windows", () => {
    expect(src.startsWith("#!/usr/bin/env pwsh")).toBe(true);
    expect(src).toContain("Test-NeuronpoolWindows");
    expect(src).toContain("$IsWindows");
    expect(src).toContain("exit 2");
    expect(src).toContain("Windows-only");
  });

  it("runs login → doctor → serve and a self-routed buyer chat", () => {
    expect(src).toContain("login");
    expect(src).toContain("doctor");
    expect(src).toContain("serve");
    expect(src).toContain("/v1/hosts");
    expect(src).toContain("/v1/chat/completions");
    expect(src).toContain("X-NeuronPool-Route");
    expect(src).toContain("self");
    expect(src).toContain("Inference-Id");
    expect(src).toContain("NEURONPOOL_MOCK_INFERENCE");
  });

  it("does not offer an os=windows spoof or skip-os flag", () => {
    expect(src).not.toMatch(/SkipOsCheck|ForceWindows|-SkipOs\b/);
    expect(src).not.toMatch(/\$env:OS\s*=\s*['"]Windows_NT['"]/);
  });

  it("exits 2 when invoked on a non-Windows pwsh", () => {
    if (process.platform === "win32") return;
    const pwsh = spawnSync("pwsh", ["-NoProfile", "-File", PS1, "-DryRun"], {
      encoding: "utf8",
      cwd: ROOT,
    });
    if (pwsh.error && "code" in pwsh.error && (pwsh.error as NodeJS.ErrnoException).code === "ENOENT") {
      return;
    }
    expect(pwsh.status).toBe(2);
    expect(`${pwsh.stdout}\n${pwsh.stderr}`).toMatch(/Windows-only/);
  });
});
