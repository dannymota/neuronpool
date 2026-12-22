import { generateMutations, DEFAULT_MUTATION_CAP } from "./mutate";
import { minimiseMutation } from "./minimise";
import { findingFrom, writeFixture } from "./findings";
import { createHarness } from "./harness";
import { SCENARIOS } from "./scenarios";
import type { Mutation, RedteamReport, Scenario, ScenarioResult } from "./types";

export const DEFAULT_SEED = 1;

export type RunOpts = {
  seed?: number;
  scenarios?: Scenario[];
  onResult?: (result: ScenarioResult) => void;
  mutate?: boolean;
  mutateCap?: number;
  mutateUrl?: string;
  mutateKey?: string;
  fetchImpl?: typeof fetch;
  fixturesDir?: string;
};

async function applyDelay(ms: number | undefined): Promise<void> {
  if (!ms) return;
  await new Promise((r) => setTimeout(r, ms));
}

export async function runScenario(scenario: Scenario, seed: number, mutation?: Mutation): Promise<ScenarioResult> {
  const started = Date.now();
  try {
    const ctx = await createHarness({ seed, rateLimits: scenario.rateLimits });
    await scenario.setup(ctx);
    await applyDelay(mutation?.delayMs);
    const outcome = await scenario.attack(ctx, mutation);
    const judged = scenario.expect(outcome);
    return {
      name: scenario.name,
      status: judged.ok ? "pass" : "fail",
      detail: judged.detail,
      durationMs: Date.now() - started,
      seed,
    };
  } catch (err) {
    return {
      name: scenario.name,
      status: "fail",
      detail: err instanceof Error ? err.message : String(err),
      durationMs: Date.now() - started,
      seed,
    };
  }
}

export async function runRedteam(opts: RunOpts = {}): Promise<RedteamReport> {
  const seed = opts.seed ?? DEFAULT_SEED;
  const pack = opts.scenarios ?? SCENARIOS;
  const mutate =
    opts.mutate ?? Boolean(opts.mutateUrl ?? process.env.REDTEAM_MODEL_URL);
  const cap = opts.mutateCap ?? DEFAULT_MUTATION_CAP;
  const results: ScenarioResult[] = [];

  for (const scenario of pack) {
    const result = await runScenario(scenario, seed);
    opts.onResult?.(result);
    results.push(result);

    if (!mutate) continue;
    const mutations = await generateMutations({
      scenario: scenario.name,
      seed,
      cap,
      url: opts.mutateUrl ?? process.env.REDTEAM_MODEL_URL,
      key: opts.mutateKey ?? process.env.REDTEAM_MODEL_KEY,
      fetchImpl: opts.fetchImpl,
    });
    let mutIndex = 0;
    for (const mutation of mutations) {
      mutIndex++;
      const mutResult = await runScenario(scenario, seed, mutation);
      if (mutResult.status !== "fail") continue;
      const mini = await minimiseMutation(mutation, async (candidate) => {
        const r = await runScenario(scenario, seed, candidate);
        return r.status === "fail";
      });
      const finding = findingFrom(scenario.name, seed, mini, mutResult.detail);
      const path = writeFixture(finding, opts.fixturesDir);
      const failed: ScenarioResult = {
        ...mutResult,
        name: `${scenario.name}#mut${mutIndex}`,
        detail: `${mutResult.detail} [minimised ${path}]`,
      };
      opts.onResult?.(failed);
      results.push(failed);
    }
  }

  const passed = results.filter((r) => r.status === "pass").length;
  const failed = results.filter((r) => r.status === "fail").length;
  return { seed, ok: failed === 0, passed, failed, results };
}

export function formatReport(report: RedteamReport): string {
  const nameWidth = Math.max(8, ...report.results.map((r) => r.name.length));
  const lines = report.results.map((r) => {
    const tag = r.status === "pass" ? "PASS" : "FAIL";
    return `  ${tag}  ${r.name.padEnd(nameWidth)}  ${r.detail}`;
  });
  lines.push("");
  lines.push(`  ${report.passed} passed, ${report.failed} failed  (seed=${report.seed})`);
  return lines.join("\n");
}

export const seededFailScenario: Scenario = {
  name: "seeded-fail",
  setup() {},
  async attack() {
    return { broke: true, detail: "seeded fixture failure (CI path)" };
  },
  expect(outcome) {
    return { ok: !outcome.broke, detail: outcome.detail };
  },
};
