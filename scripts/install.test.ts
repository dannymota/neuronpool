import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SH = path.join(ROOT, "scripts", "install.sh");
const PS1 = path.join(ROOT, "scripts", "install.ps1");
const SH_TEST = path.join(ROOT, "scripts", "install.test.sh");

const describeSh = process.platform === "win32" ? describe.skip : describe;

describeSh("install.sh", () => {
  it("is POSIX sh (no bash shebang / bash-isms in the header)", () => {
    const src = fs.readFileSync(SH, "utf8");
    expect(src.startsWith("#!/bin/sh")).toBe(true);
    expect(src).not.toMatch(/^#!\/usr\/bin\/env bash/m);
    expect(src).toContain("neuronpool-linux-x64");
    expect(src).toContain("neuronpool-linux-arm64");
    expect(src).toContain("neuronpool-darwin-arm64");
    expect(src).toContain("--dry-run");
    expect(src).toContain("cosign verify-blob");
    expect(src).toContain("certificate-identity-regexp");
    expect(src).toContain("$HOME/.neuronpool");
    expect(src).toContain("neuronpool login");
  });

  it("install.test.sh: uname mapping + tampered binary refused", () => {
    const out = execFileSync("sh", [SH_TEST], { encoding: "utf8", cwd: ROOT });
    expect(out).toContain("ok: Darwin/arm64 -> neuronpool-darwin-arm64");
    expect(out).toContain("ok: Darwin/x86_64 -> from-source install");
    expect(out).toContain("ok: Linux/x86_64 -> neuronpool-linux-x64");
    expect(out).toContain("ok: Linux/aarch64 -> neuronpool-linux-arm64");
    expect(out).toContain("ok: tampered binary refused");
    expect(out).toContain("ok: matching sha256 accepted");
    expect(out).toContain("ok: missing release points at the from-source install");
  });
});

describe("install.ps1", () => {
  it("targets the windows-x64 asset and LOCALAPPDATA install dir", () => {
    const src = fs.readFileSync(PS1, "utf8");
    expect(src).toContain("neuronpool-windows-x64.exe");
    expect(src).toContain("DryRun");
    expect(src).toContain("LOCALAPPDATA");
    expect(src).toContain("NeuronPool\\bin");
    expect(src).toContain("cosign");
    expect(src).toContain("neuronpool login");
    expect(src).toMatch(/\[Alias\(['"]Token['"]\)\]/);
  });
});
