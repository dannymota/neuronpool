import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { modelsDir, type HostConfig } from "./config";

export { modelsDir };

function isOllamaRunner(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.NEURONPOOL_RUNNER ?? "").trim().toLowerCase() === "ollama";
}

export type ArtifactGrant = {
  url: string;
  sha256: string;
  size: number;
  source: "r2" | "s3" | "hub";
  expires_at: number;
};

export type PullResult = {
  modelId: string;
  path: string;
  sha256: string;
  size: number;
};

export class ArtifactPullError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "ArtifactPullError";
  }
}

export class ModelInUseError extends Error {
  constructor(readonly modelId: string) {
    super(`cannot remove ${modelId}: loaded by running runner`);
    this.name = "ModelInUseError";
  }
}

export type PullIo = {
  fetch?: typeof fetch;
  modelsDir?: string;
  ollamaExec?: (cmd: string, args: string[]) => { status: number | null; stdout: string; stderr?: string };
  ollamaTag?: string;
  ollamaBaseUrl?: string;
  room?: number;
};

export type InstalledModel = {
  id: string;
  size: number;
  path: string;
};

export type CatalogEntry = {
  id: string;
  size: number | null;
};

export type ModelListRow = {
  id: string;
  status: "installed" | "catalog";
  size: number | null;
};

export type ListModelsResult = {
  rows: ModelListRow[];
  catalogError?: unknown;
};

const UNAVAILABLE: Record<string, string> = {
  link_expired: "Your company's download link for this model expired. Ask an admin to save a new link.",
  unsupported_address: "Your company's download address for this model does not start with https://. Ask an admin to change it.",
};

export async function fetchArtifactGrant(
  cfg: HostConfig,
  modelId: string,
  opts: { platform?: string; hostId?: string; fetch?: typeof fetch } = {},
): Promise<ArtifactGrant> {
  if (!cfg.hostToken) throw new ArtifactPullError("Sign in first. Run: neuronpool login");
  const platform = opts.platform ?? "gguf";
  const doFetch = opts.fetch ?? fetch;
  const params = new URLSearchParams({ platform });
  if (opts.hostId ?? cfg.hostId) params.set("host_id", opts.hostId ?? cfg.hostId ?? "");
  const res = await doFetch(`${cfg.apiUrl.replace(/\/$/, "")}/v1/catalog/${encodeURIComponent(modelId)}/artifacts?${params}`, {
    headers: { Authorization: `Bearer ${cfg.hostToken}` },
  });
  if (res.status === 404) {
    const { reason } = (await res.json().catch(() => ({}))) as { reason?: string };
    throw new ArtifactPullError((reason && UNAVAILABLE[reason]) || "not_found", 404);
  }
  if (res.status === 401) throw new ArtifactPullError("unauthorized", 401);
  if (!res.ok) throw new ArtifactPullError(`artifacts ${res.status}`, res.status);
  return (await res.json()) as ArtifactGrant;
}

export async function pull(
  cfg: HostConfig,
  modelId: string,
  opts: PullIo & { platform?: string; hostId?: string } = {},
): Promise<PullResult> {
  if (isOllamaRunner()) {
    const { pullOllamaModel } = await import("./runners/ollama");
    try {
      const result = await pullOllamaModel(modelId, {
        fetch: opts.fetch,
        exec: opts.ollamaExec,
        artifacts: opts.ollamaTag ? { ollama: opts.ollamaTag } : undefined,
        baseUrl: opts.ollamaBaseUrl,
        apiUrl: cfg.apiUrl,
        token: cfg.hostToken,
        room: opts.room,
      });
      addAdvertisedModel(cfg, modelId);
      if (result.tag !== modelId) cfg.engineNames = { ...cfg.engineNames, [modelId]: result.tag };
      return { modelId, path: `ollama:${result.tag}`, sha256: "ollama", size: 0 };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new ArtifactPullError(message);
    }
  }
  const grant = await fetchArtifactGrant(cfg, modelId, opts);
  const doFetch = opts.fetch ?? fetch;
  const dir = opts.modelsDir ?? modelsDir();
  fs.mkdirSync(dir, { recursive: true });
  const ext = (opts.platform ?? "gguf") === "mlx" ? "mlx" : "gguf";
  const finalPath = path.join(dir, `${safeFileName(modelId)}.${ext}`);
  const partPath = `${finalPath}.part`;

  if (fs.existsSync(finalPath)) {
    const digest = await sha256File(finalPath);
    const size = fs.statSync(finalPath).size;
    addAdvertisedModel(cfg, modelId);
    return { modelId, path: finalPath, sha256: digest, size };
  }

  const existing = fs.existsSync(partPath) ? fs.statSync(partPath).size : 0;
  const headers: Record<string, string> = {};
  if (existing > 0) headers.Range = `bytes=${existing}-`;
  const res = await doFetch(grant.url, { headers });
  if (res.status === 416 && existing > 0) {
  } else if (!res.ok && res.status !== 206) {
    throw new ArtifactPullError(`download ${res.status}`, res.status);
  } else if (res.body) {
    const append = res.status === 206 && existing > 0;
    if (!append && existing > 0) {
      try {
        fs.unlinkSync(partPath);
      } catch {
      }
    }
    await streamBodyToFile(res, partPath, append);
  }

  const digest = await sha256File(partPath);
  if (grant.sha256 && digest !== grant.sha256.toLowerCase()) {
    try {
      fs.unlinkSync(partPath);
    } catch {
    }
    throw new ArtifactPullError("sha256_mismatch");
  }
  fs.renameSync(partPath, finalPath);
  addAdvertisedModel(cfg, modelId);
  return { modelId, path: finalPath, sha256: digest, size: fs.statSync(finalPath).size };
}

export function addAdvertisedModel(cfg: HostConfig, modelId: string): string[] {
  const next = [...(cfg.models ?? [])];
  if (!next.includes(modelId)) next.push(modelId);
  cfg.models = next;
  return next;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(1)} GB`;
}

export function listInstalled(dir: string = modelsDir()): InstalledModel[] {
  if (!fs.existsSync(dir)) return [];
  const rows: InstalledModel[] = [];
  for (const name of fs.readdirSync(dir)) {
    if (name.endsWith(".part")) continue;
    const match = name.match(/^(.*)\.(gguf|mlx)$/);
    if (!match) continue;
    const filePath = path.join(dir, name);
    const st = fs.statSync(filePath);
    if (!st.isFile()) continue;
    rows.push({ id: match[1]!, size: st.size, path: filePath });
  }
  return rows.sort((a, b) => a.id.localeCompare(b.id));
}

export async function fetchCatalogModels(
  cfg: HostConfig,
  doFetch: typeof fetch = fetch,
): Promise<CatalogEntry[]> {
  const res = await doFetch(`${cfg.apiUrl.replace(/\/$/, "")}/v1/pricing`);
  if (!res.ok) throw new ArtifactPullError(`catalog ${res.status}`, res.status);
  const body = (await res.json()) as { data?: Array<{ id?: unknown; size?: unknown }> };
  const rows: CatalogEntry[] = [];
  for (const item of body.data ?? []) {
    if (typeof item.id !== "string" || !item.id) continue;
    const size = typeof item.size === "number" && Number.isFinite(item.size) ? item.size : null;
    rows.push({ id: item.id, size });
  }
  return rows;
}

export async function listModels(
  cfg: HostConfig,
  opts: { modelsDir?: string; fetch?: typeof fetch; catalog?: CatalogEntry[] } = {},
): Promise<ListModelsResult> {
  const installed = listInstalled(opts.modelsDir ?? modelsDir());
  const installedIds = new Set(installed.map((row) => row.id));
  let catalog: CatalogEntry[] = opts.catalog ?? [];
  let catalogError: unknown;
  if (!opts.catalog) {
    try {
      catalog = await fetchCatalogModels(cfg, opts.fetch ?? fetch);
    } catch (err) {
      catalog = [];
      catalogError = err;
    }
  }
  const rows: ModelListRow[] = installed.map((row) => ({
    id: row.id,
    status: "installed",
    size: row.size,
  }));
  for (const entry of catalog) {
    if (!installedIds.has(entry.id)) rows.push({ id: entry.id, status: "catalog", size: entry.size });
  }
  return catalogError !== undefined ? { rows, catalogError } : { rows };
}

export function formatModelList(rows: ModelListRow[]): string[] {
  if (rows.length === 0) return ["no models installed or listed in the catalog"];
  const idWidth = Math.max(2, ...rows.map((row) => row.id.length));
  return rows.map((row) => {
    const size = row.size == null ? "" : formatBytes(row.size);
    return `${row.id.padEnd(idWidth)}  ${row.status.padEnd(9)}  ${size}`.trimEnd();
  });
}

export async function loadedModelIds(
  opts: { fetch?: typeof fetch; baseUrl?: string } = {},
): Promise<string[]> {
  const base =
    opts.baseUrl ??
    process.env.NEURONPOOL_LLAMA_URL ??
    process.env.NEURONPOOL_MLX_URL ??
    "http://127.0.0.1:8080";
  try {
    const res = await (opts.fetch ?? fetch)(`${base.replace(/\/$/, "")}/v1/models`, {
      signal: AbortSignal.timeout(1500),
    });
    if (!res.ok) return [];
    const body = (await res.json()) as { data?: Array<{ id?: unknown }> };
    return (body.data ?? []).flatMap((row) => (typeof row.id === "string" && row.id ? [row.id] : []));
  } catch {
    return [];
  }
}

export async function rm(
  cfg: HostConfig,
  modelId: string,
  opts: {
    modelsDir?: string;
    loadedIds?: () => Promise<string[]>;
  } = {},
): Promise<void> {
  const loaded = await (opts.loadedIds ?? loadedModelIds)();
  if (loaded.includes(modelId)) throw new ModelInUseError(modelId);
  const dir = opts.modelsDir ?? modelsDir();
  const base = path.join(dir, safeFileName(modelId));
  let removed = false;
  for (const filePath of [`${base}.gguf`, `${base}.mlx`, `${base}.gguf.part`, `${base}.mlx.part`]) {
    if (!fs.existsSync(filePath)) continue;
    fs.unlinkSync(filePath);
    removed = true;
  }
  const advertised = cfg.models ?? [];
  if (!removed && !advertised.includes(modelId)) {
    throw new ArtifactPullError(`not installed: ${modelId}`);
  }
  cfg.models = advertised.filter((id) => id !== modelId);
}

async function streamBodyToFile(res: Response, filePath: string, append: boolean): Promise<void> {
  if (!res.body) throw new ArtifactPullError("empty_body");
  const fd = fs.openSync(filePath, append ? "a" : "w");
  try {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) fs.writeSync(fd, value);
    }
  } finally {
    fs.closeSync(fd);
  }
}

function sha256File(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    fs.createReadStream(filePath)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", reject)
      .on("end", () => resolve(hash.digest("hex")));
  });
}

function safeFileName(modelId: string): string {
  return modelId.replace(/[^a-zA-Z0-9._-]+/g, "-");
}
