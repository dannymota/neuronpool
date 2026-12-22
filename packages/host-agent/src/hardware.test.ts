import { describe, expect, it } from "vitest";
import { detectHardware, type ExecFn } from "./hardware";

function fakeExec(map: Record<string, { status?: number | null; stdout?: string; stderr?: string }>): ExecFn {
  return (cmd) => {
    const hit = map[cmd];
    if (!hit) return { status: null, stdout: "", stderr: "not found", error: new Error("ENOENT") };
    return { status: hit.status ?? 0, stdout: hit.stdout ?? "", stderr: hit.stderr ?? "" };
  };
}

const NVIDIA_SMI = "NVIDIA GeForce RTX 4090, 24564\nNVIDIA GeForce RTX 4090, 24564\n";

const ROCM_JSON = JSON.stringify({
  card0: {
    "Card series": "Radeon RX 7900 XTX",
    "VRAM Total Memory (B)": "25757220864",
  },
});

const SYSTEM_PROFILER_JSON = JSON.stringify({
  SPDisplaysDataType: [
    {
      _name: "Apple M2 Pro",
      sppci_model: "Apple M2 Pro",
      spdisplays_vendor: "sppci_vendor_Apple",
    },
  ],
});

const baseOpts = {
  arch: "x64",
  cpuModel: "Intel(R) Core(TM) i9-9900K CPU @ 3.60GHz",
  totalMemBytes: 32 * 1024 ** 3,
};

describe("detectHardware", () => {
  it("reports arch, cpu and ram regardless of GPU vendor", async () => {
    const hw = await detectHardware({ ...baseOpts, platform: "linux", exec: fakeExec({}) });
    expect(hw.arch).toBe("x64");
    expect(hw.cpu).toBe("Intel(R) Core(TM) i9-9900K CPU @ 3.60GHz");
    expect(hw.ram_gb).toBe(32);
  });

  it("parses NVIDIA GPUs from nvidia-smi CSV", async () => {
    const hw = await detectHardware({
      ...baseOpts,
      platform: "linux",
      exec: fakeExec({ "nvidia-smi": { stdout: NVIDIA_SMI } }),
    });
    expect(hw.gpus).toEqual([
      { vendor: "nvidia", model: "NVIDIA GeForce RTX 4090", vram_gb: 24 },
      { vendor: "nvidia", model: "NVIDIA GeForce RTX 4090", vram_gb: 24 },
    ]);
  });

  it("parses AMD GPUs from rocm-smi JSON", async () => {
    const hw = await detectHardware({
      ...baseOpts,
      platform: "linux",
      exec: fakeExec({ "rocm-smi": { stdout: ROCM_JSON } }),
    });
    expect(hw.gpus).toEqual([{ vendor: "amd", model: "Radeon RX 7900 XTX", vram_gb: 24 }]);
  });

  it("parses Apple GPUs from system_profiler JSON and treats unified memory as VRAM", async () => {
    const hw = await detectHardware({
      ...baseOpts,
      platform: "darwin",
      exec: fakeExec({ system_profiler: { stdout: SYSTEM_PROFILER_JSON } }),
    });
    expect(hw.gpus).toEqual([{ vendor: "apple", model: "Apple M2 Pro", vram_gb: 32 }]);
  });

  it("returns an empty GPU list when no vendor tooling is present (CPU-only)", async () => {
    const hw = await detectHardware({ ...baseOpts, platform: "linux", exec: fakeExec({}) });
    expect(hw.gpus).toEqual([]);
  });

  it("ignores a vendor tool that exits non-zero", async () => {
    const hw = await detectHardware({
      ...baseOpts,
      platform: "linux",
      exec: fakeExec({ "nvidia-smi": { status: 9, stdout: "", stderr: "no devices" } }),
    });
    expect(hw.gpus).toEqual([]);
  });
});
