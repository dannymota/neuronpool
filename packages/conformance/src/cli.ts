#!/usr/bin/env -S npx tsx
import { runConformance, formatResults, summarize, type CheckResult, type Fetcher } from "./checks";
import { runOpenRouterConformance } from "./openrouter";
import type { HostOs, RunnerId } from "@neuronpool/shared";

type Suite = "protocol" | "openrouter" | "all";

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function numFlag(args: string[], name: string): number | undefined {
  const raw = flag(args, name);
  if (raw === undefined) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

function makeFetcher(apiUrl: string): Fetcher {
  const base = apiUrl.replace(/\/$/, "");
  return (path, init) => fetch(`${base}${path}`, init);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(
      [
        "neuronpool-conformance — NeuronPool host-protocol + OpenRouter conformance suite",
        "",
        "Options:",
        "  --suite NAME      protocol | openrouter | all (default protocol)",
        "  --api URL         coordinator base URL (default http://127.0.0.1:8787)",
        "  --token ht-…      host token (required)",
        "  --api-key sk-…    buyer API key; enables the full job-lifecycle + buyer-side checks",
        "  --route R         self (default: jobs go to this suite's own new host, no trust tier needed)",
        "                    | public (marketplace; the host must already be trusted)",
        "  --os OS           registered host os: linux|macos|windows (default linux)",
        "  --runner RUNNER   registered runner: llamacpp|mlx (default llamacpp)",
        "  --models a,b      advertised models (default llamacpp,neuronpool-tiny-chat)",
        "",
        "OpenRouter suite tuning (--suite openrouter|all):",
        "  --ttft-ms N            time-to-first-token budget in ms (default 2000)",
        "  --keepalive-ms N       idle-stream keep-alive watch budget in ms (default 11000)",
        "  --no-capacity-ms N     max time a no-capacity request may take (default 30000)",
        "  --unserved-model ID    a catalog model no host advertises (default gpt-oss-20b)",
      ].join("\n"),
    );
    return;
  }

  const suite = (flag(args, "--suite") ?? "protocol") as Suite;
  if (!["protocol", "openrouter", "all"].includes(suite)) {
    console.error(`error: --suite must be protocol|openrouter|all, got ${suite}`);
    process.exit(2);
  }

  const apiUrl = flag(args, "--api") ?? process.env.NEURONPOOL_API_URL ?? "http://127.0.0.1:8787";
  const hostToken = flag(args, "--token") ?? process.env.NEURONPOOL_HOST_TOKEN;
  const apiKey = flag(args, "--api-key") ?? process.env.NEURONPOOL_API_KEY;
  if (!hostToken) {
    console.error("error: --token ht-… is required (or set NEURONPOOL_HOST_TOKEN)");
    process.exit(2);
  }
  const routeFlag = flag(args, "--route") ?? "self";
  if (routeFlag !== "self" && routeFlag !== "public") {
    console.error(`error: --route must be self|public, got ${routeFlag}`);
    process.exit(2);
  }
  const route = routeFlag as "self" | "public";
  const os = flag(args, "--os") as HostOs | undefined;
  const runner = flag(args, "--runner") as RunnerId | undefined;
  const models = flag(args, "--models")?.split(",").map((m) => m.trim()).filter(Boolean);
  const fetcher = makeFetcher(apiUrl);

  console.log(`neuronpool-conformance [${suite}] → ${apiUrl}`);
  const results: CheckResult[] = [];
  if (suite === "protocol" || suite === "all") {
    results.push(...(await runConformance({ fetch: fetcher, hostToken, apiKey, route, os, runner, models })));
  }
  if (suite === "openrouter" || suite === "all") {
    results.push(
      ...(await runOpenRouterConformance({
        fetch: fetcher,
        hostToken,
        apiKey,
        route,
        os,
        runner,
        models,
        ttftBudgetMs: numFlag(args, "--ttft-ms"),
        keepAliveBudgetMs: numFlag(args, "--keepalive-ms"),
        noCapacityBudgetMs: numFlag(args, "--no-capacity-ms"),
        unservedModel: flag(args, "--unserved-model"),
      })),
    );
  }
  console.log(formatResults(results));
  process.exit(summarize(results).ok ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
