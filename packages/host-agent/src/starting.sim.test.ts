import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const dirs: string[] = [];
const running: ChildProcess[] = [];
afterEach(() => {
  for (const app of running.splice(0)) app.kill("SIGKILL");
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

async function bodyOf(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString() || "{}") as Record<string, unknown>;
}

const EXPECTED = [
  /^Sharing h \(host\)$/,
  /^We couldn't reach NeuronPool at 127\.0\.0\.1:\d+\. .* Still trying\.$/,
  /^NeuronPool isn't answering\. Still trying\.$/,
  /^Connected\. Choose a model for this computer at /,
  /^Not sharing\. Outside sharing hours, so it resumes /,
  /^Paused.*neuronpool resume/i,
  /^Live connection blocked\. /,
  /^Stopping after the current answer\. Press Ctrl-C again to stop now\.$/,
  /^Stopped\.$/,
];

describe.skipIf(process.platform === "win32")("the whole app, started", () => {
  it.each([7101, 7102, 7103, 7104])("connects once the site answers, takes its first model list at once, says why it is paused, and keeps a second copy out (seed %i)", async (seed) => {
    const random = seeded(seed);
    let down = Math.floor(random() * 3);
    const paused = random() < 0.5;
    const beats: Record<string, unknown>[] = [];
    let heard = 0;
    const site = createServer(async (req, res) => {
      const body = await bodyOf(req);
      const say = (value: unknown, status = 200) => void res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
      if (req.url === "/v1/host/register") {
        if (down-- > 0) return random() < 0.5 ? void req.socket.destroy() : say({ error: "unavailable" }, 503);
        return say({ host: { id: "host", os: "linux", hostname: "h", runner: "llamacpp" } });
      }
      if (req.url !== "/v1/host/heartbeat" && req.url !== "/v1/host/lease") return say({ error: "not_found" }, 404);
      if (req.url === "/v1/host/heartbeat") beats.push(body);
      if (body.library_rev === 1) heard += 1;
      return say({ ok: true, online: true, job: null, ...(body.library_rev === 1 ? {} : { library: { rev: 1, models: [], training: null } }) });
    });
    await new Promise<void>((resolve) => site.listen(0, "127.0.0.1", resolve));
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "np-start-sim-"));
    dirs.push(home);
    const bin = path.join(home, "bin");
    fs.mkdirSync(path.join(home, ".neuronpool"), { recursive: true });
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "llama-server"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const settings = { apiUrl: `http://127.0.0.1:${(site.address() as AddressInfo).port}`, hostToken: "token", hostId: "host", hostname: "h", ...(paused ? { schedule: { windows: [], paused: true } } : {}) };
    fs.writeFileSync(path.join(home, ".neuronpool", "config.json"), JSON.stringify(settings));
    const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
    const start = () => {
      const app = spawn(process.execPath, ["--import", tsx, path.join(import.meta.dirname, "cli.ts"), "serve"], { env: { PATH: `${bin}:${process.env.PATH}`, HOME: home, NEURONPOOL_KEYSTORE: "file", NEURONPOOL_TELEMETRY: "0" }, stdio: ["ignore", "pipe", "pipe"] });
      running.push(app);
      const said = { log: "", code: null as number | null };
      app.stdout!.on("data", (chunk) => (said.log += chunk));
      app.stderr!.on("data", (chunk) => (said.log += chunk));
      const over = new Promise<void>((resolve) => app.once("exit", (code) => ((said.code = code), resolve())));
      return { app, said, over };
    };
    const ended = async ({ app, over }: ReturnType<typeof start>) => {
      const limit = setTimeout(() => app.kill("SIGKILL"), 15_000);
      await over;
      clearTimeout(limit);
    };
    const first = start();
    for (let turn = 0; turn < 300 && heard === 0; turn += 1) await new Promise((resolve) => setTimeout(resolve, 100));
    const story = () => JSON.stringify({ seed, paused, log: first.said.log, beats: beats.slice(0, 4) });
    expect(heard, story()).toBeGreaterThan(0);
    expect(beats.findIndex((beat) => beat.library_rev === 1), story()).toBeLessThanOrEqual(1);
    expect(beats[0]!.paused_reason ?? null, story()).toBe(paused ? "manual" : null);
    const second = start();
    await ended(second);
    expect(second.said, story()).toMatchObject({ code: 1, log: expect.stringContaining("NeuronPool already runs on this computer.") });
    first.app.kill("SIGTERM");
    await first.over;
    expect(first.said.code, story()).toBe(0);
    for (const line of first.said.log.split("\n").filter(Boolean)) expect(EXPECTED.some((known) => known.test(line)), `${line} in ${story()}`).toBe(true);
    if (process.platform === "linux" || process.platform === "darwin") {
      const file = path.join(home, ".neuronpool", "config.json");
      const saved = JSON.parse(fs.readFileSync(file, "utf8")) as { machine?: string };
      expect(saved.machine, story()).toMatch(/^[0-9a-f]{24}$/);
      fs.writeFileSync(file, JSON.stringify({ ...saved, machine: "0".repeat(24) }));
      const copied = start();
      await ended(copied);
      expect(copied.said).toMatchObject({ code: 1, log: expect.stringContaining("These settings were copied from another computer.") });
    }
    site.closeAllConnections();
    site.close();
  }, 60_000);
});
