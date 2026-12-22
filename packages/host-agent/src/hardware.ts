import fs from "node:fs";
import os from "node:os";
import { spawnSync } from "node:child_process";

export type GpuVendor = "nvidia" | "amd" | "apple" | "intel";

export type Gpu = {
  vendor: GpuVendor;
  model: string;
  vram_gb: number;
};

export type HardwareSummary = {
  arch: string;
  cpu: string;
  ram_gb: number;
  gpus: Gpu[];
};

export type ExecResult = {
  status: number | null;
  stdout: string;
  stderr?: string;
  error?: unknown;
};

export type ExecFn = (cmd: string, args: string[]) => ExecResult;

export type DetectOptions = {
  platform?: string;
  arch?: string;
  cpuModel?: string;
  totalMemBytes?: number;
  exec?: ExecFn;
  env?: NodeJS.ProcessEnv;
};

const PROBE_LIMIT_MS = 30_000;

const defaultExec: ExecFn = (cmd, args) =>
  spawnSync(cmd, args, { encoding: "utf8", timeout: PROBE_LIMIT_MS }) as ExecResult;

function tookTooLong(res: ExecResult | undefined): boolean {
  return (res?.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT";
}

function asked(exec: ExecFn, cmd: string, args: string[]): ExecResult {
  const first = exec(cmd, args);
  return tookTooLong(first) ? exec(cmd, args) : first;
}

function ok(res: ExecResult | undefined): res is ExecResult {
  return Boolean(res) && !res!.error && res!.status === 0 && typeof res!.stdout === "string";
}

function bytesToGb(bytes: number): number {
  return Math.round(bytes / 1024 ** 3);
}

export function chosenCards(env: NodeJS.ProcessEnv, exec: ExecFn = defaultExec): number[] | null {
  const setting = env.CUDA_VISIBLE_DEVICES?.trim();
  if (setting === undefined) return null;
  const names = setting.split(",").map((name) => name.trim()).filter(Boolean);
  const until = names.indexOf("-1");
  const wanted = until < 0 ? names : names.slice(0, until);
  if (wanted.every((name) => /^\d+$/.test(name))) return wanted.map(Number);
  const listed = cardIds(exec);
  if (!listed) return null;
  const found = wanted.map((name) => listed.findIndex((id) => id.startsWith(name)));
  return found.every((at) => at >= 0) ? found : null;
}

function cardIds(exec: ExecFn): string[] | null {
  const res = asked(exec, "nvidia-smi", ["--query-gpu=uuid", "--format=csv,noheader"]);
  return ok(res) ? res.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean) : null;
}

function detectNvidia(exec: ExecFn, env: NodeJS.ProcessEnv): Gpu[] {
  const res = asked(exec, "nvidia-smi", ["--query-gpu=name,memory.total", "--format=csv,noheader,nounits"]);
  if (!ok(res)) return [];
  const gpus: Gpu[] = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const [name, mem] = trimmed.split(",").map((part) => part.trim());
    if (!name) continue;
    const memMib = Number.parseFloat((mem ?? "").replace(/[^0-9.]/g, ""));
    gpus.push({
      vendor: "nvidia",
      model: name,
      vram_gb: Number.isFinite(memMib) ? Math.round(memMib / 1024) : 0,
    });
  }
  const chosen = gpus.length > 0 ? chosenCards(env, exec) : null;
  return chosen ? chosen.flatMap((at) => gpus[at] ?? []) : gpus;
}

const SHARED_BELOW_BYTES = 4 * 1024 ** 3;

function detectAmd(exec: ExecFn): Gpu[] {
  const both = asked(exec, "rocm-smi", ["--showproductname", "--showmeminfo", "vram", "gtt", "--json"]);
  const res = ok(both) || tookTooLong(both) ? both : exec("rocm-smi", ["--showproductname", "--showmeminfo", "vram", "--json"]);
  if (!ok(res)) return [];
  let parsed: Record<string, Record<string, string>>;
  try {
    parsed = JSON.parse(res.stdout);
  } catch {
    return [];
  }
  const gpus: Gpu[] = [];
  for (const card of Object.values(parsed)) {
    if (!card || typeof card !== "object") continue;
    const named = new Map(Object.entries(card).map(([key, value]) => [key.toLowerCase(), String(value).trim()]));
    const model = ["card series", "card model", "card sku", "card vendor"].map((key) => named.get(key)).find((name) => name && name !== "N/A") ?? "AMD GPU";
    const vramBytes = Number.parseInt(card["VRAM Total Memory (B)"] ?? "", 10);
    const sharedBytes = Number.parseInt(card["GTT Total Memory (B)"] ?? "", 10);
    const usesSystemMemory = Number.isFinite(vramBytes) && vramBytes < SHARED_BELOW_BYTES && (!Number.isFinite(sharedBytes) || sharedBytes > vramBytes);
    gpus.push({
      vendor: "amd",
      model: String(model),
      vram_gb: Number.isFinite(vramBytes) && !usesSystemMemory ? bytesToGb(vramBytes) : 0,
    });
  }
  return gpus;
}

function detectApple(exec: ExecFn, ramGb: number): Gpu[] {
  const res = asked(exec, "system_profiler", ["SPDisplaysDataType", "-json"]);
  if (!ok(res)) return [];
  let parsed: { SPDisplaysDataType?: Array<Record<string, unknown>> };
  try {
    parsed = JSON.parse(res.stdout);
  } catch {
    return [];
  }
  const entries = Array.isArray(parsed.SPDisplaysDataType) ? parsed.SPDisplaysDataType : [];
  const gpus: Gpu[] = [];
  for (const entry of entries) {
    const model = String(entry["sppci_model"] ?? entry["_name"] ?? "Apple GPU");
    const maker = `${String(entry["spdisplays_vendor"] ?? "")} ${model}`;
    const vendor = /\bintel\b/i.test(maker) ? "intel" : /\b(amd|ati|radeon)\b/i.test(maker) ? "amd" : /\bnvidia\b/i.test(maker) ? "nvidia" : "apple";
    const vram = parseAppleVram(entry["spdisplays_vram"]) ?? (vendor === "apple" ? ramGb : 0);
    gpus.push({ vendor, model, vram_gb: vram });
  }
  return gpus;
}

function parseAppleVram(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const match = raw.match(/([0-9.]+)\s*(GB|MB)/i);
  if (!match) return null;
  const value = Number.parseFloat(match[1]);
  if (!Number.isFinite(value)) return null;
  return match[2].toUpperCase() === "MB" ? Math.round(value / 1024) : Math.round(value);
}

export type ComputeLimits = { cores: number | null; memoryBytes: number | null };

const readText = (file: string): string | null => {
  try {
    return fs.readFileSync(file, "utf8").trim();
  } catch {
    return null;
  }
};

export function computeLimits(platform: string = process.platform, read: (file: string) => string | null = readText, installedBytes = os.totalmem()): ComputeLimits {
  if (platform !== "linux") return { cores: null, memoryBytes: null };
  const own = new Map((read("/proc/self/cgroup") ?? "").split("\n").filter(Boolean).map((line) => [line.split(":")[1] ?? "", line.split(":").slice(2).join(":")] as const));
  const upFrom = (root: string, name: string) => {
    const parts = (own.get(name) ?? "").split("/").filter(Boolean);
    return Array.from({ length: parts.length + 1 }, (_, left) => [root, ...parts.slice(0, parts.length - left)].join("/"));
  };
  const cores: number[] = [];
  const memory: number[] = [];
  const add = (list: number[], value: number) => value > 0 && Number.isFinite(value) && list.push(value);
  for (const dir of upFrom("/sys/fs/cgroup", "")) {
    const [quota, period] = (read(`${dir}/cpu.max`) ?? "").split(" ").map(Number);
    add(cores, quota! / period!);
    add(memory, Number(read(`${dir}/memory.max`) || "max"));
  }
  for (const dir of ["cpu,cpuacct", "cpu"].flatMap((name) => upFrom(`/sys/fs/cgroup/${name}`, name))) {
    add(cores, Number(read(`${dir}/cpu.cfs_quota_us`) || -1) / Number(read(`${dir}/cpu.cfs_period_us`) || 100_000));
  }
  for (const dir of upFrom("/sys/fs/cgroup/memory", "memory")) add(memory, Number(read(`${dir}/memory.limit_in_bytes`) || "max"));
  const held = memory.filter((bytes) => bytes < installedBytes);
  return { cores: cores.length > 0 ? Math.min(...cores) : null, memoryBytes: held.length > 0 ? Math.min(...held) : null };
}

export function processorName(platform: string, told: string | undefined, exec: ExecFn, read: (file: string) => string | null = readText): string {
  const name = told?.trim();
  if (name && name !== "unknown") return name;
  if (platform !== "linux") return "unknown";
  const board = read("/sys/firmware/devicetree/base/model")?.replace(/\0/g, "").trim();
  if (board) return board;
  const listed = exec("lscpu", []);
  const model = listed.status === 0 ? /^Model name:\s*(.+)$/m.exec(String(listed.stdout))?.[1]?.trim() : "";
  if (model && model !== "-") return model;
  return read("/sys/class/dmi/id/product_name")?.trim() || "unknown";
}

export async function detectHardware(opts: DetectOptions = {}): Promise<HardwareSummary> {
  const platform = opts.platform ?? process.platform;
  const exec = opts.exec ?? defaultExec;
  const arch = opts.arch ?? os.arch();
  const cpu = opts.cpuModel ?? processorName(platform, os.cpus()[0]?.model, exec);
  const totalMem = opts.totalMemBytes ?? computeLimits(platform).memoryBytes ?? os.totalmem();
  const ram_gb = bytesToGb(totalMem);

  let gpus: Gpu[];
  if (platform === "darwin") {
    gpus = detectApple(exec, ram_gb);
  } else {
    gpus = [...detectNvidia(exec, opts.env ?? process.env), ...detectAmd(exec)];
  }

  return { arch, cpu, ram_gb, gpus };
}

export function formatGpu(gpu: Gpu): string {
  return gpu.vram_gb > 0 ? `${gpu.model} ${gpu.vram_gb} GB`.trim() : gpu.model.trim();
}
