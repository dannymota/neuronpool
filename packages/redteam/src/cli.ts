#!/usr/bin/env -S npx tsx
import { writeFileSync } from "node:fs";
import { register } from "node:module";

register("./md-loader.mjs", import.meta.url);
const { formatReport, runRedteam, seededFailScenario } = await import("./runner");
const { SCENARIOS } = await import("./scenarios");

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(
      [
        "neuronpool-redteam — adversarial scenario pack (local coordinator + mock host)",
        "",
        "Options:",
        "  --seed N          RNG seed (default 1)",
        "  --scenario NAME   run a single scenario by name",
        "  --json PATH       write the JSON report to PATH",
        "  --list            print scenario names and exit",
        "  --seeded-fail     include the synthetic FAIL used to test CI issue opening",
      ].join("\n"),
    );
    return;
  }
  if (args.includes("--list")) {
    for (const s of SCENARIOS) console.log(s.name);
    return;
  }

  const seedRaw = flag(args, "--seed");
  const seed = seedRaw !== undefined ? Number(seedRaw) : undefined;
  if (seedRaw !== undefined && !Number.isFinite(seed)) {
    console.error("error: --seed must be a number");
    process.exit(2);
  }
  const only = flag(args, "--scenario");
  let pack = only ? SCENARIOS.filter((s) => s.name === only) : [...SCENARIOS];
  if (only && pack.length === 0) {
    console.error(`error: unknown scenario ${only}`);
    process.exit(2);
  }
  if (args.includes("--seeded-fail")) pack = [...pack, seededFailScenario];

  console.log(`neuronpool-redteam  scenarios=${pack.length}  seed=${seed ?? 1}`);
  const report = await runRedteam({ seed, scenarios: pack });
  console.log(formatReport(report));

  const jsonPath = flag(args, "--json");
  if (jsonPath) writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`);

  process.exit(report.ok ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
