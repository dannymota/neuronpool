import { spawnSync } from "node:child_process";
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
import { askEngine } from "../runner";
import { fetchOpenAiModelIds, MODEL_NOT_FOUND, probeOpenAiModels, RUNNER_UNAVAILABLE } from "./openai";
import { chosenModels, engineNames, servedName, sharedNames } from "./names";

export const OLLAMA_DEFAULT_URL = "http://127.0.0.1:11434";

export type OllamaArtifacts = { ollama?: string };

export type OllamaRunnerOpts = {
  artifacts?: Record<string, OllamaArtifacts | string> | OllamaArtifacts;
  models?: string[];
  fetch?: typeof fetch;
};

export type OllamaExec = (cmd: string, args: string[]) => { status: number | null; stdout: string; stderr?: string };

export function ollamaTagFor(catalogId: string, artifacts?: OllamaArtifacts | string | null): string {
  if (typeof artifacts === "string" && artifacts.trim()) return artifacts.trim();
  if (artifacts && typeof artifacts === "object" && typeof artifacts.ollama === "string" && artifacts.ollama.trim()) {
    return artifacts.ollama.trim();
  }
  return catalogId;
}

export function resolveOllamaBin(lookup: (bin: string) => string | null = whichBin): string | null {
  return lookup("ollama");
}

function whichBin(bin: string): string | null {
  const cmd = process.platform === "win32" ? "where" : "which";
  const res = spawnSync(cmd, [bin], { encoding: "utf8" });
  if (res.status !== 0) return null;
  const first = (res.stdout ?? "").split(/\r?\n/).map((l) => l.trim()).find(Boolean);
  return first || null;
}

export class OllamaRunner implements InferenceRunner {
  readonly id = "ollama" as const;
  readonly kinds: JobKind[] = ["chat"];
  private readonly opts: OllamaRunnerOpts;

  constructor(
    private readonly baseUrl = process.env.NEURONPOOL_OLLAMA_URL ?? OLLAMA_DEFAULT_URL,
    opts: OllamaRunnerOpts = {},
  ) {
    this.opts = opts;
  }

  async generateImage(_req: ImageRequest): Promise<ImageResult> {
    throw new Error("ollama does not serve image jobs");
  }

  async transcribe(_req: SttRequest): Promise<SttResult> {
    throw new Error("ollama does not serve stt jobs");
  }

  async scorePositions(): Promise<TokenLogprob[]> {
    return [];
  }

  async embed(_input: string | string[], _model?: string): Promise<EmbedResult> {
    throw new Error("ollama does not serve embedding jobs");
  }

  async start(): Promise<void> {
    if (await probeOpenAiModels(this.baseUrl)) return;
    throw new Error(RUNNER_UNAVAILABLE);
  }

  async stop(): Promise<void> {}

  async models(): Promise<string[]> {
    const chosen = chosenModels(this.opts.models);
    const listed = await this.listedTags();
    return chosen.length === 0 ? [...sharedNames(listed).keys()] : chosen.filter((id) => this.listedName(id, listed) !== null);
  }

  tagFor(catalogId: string): string {
    const named = engineNames().get(catalogId);
    if (named) return named;
    const artifacts = this.opts.artifacts;
    if (!artifacts) return ollamaTagFor(catalogId);
    if ("ollama" in artifacts && !hasCatalogKeys(artifacts)) {
      return ollamaTagFor(catalogId, artifacts as OllamaArtifacts);
    }
    const map = artifacts as Record<string, OllamaArtifacts | string>;
    return ollamaTagFor(catalogId, map[catalogId]);
  }

  private listedName(catalogId: string, listed: readonly string[]): string | null {
    return servedName(catalogId, listed, { names: new Map([[catalogId, this.tagFor(catalogId)]]) });
  }

  async complete(req: ChatRequest, onToken?: (token: string) => Promise<void>, stop?: AbortSignal): Promise<RunnerResult> {
    const listed = await this.listedTags();
    const shared = sharedNames(listed);
    const id = req.model || chosenModels(this.opts.models)[0] || [...shared.keys()][0];
    const model = id === undefined ? null : (this.listedName(id, listed) ?? shared.get(id) ?? null);
    if (model === null) throw new Error(MODEL_NOT_FOUND);
    try {
      return await askEngine({ baseUrl: this.baseUrl, id: this.id, req, model, onToken, stop, namesMissingModel: true });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message === MODEL_NOT_FOUND) throw err;
      if (/fetch failed|ECONNREFUSED|network/i.test(message)) throw new Error(RUNNER_UNAVAILABLE);
      throw err;
    }
  }

  private async listedTags(): Promise<string[]> {
    const doFetch = this.opts.fetch ?? fetch;
    const ids = new Set<string>();
    for (const id of await fetchOpenAiModelIds(this.baseUrl)) ids.add(id);
    try {
      const res = await doFetch(`${this.baseUrl.replace(/\/$/, "")}/api/tags`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) {
        const body = (await res.json()) as { models?: Array<{ name?: unknown; model?: unknown }> };
        for (const row of body.models ?? []) {
          if (typeof row.name === "string" && row.name) ids.add(row.name);
          if (typeof row.model === "string" && row.model) ids.add(row.model);
        }
      }
    } catch {
    }
    return [...ids];
  }
}

function hasCatalogKeys(artifacts: Record<string, unknown>): boolean {
  return Object.keys(artifacts).some((k) => k !== "ollama");
}

export type OllamaSource = { apiUrl: string; token?: string; hostId?: string; room?: number };

export async function pullOllamaModel(
  modelId: string,
  opts: {
    fetch?: typeof fetch;
    exec?: OllamaExec;
    artifacts?: OllamaArtifacts;
    baseUrl?: string;
    apiUrl?: string;
    token?: string;
    room?: number;
  } = {},
): Promise<{ modelId: string; tag: string; pulled: boolean }> {
  const baseUrl = opts.baseUrl ?? process.env.NEURONPOOL_OLLAMA_URL ?? OLLAMA_DEFAULT_URL;
  const named = opts.artifacts?.ollama?.trim() || engineNames().get(modelId);
  const found = named || !opts.apiUrl ? null : await ollamaNameFromSite(modelId, { apiUrl: opts.apiUrl, token: opts.token, room: opts.room }, opts.fetch);
  const tag = named || found || modelId;
  const present = await ollamaHasTag(baseUrl, tag, opts.fetch);
  if (!present) {
    const exec =
      opts.exec ??
      ((cmd: string, args: string[]) => spawnSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "inherit", "pipe"] }) as ReturnType<OllamaExec>);
    const result = exec("ollama", ["pull", tag]);
    if (result.status !== 0) {
      throw new Error(named || found ? `Ollama couldn't download ${tag}. Check that Ollama is running, then try again.` : `Ollama has no model named ${modelId}. Say which Ollama model to use: neuronpool models pull ${modelId} --from <ollama name>`);
    }
    return { modelId, tag, pulled: true };
  }
  return { modelId, tag, pulled: false };
}

export async function ollamaHasTag(baseUrl: string, tag: string, doFetch: typeof fetch = fetch): Promise<boolean> {
  const ids = new Set(await fetchOpenAiModelIds(baseUrl));
  try {
    const res = await doFetch(`${baseUrl.replace(/\/$/, "")}/api/tags`, { signal: AbortSignal.timeout(1500) });
    if (res.ok) {
      const body = (await res.json()) as { models?: Array<{ name?: unknown; model?: unknown }> };
      for (const row of body.models ?? []) {
        if (typeof row.name === "string" && row.name) ids.add(row.name);
        if (typeof row.model === "string" && row.model) ids.add(row.model);
      }
    }
  } catch {
  }
  return ids.has(tag) || ids.has(`${tag}:latest`);
}

export async function ollamaNameFromSite(modelId: string, source: OllamaSource, doFetch: typeof fetch = fetch): Promise<string | null> {
  const base = source.apiUrl.replace(/\/$/, "");
  const headers: Record<string, string> = source.token ? { Authorization: `Bearer ${source.token}` } : {};
  const ask = async <T>(path: string): Promise<T | null> => {
    try {
      const res = await doFetch(`${base}${path}`, { headers, signal: AbortSignal.timeout(20_000) });
      return res.ok ? ((await res.json()) as T) : null;
    } catch {
      return null;
    }
  };
  const words = modelId.split("/").pop() ?? modelId;
  const search = await ask<{ models?: Array<{ id?: unknown; repo?: unknown }> }>(`/v1/library/search?${new URLSearchParams({ kind: "chat", q: words })}`);
  const match = (search?.models ?? []).find((model) => model.id === modelId);
  const repo = typeof match?.repo === "string" ? match.repo : null;
  if (!repo) return null;
  const params = new URLSearchParams({ repo });
  if (source.room && source.room > 0) params.set("room", String(Math.floor(source.room)));
  const details = await ask<{ fits?: unknown }>(`/v1/library/model?${params}`);
  const quant = typeof details?.fits === "string" && details.fits ? details.fits : null;
  return quant ? `hf.co/${repo}:${quant}` : null;
}
