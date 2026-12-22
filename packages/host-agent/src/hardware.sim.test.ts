import { describe, expect, it } from "vitest";
import { memoryForModels } from "@neuronpool/shared";
import { computeLimits, detectHardware, formatGpu, type ExecFn } from "./hardware";

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const GIB = 1024 ** 3;
const CARVE_OUTS = [256 * 1024 ** 2, 512 * 1024 ** 2, GIB, 2 * GIB, 3 * GIB];
const CARDS = [8, 12, 16, 20, 24, 48];
type Card = { name: string; vram: number; shared: number | null; own: boolean };

function rocm(cards: Card[], knowsShared: boolean): ExecFn {
  return (cmd, args) => {
    if (cmd !== "rocm-smi") return { status: 127, stdout: "", stderr: "", error: new Error("ENOENT") } as ReturnType<ExecFn>;
    if (args.includes("gtt") && !knowsShared) return { status: 2, stdout: "", stderr: "rocm-smi: error: argument --showmeminfo: invalid choice: 'gtt'" } as ReturnType<ExecFn>;
    const report: Record<string, Record<string, string>> = {};
    cards.forEach((card, index) => {
      report[`card${index}`] = {
        "Card series": card.name,
        "VRAM Total Memory (B)": String(card.vram),
        "VRAM Total Used Memory (B)": "12345678",
        ...(args.includes("gtt") && card.shared !== null ? { "GTT Total Memory (B)": String(card.shared), "GTT Total Used Memory (B)": "1234" } : {}),
      };
    });
    return { status: 0, stdout: JSON.stringify(report), stderr: "" } as ReturnType<ExecFn>;
  };
}

describe("AMD graphics that share the computer's memory", () => {
  it.each(Array.from({ length: 40 }, (_, index) => 801 + index))("gives the same room whatever the firmware set aside for graphics (seed %i)", async (seed) => {
    const random = seeded(seed);
    const ram = [16, 32, 64, 96, 128][Math.floor(random() * 5)]!;
    const knowsShared = random() < 0.8;
    const built = random() < 0.75;
    const separate = random() < 0.3 ? 1 + Math.floor(random() * 2) : 0;
    const cards: Card[] = [];
    if (built) cards.push({ name: ["STRXLGEN", "Radeon 780M", "Radeon 890M"][Math.floor(random() * 3)]!, vram: CARVE_OUTS[Math.floor(random() * CARVE_OUTS.length)]!, shared: Math.floor(ram * GIB * (0.5 + random() * 0.45)), own: false });
    for (let index = 0; index < separate; index += 1) {
      const size = CARDS[Math.floor(random() * CARDS.length)]!;
      cards.push({ name: `Radeon RX ${7000 + index}`, vram: size * GIB, shared: Math.floor(ram * GIB * 0.5), own: true });
    }
    if (cards.length === 0) cards.push({ name: "Radeon RX 7900 XTX", vram: 24 * GIB, shared: Math.floor(ram * GIB * 0.5), own: true });

    const hardware = await detectHardware({ platform: "linux", arch: "x64", cpuModel: "AMD Ryzen AI Max+ 395", totalMemBytes: ram * GIB, exec: rocm(cards, knowsShared) });
    expect(hardware.gpus.map((gpu) => gpu.model)).toEqual(cards.map((card) => card.name));
    const dedicated = cards.filter((card) => card.own).reduce((sum, card) => sum + card.vram / GIB, 0);
    const room = memoryForModels(hardware);
    const said = JSON.stringify({ ram, knowsShared, cards: cards.map((card) => [card.name, card.vram / GIB]), gpus: hardware.gpus });
    if (dedicated > 0) expect(room, said).toBe(Math.round(dedicated * 0.92 * GIB));
    else expect(room, said).toBe(Math.round(ram * 0.7 * GIB));
    for (const [index, card] of cards.entries()) {
      expect(hardware.gpus[index]!.vram_gb, said).toBe(card.own ? card.vram / GIB : 0);
      expect(formatGpu(hardware.gpus[index]!)).toBe(card.own ? `${card.name} ${card.vram / GIB} GB` : card.name);
    }
  });
});

describe("a graphics tool that answers slowly", () => {
  it.each(Array.from({ length: 12 }, (_, index) => 851 + index))("is asked once more before the computer counts as having no card (seed %i)", async (seed) => {
    const random = seeded(seed);
    const slowTurns = Math.floor(random() * 3);
    const maker = random() < 0.5 ? "nvidia-smi" : "rocm-smi";
    let asked = 0;
    const answer = rocm([{ name: "Radeon RX 7900", vram: 24 * GIB, shared: null, own: true }], true);
    const exec: ExecFn = (cmd, args) => {
      if (cmd !== maker) return { status: null, stdout: "", error: Object.assign(new Error("ENOENT"), { code: "ENOENT" }) };
      asked += 1;
      if (asked <= slowTurns) return { status: null, stdout: "", error: Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" }) };
      return cmd === "nvidia-smi" ? { status: 0, stdout: "NVIDIA GeForce RTX 4090, 24564\n" } : answer(cmd, args);
    };
    const hardware = await detectHardware({ platform: "linux", arch: "x64", cpuModel: "cpu", totalMemBytes: 64 * GIB, exec });
    expect(hardware.gpus.length).toBe(slowTurns < 2 ? 1 : 0);
    expect(asked).toBe(Math.min(2, slowTurns + 1));
  });
});

describe("a computer given a share of a larger one", () => {
  it.each(Array.from({ length: 40 }, (_, index) => 901 + index))("counts the smallest share set on it or on what holds it (seed %i)", (seed) => {
    const random = seeded(seed);
    const older = random() < 0.4;
    const depth = Math.floor(random() * 4);
    const parts = Array.from({ length: depth }, (_, at) => `part${at}`);
    const files = new Map<string, string>();
    const cores: number[] = [];
    const memory: number[] = [];
    const [cpu, ram] = older ? ["/sys/fs/cgroup/cpu,cpuacct", "/sys/fs/cgroup/memory"] : ["/sys/fs/cgroup", "/sys/fs/cgroup"];
    const own = parts.length > 0 ? `/${parts.join("/")}` : "/";
    files.set("/proc/self/cgroup", older ? `4:cpu,cpuacct:${own}\n3:memory:${own}\n1:name=systemd:/elsewhere\n` : `0::${own}\n`);
    for (let level = 0; level <= depth; level += 1) {
      const at = ["", ...parts.slice(0, level)].join("/");
      const quota = random() < 0.4 ? 0.25 + Math.floor(random() * 32) / 4 : null;
      const bytes = random() < 0.4 ? Math.ceil(random() * 64) * GIB : null;
      if (quota) cores.push(quota);
      if (bytes && bytes < 32 * GIB) memory.push(bytes);
      if (older) {
        files.set(`${cpu}${at}/cpu.cfs_quota_us`, String(quota ? quota * 100_000 : -1));
        files.set(`${cpu}${at}/cpu.cfs_period_us`, "100000");
        files.set(`${ram}${at}/memory.limit_in_bytes`, String(bytes ?? "9223372036854771712"));
      } else {
        if (level > 0 || quota) files.set(`${cpu}${at}/cpu.max`, quota ? `${quota * 50_000} 50000` : "max 100000");
        if (level > 0 || bytes) files.set(`${ram}${at}/memory.max`, String(bytes ?? "max"));
      }
    }
    const least = (list: number[]) => (list.length > 0 ? Math.min(...list) : null);
    const read = (file: string) => files.get(file) ?? null;
    expect(computeLimits("linux", read, 32 * GIB), JSON.stringify([...files])).toEqual({ cores: least(cores), memoryBytes: least(memory) });
    expect(computeLimits("darwin", read, 32 * GIB)).toEqual({ cores: null, memoryBytes: null });
  });
});

describe("the graphics in a Mac", () => {
  it.each(Array.from({ length: 24 }, (_, at) => 901 + at))("are named by who made them, and only Apple's share all the memory (seed %i)", async (seed) => {
    const random = seeded(seed);
    const kinds = [
      { vendor: "apple", spdisplays_vendor: "sppci_vendor_Apple", sppci_model: "Apple M4 Max", size: null },
      { vendor: "intel", spdisplays_vendor: "Intel", sppci_model: "Intel UHD Graphics 630", size: null },
      { vendor: "amd", spdisplays_vendor: "sppci_vendor_amd", sppci_model: "AMD Radeon Pro 5500M", size: 4 },
      { vendor: "amd", spdisplays_vendor: "ATI (0x1002)", sppci_model: "Radeon Pro 580", size: 8 },
      { vendor: "nvidia", spdisplays_vendor: "NVIDIA (0x10de)", sppci_model: "GeForce GT 750M", size: 2 },
    ];
    const cards = Array.from({ length: 1 + Math.floor(random() * 2) }, () => kinds[Math.floor(random() * kinds.length)]!);
    const ram = [8, 16, 64][Math.floor(random() * 3)]!;
    const exec: ExecFn = (command) => (command === "system_profiler" ? { status: 0, stdout: JSON.stringify({ SPDisplaysDataType: cards.map(({ size, vendor, ...card }) => ({ ...card, ...(size ? { spdisplays_vram: `${size} GB` } : {}) })) }), stderr: "" } : { status: 1, stdout: "", stderr: "" });
    const found = await detectHardware({ platform: "darwin", arch: "x64", exec, totalmem: ram * 1024 ** 3 } as Parameters<typeof detectHardware>[0]);
    expect(found.gpus).toEqual(cards.map((card) => ({ vendor: card.vendor, model: card.sppci_model, vram_gb: card.size ?? (card.vendor === "apple" ? found.ram_gb : 0) })));
  });
});
