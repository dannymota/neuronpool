import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PT_DENY_ATTACH_ENV } from "./antidebug";

const macosDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../macos");
const shimSrc = path.join(macosDir, "shim.c");
const hasCc = !spawnSync("cc", ["-v"], { encoding: "utf8" }).error;

describe("macos shim sources", () => {
  it("calls PT_DENY_ATTACH and only sets the env var on success", () => {
    const src = fs.readFileSync(shimSrc, "utf8");
    expect(src).toContain("PT_DENY_ATTACH");
    expect(src).toContain(PT_DENY_ATTACH_ENV);
    expect(src).toContain("__APPLE__");
    expect(src).toContain("setenv(SHIM_ENV, \"1\"");
    expect(src).toMatch(/#else[\s\S]*return -1/);
  });

  it("ships Hardened Runtime entitlements for the agent and the shim", () => {
    const agent = fs.readFileSync(path.join(macosDir, "entitlements.plist"), "utf8");
    const shim = fs.readFileSync(path.join(macosDir, "entitlements-shim.plist"), "utf8");
    expect(agent).toContain("com.apple.security.cs.allow-jit");
    expect(shim).toContain("com.apple.security.cs.disable-library-validation");
    expect(shim).not.toContain("allow-jit");
  });

  it("documents codesign + notarytool as a human hand-off", () => {
    const codesign = fs.readFileSync(path.join(macosDir, "codesign.sh"), "utf8");
    const notarize = fs.readFileSync(path.join(macosDir, "notarize.sh"), "utf8");
    expect(codesign).toContain("--options runtime");
    expect(codesign).toContain("APPLE_CODESIGN_IDENTITY");
    expect(notarize).toContain("notarytool");
    expect(notarize).toContain("stapler staple");
    expect(notarize).toContain("spctl -a -vv");
  });

  it("wires codesign + notarytool into the darwin-arm64 release job", () => {
    const repoRoot = path.resolve(macosDir, "../../..");
    const release = fs.readFileSync(path.join(repoRoot, ".github/workflows/release.yml"), "utf8");
    expect(release).toContain("Codesign + notarize (macOS)");
    expect(release).toContain("npm run codesign --workspace @neuronpool/host-agent");
    expect(release).toContain("npm run notarize --workspace @neuronpool/host-agent");
    expect(release).toContain("APPLE_CODESIGN_IDENTITY");
    expect(release).toContain("APPLE_APP_SPECIFIC_PASSWORD");
  });
});

describe.skipIf(!hasCc || process.platform === "win32")("macos shim binary", () => {
  it("compiles and is a no-op pass-through off macOS (does not set the env var)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "np-shim-"));
    const bin = path.join(dir, "neuronpool-shim");
    const compile = spawnSync("cc", ["-O2", "-Wall", "-o", bin, shimSrc], { encoding: "utf8" });
    expect(compile.status, compile.stderr).toBe(0);
    expect(fs.existsSync(bin)).toBe(true);

    const probe = spawnSync(
      bin,
      ["/bin/sh", "-c", `printf %s "\${${PT_DENY_ATTACH_ENV}-unset}"`],
      { encoding: "utf8" },
    );
    expect(probe.error).toBeUndefined();
    expect(probe.status).toBe(0);
    if (process.platform === "darwin") {
      expect(["1", "unset"]).toContain(probe.stdout);
    } else {
      expect(probe.stdout).toBe("unset");
    }
    expect(probe.stderr).not.toMatch(/segmentation|abort/i);

    const echo = spawnSync(bin, ["/bin/echo", "ok-from-shim"], { encoding: "utf8" });
    expect(echo.status).toBe(0);
    expect(echo.stdout.trim()).toBe("ok-from-shim");

    fs.rmSync(dir, { recursive: true, force: true });
  });
});
