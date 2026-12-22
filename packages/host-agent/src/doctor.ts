import os from "node:os";
import { spawnSync } from "node:child_process";
import { NeuronpoolClient } from "./client";
import type { HostConfig } from "./config";
import { probeTpm, type TpmStatus } from "./attest/tpm";
import { detectHardware, formatGpu, type ExecFn, type HardwareSummary } from "./hardware";
import {
  formatGpuLayers,
  isGpuLlamaBackend,
  llamaServerBinName,
  openaiAvailable,
  pathLookupCommand,
  readLlamaBackend,
  layersFor,
  resolveLlamaBin,
  resolveMlxLaunch,
  resolveRunnerId,
  UNSUPPORTED_HOST_MESSAGE,
  type BackendRunnerId,
  type LlamaBackendInfo,
} from "./runner";
import type { InferenceRunner } from "./runner";
import { OLLAMA_DEFAULT_URL, OllamaRunner, resolveOllamaBin } from "./runners/ollama";
import { detectCudaGpuCount, resolveVllmBin, VllmRunner } from "./runners/vllm";

function readable<T>(read: () => T): T | null {
  try {
    return read();
  } catch {
    return null;
  }
}

const oneLine = (error: unknown): string => (error instanceof Error ? error.message : String(error)).split("\n")[0]!.slice(0, 300);

const MODELS_TRIED = 3;

export async function engineAnswerCheck(engine: Pick<InferenceRunner, "id" | "models" | "complete">): Promise<string[]> {
  const models = await engine.models();
  if (models.length === 0) return [`warn: ${engine.id} has no model to share, so this computer gets no questions`];
  const lines: string[] = [];
  for (const model of models.slice(0, MODELS_TRIED)) {
    try {
      const answer = await engine.complete({ model, messages: [{ role: "user", content: "Say hi." }], max_tokens: 1 });
      if (answer.logprobs && answer.logprobs.length > 0) lines.push(`ok: ${engine.id} answers for ${model}`);
      else lines.push(`warn: ${engine.id} answers for ${model} without word scores, so answers can't be checked and this computer gets pool questions only`);
    } catch (error) {
      lines.push(`warn: ${engine.id} couldn't answer for ${model} (${error instanceof Error ? error.message : String(error)})`);
    }
  }
  return lines;
}
import { idleSeconds } from "./idle";
import { looksLikeNetworkError, unreachableCopy } from "./reach";
import { gateFromConfig, managesModels, servingCopy } from "./serve";
import { hadKeys, KeysProblem, loadKeys } from "./keys";
import { listInstalled, modelsDir } from "./models";
import { EngineStore, type Engine } from "./engine";

export function apiHealthCopy(err: unknown, apiUrl: string): string {
  if (looksLikeNetworkError(err)) return unreachableCopy(err, apiUrl);
  return `NeuronPool at ${apiUrl} isn't working right now. Try again later.`;
}

async function signInLine(cfg: HostConfig, client: Pick<NeuronpoolClient, "hosts">): Promise<string> {
  try {
    const { hosts } = await client.hosts();
    if (!cfg.hostId) return "ok: signed in";
    const here = hosts.find((host) => host.id === cfg.hostId);
    return !here || here.revoked_at ? "fail: this computer was removed from your account. Run neuronpool login, then neuronpool serve." : "ok: signed in";
  } catch (error) {
    return /^hosts 401\b/.test(error instanceof Error ? error.message : "") ? "fail: this computer is signed out. Run: neuronpool login" : "note: the sign-in couldn't be checked";
  }
}

export async function doctor(
  cfg: HostConfig,
  platform = process.platform,
  opts: {
    hardware?: HardwareSummary;
    idleSeconds?: number | null;
    now?: Date;
    tpm?: TpmStatus | null;
    exec?: ExecFn;
    llamaBackend?: LlamaBackendInfo | null;
    engine?: Engine | null;
    held?: string | null;
    client?: Pick<NeuronpoolClient, "health" | "hosts">;
  } = {},
): Promise<{ ok: boolean; lines: string[] }> {
  const lines: string[] = [];
  let ok = true;
  lines.push(`os=${platform} arch=${process.arch} hostname=${os.hostname()}`);
  if (platform !== "linux" && platform !== "darwin" && platform !== "win32") {
    ok = false;
    lines.push(`fail: ${UNSUPPORTED_HOST_MESSAGE}`);
  }
  if (!cfg.hostToken) {
    ok = false;
    lines.push("fail: not signed in. Run: neuronpool login");
  }
  const client = opts.client ?? new NeuronpoolClient(cfg);
  try {
    await client.health();
    lines.push(`ok: NeuronPool answers at ${cfg.apiUrl}`);
    if (cfg.hostToken) {
      const line = await signInLine(cfg, client);
      if (line.startsWith("fail:")) ok = false;
      lines.push(line);
    }
  } catch (err) {
    ok = false;
    lines.push(`fail: ${apiHealthCopy(err, cfg.apiUrl)}`);
  }

  try {
    if (loadKeys()) lines.push("ok: security keys");
    else if (hadKeys()) {
      ok = false;
      lines.push("fail: this computer's security keys are gone. Run neuronpool keys new.");
    }
  } catch (err) {
    ok = false;
    lines.push(err instanceof KeysProblem ? `fail: ${err.message}` : `fail: this computer's security keys couldn't be read (${oneLine(err)})`);
  }

  let runnerId: BackendRunnerId | undefined;
  try {
    runnerId = managesModels() ? "llamacpp" : resolveRunnerId(platform, process.env.NEURONPOOL_RUNNER);
    lines.push(`ok: engine type ${runnerId}`);
  } catch (err) {
    ok = false;
    lines.push(`fail: ${oneLine(err)}`);
  }

  if (runnerId === "mlx") {
    const mlxUrl = process.env.NEURONPOOL_MLX_URL ?? "http://127.0.0.1:8080";
    if (await openaiAvailable(mlxUrl)) {
      lines.push(`ok: mlx_lm.server at ${mlxUrl}`);
      lines.push(
        "note: on this kind of Mac, pool requests always work; network requests can pause for up to an hour while this computer is re-checked",
      );
    } else if (process.env.NEURONPOOL_MOCK_INFERENCE === "1") {
      lines.push("warn: mlx_lm.server missing; NEURONPOOL_MOCK_INFERENCE=1 fallback enabled");
    } else {
      ok = false;
      lines.push(
        `fail: no MLX server answers at ${mlxUrl}. Start it there, or set NEURONPOOL_MLX_URL to where it runs.`,
      );
    }
    const launch = resolveMlxLaunch();
    if (launch) lines.push(`ok: mlx launch ${launch.cmd} ${launch.prefixArgs.join(" ")}`.trim());
    else lines.push("note: mlx_lm.server not on PATH (OK if a server is already running)");
  } else if (runnerId === "llamacpp") {
    const llamaUrl = process.env.NEURONPOOL_LLAMA_URL ?? "http://127.0.0.1:8080";
    const engine = process.env.NEURONPOOL_LLAMA_URL ? null : opts.engine === undefined ? new EngineStore({ product: "text", platform, gpus: [] }).saved() : opts.engine;
    if (await openaiAvailable(llamaUrl)) {
      lines.push(`ok: llama.cpp server at ${llamaUrl}`);
    } else if (engine) {
      lines.push(`ok: engine ${engine.tag ?? "installed"}`);
    } else if (process.env.NEURONPOOL_MOCK_INFERENCE === "1") {
      lines.push("warn: llama.cpp missing; NEURONPOOL_MOCK_INFERENCE=1 fallback enabled");
    } else if (process.env.NEURONPOOL_LLAMA_URL) {
      ok = false;
      lines.push(`fail: no llama.cpp server answers at ${llamaUrl}. Start it there, or unset NEURONPOOL_LLAMA_URL to let NeuronPool run its own engine.`);
    }
    const binName = llamaServerBinName(platform);
    const bin = engine?.bin ?? resolveLlamaBin(platform);
    if (bin && !engine) lines.push(`ok: using the engine at ${bin}`);
    else if (!bin) {
      const lookup = spawnSync(pathLookupCommand(platform), [binName], { encoding: "utf8" });
      if (lookup.status === 0) {
        const first = lookup.stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
        lines.push(`ok: using the engine at ${first ?? lookup.stdout.trim()}`);
      } else if (!process.env.NEURONPOOL_LLAMA_URL) {
        lines.push("note: no engine yet. It downloads with your first model: neuronpool get <name>");
      }
    }
    const hardwareForBackend = opts.hardware ?? (await detectHardware({ platform, exec: opts.exec }));
    const backendInfo = "llamaBackend" in opts ? (opts.llamaBackend ?? null) : engine ? { backend: engine.backend } : readLlamaBackend();
    const gpuBuild = isGpuLlamaBackend(backendInfo?.backend);
    const layers = layersFor(backendInfo?.backend);
    const vram = hardwareForBackend.gpus.reduce((sum, gpu) => sum + (gpu.vram_gb || 0), 0);
    const backendName = (backendInfo?.backend ?? "cpu").toUpperCase();
    const where = hardwareForBackend.gpus.length > 0 && gpuBuild ? `on the graphics card (${backendName}, layers: ${formatGpuLayers(layers)}${vram > 0 ? `, ${vram} GB` : ""})` : `on the processor (${backendName})`;
    if (engine || backendInfo) lines.push(hardwareForBackend.gpus.length > 0 && !gpuBuild ? `warn: models run ${where}, although this computer has a graphics card. NeuronPool gets the right engine the next time it starts.` : `ok: models run ${where}`);
  } else if (runnerId === "vllm") {
    const vllmUrl = process.env.NEURONPOOL_VLLM_URL ?? "http://127.0.0.1:8000";
    if (await openaiAvailable(vllmUrl)) {
      lines.push(`ok: vllm at ${vllmUrl}`);
      lines.push(...(await engineAnswerCheck(new VllmRunner(vllmUrl))));
    } else if (process.env.NEURONPOOL_MOCK_INFERENCE === "1") {
      lines.push("warn: vllm missing; NEURONPOOL_MOCK_INFERENCE=1 fallback enabled");
    } else {
      ok = false;
      lines.push(`fail: vLLM isn't answering at ${vllmUrl}. Start it there, or set NEURONPOOL_VLLM_URL to where it runs.`);
    }
    const bin = resolveVllmBin();
    if (bin) lines.push(`ok: vllm binary ${bin}`);
    else lines.push("note: vllm not on PATH (OK if a server is already running)");
  } else if (runnerId === "ollama") {
    const ollamaUrl = process.env.NEURONPOOL_OLLAMA_URL ?? OLLAMA_DEFAULT_URL;
    if (await openaiAvailable(ollamaUrl)) {
      lines.push(`ok: ollama at ${ollamaUrl}`);
      lines.push(...(await engineAnswerCheck(new OllamaRunner(ollamaUrl))));
    } else if (process.env.NEURONPOOL_MOCK_INFERENCE === "1") {
      lines.push("warn: ollama missing; NEURONPOOL_MOCK_INFERENCE=1 fallback enabled");
    } else {
      ok = false;
      lines.push(`fail: Ollama isn't answering at ${ollamaUrl}. Start it there, or set NEURONPOOL_OLLAMA_URL to where it runs.`);
    }
    const bin = resolveOllamaBin();
    if (bin) lines.push(`ok: ollama binary ${bin}`);
    else lines.push("note: ollama not on PATH (OK if a server is already running)");
  }

  const hardware = opts.hardware ?? (await detectHardware({ platform, exec: opts.exec }));
  lines.push(`hardware: arch=${hardware.arch} cpu=${hardware.cpu} ram=${hardware.ram_gb} GB`);
  if (hardware.gpus.length === 0) {
    lines.push("warn: no GPU (CPU-only ok for pools)");
  } else {
    for (const gpu of hardware.gpus) lines.push(`gpu: ${formatGpu(gpu)}`);
  }
  if (runnerId === "vllm") {
    const cuda = hardware.gpus.filter((g) => g.vendor === "nvidia").length;
    if (cuda > 0) {
      lines.push(`ok: CUDA GPUs n=${cuda} tensor-parallel-size=${detectCudaGpuCount(hardware.gpus)}`);
    } else {
      lines.push("warn: no CUDA GPU (vLLM wants NVIDIA)");
    }
  }

  if (platform !== "darwin") try {
    const tpm = opts.tpm ?? probeTpm({ platform, exec: opts.exec });
    lines.push(`security chip (TPM): ${tpm.present ? (tpm.enabled ? "on" : "off") : platform === "win32" ? "unknown without administrator rights" : "none found"}`);
  } catch (err) {
    lines.push(`note: the security chip couldn't be read (${oneLine(err)})`);
  }

  if (cfg.pin && cfg.pin.length > 0) {
    lines.push(`kept in memory: ${cfg.pin.join(", ")}`);
  } else if (cfg.pin) {
    lines.push("kept in memory: none, so the first answer waits for its model to load");
  } else {
    lines.push("kept in memory: every model on this computer");
  }

  const windows = cfg.schedule?.windows ?? [];
  if (windows.length === 0) lines.push("sharing hours: any time");
  else lines.push(`sharing hours: ${windows.join("; ")}`);
  if (cfg.schedule?.paused) lines.push("paused: manual (neuronpool resume to serve)");

  const idleCfg = cfg.idle;
  if (idleCfg?.pause_after_minutes != null) {
    const extras: string[] = [];
    if (idleCfg.assume_idle_when_unknown) extras.push("assume idle when unknown");
    if (idleCfg.stop_runner) extras.push("stop runner");
    lines.push(
      `idle: pause after ${idleCfg.pause_after_minutes} min${extras.length ? ` (${extras.join("; ")})` : ""}`,
    );
  } else {
    lines.push("idle: (off)");
  }

  const idleNow = opts.idleSeconds !== undefined ? opts.idleSeconds : await idleSeconds({ platform });
  lines.push(idleNow == null ? "idle now: unknown" : `idle now: ${idleNow}s`);
  const gate = gateFromConfig(cfg, opts.now ?? new Date(), idleNow);
  lines.push(`serving: ${servingCopy(gate.state, windows, opts.now ?? new Date())}`);

  const dir = modelsDir();
  lines.push(`models dir: ${dir}`);
  const installed = readable(() => listInstalled(dir)) ?? [];
  const installedIds = new Set(installed.map((row) => row.id));
  if (opts.held) lines.push(opts.held);
  else if (cfg.models?.length) {
    lines.push(
      `models: ${cfg.models.map((id) => (installedIds.has(id) ? `${id} (installed)` : id)).join(", ")}`,
    );
  } else if (installed.length) {
    lines.push(`models: ${installed.map((row) => `${row.id} (installed)`).join(", ")}`);
  } else {
    lines.push("models: (none)");
  }

  return { ok, lines };
}
