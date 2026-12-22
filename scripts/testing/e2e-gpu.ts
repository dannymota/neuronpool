#!/usr/bin/env npx tsx
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type GpuVendor = "nvidia" | "amd" | "apple" | "none";

export type GpuProbe = {
  nvidiaSmi: boolean;
  rocmSmi: boolean;
  driPresent: boolean;
  runpodKey: boolean;
  vendor: GpuVendor;
  localGpu: boolean;
  canRunHere: boolean;
  blockedReason: string | null;
};

export type ProbeOverrides = {
  env?: NodeJS.ProcessEnv;
  nvidiaSmi?: boolean;
  rocmSmi?: boolean;
  driPresent?: boolean;
  darwin?: boolean;
};

function commandOk(bin: string, args: string[]): boolean {
  const result = spawnSync(bin, args, { encoding: "utf8", timeout: 5_000 });
  return result.status === 0;
}

export function probeGpu(opts: ProbeOverrides = {}): GpuProbe {
  const env = opts.env ?? process.env;
  const nvidiaSmi = opts.nvidiaSmi ?? commandOk("nvidia-smi", ["-L"]);
  const rocmSmi = opts.rocmSmi ?? commandOk("rocm-smi", []);
  const driPresent = opts.driPresent ?? existsSync("/dev/dri");
  const darwin = opts.darwin ?? process.platform === "darwin";
  const runpodKey = Boolean(env.RUNPOD_API_KEY && env.RUNPOD_API_KEY.trim().length > 0);

  let vendor: GpuVendor = "none";
  if (nvidiaSmi) vendor = "nvidia";
  else if (rocmSmi) vendor = "amd";
  else if (darwin) vendor = "apple";

  const localGpu = vendor !== "none";
  const canRunHere = localGpu;
  let blockedReason: string | null = null;
  if (!canRunHere && runpodKey) {
    blockedReason =
      "RUNPOD_API_KEY is set but this box has no GPU. SSH onto a CUDA/Vulkan pod and run scripts/testing/e2e-gpu.sh there. This script does not create or bill pods.";
  } else if (!canRunHere) {
    blockedReason =
      "No local GPU (nvidia-smi / rocm-smi / Metal) and RUNPOD_API_KEY unset. CPU llama.cpp is not a substitute.";
  }

  return {
    nvidiaSmi,
    rocmSmi,
    driPresent,
    runpodKey,
    vendor,
    localGpu,
    canRunHere,
    blockedReason,
  };
}

export function gpuE2eExitCode(probe: GpuProbe): number {
  return probe.canRunHere ? 0 : 2;
}

function main(argv = process.argv.slice(2)): number {
  if (argv.includes("-h") || argv.includes("--help")) {
    process.stdout.write("usage: npx tsx scripts/testing/e2e-gpu.ts [--json]\n");
    return 0;
  }
  const probe = probeGpu();
  if (argv.includes("--json")) {
    process.stdout.write(`${JSON.stringify(probe, null, 2)}\n`);
  } else {
    process.stdout.write(
      `vendor=${probe.vendor} localGpu=${probe.localGpu} nvidiaSmi=${probe.nvidiaSmi} rocmSmi=${probe.rocmSmi} dri=${probe.driPresent} runpodKey=${probe.runpodKey}\n`,
    );
    if (probe.blockedReason) process.stderr.write(`${probe.blockedReason}\n`);
  }
  return gpuE2eExitCode(probe);
}

const isMain = Boolean(process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url));
if (isMain) {
  process.exit(main());
}
