import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import { configDir, configPath, modelsDir } from "./config";
import { engineLogPath, engineOutput } from "./engine-log";
import { startIpcServer, type IpcHandlers, type IpcState } from "./ipc";
import { keptSettings } from "./service";

const SEEDS = Array.from({ length: Number(process.env.SIM_SEEDS ?? 12) }, (_, at) => 8_901 + at);
const folders: string[] = [];
const folder = () => {
  folders.push(fs.mkdtempSync(path.join(os.tmpdir(), "np-control-")));
  return folders.at(-1)!;
};
afterEach(() => {
  vi.unstubAllEnvs();
  for (const dir of folders.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state * 1664525 + 1013904223) % 4294967296;
    return state / 4294967296;
  };
}

describe("the app's control port", () => {
  it.each(SEEDS)("answers broken and oversized settings with a reason and keeps answering (seed %i)", async (seed) => {
    const random = seeded(seed);
    const taken: unknown[] = [];
    const state = { online: true } as IpcState;
    const say = async () => state;
    const handlers = { state: say, pause: say, resume: say, applyConfig: async (patch: unknown) => (taken.push(patch), state) } as unknown as IpcHandlers;
    const server = await startIpcServer({ handlers, dir: folder(), port: 0, token: "test" });
    const send = (body: string) =>
      new Promise<{ status: number; text: string }>((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port: server.port, path: "/config", method: "POST", headers: { Authorization: "Bearer test", "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } }, (res) => {
          let text = "";
          res.on("data", (piece) => (text += piece));
          res.on("end", () => resolve({ status: res.statusCode!, text }));
        });
        req.on("error", reject);
        req.end(body);
      });
    try {
      for (let turn = 0; turn < 6; turn += 1) {
        const kind = (["good", "broken", "list", "huge"] as const)[Math.floor(random() * 4)]!;
        const body = kind === "good" ? '{"autostart":true}' : kind === "broken" ? "{autostart" : kind === "list" ? "[1]" : JSON.stringify({ note: "x".repeat(65_537 + Math.floor(random() * 400_000)) });
        const before = taken.length;
        const got = await send(body);
        expect({ kind, status: got.status }).toEqual({ kind, status: kind === "good" ? 200 : kind === "huge" ? 413 : 400 });
        if (kind !== "good") expect(got.text).toContain(kind === "huge" ? "body_too_large" : "invalid_body");
        expect(taken.length - before).toBe(kind === "good" ? 1 : 0);
      }
    } finally {
      await server.close();
    }
  });
});

describe("the app's folder", () => {
  it("moves with NEURONPOOL_CONFIG_DIR, also for the background service", () => {
    const dir = folder();
    vi.stubEnv("NEURONPOOL_CONFIG", undefined);
    vi.stubEnv("NEURONPOOL_MODELS_DIR", undefined);
    vi.stubEnv("NEURONPOOL_CONFIG_DIR", dir);
    for (const platform of ["darwin", "linux", "win32"]) {
      expect(configDir(platform)).toBe(dir);
      expect(configPath(platform)).toBe(path.join(dir, "config.json"));
      expect(modelsDir(platform)).toBe(path.join(dir, "models"));
    }
    expect(keptSettings()).toMatchObject({ NEURONPOOL_CONFIG_DIR: dir });
  });

  it("keeps an engine's own words in a file instead of the Terminal", async () => {
    vi.stubEnv("NEURONPOOL_CONFIG_DIR", path.join(folder(), "new"));
    for (const words of ["first start", "second"]) {
      const child = spawn(process.execPath, ["-e", `console.log(${JSON.stringify(words)}); console.error("warned")`], { stdio: engineOutput() });
      await new Promise((resolve) => child.on("close", resolve));
      expect(fs.readFileSync(engineLogPath(), "utf8").split("\n").sort().join(" ").trim()).toBe(`${words} warned`);
    }
    const blocked = path.join(folder(), "file");
    fs.writeFileSync(blocked, "");
    expect(engineOutput(path.join(blocked, "engine.log"))).toBe("ignore");
  });
});
