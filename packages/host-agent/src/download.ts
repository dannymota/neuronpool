import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LibraryError, ModelFile } from "@neuronpool/shared";

export class DownloadError extends Error {
  constructor(
    readonly reason: LibraryError,
    message: string,
  ) {
    super(message);
  }
}

export type DownloadOptions = {
  dir: string;
  apiUrl: string;
  token?: string;
  signal: AbortSignal;
  fetch?: typeof fetch;
  onProgress: (bytes: number) => void;
  pause?: (ms: number) => Promise<void>;
  stallMs?: number;
};

const MODEL_HOSTS = ["huggingface.co", "modelscope.cn"];
const SPARE_MOST_BYTES = 1024 ** 3;
const SPARE_LEAST_BYTES = 256 * 1024 ** 2;
export const spareFor = (size: number): number => Math.min(SPARE_MOST_BYTES, SPARE_LEAST_BYTES + size);
const STALL_MS = 60_000;
const STALLS_MOST = 6;
const TRIES_MOST = 4_096;
const MISMATCHES_MOST = 2;
const GONE = [401, 403, 404, 410];

export function fileAddress(url: string, apiUrl: string, token?: string): { url: string; headers: Record<string, string> } | null {
  const own = apiUrl.replace(/\/$/, "");
  if (url.startsWith("/")) return { url: `${own}${url}`, headers: token ? { authorization: `Bearer ${token}` } : {} };
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" || !MODEL_HOSTS.includes(parsed.hostname)) return null;
    const hubToken = parsed.hostname === "huggingface.co" ? process.env.HF_TOKEN : undefined;
    return { url, headers: hubToken ? { authorization: `Bearer ${hubToken}` } : {} };
  } catch {
    return null;
  }
}

export function fileHash(file: string, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    fs.createReadStream(file, { signal, highWaterMark: 4 * 1024 * 1024 })
      .on("data", (chunk) => hash.update(chunk))
      .on("error", reject)
      .on("end", () => resolve(hash.digest("hex")));
  });
}

export function storedPath(dir: string, file: ModelFile): string {
  const name = path.basename(file.name).replace(/[^a-zA-Z0-9._-]+/g, "-");
  return path.join(dir, file.sha256.slice(0, 16), name);
}

function sizeOf(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch {
    return -1;
  }
}

function studioFolders(home: string): string[] {
  const folders = [path.join(home, ".lmstudio", "models"), path.join(home, ".cache", "lm-studio", "models")];
  try {
    const { downloadsFolder } = JSON.parse(fs.readFileSync(path.join(home, ".lmstudio", "settings.json"), "utf8")) as { downloadsFolder?: unknown };
    if (typeof downloadsFolder === "string" && path.isAbsolute(downloadsFolder)) folders.unshift(downloadsFolder);
  } catch {}
  return [...new Set(folders)];
}

export function copiesElsewhere(file: ModelFile, home = os.homedir()): string[] {
  const spots: string[] = [];
  const { HF_HUB_CACHE, HF_HOME, XDG_CACHE_HOME } = process.env;
  const hub = HF_HUB_CACHE || path.join(HF_HOME || path.join(XDG_CACHE_HOME || path.join(home, ".cache"), "huggingface"), "hub");
  const studios = studioFolders(home);
  for (const url of file.urls) {
    const match = url.match(/^https:\/\/huggingface\.co\/([^/]+)\/([^/]+)\/resolve\/[^/]+\/(.+)$/);
    if (!match) continue;
    const [, owner, repo, inside] = match as unknown as [string, string, string, string];
    for (const folder of studios) spots.push(path.join(folder, owner, repo, decodeURIComponent(inside)));
    spots.push(path.join(hub, `models--${owner}--${repo}`, "blobs", file.sha256));
  }
  return spots;
}

const copyPath = (stored: string) => `${stored}.copy`;
const checkedPath = (stored: string) => `${stored}.checked`;

function stampOf(stored: string): string {
  const stats = fs.statSync(stored);
  return `${stats.size}:${stats.mtimeMs}`;
}

function readOr(file: string): string | null {
  try {
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

const alreadyChecked = (stored: string) => readOr(checkedPath(stored)) === stampOf(stored);

function rememberChecked(stored: string): void {
  try {
    fs.writeFileSync(checkedPath(stored), stampOf(stored));
  } catch {}
}

export async function dropDamaged(files: ModelFile[], dir: string, signal: AbortSignal): Promise<boolean> {
  let dropped = false;
  for (const file of files) {
    const stored = storedPath(dir, file);
    if (sizeOf(stored) !== file.size || (await fileHash(stored, signal)) === file.sha256) continue;
    fs.rmSync(stored, { force: true });
    fs.rmSync(checkedPath(stored), { force: true });
    dropped = true;
  }
  return dropped;
}

export async function findFile(file: ModelFile, dir: string, signal: AbortSignal): Promise<string | null> {
  const stored = storedPath(dir, file);
  if (sizeOf(stored) === file.size) {
    if (alreadyChecked(stored)) return stored;
    if ((await fileHash(stored, signal)) === file.sha256) {
      rememberChecked(stored);
      return stored;
    }
    fs.rmSync(stored, { force: true });
  }
  for (const spot of copiesElsewhere(file)) {
    if (sizeOf(spot) !== file.size) continue;
    const seen = `${spot}\n${stampOf(spot)}`;
    if (readOr(copyPath(stored)) === seen) return spot;
    if ((await fileHash(spot, signal)) !== file.sha256) continue;
    try {
      fs.mkdirSync(path.dirname(stored), { recursive: true });
      fs.writeFileSync(copyPath(stored), seen);
    } catch {}
    return spot;
  }
  return null;
}

export function sameFileAt(source: string, target: string, staysPut: boolean): void {
  if (path.resolve(source) === path.resolve(target)) return;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.rmSync(target, { force: true });
  try {
    fs.linkSync(source, target);
    return;
  } catch {}
  if (staysPut) {
    try {
      fs.symlinkSync(source, target);
      return;
    } catch {}
  }
  if (freeBytes(path.dirname(target)) < fs.statSync(source).size) throw new DownloadError("no_space", "not enough disk space");
  fs.copyFileSync(source, target);
}

export function freeBytes(dir: string): number {
  const stats = fs.statfsSync(dir);
  return stats.bavail * stats.bsize;
}

class AddressGone extends Error {
  constructor(
    readonly why: "missing" | "different",
    message: string,
  ) {
    super(message);
  }
}

type Source = { url: string; headers: Record<string, string>; part: string; mismatches: number; stalls: number };

export function partPath(target: string, url: string, only: boolean): string {
  return only ? `${target}.part` : `${target}.${createHash("sha256").update(url).digest("hex").slice(0, 8)}.part`;
}

function waitUnless(signal: AbortSignal, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const over = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", over);
      resolve();
    };
    const timer = setTimeout(over, ms);
    signal.addEventListener("abort", over, { once: true });
    if (signal.aborted) over();
  });
}

function stillToGet(file: ModelFile, opts: Pick<DownloadOptions, "dir" | "apiUrl">): number {
  const target = storedPath(opts.dir, file);
  if (sizeOf(target) === file.size || copiesElsewhere(file).some((spot) => sizeOf(spot) === file.size)) return 0;
  const addresses = file.urls.map((url) => fileAddress(url, opts.apiUrl)).filter((item) => item !== null);
  const kept = addresses.map(({ url }) => Math.max(0, sizeOf(partPath(target, url, addresses.length === 1))));
  return Math.max(0, file.size - Math.max(0, ...kept));
}

export function hasRoomFor(files: ModelFile[], opts: Pick<DownloadOptions, "dir" | "apiUrl">, free = freeBytes(opts.dir)): boolean {
  const needed = files.reduce((sum, file) => sum + stillToGet(file, opts), 0);
  return needed === 0 || free >= needed + spareFor(needed);
}

export async function fetchFile(file: ModelFile, opts: DownloadOptions): Promise<string> {
  const found = await findFile(file, opts.dir, opts.signal);
  if (found) {
    opts.onProgress(file.size);
    return found;
  }
  const target = storedPath(opts.dir, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const addresses = file.urls.map((url) => fileAddress(url, opts.apiUrl, opts.token)).filter((item) => item !== null);
  if (addresses.length === 0) throw new DownloadError("download_failed", "no usable address");
  const sources: Source[] = addresses.map((address) => ({ ...address, part: partPath(target, address.url, addresses.length === 1), mismatches: 0, stalls: 0 }));
  if (sources.length > 1) fs.rmSync(`${target}.part`, { force: true });
  const kept = sources.map((source) => Math.max(0, sizeOf(source.part)));
  if (freeBytes(opts.dir) < file.size - Math.max(...kept) + spareFor(file.size)) throw new DownloadError("no_space", "not enough disk space");
  const pause = opts.pause ?? ((ms: number) => waitUnless(opts.signal, ms));
  let at = kept.indexOf(Math.max(...kept));
  let different = false;
  let gone = 0;
  let last = "download failed";
  const drop = (source: Source, keep = false) => {
    if (!keep) fs.rmSync(source.part, { force: true });
    const index = sources.indexOf(source);
    sources.splice(index, 1);
    if (index < at) at -= 1;
  };
  for (let tries = 0; tries < TRIES_MOST; tries += 1) {
    opts.signal.throwIfAborted();
    if (sources.length === 0) throw new DownloadError(different ? "damaged" : gone === addresses.length ? "file_gone" : "download_failed", last);
    const source = sources[at % sources.length]!;
    const before = Math.max(0, sizeOf(source.part));
    try {
      await appendFrom(source, source.part, file.size, opts);
      if ((await fileHash(source.part, opts.signal)) === file.sha256) {
        fs.renameSync(source.part, target);
        rememberChecked(target);
        for (const other of sources) if (other !== source) fs.rmSync(other.part, { force: true });
        return target;
      }
      fs.rmSync(source.part, { force: true });
      different = true;
      last = "the file did not match its checksum";
      source.mismatches += 1;
      if (source.mismatches >= MISMATCHES_MOST) drop(source);
      else at += 1;
    } catch (error) {
      if (opts.signal.aborted || error instanceof DownloadError) throw error;
      if ((error as NodeJS.ErrnoException).code === "ENOSPC") throw new DownloadError("no_space", "not enough disk space");
      if ((error as NodeJS.ErrnoException).code === "EFBIG") throw new DownloadError("file_too_big", "the drive cannot hold a file this large");
      last = error instanceof Error ? error.message : "download failed";
      if (error instanceof AddressGone) {
        different ||= error.why === "different";
        if (error.why === "missing") gone += 1;
        drop(source);
        continue;
      }
      if (Math.max(0, sizeOf(source.part)) > before) source.stalls = 0;
      else {
        source.stalls += 1;
        at += 1;
      }
      if (source.stalls >= STALLS_MOST) drop(source, true);
      if (sources.length > 0) await pause(Math.min(60_000, 2_000 * 2 ** source.stalls));
    }
  }
  throw new DownloadError("download_failed", last);
}

export type Receiving = Pick<DownloadOptions, "signal" | "fetch" | "onProgress" | "stallMs">;

export async function appendFrom(address: { url: string; headers: Record<string, string> }, part: string, size: number, opts: Receiving): Promise<void> {
  let have = Math.max(0, sizeOf(part));
  if (have > size) {
    fs.rmSync(part, { force: true });
    have = 0;
  }
  if (have === size) return;
  const stall = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const moving = () => {
    clearTimeout(timer);
    timer = setTimeout(() => stall.abort(new Error("the download stopped moving")), opts.stallMs ?? STALL_MS);
  };
  moving();
  try {
    await receive(address, part, size, have, { ...opts, signal: AbortSignal.any([opts.signal, stall.signal]) }, moving);
  } finally {
    clearTimeout(timer);
  }
}

async function receive(address: { url: string; headers: Record<string, string> }, part: string, size: number, had: number, opts: Receiving, moving: () => void): Promise<void> {
  let have = had;
  const res = await (opts.fetch ?? fetch)(address.url, {
    signal: opts.signal,
    headers: { ...address.headers, "user-agent": "neuronpool", ...(have > 0 ? { range: `bytes=${have}-` } : {}) },
  });
  if (GONE.includes(res.status)) throw new AddressGone("missing", `download ${res.status}`);
  if (res.status === 416) throw new AddressGone("different", "the file is smaller than expected");
  if (!res.ok || !res.body) throw new Error(`download ${res.status}`);
  if (have > 0 && res.status !== 206) have = 0;
  const out = fs.openSync(part, have > 0 ? "a" : "w");
  try {
    const reader = res.body.getReader();
    opts.signal.addEventListener("abort", () => void reader.cancel().catch(() => undefined), { once: true });
    for (;;) {
      const { done, value } = await reader.read();
      moving();
      if (done) break;
      if (have + value.byteLength > size) throw new AddressGone("different", "the file is larger than expected");
      fs.writeSync(out, value);
      have += value.byteLength;
      opts.onProgress(have);
    }
  } finally {
    fs.closeSync(out);
  }
  if (have < size) throw new Error("download stopped early");
}
