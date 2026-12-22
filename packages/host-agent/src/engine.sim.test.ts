import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ENGINE_REPOS } from "@neuronpool/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { doctor } from "./doctor";
import { EngineError, EngineStore, neededSoftware, readDevices, readTrial } from "./engine";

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

const dirs: string[] = [];
const machinePath = process.env.PATH;
const machineEngine = process.env.NEURONPOOL_LLAMA_SERVER_BIN;
beforeEach(() => {
  process.env.PATH = "/usr/bin:/bin";
  delete process.env.NEURONPOOL_LLAMA_SERVER_BIN;
});
afterEach(() => {
  process.env.PATH = machinePath;
  if (machineEngine !== undefined) process.env.NEURONPOOL_LLAMA_SERVER_BIN = machineEngine;
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const TROUBLES = [
  { name: "works", says: "", status: 0, needs: null },
  { name: "missing library", says: "llama-server: error while loading shared libraries: libcurl.so.4: cannot open shared object file: No such file or directory", status: 127, needs: "This computer is missing libcurl.so.4. Install it, then choose Retry on the Models page." },
  { name: "old Linux", says: "llama-server: /lib/x86_64-linux-gnu/libc.so.6: version `GLIBC_2.38' not found (required by llama-server)", status: 1, needs: "This version of Linux is too old for the engine. Update it, then choose Retry on the Models page." },
  { name: "unknown", says: "Illegal instruction", status: 132, needs: null },
] as const;

function archive(dir: string, name: string, trouble: (typeof TROUBLES)[number]): Buffer {
  const stage = path.join(dir, `stage-${name}`);
  fs.mkdirSync(path.join(stage, "build", "bin"), { recursive: true });
  fs.writeFileSync(path.join(stage, "build", "bin", "llama-server"), `#!/bin/sh\necho "${trouble.says.replaceAll("`", "\\`")}" >&2\nexit ${trouble.status}\n`, { mode: 0o755 });
  const file = path.join(dir, name);
  const packed = spawnSync("tar", ["-czf", file, "-C", stage, "build"], { encoding: "utf8" });
  if (packed.status !== 0) throw new Error(packed.stderr);
  return fs.readFileSync(file);
}

const SETUP_URL = "https://setup.example/tool";

function setupScript(build: string, engineStatus: number, toolStatus: number): Buffer {
  return Buffer.from(`#!/bin/sh
while [ $# -gt 0 ]; do [ "$1" = "--prefix" ] && home="$2"; shift; done
[ ${toolStatus} -eq 0 ] || { echo "could not reach the channel" >&2; exit ${toolStatus}; }
mkdir -p "$home/bin" "$home/conda-meta"
echo '{}' > "$home/conda-meta/llama.cpp-${build}-cpu_mkl_0.json"
printf '#!/bin/sh\nexit ${engineStatus}\n' > "$home/bin/llama-server"
chmod +x "$home/bin/llama-server"
`);
}

const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const refusing = setupScript("1", 1, 0);

describe.skipIf(process.platform === "win32")("an engine for a Linux that lacks what the usual one needs", () => {
  it.each(Array.from({ length: 24 }, (_, index) => 1301 + index))("is set up by itself, kept, renewed, and leaves nothing behind when it fails (seed %i)", async (seed) => {
    const random = seeded(seed);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "np-engine-whole-"));
    dirs.push(root);
    const lack = random() < 0.5 ? "old Linux" : "missing library";
    const old = TROUBLES.find((one) => one.name === lack)!;
    const card = random() < 0.5;
    const outcome = (["fine", "fine", "offline", "damaged", "tool fails", "engine fails"] as const)[Math.floor(random() * 6)]!;
    let build = "13209";
    const script = () => setupScript(build, outcome === "engine fails" ? 1 : 0, outcome === "tool fails" ? 1 : 0);
    let tool = script();
    const setupTool = { url: SETUP_URL, sha256: outcome === "damaged" ? sha(Buffer.from("other")) : sha(tool) };
    const url = `https://github.com/${ENGINE_REPOS.text}/releases/download/b1/llama-b1-bin-ubuntu-arm64.tar.gz`;
    const bytes = archive(root, "plain.tar.gz", old);
    const asked: string[] = [];
    let now = 1_000;
    const make = () =>
      new EngineStore({
        product: "text",
        platform: "linux",
        arch: "arm64",
        gpus: card ? [{ vendor: "amd", model: "Radeon", vram_gb: 16 }] : [],
        dir: path.join(root, "engine"),
        setupTool,
        now: () => (now += 1),
        fetch: (async (input: string | URL | Request) => {
          const at = String(input);
          asked.push(at);
          if (at === SETUP_URL) return outcome === "offline" ? new Response("", { status: 503 }) : new Response(new Uint8Array(tool));
          if (at === url) return new Response(new Uint8Array(bytes));
          return Response.json([{ tag_name: "b1", draft: false, assets: [{ name: url.split("/").pop()!, size: bytes.length, browser_download_url: url, digest: `sha256:${sha(bytes)}` }] }]);
        }) as typeof fetch,
      });
    const held = () => fs.readdirSync(path.join(root, "engine", "text")).filter((name) => name.startsWith("whole-"));
    const store = make();
    const got = await store.get().then(
      (engine) => ({ engine, failure: null }),
      (failure: unknown) => ({ engine: null, failure }),
    );
    if (outcome !== "fine") {
      expect(held(), outcome).toEqual([]);
      if (outcome === "engine fails") expect(got.failure, outcome).toMatchObject({ needs: old.needs });
      else expect((got.failure as { reason?: string }).reason, outcome).toBe({ offline: "download_failed", damaged: "damaged", "tool fails": "engine_failed" }[outcome]);
      return;
    }
    expect(got.engine, String(got.failure)).toMatchObject({ tag: "b13209", backend: card ? "vulkan" : "cpu", whole: true });
    expect(held()).toHaveLength(1);

    asked.length = 0;
    expect(await make().get()).toEqual(got.engine);
    expect(asked).toEqual([]);

    const newer = random() < 0.5;
    if (newer) build = "13300";
    tool = script();
    setupTool.sha256 = sha(tool);
    const next = await store.newest();
    expect(next?.tag ?? null).toBe(newer ? "b13300" : null);
    expect(asked).toEqual([SETUP_URL]);
    const again = await make().get();
    expect(again.tag).toBe(`b${build}`);
    expect(fs.existsSync(again.bin)).toBe(true);
    expect(held().every((name) => !name.endsWith(".work"))).toBe(true);
  });
});

describe.skipIf(process.platform === "win32")("installing the engine on computers that lack something", () => {
  it.each(Array.from({ length: 16 }, (_, index) => 1201 + index))("names what to install, or installs the engine that runs (seed %i)", async (seed) => {
    const random = seeded(seed);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "np-engine-sim-"));
    dirs.push(root);
    const hasGpu = random() < 0.5;
    const plain = TROUBLES[Math.floor(random() * TROUBLES.length)]!;
    const fast = hasGpu ? TROUBLES[Math.floor(random() * TROUBLES.length)]! : plain;
    const base = `https://github.com/${ENGINE_REPOS.text}/releases/download/b${seed}`;
    const files = new Map<string, Buffer>([
      [`${base}/llama-b${seed}-bin-ubuntu-x64.tar.gz`, archive(root, "plain.tar.gz", plain)],
      [`${base}/llama-b${seed}-bin-ubuntu-vulkan-x64.tar.gz`, archive(root, "fast.tar.gz", fast)],
    ]);
    const releases = [
      {
        tag_name: `b${seed}`,
        draft: false,
        assets: [...files].map(([url, bytes]) => ({ name: url.split("/").pop()!, size: bytes.length, browser_download_url: url, digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}` })),
      },
    ];
    const siteDown = random() < 0.3;
    const asked: string[] = [];
    const lines: string[] = [];
    const store = new EngineStore({
      product: "text",
      platform: "linux",
      arch: "x64",
      gpus: hasGpu ? [{ vendor: "amd", model: "Radeon", vram_gb: 16 }] : [],
      dir: path.join(root, "engine"),
      setupTool: { url: SETUP_URL, sha256: sha(refusing) },
      apiUrl: "https://site.example",
      log: (line) => lines.push(line),
      fetch: (async (input: string | URL | Request) => {
        const url = String(input);
        asked.push(url);
        if (url.startsWith("https://site.example/")) return siteDown ? new Response("{}", { status: 503 }) : Response.json({ releases });
        if (url.startsWith("https://api.github.com/")) return Response.json(releases);
        const bytes = url === SETUP_URL ? refusing : files.get(url);
        return bytes ? new Response(new Uint8Array(bytes)) : new Response("", { status: 404 });
      }) as typeof fetch,
    });
    const works = (hasGpu && fast.status === 0) || plain.status === 0;
    const story = `gpu ${hasGpu} fast ${fast.name} plain ${plain.name} site down ${siteDown}`;
    if (works) {
      const engine = await store.get();
      expect(engine.backend, story).toBe(hasGpu && fast.status === 0 ? "vulkan" : "cpu");
      expect(fs.existsSync(engine.bin), story).toBe(true);
      expect(lines.filter((line) => line.includes("Retry")), story).toEqual([]);
    } else {
      const failure = await store.get().then(
        () => null,
        (error: unknown) => error,
      );
      expect(failure, story).toBeInstanceOf(EngineError);
      const needs = plain.needs ?? (hasGpu ? fast.needs : null);
      expect((failure as EngineError).needs, story).toBe(needs);
      expect(lines.filter((line) => line.includes("Retry")), story).toEqual(needs ? [needs] : []);
    }
    expect(asked.filter((url) => url.startsWith("https://api.github.com/")).length, story).toBe(siteDown ? 1 : 0);
    const before = process.env.NEURONPOOL_LLAMA_URL;
    delete process.env.NEURONPOOL_LLAMA_URL;
    try {
      const { lines: checked } = await doctor({ apiUrl: "http://127.0.0.1:1", hostToken: "ht-neuronpool-x" }, "linux", { engine: store.saved(), hardware: { arch: "x64", cpu: "c", ram_gb: 8, gpus: [] }, tpm: { present: false, enabled: false } });
      expect(checked.filter((line) => line.startsWith("fail:") && !line.includes("couldn't reach NeuronPool")), story).toEqual([]);
      expect(checked.some((line) => line === `ok: engine b${seed}`), story).toBe(works);
      expect(checked.some((line) => line.startsWith("note: no engine yet")), story).toBe(!works);
      expect(checked.join("\n"), story).not.toContain("scripts/");
    } finally {
      if (before !== undefined) process.env.NEURONPOOL_LLAMA_URL = before;
    }
  });

  it.each(Array.from({ length: 16 }, (_, index) => 1241 + index))("follows cards that are added or swapped, keeps the engine through a probe that found nothing, and says when the engine reaches no card (seed %i)", async (seed) => {
    const random = seeded(seed);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "np-engine-cards-"));
    dirs.push(root);
    const devices = path.join(root, "devices");
    const engine = (name: string) => {
      const stage = path.join(root, `stage-${name}`);
      fs.mkdirSync(stage, { recursive: true });
      fs.writeFileSync(path.join(stage, "llama-server"), `#!/bin/sh\nif [ "$1" = "--list-devices" ]; then echo "Available devices:"; ${name === "fast" ? `cat "${devices}"` : "true"}; fi\nexit 0\n`, { mode: 0o755 });
      const file = path.join(root, `${name}.tar.gz`);
      spawnSync("tar", ["-czf", file, "-C", stage, "llama-server"]);
      return fs.readFileSync(file);
    };
    const base = `https://github.com/${ENGINE_REPOS.text}/releases/download/b${seed}`;
    const files = new Map([
      [`${base}/llama-b${seed}-bin-ubuntu-x64.tar.gz`, engine("plain")],
      [`${base}/llama-b${seed}-bin-ubuntu-vulkan-x64.tar.gz`, engine("fast")],
    ]);
    const releases = [{ tag_name: `b${seed}`, draft: false, assets: [...files].map(([url, bytes]) => ({ name: url.split("/").pop()!, size: bytes.length, browser_download_url: url, digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}` })) }];
    let offline = false;
    const start = (gpus: { vendor: "nvidia" | "amd"; model: string; vram_gb: number }[]) =>
      new EngineStore({
        product: "text",
        platform: "linux",
        arch: "x64",
        gpus,
        dir: path.join(root, "engine"),
        apiUrl: "https://site.example",
        fetch: (async (input: string | URL | Request) => {
          if (offline) throw new TypeError("fetch failed");
          const bytes = files.get(String(input));
          return bytes ? new Response(new Uint8Array(bytes)) : Response.json({ releases });
        }) as typeof fetch,
      });
    const card = (model: string) => ({ vendor: "nvidia" as const, model, vram_gb: 24 });
    let backend: string | null = null;
    for (let step = 0; step < 8; step += 1) {
      const gpus = random() < 0.3 ? [] : random() < 0.5 ? [card("RTX 4090")] : [card("RTX 4090"), card("RTX 3060")];
      const reached = random() < 0.7;
      fs.writeFileSync(devices, reached ? "  Vulkan0: NVIDIA RTX 4090 (24564 MiB, 23000 MiB free)\n" : "");
      offline = backend !== null && random() < 0.3;
      const wanted: string = gpus.length > 0 ? (offline && backend === "cpu" ? "cpu" : "vulkan") : (backend ?? "cpu");
      const got = await start(gpus).get();
      const story = `seed ${seed} step ${step} cards ${gpus.length} offline ${offline} before ${backend}`;
      expect(got.backend, story).toBe(wanted);
      backend = got.backend;
      if (!offline) expect(start(gpus).reachesCards(), story).toBe(gpus.length === 0 || reached);
    }
    expect(readDevices("nothing said")).toBeNull();
    expect(readDevices("Available devices:\n  BLAS: Accelerate (0 MiB, 0 MiB free)\n  MTL0: Apple M5 Max (38338 MiB, 38337 MiB free)\n")).toEqual(["MTL0"]);
  });

  it.each([1221, 1222, 1223, 1224])("reads a Windows start that failed for a missing system part (seed %i)", (seed) => {
    const random = seeded(seed);
    const missing = [3221225781, -1073741515][Math.floor(random() * 2)]!;
    expect(neededSoftware(readTrial(missing, ""))).toBe("Windows is missing the Microsoft Visual C++ Redistributable. Install it from Microsoft, then choose Retry on the Models page.");
    const other = [1, 3, 255, 3221225477, null][Math.floor(random() * 5)]!;
    expect(neededSoftware(readTrial(other, ""))).toBeNull();
    expect(neededSoftware(readTrial(0, ""))).toBeNull();
  });
});
