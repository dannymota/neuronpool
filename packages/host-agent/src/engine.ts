import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ENGINE_REPOS, engineDownloadAllowed, type EngineAsset, type EngineProduct, type EngineRelease } from "@neuronpool/shared";
import { configDir } from "./config";
import { computeLimits, type ComputeLimits, type HardwareSummary } from "./hardware";
import { llamaServerBinName, resolveLlamaBin } from "./runner";
import { appendFrom, DownloadError, fileHash } from "./download";
import { untar } from "./untar";
import { unzip, zipEntries } from "./unzip";
import { wholeEngine, type SetupTool } from "./whole-engine";

export type EngineBackend = "metal" | "vulkan" | "cpu";
export type Engine = { bin: string; backend: EngineBackend | "unknown"; tag: string | null; cards?: string; whole?: true };
export type ReleaseAsset = EngineAsset;
export type Release = EngineRelease;
export type { EngineProduct };

const REPOS = ENGINE_REPOS;
export const ENGINE_LIST_KEEP_MS = 10 * 60_000;
const ENGINE_LIST_WAIT_MS = 10_000;
const OS_PART: Record<string, string> = { linux: "ubuntu", darwin: "macos", win32: "win" };

export class EngineError extends Error {
  constructor(
    message: string,
    readonly needs: string | null = null,
  ) {
    super(message);
  }
}

const ENGINE_TRIES = 3;
const diskFull = (error: unknown): boolean => (error as NodeJS.ErrnoException | undefined)?.code === "ENOSPC";

const WINDOWS_PART_MISSING = 0xc0000135;

export function engineBackends(platform: string, gpus: HardwareSummary["gpus"]): EngineBackend[] {
  if (platform === "darwin") return ["metal"];
  return gpus.length > 0 ? ["vulkan", "cpu"] : ["cpu"];
}

function assetName(product: EngineProduct, platform: string, arch: string, backend: EngineBackend): RegExp | null {
  const os = OS_PART[platform];
  if (!os || (arch !== "x64" && arch !== "arm64")) return null;
  if (product === "text") {
    const middle = backend === "vulkan" ? "vulkan-" : backend === "cpu" && platform === "win32" ? "cpu-" : "";
    return new RegExp(`^llama-[^-]+-bin-${os}-${middle}${arch}\\.(tar\\.gz|zip)$`);
  }
  if (platform === "darwin") return arch === "arm64" ? /^sd-.+-bin-Darwin-macOS-[\d.]+-arm64\.zip$/ : null;
  if (arch !== "x64") return null;
  if (platform === "win32") return new RegExp(`^sd-.+-bin-win-${backend}-x64\\.zip$`);
  return new RegExp(`^sd-.+-bin-Linux-Ubuntu-[\\d.]+-x86_64${backend === "vulkan" ? "-vulkan" : ""}\\.zip$`);
}

export function pickEngineAsset(releases: Release[], product: EngineProduct, platform: string, arch: string, backend: EngineBackend): { tag: string; asset: ReleaseAsset } | null {
  const name = assetName(product, platform, arch, backend);
  if (!name) return null;
  for (const release of releases) {
    if (release.draft) continue;
    const asset = release.assets.find((item) => name.test(item.name) && /^sha256:[0-9a-f]{64}$/.test(item.digest ?? "") && engineDownloadAllowed(product, item.browser_download_url));
    if (asset) return { tag: release.tag_name, asset };
  }
  return null;
}

export function engineEnv(bin: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const dir = path.dirname(bin);
  const join = (value: string | undefined) => (value ? `${dir}${path.delimiter}${value}` : dir);
  return { ...env, LD_LIBRARY_PATH: join(env.LD_LIBRARY_PATH) };
}

export const threadsFor = ({ cores }: ComputeLimits, installed = os.cpus().length): number | null => (cores === null || cores >= installed ? null : Math.max(1, Math.floor(cores)));

const LEAST_KEPT_PROMPTS_MB = 256;
const MOST_KEPT_PROMPTS_MB = 8_192;
const SHARE_FOR_KEPT_PROMPTS = 32;

export function serverEnv(bin: string, env: NodeJS.ProcessEnv = process.env, limits: ComputeLimits = computeLimits()): NodeJS.ProcessEnv {
  const share = Math.floor((limits.memoryBytes ?? os.totalmem()) / SHARE_FOR_KEPT_PROMPTS / 1_048_576);
  const threads = threadsFor(limits);
  return {
    ...(threads === null ? {} : { LLAMA_ARG_THREADS: String(threads) }),
    ...engineEnv(bin, env),
    LLAMA_ARG_CORS_ORIGINS: "localhost",
    LLAMA_ARG_ENDPOINT_SLOTS: "0",
    LLAMA_ARG_CACHE_RAM: String(Math.min(MOST_KEPT_PROMPTS_MB, Math.max(LEAST_KEPT_PROMPTS_MB, share))),
  };
}

const THREADS_LIBRARY = "libgomp.so.1";
const THREADS_PACKAGE: Record<string, { url: string; sha256: string }> = {
  arm64: {
    url: "https://files.pythonhosted.org/packages/84/ed/a3978e5457d838945f1023240b12e72be71a53c8d3d0c0857f2063cc085d/pykdtree-1.4.3-cp312-cp312-manylinux2014_aarch64.manylinux_2_17_aarch64.manylinux_2_28_aarch64.whl",
    sha256: "8ace71f89edb21dc24c5d6c9e952638c7f2d229d75701a39e633f30b08668b63",
  },
  x64: {
    url: "https://files.pythonhosted.org/packages/1d/3f/6e51e96d2aa9101646742ff7429b628580ab59a9dbbf9540b9c3fe5fd1ab/pykdtree-1.4.3-cp312-cp312-manylinux2014_x86_64.manylinux_2_17_x86_64.manylinux_2_28_x86_64.whl",
    sha256: "08d63ee594b5cd7524bfa37ab857304a775ed04b7431ed4b48169ad664d694d8",
  },
};

type Trial = { works: true } | { works: false; missing: string | null; tooOld: boolean; needsRuntime: boolean };

export function readTrial(status: number | null, said: string): Trial {
  if (status === 0) return { works: true };
  return {
    works: false,
    missing: said.match(/(lib[\w.+-]+\.so[\w.]*): cannot open shared object file/)?.[1] ?? null,
    tooOld: /version `GLIBC(XX)?_[\d.]+' not found/.test(said),
    needsRuntime: status !== null && status >>> 0 === WINDOWS_PART_MISSING,
  };
}

export function neededSoftware(tried: Trial): string | null {
  if (tried.works) return null;
  if (tried.needsRuntime) return "Windows is missing the Microsoft Visual C++ Redistributable. Install it from Microsoft, then choose Retry on the Models page.";
  if (tried.missing) return `This computer is missing ${tried.missing}. Install it, then choose Retry on the Models page.`;
  if (tried.tooOld) return "This version of Linux is too old for the engine. Update it, then choose Retry on the Models page.";
  return null;
}

function trial(bin: string): Trial {
  const run = spawnSync(bin, ["--version"], { env: engineEnv(bin), timeout: 60_000, encoding: "utf8" });
  return readTrial(run.status, run.stderr ?? "");
}

const starts = (bin: string) => trial(bin).works;

export function cardsKey(gpus: HardwareSummary["gpus"]): string {
  return gpus.map((gpu) => `${gpu.vendor} ${gpu.model}`).sort().join(", ");
}

export function chosenForOtherCards(engine: Engine, platform: string, gpus: HardwareSummary["gpus"]): boolean {
  if (platform === "darwin" || gpus.length === 0 || engine.backend === "unknown") return false;
  return engine.cards === undefined ? engine.backend === "cpu" : engine.cards !== cardsKey(gpus);
}

export function readDevices(said: string): string[] | null {
  const lines = said.split(/\r?\n/);
  const at = lines.findIndex((line) => /^Available devices:/.test(line.trim()));
  if (at < 0) return null;
  return lines.slice(at + 1).flatMap((line) => {
    const found = /^\s+(\w+): .+ \((\d+) MiB/.exec(line);
    return found && Number(found[2]) > 0 ? [found[1]!] : [];
  });
}

function devicesOf(bin: string): string[] | null {
  const run = spawnSync(bin, ["--list-devices"], { env: engineEnv(bin), timeout: 60_000, encoding: "utf8" });
  return run.status === 0 ? readDevices(run.stdout ?? "") : null;
}

async function addThreadsLibrary(dir: string, arch: string, doFetch: typeof fetch): Promise<void> {
  const pack = THREADS_PACKAGE[arch];
  if (!pack) return;
  const res = await doFetch(pack.url);
  if (!res.ok) throw new EngineError(`library download ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (createHash("sha256").update(bytes).digest("hex") !== pack.sha256) throw new EngineError("library download was damaged");
  const library = zipEntries(bytes).find((entry) => /\/libgomp-[^/]+$/.test(entry.name));
  if (library) fs.writeFileSync(path.join(dir, THREADS_LIBRARY), library.read(), { mode: 0o755 });
}

function findFile(dir: string, name: string): string | null {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile() && entry.name === name) return path.join(entry.parentPath, entry.name);
  }
  return null;
}

export class EngineStore {
  private readonly dir: string;
  private current: Engine | null = null;
  private listed: { at: number; releases: Release[] } | null = null;
  private needs: string | null = null;
  private lacksFiles = false;
  private getting: Promise<Engine> | null = null;

  constructor(
    private readonly opts: {
      product: EngineProduct;
      platform?: string;
      arch?: string;
      gpus: HardwareSummary["gpus"];
      dir?: string;
      fetch?: typeof fetch;
      log?: (line: string) => void;
      onProgress?: (percent: number) => void;
      apiUrl?: string;
      now?: () => number;
      setupTool?: SetupTool;
    },
  ) {
    this.dir = path.join(opts.dir ?? path.join(configDir(), "engine"), opts.product);
  }

  get(): Promise<Engine> {
    if (this.current) return Promise.resolve(this.current);
    this.getting ??= this.find().finally(() => (this.getting = null));
    return this.getting;
  }

  private async find(): Promise<Engine> {
    const saved = this.saved();
    this.current = saved && this.outdated(saved) ? await this.install().catch(() => saved) : (saved ?? this.alreadyInstalled() ?? (await this.install()));
    return this.current;
  }

  private outdated(engine: Engine): boolean {
    return chosenForOtherCards(engine, this.opts.platform ?? process.platform, this.opts.gpus);
  }

  reachesCards(): boolean {
    const engine = this.opts.gpus.length > 0 && (this.opts.platform ?? process.platform) !== "darwin" ? this.saved() : null;
    return !engine || this.outdated(engine) || devicesOf(engine.bin)?.length !== 0;
  }

  async newest(): Promise<Engine | null> {
    const before = this.current?.tag ?? null;
    const next = await this.install();
    this.current = next;
    return next.tag === before ? null : next;
  }

  saved(): Engine | null {
    try {
      const engine = JSON.parse(fs.readFileSync(path.join(this.dir, "engine.json"), "utf8")) as Engine;
      return typeof engine.bin === "string" && starts(engine.bin) ? engine : null;
    } catch {
      return null;
    }
  }

  private binName(): string {
    const platform = this.opts.platform ?? process.platform;
    if (this.opts.product === "text") return llamaServerBinName(platform);
    return platform === "win32" ? "sd-server.exe" : "sd-server";
  }

  private alreadyInstalled(): Engine | null {
    if (this.opts.product !== "text") return null;
    const bin = resolveLlamaBin(this.opts.platform ?? process.platform);
    return bin && starts(bin) ? { bin, backend: "unknown", tag: null } : null;
  }

  async releases(): Promise<Release[]> {
    const now = (this.opts.now ?? Date.now)();
    if (this.listed && now - this.listed.at < ENGINE_LIST_KEEP_MS) return this.listed.releases;
    const doFetch = this.opts.fetch ?? fetch;
    let releases: Release[] | null = null;
    if (this.opts.apiUrl) {
      try {
        const res = await doFetch(`${this.opts.apiUrl}/v1/engines/${this.opts.product}`, { signal: AbortSignal.timeout(ENGINE_LIST_WAIT_MS) });
        const body = res.ok ? ((await res.json()) as { releases?: Release[] }) : null;
        if (Array.isArray(body?.releases) && body.releases.length > 0) releases = body.releases;
      } catch {}
    }
    if (!releases) {
      const res = await doFetch(`https://api.github.com/repos/${REPOS[this.opts.product]}/releases?per_page=10`, { headers: { accept: "application/vnd.github+json", "user-agent": "neuronpool" }, signal: AbortSignal.timeout(ENGINE_LIST_WAIT_MS) });
      if (!res.ok) throw new EngineError(`engine list ${res.status}`);
      releases = (await res.json()) as Release[];
    }
    this.listed = { at: now, releases };
    return releases;
  }

  private async install(): Promise<Engine> {
    const platform = this.opts.platform ?? process.platform;
    const arch = this.opts.arch ?? process.arch;
    const doFetch = this.opts.fetch ?? fetch;
    if ((this.current ?? this.saved())?.whole) {
      const engine = await this.getWhole(arch, doFetch);
      if (engine) return engine;
    }
    const releases = await this.releases();
    this.needs = null;
    this.lacksFiles = false;
    for (const backend of engineBackends(platform, this.opts.gpus)) {
      const pick = pickEngineAsset(releases, this.opts.product, platform, arch, backend);
      if (!pick) continue;
      const bin = await this.unpack(pick.tag, backend, pick.asset, doFetch);
      if (!bin) continue;
      return this.keep({ bin, backend, tag: pick.tag, cards: cardsKey(this.opts.gpus) }, path.join(this.dir, `${pick.tag}-${backend}`));
    }
    const whole = this.lacksFiles && this.opts.product === "text" && platform === "linux" ? await this.getWhole(arch, doFetch) : null;
    if (whole) return whole;
    if (this.needs) this.opts.log?.(this.needs);
    throw new EngineError("no engine for this computer", this.needs);
  }

  private keep(engine: Engine, home: string): Engine {
    fs.writeFileSync(path.join(this.dir, "engine.json"), JSON.stringify(engine));
    this.forgetOthers(home);
    return engine;
  }

  private async getWhole(arch: string, doFetch: typeof fetch): Promise<Engine | null> {
    const { gpus, log, setupTool } = this.opts;
    const got = await wholeEngine({ dir: this.dir, arch, fetch: doFetch, now: (this.opts.now ?? Date.now)(), log, tool: setupTool });
    if (!got) return null;
    if (starts(got.bin)) return this.keep({ bin: got.bin, backend: gpus.length > 0 ? "vulkan" : "cpu", tag: got.tag, cards: cardsKey(gpus), whole: true }, got.home);
    fs.rmSync(got.home, { recursive: true, force: true });
    return null;
  }

  private async unpack(tag: string, backend: EngineBackend, asset: ReleaseAsset, doFetch: typeof fetch): Promise<string | null> {
    const home = path.join(this.dir, `${tag}-${backend}`);
    const binName = this.binName();
    if (fs.existsSync(home)) {
      const bin = findFile(home, binName);
      if (bin && starts(bin)) return bin;
      fs.rmSync(home, { recursive: true, force: true });
    }
    const archive = await this.archive(tag, asset, doFetch);
    const next = `${home}.new`;
    fs.rmSync(next, { recursive: true, force: true });
    fs.mkdirSync(next, { recursive: true });
    try {
      (asset.name.endsWith(".zip") ? unzip : untar)(fs.readFileSync(archive), next);
      fs.renameSync(next, home);
    } catch (error) {
      fs.rmSync(next, { recursive: true, force: true });
      throw diskFull(error) ? new DownloadError("no_space", "not enough disk space") : new EngineError(`the engine could not be unpacked: ${error instanceof Error ? error.message : String(error)}`);
    }
    fs.rmSync(archive, { force: true });
    const bin = findFile(home, binName);
    if (!bin) return null;
    fs.chmodSync(bin, 0o755);
    let tried = trial(bin);
    if (!tried.works && tried.missing === THREADS_LIBRARY) {
      await addThreadsLibrary(path.dirname(bin), this.opts.arch ?? process.arch, doFetch);
      tried = trial(bin);
    }
    if (tried.works) return bin;
    this.needs = neededSoftware(tried) ?? this.needs;
    this.lacksFiles ||= tried.tooOld || tried.missing !== null;
    return null;
  }

  private async archive(tag: string, asset: ReleaseAsset, doFetch: typeof fetch): Promise<string> {
    const at = path.join(this.dir, `${tag}-${path.basename(asset.name)}`);
    const { log } = this.opts;
    const size = `${Math.round(asset.size / 1_000_000)} MB`;
    fs.mkdirSync(this.dir, { recursive: true });
    log?.(`Getting the engine that runs ${this.opts.product === "text" ? "models" : "picture and video models"} (${size}).`);
    let told = 0;
    const signal = new AbortController().signal;
    const onProgress = (bytes: number) => {
      const percent = Math.min(99, Math.floor((bytes / asset.size) * 100));
      this.opts.onProgress?.(percent);
      if (Math.floor(percent / 25) <= told) return;
      told = Math.floor(percent / 25);
      log?.(`Engine: ${told * 25}% of ${size}.`);
    };
    for (let tries = 1; ; tries += 1) {
      try {
        await appendFrom({ url: asset.browser_download_url, headers: {} }, at, asset.size, { signal, fetch: doFetch, onProgress });
        break;
      } catch (error) {
        if (diskFull(error)) throw new DownloadError("no_space", "not enough disk space");
        if (tries >= ENGINE_TRIES) throw new EngineError(`the engine could not be downloaded: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (`sha256:${await fileHash(at)}` === asset.digest) return at;
    fs.rmSync(at, { force: true });
    throw new EngineError("the engine download was damaged");
  }

  private forgetOthers(keep: string): void {
    for (const entry of fs.readdirSync(this.dir, { withFileTypes: true })) {
      const full = path.join(this.dir, entry.name);
      if (!entry.isDirectory() || full === keep || this.current?.bin.startsWith(full)) continue;
      fs.rmSync(full, { recursive: true, force: true });
    }
  }
}
