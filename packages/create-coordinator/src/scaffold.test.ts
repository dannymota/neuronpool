import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { parseArgs } from "./args";
import { provisionCloudflare, type CommandRunner } from "./provision";
import { run } from "./run";
import { findRepoRoot, scaffold } from "./scaffold";

const pkgRoot = fileURLToPath(new URL("..", import.meta.url));
const repoRoot = resolve(pkgRoot, "../..");

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "create-coordinator-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function stripJsonc(text: string): string {
  return text.replace(/^\s*\/\/.*$/gm, "").trim();
}

describe("create-neuronpool-coordinator scaffolder", () => {
  it("finds the neuronpool repo root from this package", () => {
    expect(findRepoRoot(pkgRoot)).toBe(repoRoot);
  });

  it("writes wrangler.jsonc, env template, migrations pointer, and README to a temp dir", () => {
    const out = tempDir();
    const result = scaffold({
      outDir: out,
      accountId: "acct_0123456789abcdef0123456789abcd",
      region: "eu",
      domain: "coord.example.com",
      repoRoot,
    });

    expect(result.files.sort()).toEqual(["README.md", "wrangler.jsonc"]);
    expect(result.regionHint).toBe("weur");
    expect(result.appUrl).toBe("https://coord.example.com");

    const wrangler = readFileSync(join(out, "wrangler.jsonc"), "utf8");
    const cfg = JSON.parse(stripJsonc(wrangler)) as {
      account_id: string;
      name: string;
      main: string;
      build: { cwd: string };
      assets: { directory: string };
      vars: { APP_URL: string; AIR_GAPPED: string; APP_NAME: string };
      d1_databases: Array<{ binding: string; database_name: string; database_id: string; migrations_dir: string }>;
      kv_namespaces: Array<{ binding: string; id: string }>;
      r2_buckets: Array<{ binding: string; bucket_name: string }>;
      durable_objects: { bindings: Array<{ name: string; class_name: string }> };
    };

    expect(cfg.account_id).toBe("acct_0123456789abcdef0123456789abcd");
    expect(cfg.name).toBe("neuronpool");
    expect(cfg.main.replaceAll("\\", "/")).toMatch(/apps\/coordinator\/src\/index\.ts$/);
    expect(cfg.vars.APP_URL).toBe("https://coord.example.com");
    expect(cfg.vars.AIR_GAPPED).toBe("0");
    expect(cfg.d1_databases[0]?.binding).toBe("DB");
    expect(cfg.d1_databases[0]?.migrations_dir.replaceAll("\\", "/")).toMatch(/migrations$/);
    expect(cfg.kv_namespaces.map((n) => n.binding).sort()).toEqual(["CANARY_KV", "STATS_KV"]);
    expect(cfg.r2_buckets).toEqual([
      { binding: "LOGPROBS", bucket_name: "neuronpool-logprobs" },
      { binding: "FILES", bucket_name: "neuronpool-files" },
    ]);
    expect(cfg.durable_objects.bindings.map((b) => b.name).sort()).toEqual(["ACCOUNT_LOCK", "COMPUTER_LINK", "JOB_BRIDGE", "TRAINING_ROOM"]);

    const hosted = JSON.parse(readFileSync(join(repoRoot, "wrangler.jsonc"), "utf8")) as typeof cfg;
    expect(Object.keys(cfg).sort()).toEqual(Object.keys(hosted).filter((key) => key !== "$schema").sort());
    expect(wrangler).not.toContain(hosted.account_id);
    for (const id of [hosted.d1_databases[0]!.database_id, ...hosted.kv_namespaces.map((n) => n.id)]) expect(wrangler).not.toContain(id);
    for (const file of [cfg.main, cfg.assets.directory.replace(/\/dist$/, ""), cfg.d1_databases[0]!.migrations_dir, cfg.build.cwd]) expect(existsSync(resolve(out, file)), file).toBe(true);
    expect(readFileSync(join(out, "README.md"), "utf8")).toContain("npx wrangler d1 migrations apply neuronpool-db --remote");
  });

  it("honours --air-gapped, custom name, and an already-qualified domain URL", () => {
    const out = tempDir();
    const result = scaffold({
      outDir: out,
      accountId: "acct_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      region: "wnam",
      domain: "http://localhost:8787",
      name: "acme-coord",
      airGapped: true,
      repoRoot,
    });
    expect(result.appUrl).toBe("http://localhost:8787");
    const cfg = JSON.parse(stripJsonc(readFileSync(join(out, "wrangler.jsonc"), "utf8"))) as {
      name: string;
      vars: { AIR_GAPPED: string; APP_URL: string };
      d1_databases: Array<{ database_name: string }>;
      r2_buckets: Array<{ bucket_name: string }>;
    };
    expect(cfg.name).toBe("acme-coord");
    expect(cfg.vars.AIR_GAPPED).toBe("1");
    expect(cfg.vars.APP_URL).toBe("http://localhost:8787");
    expect(cfg.d1_databases[0]?.database_name).toBe("acme-coord-db");
    expect(cfg.r2_buckets[0]?.bucket_name).toBe("acme-coord-logprobs");
  });
});

describe("create-neuronpool-coordinator args", () => {
  it("parses account, region, domain, and out dir", () => {
    const parsed = parseArgs([
      "my-coord",
      "--account",
      "acct_1",
      "--region",
      "apac",
      "--domain",
      "np.example.org",
      "--air-gapped",
      "--yes",
    ]);
    expect(parsed.out).toBe("my-coord");
    expect(parsed.account).toBe("acct_1");
    expect(parsed.region).toBe("apac");
    expect(parsed.domain).toBe("np.example.org");
    expect(parsed.airGapped).toBe(true);
    expect(parsed.yes).toBe(true);
    expect(parsed.help).toBe(false);
  });

  it("rejects an unknown region", () => {
    expect(() => parseArgs(["--region", "mars", "--yes"])).toThrow(/region/i);
  });
});

describe("create-neuronpool-coordinator CLI", () => {
  it("--help prints the bin name and the three prompts", async () => {
    const logs: string[] = [];
    const code = await run(["--help"], { log: (m) => logs.push(m), error: () => {} });
    expect(code).toBe(0);
    const out = logs.join("\n");
    expect(out).toContain("--account");
    expect(out).toContain("--region");
    expect(out).toContain("--domain");
  });

  it("--yes without account/region/domain fails closed", async () => {
    const errs: string[] = [];
    const code = await run(["--yes"], { log: () => {}, error: (m) => errs.push(m) });
    expect(code).toBe(2);
    expect(errs.join("\n")).toMatch(/account|region|domain/i);
  });

  it("non-interactive flags write the scaffold into --out", async () => {
    const out = tempDir();
    const logs: string[] = [];
    const code = await run(
      [
        "--yes",
        "--out",
        out,
        "--account",
        "acct_ffffffffffffffffffffffffffffffff",
        "--region",
        "enam",
        "--domain",
        "pool.internal",
      ],
      { log: (m) => logs.push(m), error: () => {} },
    );
    expect(code).toBe(0);
    expect(readFileSync(join(out, "wrangler.jsonc"), "utf8")).toContain("acct_ffffffffffffffffffffffffffffffff");
    expect(logs.join("\n")).toContain("wrangler.jsonc");
  });
});

describe("create-neuronpool-coordinator wrangler provision", () => {
  it("creates D1/KV/R2, applies migrations, and deploys via wrangler", async () => {
    const out = tempDir();
    scaffold({
      outDir: out,
      accountId: "acct_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      region: "weur",
      domain: "coord.example.com",
      repoRoot,
    });

    const calls: string[][] = [];
    const runCmd: CommandRunner = async (argv) => {
      calls.push(argv);
      const joined = argv.join(" ");
      if (joined.includes("d1 create")) {
        return {
          code: 0,
          stdout: '{ "d1_databases": [{ "binding": "neuronpool_db", "database_name": "neuronpool-db", "database_id": "11111111-1111-1111-1111-111111111111" }] }',
          stderr: "",
        };
      }
      if (joined.includes("namespace create STATS_KV")) {
        return { code: 0, stdout: 'id = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"\n', stderr: "" };
      }
      if (joined.includes("namespace create CANARY_KV")) {
        return { code: 0, stdout: '"id": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"\n', stderr: "" };
      }
      return { code: 0, stdout: "", stderr: "" };
    };

    const result = await provisionCloudflare({ outDir: out, regionHint: "weur", name: "neuronpool", run: runCmd });
    expect(result.databaseId).toBe("11111111-1111-1111-1111-111111111111");
    expect(result.statsKvId).toBe("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    expect(result.canaryKvId).toBe("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");

    const flat = calls.map((c) => c.join(" "));
    expect(flat.some((c) => c.includes("d1 create") && c.includes("--location") && c.includes("weur"))).toBe(true);
    expect(flat.some((c) => c.includes("kv namespace create STATS_KV"))).toBe(true);
    expect(flat.some((c) => c.includes("kv namespace create CANARY_KV"))).toBe(true);
    expect(flat.some((c) => c.includes("r2 bucket create"))).toBe(true);
    expect(flat.some((c) => c.includes("d1 migrations apply") && c.includes("--remote"))).toBe(true);
    expect(flat.some((c) => /(^| )deploy( |$)/.test(c))).toBe(true);

    const wrangler = readFileSync(join(out, "wrangler.jsonc"), "utf8");
    expect(wrangler).toContain("11111111-1111-1111-1111-111111111111");
    expect(wrangler).toContain("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    expect(wrangler).toContain("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
  });
});
