import { describe, expect, it } from "vitest";
import {
  classifyLlamaAsset,
  loadAssetMatrix,
  parseCliArgs,
  pickLlamaAsset,
  preferFor,
  type Release,
} from "./llamacpp-assets.ts";

const FIXTURE: Release[] = [
  {
    tag_name: "v0.3.0",
    assets: [{ name: "Source code (tar.gz)", browser_download_url: "https://example/src.tgz" }],
  },
  {
    tag_name: "b10792",
    assets: [
      { name: "cudart-llama-bin-win-cuda-12.4-x64.zip", browser_download_url: "https://example/cudart.zip" },
      { name: "llama-b10792-bin-macos-arm64.tar.gz", browser_download_url: "https://example/macos-arm.tgz" },
      { name: "llama-b10792-bin-macos-x64.tar.gz", browser_download_url: "https://example/macos-x64.tgz" },
      { name: "llama-b10792-bin-ubuntu-arm64.tar.gz", browser_download_url: "https://example/ubuntu-arm.tgz" },
      { name: "llama-b10792-bin-ubuntu-rocm-10.0-x64.tar.gz", browser_download_url: "https://example/ubuntu-rocm.tgz" },
      { name: "llama-b10792-bin-ubuntu-vulkan-x64.tar.gz", browser_download_url: "https://example/ubuntu-vulkan.tgz" },
      { name: "llama-b10792-bin-ubuntu-x64.tar.gz", browser_download_url: "https://example/ubuntu-cpu.tgz" },
      { name: "llama-b10792-bin-win-cpu-x64.zip", browser_download_url: "https://example/win-cpu.zip" },
      { name: "llama-b10792-bin-win-cuda-12.4-x64.zip", browser_download_url: "https://example/win-cuda.zip" },
      { name: "llama-b10792-bin-win-rocm-10.0-x64.zip", browser_download_url: "https://example/win-rocm.zip" },
      { name: "llama-b10792-bin-win-vulkan-x64.zip", browser_download_url: "https://example/win-vulkan.zip" },
    ],
  },
];

const matrix = loadAssetMatrix();

describe("llamacpp asset matrix", () => {
  it("covers the vendor × OS pairs from the plan", () => {
    expect(preferFor(matrix, { os: "linux", arch: "x64", vendor: "nvidia" })).toEqual(["cuda", "vulkan", "cpu"]);
    expect(preferFor(matrix, { os: "linux", arch: "x64", vendor: "amd" })).toEqual(["rocm", "vulkan", "cpu"]);
    expect(preferFor(matrix, { os: "win32", arch: "x64", vendor: "nvidia" })).toEqual(["cuda", "vulkan", "cpu"]);
    expect(preferFor(matrix, { os: "darwin", arch: "arm64", vendor: "apple" })).toEqual(["metal"]);
    expect(preferFor(matrix, { os: "linux", arch: "x64", vendor: "none" })).toEqual(["cpu"]);
  });

  it("classifies official b-build names and skips cudart / openvino", () => {
    expect(classifyLlamaAsset("llama-b10792-bin-ubuntu-vulkan-x64.tar.gz")).toEqual({
      os: "linux",
      arch: "x64",
      backend: "vulkan",
    });
    expect(classifyLlamaAsset("llama-b10792-bin-win-cuda-12.4-x64.zip")).toEqual({
      os: "win32",
      arch: "x64",
      backend: "cuda",
    });
    expect(classifyLlamaAsset("llama-b10792-bin-macos-arm64.tar.gz")).toEqual({
      os: "darwin",
      arch: "arm64",
      backend: "metal",
    });
    expect(classifyLlamaAsset("cudart-llama-bin-win-cuda-12.4-x64.zip")).toBeNull();
    expect(classifyLlamaAsset("llama-b10792-bin-ubuntu-openvino-2026.3.1-x64.tar.gz")).toBeNull();
  });

  it("falls back to Vulkan for Linux NVIDIA because ggml-org ships no CUDA tarball", () => {
    const picked = pickLlamaAsset(FIXTURE, { os: "linux", arch: "x64", vendor: "nvidia" }, matrix);
    expect(picked).toMatchObject({
      tag: "b10792",
      backend: "vulkan",
      name: "llama-b10792-bin-ubuntu-vulkan-x64.tar.gz",
    });
  });

  it("picks CUDA on Windows NVIDIA and CPU when no GPU", () => {
    expect(pickLlamaAsset(FIXTURE, { os: "win32", arch: "x64", vendor: "nvidia" }, matrix)).toMatchObject({
      backend: "cuda",
      name: "llama-b10792-bin-win-cuda-12.4-x64.zip",
    });
    expect(pickLlamaAsset(FIXTURE, { os: "linux", arch: "x64", vendor: "none" }, matrix)).toMatchObject({
      backend: "cpu",
      name: "llama-b10792-bin-ubuntu-x64.tar.gz",
    });
  });

  it("picks ROCm for AMD Linux and Metal on macOS", () => {
    expect(pickLlamaAsset(FIXTURE, { os: "linux", arch: "x64", vendor: "amd" }, matrix)).toMatchObject({
      backend: "rocm",
    });
    expect(pickLlamaAsset(FIXTURE, { os: "darwin", arch: "arm64", vendor: "apple" }, matrix)).toMatchObject({
      backend: "metal",
      name: "llama-b10792-bin-macos-arm64.tar.gz",
    });
  });

  it("skips the stable tag that has no binaries", () => {
    const onlyStable: Release[] = [FIXTURE[0]!];
    expect(pickLlamaAsset(onlyStable, { os: "linux", arch: "x64", vendor: "none" }, matrix)).toBeNull();
  });

  it("parses --os/--arch/--vendor flags", () => {
    expect(parseCliArgs(["--os", "win32", "--arch", "x64", "--vendor", "nvidia"])).toEqual({
      os: "win32",
      arch: "x64",
      vendor: "nvidia",
    });
  });
});
