import { spawn } from "node:child_process";
import fs from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const MODEL = "maker/words";
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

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

async function bodyOf(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return JSON.parse(Buffer.concat(chunks).toString() || "{}") as Record<string, unknown>;
}

describe.skipIf(process.platform === "win32")("stopping the app while it answers", () => {
  it.each([1_201, 1_202, 1_203, 1_204])("the answer is finished first, over a connection that loses replies (seed %i)", async (seed) => {
    const random = seeded(seed);
    const total = 20 + Math.floor(random() * 30);
    const signal = (["SIGTERM", "SIGINT", "SIGHUP"] as const)[Math.floor(random() * 3)]!;
    const stopAt = 3 + Math.floor(random() * 10);
    const pieces = new Map<number, string>();
    const calls: { path: string; body: Record<string, unknown>; afterStop: boolean }[] = [];
    let leased = false;
    let stopped = false;
    let completed: Record<string, unknown> | null = null;
    let losses = 3;
    const engine = createServer(async (req, res) => {
      if (req.method === "GET") return void res.end(JSON.stringify({ data: [{ id: MODEL }] }));
      await bodyOf(req);
      res.setHeader("content-type", "text/event-stream");
      for (let at = 0; at < total; at += 1) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `${at + 1} ` } }] })}\n\n`);
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      res.end(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: total } })}\n\ndata: [DONE]\n\n`);
    });
    const site = createServer(async (req, res) => {
      const body = await bodyOf(req);
      const at = req.url ?? "";
      calls.push({ path: at, body, afterStop: stopped });
      const say = (value: unknown) => {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(value));
      };
      if (at === "/v1/host/register") return say({ host: { id: "host", os: "linux", hostname: "h", runner: "llamacpp" } });
      if (at === "/v1/host/heartbeat") return say({ ok: true, online: true });
      if (at === "/v1/host/lease") {
        const first = !leased;
        leased = true;
        return say({ job: first ? { id: "job", model: MODEL, kind: "chat", attempt: 1, stream: true, request: { model: MODEL, stream: true, messages: [{ role: "user", content: "count" }] } } : null });
      }
      if (at.endsWith("/push")) {
        if (typeof body.piece === "number" && !pieces.has(body.piece)) pieces.set(body.piece, String(body.content));
        if (!stopped && [...pieces.values()].join("").trim().split(" ").length >= stopAt) {
          stopped = true;
          app.kill(signal);
        }
        if (losses > 0 && random() < 0.2) {
          losses -= 1;
          return void req.socket.destroy();
        }
        return say({ ok: true });
      }
      if (at.endsWith("/start") && losses > 0 && random() < 0.5) {
        losses -= 1;
        return void req.socket.destroy();
      }
      if (at.endsWith("/complete")) completed = body;
      return say({ ok: true });
    });
    await Promise.all([engine, site].map((server) => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))));
    const port = (server: typeof engine) => (server.address() as AddressInfo).port;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "np-stop-sim-"));
    dirs.push(home);
    fs.mkdirSync(path.join(home, ".neuronpool"), { recursive: true });
    fs.writeFileSync(path.join(home, ".neuronpool", "config.json"), JSON.stringify({ apiUrl: `http://127.0.0.1:${port(site)}`, hostToken: "token", hostId: "host" }));
    const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
    const app = spawn(process.execPath, ["--import", tsx, path.join(import.meta.dirname, "cli.ts"), "serve"], {
      env: { PATH: process.env.PATH, HOME: home, NEURONPOOL_KEYSTORE: "file", NEURONPOOL_RUNNER: "llamacpp", NEURONPOOL_LLAMA_URL: `http://127.0.0.1:${port(engine)}`, NEURONPOOL_MODELS: MODEL, NEURONPOOL_TELEMETRY: "0" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let log = "";
    app.stdout.on("data", (chunk) => (log += chunk));
    app.stderr.on("data", (chunk) => (log += chunk));
    const code = await new Promise<number | null>((resolve) => {
      const limit = setTimeout(() => app.kill("SIGKILL"), 25_000);
      app.once("exit", (status) => (clearTimeout(limit), resolve(status)));
    });
    engine.closeAllConnections();
    site.closeAllConnections();
    engine.close();
    site.close();
    const story = JSON.stringify({ seed, signal, total, stopAt, code, log: log.slice(-1_500), paths: calls.map((call) => call.path).slice(-12) });
    expect(code, story).toBe(0);
    expect([...pieces].sort(([a], [b]) => a - b).map(([, words]) => words).join(""), story).toBe(Array.from({ length: total }, (_, at) => `${at + 1} `).join(""));
    expect((completed as { result?: { choices: { finish_reason: string }[] } } | null)?.result?.choices[0]?.finish_reason, story).toBe("stop");
    const beats = calls.filter((call) => call.path === "/v1/host/heartbeat" && call.afterStop);
    expect(beats.some((call) => call.body.paused_reason === "stopping" && JSON.stringify(call.body.holding) === '["job"]'), story).toBe(true);
    expect(calls.some((call) => call.path === "/v1/host/lease" && call.afterStop), story).toBe(false);
  }, 40_000);
});

type Reply = { status?: number; say: unknown } | "drop";

async function sharing(answer: (path: string, body: Record<string, unknown>) => Reply, words = 0) {
  const engine = createServer(async (req, res) => {
    if (req.method === "GET") return void res.end(JSON.stringify({ data: [{ id: MODEL }] }));
    await bodyOf(req);
    res.setHeader("content-type", "text/event-stream");
    for (let at = 0; at < words && !res.destroyed; at += 1) {
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `${at + 1} ` } }] })}\n\n`);
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    res.end("data: [DONE]\n\n");
  });
  const site = createServer(async (req, res) => {
    const reply = answer(req.url ?? "", await bodyOf(req));
    if (reply === "drop") return void req.socket.destroy();
    res.statusCode = reply.status ?? 200;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(reply.say));
  });
  await Promise.all([engine, site].map((server) => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))));
  const port = (server: typeof engine) => (server.address() as AddressInfo).port;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "np-share-sim-"));
  dirs.push(home);
  const file = path.join(home, ".neuronpool", "config.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ apiUrl: `http://127.0.0.1:${port(site)}`, hostToken: "token", hostId: "host" }));
  const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
  const app = spawn(process.execPath, ["--import", tsx, path.join(import.meta.dirname, "cli.ts"), "serve"], {
    env: { PATH: process.env.PATH, HOME: home, NEURONPOOL_KEYSTORE: "file", NEURONPOOL_RUNNER: "llamacpp", NEURONPOOL_LLAMA_URL: `http://127.0.0.1:${port(engine)}`, NEURONPOOL_MODELS: MODEL, NEURONPOOL_TELEMETRY: "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const lines = { text: "" };
  app.stdout.on("data", (chunk) => (lines.text += chunk));
  app.stderr.on("data", (chunk) => (lines.text += chunk));
  const ended = new Promise<number | null>((resolve) => app.once("exit", resolve));
  const until = async (what: string, met: () => boolean, ms = 15_000) => {
    for (const from = Date.now(); !met(); await new Promise((resolve) => setTimeout(resolve, 25))) if (Date.now() - from > ms) throw new Error(`${what} never happened: ${lines.text.slice(-800)}`);
  };
  const change = (patch: Record<string, unknown>) => fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), ...patch }));
  const close = () => {
    app.kill("SIGKILL");
    for (const server of [engine, site]) {
      server.closeAllConnections();
      server.close();
    }
  };
  return { lines, ended, until, change, close, app };
}

const times = (text: string, part: string) => text.split(part).length - 1;
const HOST = { host: { id: "host", os: "linux", hostname: "h", runner: "llamacpp" } };

describe.skipIf(process.platform === "win32")("the app when the site refuses it or cannot be reached", () => {
  it.each(["unauthorized", "host_revoked", "unknown_host"])("says once that it is signed out (%s), waits quietly, and starts over after a new sign-in", async (error) => {
    let refused = false;
    let asked = 0;
    const run = await sharing((at) => {
      if (at === "/v1/host/register") return { say: HOST };
      if (refused) {
        asked += 1;
        return { status: 401, say: { error } };
      }
      return { say: at === "/v1/host/heartbeat" ? { ok: true, online: true } : { job: null } };
    });
    try {
      await run.until("connecting", () => run.lines.text.includes("Connected."));
      refused = true;
      await run.until("noticing", () => run.lines.text.includes("Run neuronpool login"));
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      const then = asked;
      await new Promise((resolve) => setTimeout(resolve, error === "unauthorized" ? 16_000 : 3_000));
      expect(asked - then).toBe(0);
      expect(times(run.lines.text, "Run neuronpool login"), run.lines.text).toBe(1);
      run.change({ hostToken: "another" });
      expect(await run.ended, run.lines.text).toBe(75);
      expect(run.lines.text).toContain("Signed in again.");
    } finally {
      run.close();
    }
  }, 40_000);

  it.each([1_311, 1_312, 1_313])("says once that the site is gone and once that it is back (seed %i)", async (seed) => {
    const random = seeded(seed);
    let gone = false;
    const run = await sharing((at) => {
      if (gone) return "drop";
      return { say: at === "/v1/host/register" ? HOST : at === "/v1/host/heartbeat" ? { ok: true, online: true } : { job: null } };
    });
    try {
      await run.until("connecting", () => run.lines.text.includes("Connected."));
      gone = true;
      await run.until("noticing", () => run.lines.text.includes("couldn't reach"));
      await new Promise((resolve) => setTimeout(resolve, 2_000 + random() * 3_000));
      gone = false;
      await run.until("returning", () => times(run.lines.text, "Connected.") === 2, 5_000);
      expect(times(run.lines.text, "couldn't reach"), run.lines.text).toBe(1);
    } finally {
      run.close();
    }
  }, 40_000);

  it.each([1_321, 1_322])("a pause during an answer reaches the site at once, and the answer goes on (seed %i)", async (seed) => {
    const random = seeded(seed);
    let given = false;
    let paused = 0;
    let finished = 0;
    const run = await sharing((at, body) => {
      if (at === "/v1/host/register") return { say: HOST };
      if (at === "/v1/host/heartbeat") {
        if (body.paused_reason === "manual" && !paused) paused = Date.now();
        return { say: { ok: true, online: !body.paused_reason } };
      }
      if (at === "/v1/host/lease") {
        const first = !given;
        given = true;
        return { say: { job: first ? { id: "job", model: MODEL, kind: "chat", attempt: 1, stream: true, request: { model: MODEL, stream: true, messages: [{ role: "user", content: "count" }] } } : null } };
      }
      if (at.endsWith("/complete")) finished = Date.now();
      return { say: { ok: true } };
    }, 150);
    try {
      await run.until("answering", () => run.lines.text.includes("Answering"));
      await new Promise((resolve) => setTimeout(resolve, 200 + random() * 800));
      const at = Date.now();
      run.change({ schedule: { windows: [], paused: true } });
      await run.until("telling the site", () => paused > 0);
      expect(paused - at, run.lines.text).toBeLessThan(2_500);
      expect(finished).toBe(0);
      await run.until("finishing", () => finished > 0);
    } finally {
      run.close();
    }
  }, 40_000);
});
