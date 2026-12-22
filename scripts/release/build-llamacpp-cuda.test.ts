import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SCRIPT = path.join(ROOT, "scripts/release/build-llamacpp-cuda.sh");

describe("build-llamacpp-cuda.sh (Linux NVIDIA e2e)", () => {
  it("dry-run prints CUDA cmake flags and install plan without compiling", () => {
    const result = spawnSync("bash", [SCRIPT, "--dry-run", "--arch", "86"], {
      encoding: "utf8",
      cwd: ROOT,
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toMatch(/-DGGML_CUDA=ON/);
    expect(result.stdout).toMatch(/-DCMAKE_CUDA_ARCHITECTURES=86/);
    expect(result.stdout).toMatch(/backend=cuda/);
    expect(result.stdout).toMatch(/DryRun: not cloning, compiling, or installing/);
    expect(result.stdout).not.toMatch(/Cloning/);
  });

  it("exits 2 when no arch can be detected", () => {
    const result = spawnSync("bash", [SCRIPT, "--dry-run"], {
      encoding: "utf8",
      cwd: ROOT,
      env: { ...process.env, NEURONPOOL_CUDA_ARCH: "" },
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toMatch(/NEURONPOOL_CUDA_ARCH/);
  });
});
