import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AGENT_VERSION, computeBuildHash, DEV_BUILD, versionLine } from "./build";

const encoder = new TextEncoder();

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

describe("computeBuildHash", () => {
  it("reports 'dev' for a source/tsx run (argv points at a .ts entry)", () => {
    const hash = computeBuildHash({
      env: {},
      execPath: "/usr/bin/node",
      argv: ["/usr/bin/node", "/repo/packages/host-agent/src/cli.ts", "serve"],
    });
    expect(hash).toBe(DEV_BUILD);
    expect(hash).toBe("dev");
  });

  it("honours an injected NEURONPOOL_BUILD_HASH (CI stamps the blessed hash)", () => {
    const hash = computeBuildHash({
      env: { NEURONPOOL_BUILD_HASH: "  deadbeef  " },
      execPath: "/opt/neuronpool/neuronpool",
      argv: ["/opt/neuronpool/neuronpool"],
    });
    expect(hash).toBe("deadbeef");
  });

  it("hashes the packaged executable when running as a single-file binary", () => {
    const bytes = encoder.encode("fake-single-file-binary-contents");
    const execPath = "/opt/neuronpool/neuronpool";
    const hash = computeBuildHash({
      env: {},
      execPath,
      argv: [execPath],
      readFile: (p) => {
        expect(p).toBe(execPath);
        return bytes;
      },
    });
    expect(hash).toBe(sha256Hex(bytes));
    expect(hash).toHaveLength(64);
  });

  it("treats argv[1] equal to the executable as a packaged run", () => {
    const bytes = encoder.encode("bun-compiled");
    const execPath = "/opt/neuronpool/neuronpool";
    const hash = computeBuildHash({
      env: {},
      execPath,
      argv: [execPath, execPath, "--version"],
      readFile: () => bytes,
    });
    expect(hash).toBe(sha256Hex(bytes));
  });

  it("falls back to 'dev' when the executable cannot be read", () => {
    const hash = computeBuildHash({
      env: {},
      execPath: "/opt/neuronpool/neuronpool",
      argv: ["/opt/neuronpool/neuronpool"],
      readFile: () => {
        throw new Error("EACCES");
      },
    });
    expect(hash).toBe(DEV_BUILD);
  });
});

describe("versionLine", () => {
  it("prints the agent version and build hash", () => {
    const line = versionLine({
      env: {},
      execPath: "/usr/bin/node",
      argv: ["/usr/bin/node", "/repo/src/cli.ts", "--version"],
    });
    expect(line).toBe(`neuronpool ${AGENT_VERSION} build=dev`);
  });

  it("prints the injected build hash for a release build", () => {
    const line = versionLine({ env: { NEURONPOOL_BUILD_HASH: "abc123" }, argv: [], execPath: "/opt/np" });
    expect(line).toBe(`neuronpool ${AGENT_VERSION} build=abc123`);
  });
});
