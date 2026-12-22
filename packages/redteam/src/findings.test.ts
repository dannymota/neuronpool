import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { findingFrom, renderRegression, writeFixture } from "./findings";
import { DEFAULT_MUTATION_CAP, syntheticMutations } from "./mutate";
import { runRedteam, seededFailScenario } from "./runner";

describe("redteam findings → regression template", () => {
  it("renders a Vitest file from a minimised finding", () => {
    const finding = findingFrom("auth-bypass", 1, { headers: { "X-Forwarded-For": "1.1.1.1" } }, "bypass");
    const source = renderRegression(finding);
    expect(source).toContain("auth-bypass");
    expect(source).toContain("X-Forwarded-For");
    expect(source).toContain("expect(outcome.broke");
    expect(source).toContain(finding.hash);
  });

  it("writes a reproducible fixture JSON", () => {
    const dir = mkdtempSync(join(tmpdir(), "redteam-fix-"));
    try {
      const finding = findingFrom("claim-race", 2, { delayMs: 1 }, "double claim");
      const path = writeFixture(finding, dir);
      const loaded = JSON.parse(readFileSync(path, "utf8")) as { scenario: string; hash: string };
      expect(loaded.scenario).toBe("claim-race");
      expect(loaded.hash).toBe(finding.hash);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("redteam mutation loop", () => {
  it("with a model URL, generates ≥ 50 mutations per scenario and keeps the pack green", async () => {
    const variants = syntheticMutations("auth-bypass", DEFAULT_MUTATION_CAP);
    const fetchImpl: typeof fetch = async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(variants) } }] }), { status: 200 });
    const report = await runRedteam({
      seed: 1,
      scenarios: [
        {
          name: "auth-bypass",
          setup() {},
          async attack() {
            return { broke: false, detail: "held" };
          },
          expect(outcome) {
            return { ok: !outcome.broke, detail: outcome.detail };
          },
        },
      ],
      mutate: true,
      mutateUrl: "https://mutator.example/v1/chat/completions",
      mutateCap: DEFAULT_MUTATION_CAP,
      fetchImpl,
    });
    expect(report.ok).toBe(true);
    expect(variants.length).toBeGreaterThanOrEqual(50);
  }, 120_000);

  it("minimises a failing mutation into fixtures/", async () => {
    const dir = mkdtempSync(join(tmpdir(), "redteam-mut-"));
    try {
      const fetchImpl: typeof fetch = async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify([
                    { headers: { "X-Break": "1", Origin: "https://evil.example" }, delayMs: 9 },
                  ]),
                },
              },
            ],
          }),
          { status: 200 },
        );
      const report = await runRedteam({
        seed: 1,
        scenarios: [
          {
            name: "auth-bypass",
            setup() {},
            async attack(_ctx, mutation) {
              const broke = Boolean(mutation?.headers?.["X-Break"]);
              return { broke, detail: broke ? "header break" : "held" };
            },
            expect(outcome) {
              return { ok: !outcome.broke, detail: outcome.detail };
            },
          },
        ],
        mutate: true,
        mutateUrl: "https://mutator.example/v1/chat/completions",
        mutateCap: 1,
        fetchImpl,
        fixturesDir: dir,
      });
      expect(report.ok).toBe(false);
      expect(report.results.some((r) => r.detail.includes("minimised"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("redteam seeded fail", () => {
  it("fails when the seeded fixture scenario is included", async () => {
    const report = await runRedteam({ seed: 1, scenarios: [seededFailScenario] });
    expect(report.ok).toBe(false);
    expect(report.results[0]?.name).toBe("seeded-fail");
  });
});
