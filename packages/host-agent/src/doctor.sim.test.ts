import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { HostConfig } from "./config";
import { doctor } from "./doctor";
import type { HardwareSummary } from "./hardware";

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const NAMES = ["HOME", "NEURONPOOL_KEYS_DIR", "NEURONPOOL_KEYSTORE", "NEURONPOOL_RUNNER", "NEURONPOOL_LLAMA_URL", "NEURONPOOL_MLX_URL", "NEURONPOOL_VLLM_URL", "NEURONPOOL_OLLAMA_URL", "NEURONPOOL_MODEL_PATH", "NEURONPOOL_MOCK_INFERENCE"];
let before: Record<string, string | undefined> = {};
let home = "";
beforeEach(() => {
  before = Object.fromEntries(NAMES.map((name) => [name, process.env[name]]));
  for (const name of NAMES) delete process.env[name];
  home = fs.mkdtempSync(path.join(os.tmpdir(), "np-doctor-"));
  process.env.HOME = home;
  process.env.NEURONPOOL_KEYS_DIR = path.join(home, "keys");
  process.env.NEURONPOOL_KEYSTORE = "file";
});
afterEach(() => {
  for (const name of NAMES) {
    if (before[name] === undefined) delete process.env[name];
    else process.env[name] = before[name];
  }
  fs.rmSync(home, { recursive: true, force: true });
});

const SITES = ["fine", "away", "broken"] as const;
const SIGNED = ["never", "in", "in, not started", "refused", "removed", "gone", "unknown"] as const;

describe("the check people run when something is wrong", () => {
  it.each(Array.from({ length: 120 }, (_, at) => 5001 + at))("names each problem once, in plain words, with what to do (seed %i)", async (seed) => {
    const random = seeded(seed);
    const pick = <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)]!;
    const site = random() < 0.6 ? "fine" : pick(SITES);
    const signed = pick(SIGNED);
    const engine = pick(["none", "cpu", "vulkan"] as const);
    const runner = pick(["own", "own", "own", "llama", "vllm", "ollama", "mlx", "nonsense"] as const);
    const card = random() < 0.5;
    const platform = pick(["linux", "darwin", "win32"] as const);
    if (runner === "llama") process.env.NEURONPOOL_LLAMA_URL = "http://127.0.0.1:1";
    if (runner === "vllm") Object.assign(process.env, { NEURONPOOL_RUNNER: "vllm", NEURONPOOL_VLLM_URL: "http://127.0.0.1:1" });
    if (runner === "ollama") Object.assign(process.env, { NEURONPOOL_RUNNER: "ollama", NEURONPOOL_OLLAMA_URL: "http://127.0.0.1:1" });
    if (runner === "mlx") Object.assign(process.env, { NEURONPOOL_RUNNER: "mlx", NEURONPOOL_MLX_URL: "http://127.0.0.1:1" });
    if (runner === "nonsense") process.env.NEURONPOOL_RUNNER = "warp";
    const hardware: HardwareSummary = { arch: "x64", cpu: "cpu", ram_gb: 32, gpus: card ? [{ vendor: "nvidia", model: "RTX 4090", vram_gb: 24 }] : [] };
    const cfg: HostConfig = { apiUrl: "https://pool.test", ...(signed === "never" ? {} : { hostToken: "ht-neuronpool-x", ...(signed === "in, not started" ? {} : { hostId: "me" }) }) };
    const client = {
      health: async () => {
        if (site === "away") throw new TypeError("fetch failed");
        if (site === "broken") throw new Error("health 503");
        return { ok: true };
      },
      hosts: async () => {
        if (signed === "refused") throw new Error('hosts 401: {"error":"unauthorized"}');
        if (signed === "unknown") throw new Error("hosts 500: ");
        const row = { id: "me", hostname: "Me", os: "linux", runner: "llamacpp", online: true, revoked_at: signed === "removed" ? 5 : null };
        return { hosts: signed === "gone" ? [] : [row] };
      },
    };
    const { ok, lines } = await doctor(cfg, platform, { hardware, client: client as never, engine: engine === "none" ? null : { bin: "/x/llama-server", backend: engine, tag: "b1" }, tpm: { present: false, enabled: false }, idleSeconds: null });
    const text = lines.join("\n");
    const story = JSON.stringify({ site, signed, engine, runner, card, platform, lines });
    const fails = lines.filter((line) => line.startsWith("fail:"));

    expect(text, story).not.toMatch(/scripts\/|coordinator|fetch failed|health 503|hosts \d|undefined|\[object|--port|<gguf>/);
    expect(fails.some((line) => /not signed in/.test(line)), story).toBe(signed === "never");
    expect(fails.some((line) => /couldn't reach NeuronPool at pool\.test/.test(line)), story).toBe(site === "away");
    expect(fails.some((line) => /isn't working right now/.test(line)), story).toBe(site === "broken");
    expect(fails.some((line) => /signed out\. Run: neuronpool login/.test(line)), story).toBe(site === "fine" && signed === "refused");
    expect(fails.some((line) => /was removed from your account/.test(line)), story).toBe(site === "fine" && ["removed", "gone"].includes(signed));
    expect(lines.includes("ok: signed in"), story).toBe(site === "fine" && signed.startsWith("in"));
    const engineTrouble = runner !== "own";
    expect(fails.some((line) => /answer|NEURONPOOL_RUNNER/.test(line)), story).toBe(engineTrouble);
    const wanted = Number(signed === "never") + Number(site !== "fine") + Number(site === "fine" && ["refused", "removed", "gone"].includes(signed)) + Number(engineTrouble);
    expect(fails.length, story).toBe(wanted);
    expect(ok, story).toBe(wanted === 0);
    if (runner === "own") {
      expect(lines.filter((line) => line.includes("models run")).length, story).toBe(engine === "none" ? 0 : 1);
      if (engine !== "none") expect(text, story).toContain(card && engine === "vulkan" ? "models run on the graphics card" : "models run on the processor");
    }
  });

  it("a system it does not run on is named", async () => {
    const { ok, lines } = await doctor({ apiUrl: "http://127.0.0.1:1" }, "aix" as never);
    expect(ok).toBe(false);
    expect(lines).toContain("fail: NeuronPool runs on Linux, macOS and Windows. This system is none of them.");
  });
});
