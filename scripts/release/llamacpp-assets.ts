#!/usr/bin/env npx tsx
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));

export type OsName = "linux" | "darwin" | "win32";
export type ArchName = "x64" | "arm64";
export type Vendor = "nvidia" | "amd" | "apple" | "intel" | "none";
export type Backend = "cuda" | "rocm" | "vulkan" | "sycl" | "metal" | "cpu";

export type ReleaseAsset = {
  name: string;
  browser_download_url?: string;
};

export type Release = {
  tag_name?: string;
  assets?: ReleaseAsset[];
};

export type AssetRule = {
  os: OsName;
  arch: ArchName;
  vendor: Vendor;
  prefer: Backend[];
};

export type AssetMatrix = {
  repo: string;
  gguf_url: string;
  rules: AssetRule[];
};

export type PickQuery = {
  os: OsName;
  arch: ArchName;
  vendor: Vendor;
};

export type PickResult = {
  tag: string;
  name: string;
  url: string;
  backend: Backend;
};

export function loadAssetMatrix(file = path.join(HERE, "llamacpp-assets.json")): AssetMatrix {
  return JSON.parse(fs.readFileSync(file, "utf8")) as AssetMatrix;
}

export function classifyLlamaAsset(name: string): { os: OsName; arch: ArchName; backend: Backend } | null {
  const n = name.toLowerCase();
  if (!n.startsWith("llama-")) return null;
  if (n.startsWith("cudart-")) return null;
  if (n.includes("openvino") || n.includes("opencl") || n.includes("s390x")) return null;

  let os: OsName | null = null;
  if (n.includes("-ubuntu-") || n.includes("-linux-")) os = "linux";
  else if (n.includes("-macos-")) os = "darwin";
  else if (n.includes("-win-")) os = "win32";
  if (!os) return null;

  let arch: ArchName | null = null;
  if (n.includes("arm64") || n.includes("aarch64")) arch = "arm64";
  else if (n.includes("x64") || n.includes("x86_64")) arch = "x64";
  if (!arch) return null;

  let backend: Backend = "cpu";
  if (n.includes("cuda") || n.includes("cublas")) backend = "cuda";
  else if (n.includes("rocm")) backend = "rocm";
  else if (n.includes("vulkan")) backend = "vulkan";
  else if (n.includes("sycl")) backend = "sycl";
  else if (os === "darwin") backend = "metal";
  return { os, arch, backend };
}

export function preferFor(matrix: AssetMatrix, query: PickQuery): Backend[] {
  const hit = matrix.rules.find(
    (rule) => rule.os === query.os && rule.arch === query.arch && rule.vendor === query.vendor,
  );
  if (hit) return hit.prefer;
  const cpu = matrix.rules.find(
    (rule) => rule.os === query.os && rule.arch === query.arch && rule.vendor === "none",
  );
  return cpu?.prefer ?? ["cpu"];
}

export function pickLlamaAsset(
  releases: Release[],
  query: PickQuery,
  matrix: AssetMatrix = loadAssetMatrix(),
): PickResult | null {
  const prefer = preferFor(matrix, query);
  for (const rel of releases) {
    const classified = (rel.assets ?? [])
      .map((asset) => {
        const kind = classifyLlamaAsset(asset.name);
        if (!kind) return null;
        if (kind.os !== query.os || kind.arch !== query.arch) return null;
        return { asset, backend: kind.backend };
      })
      .filter((row): row is { asset: ReleaseAsset; backend: Backend } => row !== null);
    if (classified.length === 0) continue;
    for (const backend of prefer) {
      const match = classified.find((row) => row.backend === backend);
      if (match) {
        return {
          tag: rel.tag_name ?? "",
          name: match.asset.name,
          url: match.asset.browser_download_url ?? "",
          backend,
        };
      }
    }
  }
  return null;
}

export function parseCliArgs(argv: string[]): {
  os: OsName;
  arch: ArchName;
  vendor: Vendor;
  releasesJson?: string;
} {
  const read = (flag: string): string | undefined => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const os = (read("--os") ?? "linux") as OsName;
  const arch = (read("--arch") ?? "x64") as ArchName;
  const vendor = (read("--vendor") ?? "none") as Vendor;
  return { os, arch, vendor, releasesJson: read("--releases-json") };
}

async function fetchReleases(repo: string): Promise<Release[]> {
  const headers: Record<string, string> = { "User-Agent": "neuronpool-download" };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const res = await fetch(`https://api.github.com/repos/${repo}/releases?per_page=30`, { headers });
  if (!res.ok) throw new Error(`GitHub releases ${res.status}`);
  return (await res.json()) as Release[];
}

export async function pickLive(query: PickQuery, releasesJson?: string): Promise<PickResult | null> {
  const matrix = loadAssetMatrix();
  const releases = releasesJson
    ? (JSON.parse(fs.readFileSync(releasesJson, "utf8")) as Release[])
    : await fetchReleases(matrix.repo);
  return pickLlamaAsset(releases, query, matrix);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const args = parseCliArgs(process.argv.slice(2));
  const picked = await pickLive(args, args.releasesJson);
  if (!picked) {
    console.error(`no llama.cpp asset for os=${args.os} arch=${args.arch} vendor=${args.vendor}`);
    process.exit(1);
  }
  process.stdout.write(`${JSON.stringify(picked)}\n`);
}
