import { describe, expect, it } from "vitest";
import { gpuE2eExitCode, probeGpu } from "./e2e-gpu.ts";

describe("GPU e2e probe", () => {
  it("blocks a CPU box without inventing a GPU pass", () => {
    const probe = probeGpu({
      env: {},
      nvidiaSmi: false,
      rocmSmi: false,
      driPresent: false,
      darwin: false,
    });
    expect(probe.localGpu).toBe(false);
    expect(probe.canRunHere).toBe(false);
    expect(probe.vendor).toBe("none");
    expect(probe.blockedReason).toMatch(/CPU llama\.cpp is not a substitute/);
    expect(gpuE2eExitCode(probe)).toBe(2);
  });

  it("does not create pods when only RUNPOD_API_KEY is set", () => {
    const probe = probeGpu({
      env: { RUNPOD_API_KEY: "rp_test" },
      nvidiaSmi: false,
      rocmSmi: false,
      driPresent: false,
      darwin: false,
    });
    expect(probe.runpodKey).toBe(true);
    expect(probe.canRunHere).toBe(false);
    expect(probe.blockedReason).toMatch(/does not create or bill pods/);
    expect(gpuE2eExitCode(probe)).toBe(2);
  });

  it("allows a local NVIDIA box", () => {
    const probe = probeGpu({
      env: {},
      nvidiaSmi: true,
      rocmSmi: false,
      driPresent: true,
      darwin: false,
    });
    expect(probe.vendor).toBe("nvidia");
    expect(probe.canRunHere).toBe(true);
    expect(probe.blockedReason).toBeNull();
    expect(gpuE2eExitCode(probe)).toBe(0);
  });

  it("treats Metal as a local GPU on darwin", () => {
    const probe = probeGpu({
      env: {},
      nvidiaSmi: false,
      rocmSmi: false,
      driPresent: false,
      darwin: true,
    });
    expect(probe.vendor).toBe("apple");
    expect(probe.canRunHere).toBe(true);
  });
});
