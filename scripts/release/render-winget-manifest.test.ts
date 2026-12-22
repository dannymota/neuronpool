import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  WINGET_MANIFEST_VERSION,
  WINGET_PACKAGE_ID,
  WINGET_WINDOWS_ASSET,
  defaultReleaseUrl,
  normalizeSha256,
  normalizeVersion,
  parseWingetArgs,
  renderWingetManifests,
  runRenderWingetManifest,
  wingetManifestPaths,
} from "./render-winget-manifest.ts";

const SHA = "dd".repeat(32);

describe("render-winget-manifest", () => {
  it("normalizes version and uppercase sha256", () => {
    expect(normalizeVersion("v1.4.0")).toBe("1.4.0");
    expect(normalizeSha256(SHA)).toBe(SHA.toUpperCase());
  });

  it("renders DannyMota.NeuronPool version/installer/locale YAML", () => {
    const url = defaultReleaseUrl("dannymota/neuronpool", "0.2.0", WINGET_WINDOWS_ASSET);
    const manifests = renderWingetManifests({
      version: "v0.2.0",
      windowsX64: { url, sha256: SHA },
    });
    const paths = wingetManifestPaths("0.2.0");
    expect(Object.keys(manifests.files).sort()).toEqual(
      [paths.installer, paths.locale, paths.version].sort(),
    );

    expect(manifests.versionYaml).toContain(`PackageIdentifier: ${WINGET_PACKAGE_ID}`);
    expect(manifests.versionYaml).toContain("PackageVersion: 0.2.0");
    expect(manifests.versionYaml).toContain("ManifestType: version");
    expect(manifests.versionYaml).toContain(`ManifestVersion: ${WINGET_MANIFEST_VERSION}`);

    expect(manifests.installerYaml).toContain("ManifestType: installer");
    expect(manifests.installerYaml).toContain("InstallerType: portable");
    expect(manifests.installerYaml).toContain("Architecture: x64");
    expect(manifests.installerYaml).toContain(`InstallerUrl: ${url}`);
    expect(manifests.installerYaml).toContain(`InstallerSha256: ${SHA.toUpperCase()}`);
    expect(manifests.installerYaml).toContain("- neuronpool");
    expect(manifests.installerYaml).toContain(WINGET_WINDOWS_ASSET);

    expect(manifests.localeYaml).toContain("ManifestType: defaultLocale");
    expect(manifests.localeYaml).toContain("PackageName: NeuronPool");
    expect(manifests.localeYaml).toContain("Publisher: Danny Mota");
    expect(manifests.localeYaml).toContain("License: MIT");
    expect(manifests.localeYaml).toContain("Moniker: neuronpool");
    expect(manifests.localeYaml).toContain("https://github.com/dannymota/neuronpool/releases/tag/v0.2.0");
  });

  it("accepts a caller-supplied URL and does not fetch it", () => {
    const manifests = renderWingetManifests({
      version: "0.2.0",
      windowsX64: { url: "https://example.test/neuronpool-windows-x64.exe", sha256: SHA },
    });
    expect(manifests.installerYaml).toContain("https://example.test/neuronpool-windows-x64.exe");
    expect(manifests.installerYaml).not.toContain("github.com/dannymota/neuronpool/releases");
  });

  it("rejects a URL that is not the windows-x64 asset", () => {
    expect(() =>
      renderWingetManifests({
        version: "0.2.0",
        windowsX64: { url: "https://example.test/neuronpool-linux-x64", sha256: SHA },
      }),
    ).toThrow(/neuronpool-windows-x64\.exe/);
  });

  it("CLI writes the winget-pkgs layout under --out-dir", () => {
    const dest = path.join(os.tmpdir(), "winget-manifest-unused");
    const written: Record<string, string> = {};
    const result = runRenderWingetManifest({
      argv: ["--version", "0.2.0", "--windows-x64-sha256", SHA, "--out-dir", dest],
      stdout: () => {},
      writeFile: (file, body) => {
        written[file] = body;
      },
    });
    expect(result.code).toBe(0);
    const paths = wingetManifestPaths("0.2.0");
    expect(written[path.join(dest, paths.version)]).toContain("ManifestType: version");
    expect(written[path.join(dest, paths.installer)]).toContain("InstallerType: portable");
    expect(written[path.join(dest, paths.locale)]).toContain("PackageLocale: en-US");
    expect(written[path.join(dest, paths.installer)]).toContain(
      defaultReleaseUrl("dannymota/neuronpool", "0.2.0", WINGET_WINDOWS_ASSET),
    );
  });

  it("CLI fails closed without --version or --windows-x64-sha256", () => {
    expect(runRenderWingetManifest({ argv: ["--windows-x64-sha256", SHA], stderr: () => {} }).code).toBe(1);
    expect(runRenderWingetManifest({ argv: ["--version", "0.2.0"], stderr: () => {} }).code).toBe(1);
  });

  it("parseWingetArgs accepts a URL override", () => {
    const parsed = parseWingetArgs([
      "--version",
      "0.3.0",
      "--windows-x64-url",
      "https://mirror.test/neuronpool-windows-x64.exe",
      "--windows-x64-sha256",
      SHA,
    ]);
    expect(parsed.version).toBe("0.3.0");
    expect(parsed.windowsX64).toEqual({
      url: "https://mirror.test/neuronpool-windows-x64.exe",
      sha256: SHA,
    });
  });
});
