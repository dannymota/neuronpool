import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { SCENARIOS } from "./scenarios";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const CLI = path.join(ROOT, "packages/redteam/src/cli.ts");

describe("redteam cli entry point", () => {
  it("--list runs under bare tsx (bin/shebang path) without --import md-register", () => {
    const res = spawnSync(process.execPath, ["--import", "tsx", CLI, "--list"], { cwd: ROOT, encoding: "utf8" });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout.trim().split("\n")).toEqual(SCENARIOS.map((s) => s.name));
  });
});
