import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  BREW_ASSETS,
  BREW_FORMULA_CLASS,
  BREW_TAP,
  defaultReleaseUrl,
  normalizeSha256,
  normalizeVersion,
  parseBrewArgs,
  renderBrewFormula,
  runRenderBrewFormula,
  type BrewArch,
  type RenderBrewFormulaInput,
} from "./render-brew-formula.ts";

const SHA = {
  "darwin-arm64": "aa".repeat(32),
  "linux-x64": "bb".repeat(32),
  "linux-arm64": "cc".repeat(32),
} as const;

function input(over: Partial<RenderBrewFormulaInput> = {}): RenderBrewFormulaInput {
  const version = over.version ?? "0.2.0";
  const repository = over.repository ?? "dannymota/neuronpool";
  return {
    version,
    repository,
    homepage: over.homepage,
    arches: over.arches ?? {
      "darwin-arm64": {
        url: defaultReleaseUrl(repository, version, BREW_ASSETS["darwin-arm64"]),
        sha256: SHA["darwin-arm64"],
      },
      "linux-x64": {
        url: defaultReleaseUrl(repository, version, BREW_ASSETS["linux-x64"]),
        sha256: SHA["linux-x64"],
      },
      "linux-arm64": {
        url: defaultReleaseUrl(repository, version, BREW_ASSETS["linux-arm64"]),
        sha256: SHA["linux-arm64"],
      },
    },
  };
}

describe("render-brew-formula", () => {
  it("normalizes a v-prefixed version and lowercase sha256", () => {
    expect(normalizeVersion("v0.2.0")).toBe("0.2.0");
    expect(normalizeSha256(SHA["darwin-arm64"].toUpperCase())).toBe(SHA["darwin-arm64"]);
  });

  it("renders a binary-only formula with per-arch URLs and sha256", () => {
    const formula = renderBrewFormula(input());
    expect(formula).toContain(`class ${BREW_FORMULA_CLASS} < Formula`);
    expect(formula).toContain('version "0.2.0"');
    expect(formula).toContain('license "MIT"');
    expect(formula).toContain("using: :nounzip");
    expect(formula).toContain("on_macos");
    expect(formula).toContain("on_linux");
    expect(formula).toContain("on_arm");
    expect(formula).toContain("on_intel");
    expect(formula).toContain(
      "https://github.com/dannymota/neuronpool/releases/download/v0.2.0/neuronpool-darwin-arm64",
    );
    expect(formula).toContain(
      "https://github.com/dannymota/neuronpool/releases/download/v0.2.0/neuronpool-linux-x64",
    );
    expect(formula).toContain(
      "https://github.com/dannymota/neuronpool/releases/download/v0.2.0/neuronpool-linux-arm64",
    );
    expect(formula).toContain(`sha256 "${SHA["darwin-arm64"]}"`);
    expect(formula).toContain(`sha256 "${SHA["linux-x64"]}"`);
    expect(formula).toContain(`sha256 "${SHA["linux-arm64"]}"`);
    expect(formula).toContain('bin.install binary => "neuronpool"');
    expect(formula).toContain(`brew install ${BREW_TAP}/neuronpool`);
    expect(formula).toContain('assert_match version.to_s, shell_output("#{bin}/neuronpool --version")');
    expect(formula).not.toMatch(/system ["']make/);
    expect(formula).not.toMatch(/depends_on ["'](go|rust|cmake|node)["']/);
    expect(formula).not.toContain("git clone");
  });

  it("accepts caller-supplied URLs and does not fetch them", () => {
    const formula = renderBrewFormula(
      input({
        arches: {
          "darwin-arm64": {
            url: "https://example.test/neuronpool-darwin-arm64",
            sha256: SHA["darwin-arm64"],
          },
          "linux-x64": { url: "https://example.test/neuronpool-linux-x64", sha256: SHA["linux-x64"] },
          "linux-arm64": {
            url: "https://example.test/neuronpool-linux-arm64",
            sha256: SHA["linux-arm64"],
          },
        },
      }),
    );
    expect(formula).toContain("https://example.test/neuronpool-darwin-arm64");
    expect(formula).not.toContain("github.com/dannymota/neuronpool/releases");
  });

  it("rejects a sha256 that is not 64 hex chars", () => {
    expect(() =>
      renderBrewFormula(
        input({
          arches: {
            "darwin-arm64": { url: defaultReleaseUrl("dannymota/neuronpool", "0.2.0", BREW_ASSETS["darwin-arm64"]), sha256: "deadbeef" },
            "linux-x64": { url: defaultReleaseUrl("dannymota/neuronpool", "0.2.0", BREW_ASSETS["linux-x64"]), sha256: SHA["linux-x64"] },
            "linux-arm64": { url: defaultReleaseUrl("dannymota/neuronpool", "0.2.0", BREW_ASSETS["linux-arm64"]), sha256: SHA["linux-arm64"] },
          },
        }),
      ),
    ).toThrow(/sha256/);
  });

  it("rejects a URL that does not name the release asset", () => {
    expect(() =>
      renderBrewFormula(
        input({
          arches: {
            "darwin-arm64": { url: "https://example.test/wrong-name", sha256: SHA["darwin-arm64"] },
            "linux-x64": { url: defaultReleaseUrl("dannymota/neuronpool", "0.2.0", BREW_ASSETS["linux-x64"]), sha256: SHA["linux-x64"] },
            "linux-arm64": { url: defaultReleaseUrl("dannymota/neuronpool", "0.2.0", BREW_ASSETS["linux-arm64"]), sha256: SHA["linux-arm64"] },
          },
        }),
      ),
    ).toThrow(/neuronpool-darwin-arm64/);
  });

  it("CLI writes the formula when --out is set and fills default URLs", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "brew-formula-"));
    const dest = path.join(dir, "Formula", "neuronpool.rb");
    const written: Record<string, string> = {};
    const result = runRenderBrewFormula({
      argv: [
        "--version",
        "v0.2.0",
        "--darwin-arm64-sha256",
        SHA["darwin-arm64"],
        "--linux-x64-sha256",
        SHA["linux-x64"],
        "--linux-arm64-sha256",
        SHA["linux-arm64"],
        "--out",
        dest,
      ],
      stdout: () => {},
      writeFile: (file, body) => {
        written[file] = body;
      },
    });
    expect(result.code).toBe(0);
    expect(result.outPath).toBe(dest);
    expect(written[dest]).toContain('version "0.2.0"');
    expect(written[dest]).toContain(BREW_ASSETS["darwin-arm64"]);
    for (const arch of Object.keys(BREW_ASSETS) as BrewArch[]) {
      expect(written[dest]).toContain(defaultReleaseUrl("dannymota/neuronpool", "0.2.0", BREW_ASSETS[arch]));
    }
  });

  it("CLI fails closed without --version or a sha256", () => {
    const missingVersion = runRenderBrewFormula({
      argv: ["--darwin-arm64-sha256", SHA["darwin-arm64"]],
      stderr: () => {},
    });
    expect(missingVersion.code).toBe(1);

    const missingSha = runRenderBrewFormula({
      argv: ["--version", "0.2.0", "--darwin-arm64-sha256", SHA["darwin-arm64"]],
      stderr: () => {},
    });
    expect(missingSha.code).toBe(1);
  });

  it("parseBrewArgs understands per-arch url overrides", () => {
    const parsed = parseBrewArgs([
      "--version",
      "0.3.1",
      "--linux-x64-url",
      "https://mirror.test/neuronpool-linux-x64",
      "--linux-x64-sha256",
      SHA["linux-x64"],
    ]);
    expect(parsed.version).toBe("0.3.1");
    expect(parsed.arches["linux-x64"]).toEqual({
      url: "https://mirror.test/neuronpool-linux-x64",
      sha256: SHA["linux-x64"],
    });
  });
});
