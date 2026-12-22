import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import type {
  ChatRequest,
  EmbedResult,
  ImageRequest,
  ImageResult,
  InferenceRunner,
  JobKind,
  RunnerResult,
  SttRequest,
  SttResult,
  TokenLogprob,
} from "../runner";
import { engineOutput } from "../engine-log";
import { askEngine } from "../runner";
import { detectHardware } from "../hardware";
import { fetchOpenAiModelIds, MODEL_NOT_FOUND, probeOpenAiModels, RUNNER_UNAVAILABLE } from "./openai";
import { chosenModels, engineNames, servedName, sharedNames, untilReady } from "./names";

export const VLLM_NEEDS_MODEL = "vLLM needs a model to load. Set NEURONPOOL_VLLM_MODEL to its Hugging Face name, then start NeuronPool again.";

export type VllmSpawn = (cmd: string, args: string[]) => ChildProcess;

export type VllmRunnerOpts = {
  spawn?: VllmSpawn;
  resolveBin?: () => string | null;
  gpuCount?: number;
  gpus?: () => Promise<Array<{ vendor?: string }>>;
  model?: string;
  readyTimeoutMs?: number;
  models?: string[];
};

export function vllmServeArgs(opts: { model: string; port: string; tensorParallelSize: number; answersTo?: string | null }): string[] {
  const tp = Math.max(1, Math.floor(opts.tensorParallelSize) || 1);
  const args = ["serve", opts.model, "--port", opts.port || "8000", "--tensor-parallel-size", String(tp)];
  if (opts.answersTo) args.push("--served-model-name", opts.answersTo);
  return args;
}

export function vllmModelToLoad(first: string | undefined, fixed?: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const named = first ? engineNames(env).get(first) : undefined;
  return fixed?.trim() || env.NEURONPOOL_VLLM_MODEL?.trim() || named || env.NEURONPOOL_MODEL_PATH?.trim() || (first?.includes("/") ? first : null);
}

export function detectCudaGpuCount(
  gpus?: Array<{ vendor?: string }>,
  env: NodeJS.ProcessEnv = process.env,
): number {
  const fromEnv = Number.parseInt(env.NEURONPOOL_VLLM_TP ?? "", 10);
  if (Number.isFinite(fromEnv) && fromEnv > 0) return fromEnv;
  const n = (gpus ?? []).filter((g) => g.vendor === "nvidia").length;
  return Math.max(1, n);
}

export function resolveVllmBin(lookup: (bin: string) => string | null = whichBin): string | null {
  const envBin = process.env.NEURONPOOL_VLLM_BIN;
  if (envBin && fs.existsSync(envBin)) return envBin;
  return lookup("vllm");
}

function whichBin(bin: string): string | null {
  const cmd = process.platform === "win32" ? "where" : "which";
  const res = spawnSync(cmd, [bin], { encoding: "utf8" });
  if (res.status !== 0) return null;
  const first = (res.stdout ?? "").split(/\r?\n/).map((l) => l.trim()).find(Boolean);
  return first || null;
}

export class VllmRunner implements InferenceRunner {
  readonly id = "vllm" as const;
  readonly kinds: JobKind[] = ["chat"];
  private child?: ChildProcess;
  private served: string[] = [];
  private readonly opts: VllmRunnerOpts;

  constructor(
    private readonly baseUrl = process.env.NEURONPOOL_VLLM_URL ?? "http://127.0.0.1:8000",
    opts: VllmRunnerOpts = {},
  ) {
    this.opts = opts;
  }

  async generateImage(_req: ImageRequest): Promise<ImageResult> {
    throw new Error("vllm does not serve image jobs");
  }

  async transcribe(_req: SttRequest): Promise<SttResult> {
    throw new Error("vllm does not serve stt jobs");
  }

  async scorePositions(): Promise<TokenLogprob[]> {
    return [];
  }

  async embed(_input: string | string[], _model?: string): Promise<EmbedResult> {
    throw new Error("vllm does not serve embedding jobs");
  }

  async start(): Promise<void> {
    if (await probeOpenAiModels(this.baseUrl)) return;
    const resolve = this.opts.resolveBin ?? resolveVllmBin;
    const bin = resolve();
    if (!bin) throw new Error(RUNNER_UNAVAILABLE);
    const gpuCount = this.opts.gpuCount ?? detectCudaGpuCount(await (this.opts.gpus ?? (async () => (await detectHardware()).gpus))());
    const args = this.spawnArgs(new URL(this.baseUrl), gpuCount);
    if (!args) throw new Error(VLLM_NEEDS_MODEL);
    const spawnFn = this.opts.spawn ?? ((cmd: string, spawnArgs: string[]) => spawn(cmd, spawnArgs, { stdio: engineOutput() }));
    const child = spawnFn(bin, args);
    this.child = child;
    if (await untilReady(child, () => probeOpenAiModels(this.baseUrl), this.opts.readyTimeoutMs)) return;
    await this.stop();
    throw new Error(RUNNER_UNAVAILABLE);
  }

  async stop(): Promise<void> {
    this.child?.kill();
    this.child = undefined;
  }

  async models(): Promise<string[]> {
    const chosen = chosenModels(this.opts.models);
    this.served = await fetchOpenAiModelIds(this.baseUrl);
    return chosen.length === 0 ? [...sharedNames(this.served).keys()] : chosen.filter((id) => this.nameFor(id, chosen) !== null);
  }

  private nameFor(id: string, chosen: string[]): string | null {
    return servedName(id, this.served, { onlyOne: chosen.length === 1 }) ?? sharedNames(this.served).get(id) ?? null;
  }

  async complete(req: ChatRequest, onToken?: (token: string) => Promise<void>, stop?: AbortSignal): Promise<RunnerResult> {
    const chosen = chosenModels(this.opts.models);
    try {
      const wanted = () => {
        const id = req.model || chosen[0] || [...sharedNames(this.served).keys()][0];
        return id === undefined ? null : this.nameFor(id, chosen);
      };
      if (wanted() === null) this.served = await fetchOpenAiModelIds(this.baseUrl);
      const model = wanted();
      if (model === null) throw new Error(MODEL_NOT_FOUND);
      const prefilled = req.messages.at(-1)?.role === "assistant" ? { continue_final_message: true, add_generation_prompt: false } : {};
      return await askEngine({ baseUrl: this.baseUrl, id: this.id, req, model, onToken, stop, more: prefilled, namesMissingModel: true });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message === RUNNER_UNAVAILABLE || message === MODEL_NOT_FOUND) throw err;
      if (/fetch failed|ECONNREFUSED|network/i.test(message)) throw new Error(RUNNER_UNAVAILABLE);
      throw err;
    }
  }

  spawnArgs(url: URL = new URL(this.baseUrl), gpuCount: number = this.opts.gpuCount ?? detectCudaGpuCount()): string[] | null {
    const first = chosenModels(this.opts.models)[0];
    const model = vllmModelToLoad(first, this.opts.model);
    if (!model) return null;
    return vllmServeArgs({ model, port: url.port || "8000", tensorParallelSize: gpuCount, answersTo: first ?? null });
  }
}
