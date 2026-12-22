import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { serverEnv, threadsFor } from "./engine";
import { alive, noteEngine, programOf, stopLeftovers } from "./leftovers";
import { contextSizes, lastWords, readFitted, startModelServer, serverArgs, StartError, type ModelServer, type ServerPlan } from "./model-server";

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

const ENGINE = `#!/usr/bin/env node
const fs = require("node:fs");
const http = require("node:http");
const path = require("node:path");
const here = path.dirname(process.argv[1]);
const rules = JSON.parse(fs.readFileSync(path.join(here, "rules.json"), "utf8"));
const args = process.argv.slice(2);
fs.appendFileSync(path.join(here, "starts.jsonl"), JSON.stringify(args) + "\\n");
const unknown = args.find((arg) => rules.unknown.includes(arg));
if (unknown) {
  process.stderr.write(rules.wording.replace("FLAG", unknown) + "\\n");
  process.exit(1);
}
const port = Number(args[args.indexOf(args.includes("--listen-port") ? "--listen-port" : "--port") + 1]);
http.createServer((req, res) => res.end("{}")).listen(port, "127.0.0.1");
process.on("SIGTERM", () => process.exit(0));
`;

const WORDINGS = ["error: unknown argument: FLAG", "error: invalid argument: FLAG", "sd-server: unrecognized option 'FLAG'", "error: unknown option: FLAG\nusage: server [options]"];

const dirs: string[] = [];
const servers: ModelServer[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe.skipIf(process.platform === "win32")("engines of different ages", () => {
  it.each(Array.from({ length: 16 }, (_, index) => 1001 + index))("a flag the engine no longer knows is left out, and a missing required one asks for a newer engine (seed %i)", async (seed) => {
    const random = seeded(seed);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "np-engine-sim-"));
    dirs.push(dir);
    const bin = path.join(dir, "engine");
    fs.writeFileSync(bin, ENGINE, { mode: 0o755 });
    const picture = random() < 0.5;
    const optional = picture ? "--diffusion-fa" : "--kv-unified";
    const required = picture ? "--listen-ip" : "--no-webui";
    const dropsOptional = random() < 0.6;
    const dropsRequired = random() < 0.25;
    const unknown = [...(dropsOptional ? [optional] : []), ...(dropsRequired ? [required] : [])];
    fs.writeFileSync(path.join(dir, "rules.json"), JSON.stringify({ unknown, wording: WORDINGS[Math.floor(random() * WORDINGS.length)] }));
    const plan: ServerPlan = picture
      ? { id: "maker/picture", kind: "image", files: [{ part: "model", path: path.join(dir, "picture.gguf") }], hasGpu: random() < 0.5, slots: 1 }
      : { id: "maker/words", kind: "chat", files: [{ part: "model", path: path.join(dir, "words.gguf") }], hasGpu: random() < 0.5, slots: 4 };
    const work = startModelServer({ bin, backend: "cpu", tag: null }, plan, new AbortController().signal);
    const starts = () =>
      fs
        .readFileSync(path.join(dir, "starts.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as string[]);
    if (dropsRequired) {
      const failure = await work.then(
        () => null,
        (error: unknown) => error,
      );
      expect(failure).toBeInstanceOf(StartError);
      expect((failure as StartError).reason).toBe("unsupported");
      expect(starts().length).toBeLessThanOrEqual(2);
      return;
    }
    const server = await work;
    servers.push(server);
    const tried = starts();
    expect(tried).toHaveLength(dropsOptional ? 2 : 1);
    expect(tried[0]).toContain(optional);
    expect(tried.at(-1)!.includes(optional)).toBe(!dropsOptional);
    expect(tried.at(-1)).toContain(required);
    expect((await fetch(`${server.url}${picture ? "/v1/models" : "/health"}`)).ok).toBe(true);
  });

  it.each([1_051, 1_052, 1_053])("an engine that freezes is closed, and Ctrl-C does not reach one that is writing (seed %i)", async (seed) => {
    const random = seeded(seed);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "np-engine-sim-"));
    dirs.push(dir);
    const bin = path.join(dir, "engine");
    fs.writeFileSync(bin, ENGINE.replace("const unknown =", 'fs.writeFileSync(path.join(here, "pid"), String(process.pid));\nconst unknown ='), { mode: 0o755 });
    fs.writeFileSync(path.join(dir, "rules.json"), JSON.stringify({ unknown: [], wording: "" }));
    const plan: ServerPlan = { id: "maker/words", kind: random() < 0.5 ? "chat" : "embedding", files: [{ part: "model", path: path.join(dir, "words.gguf") }], hasGpu: false, slots: 2 } as ServerPlan;
    const server = await startModelServer({ bin, backend: "cpu", tag: null }, plan, new AbortController().signal, { every: 60, limit: 120 });
    servers.push(server);
    const pid = Number(fs.readFileSync(path.join(dir, "pid"), "utf8"));
    const group = (id: number) => Number(execFileSync("ps", ["-o", "pgid=", "-p", String(id)]).toString());
    expect(group(pid)).not.toBe(group(process.pid));
    let closed = false;
    void server.closed.then(() => (closed = true));
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(closed).toBe(false);
    process.kill(pid, "SIGSTOP");
    await Promise.race([server.closed, new Promise((resolve) => setTimeout(resolve, 5_000))]);
    expect(closed).toBe(true);
  });

  it.each(Array.from({ length: 12 }, (_, index) => 1061 + index))("a model starts with the longest context its card holds whole (seed %i)", async (seed) => {
    const random = seeded(seed);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "np-engine-fit-"));
    dirs.push(dir);
    const bin = path.join(dir, "llama-server");
    fs.writeFileSync(bin, ENGINE, { mode: 0o755 });
    fs.writeFileSync(path.join(dir, "rules.json"), JSON.stringify({ unknown: [], wording: "" }));
    const kind = (["chat", "speech", "transcribe", "embed"] as const)[seed % 4]!;
    const hasGpu = random() < 0.8;
    const longest = [4_096, 8_192, 13_056, 32_768, 131_072][Math.floor(random() * 5)]!;
    const layers = random() < 0.7 ? -1 : 12;
    const tool = ["answers", "fails", "missing"][Math.floor(random() * 3)]!;
    if (tool !== "missing") fs.writeFileSync(path.join(dir, "llama-fit-params"), `#!/bin/sh\necho "$@" > "${dir}/asked"\n${tool === "fails" ? "exit 1" : `echo "loading"\necho "-c ${longest} -ngl ${layers}"`}\n`, { mode: 0o755 });
    const file = path.join(dir, "model.gguf");
    fs.writeFileSync(file, "x");
    const eyes = random() < 0.5 ? 1 + Math.floor(random() * 3 * 2 ** 20) : 0;
    const seer = path.join(dir, "eyes.gguf");
    if (eyes > 0) fs.writeFileSync(seer, Buffer.alloc(eyes));
    const plan: ServerPlan = { id: "maker/one", kind, files: [{ part: "model", path: file }, ...(eyes > 0 ? [{ part: "mmproj", path: seer }] : [])] as ServerPlan["files"], slots: 4, hasGpu };
    servers.push(await startModelServer({ bin, backend: "vulkan", tag: "b1" }, plan, new AbortController().signal));
    const args = JSON.parse(fs.readFileSync(path.join(dir, "starts.jsonl"), "utf8").trim().split("\n")[0]!) as string[];
    const at = args.indexOf("--ctx-size");
    const story = `seed ${seed} ${kind} gpu ${hasGpu} longest ${longest} layers ${layers} tool ${tool}: ${args.join(" ")}`;
    if ((kind === "chat" || kind === "speech") && hasGpu) {
      const wanted = tool !== "answers" ? 32_768 : layers < 0 ? Math.min(32_768, longest) : Math.min(8_192, longest);
      expect(Number(args[at + 1]), story).toBe(wanted);
      if (tool === "answers") expect(fs.readFileSync(path.join(dir, "asked"), "utf8"), story).toContain(`--fit-ctx 8192 --parallel ${kind === "chat" ? 4 : 1}${eyes > 0 ? ` --fit-target ${1_024 + Math.ceil(eyes / 2 ** 20)}` : ""}\n`);
    } else {
      expect(fs.existsSync(path.join(dir, "asked")), story).toBe(false);
      if (at >= 0) expect(Number(args[at + 1]), story).toBeLessThanOrEqual(8_192);
    }
  });

  it("reads what the engine and its fitting tool say", () => {
    expect(readFitted("-c 32768 -ngl -1\n")).toBe(32_768);
    expect(readFitted("-c 0 -ngl -1")).toBeNull();
    expect(readFitted("no fit")).toBeNull();
    expect(contextSizes({ kind: "chat", hasGpu: true }, 4_096)).toEqual([4_096]);
    expect(contextSizes({ kind: "chat", hasGpu: true })).toEqual([32_768, 8_192, 4_096]);
    expect(lastWords("load ok\n0.00.049.629 E error: missing tensor\n0.00.050.000 E exiting due to error\nbye\n")).toBe("error: missing tensor");
    expect(lastWords("")).toBeNull();
  });
});

describe("engines left behind by an app that was killed", () => {
  it.each(Array.from({ length: 24 }, (_, index) => 1301 + index))("only a dead app's own engines are stopped (seed %i)", (seed) => {
    const random = seeded(seed);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "np-left-sim-"));
    dirs.push(dir);
    const windows = random() < 0.5;
    const running = new Map<number, string>();
    const expected: number[] = [];
    const kept: string[] = [];
    for (let at = 0; at < 12; at++) {
      const [engine, owner] = [100 + at, 900 + at];
      const bin = windows ? `C:\\Users\\one\\engine\\llama-server.exe` : `/home/one/engine/${at % 3}/llama-server`;
      const [ownerLives, engineLives, reused, broken] = [random() < 0.3, random() < 0.7, random() < 0.3, random() < 0.1];
      if (ownerLives) running.set(owner, "neuronpool serve");
      if (engineLives) running.set(engine, reused ? "/usr/bin/photos" : windows ? `"llama-server.exe","${engine}"` : `${bin} --port 1`);
      fs.writeFileSync(path.join(dir, `${engine}.json`), broken ? "{" : JSON.stringify({ engine, owner, bin }));
      if (!broken && !ownerLives && engineLives && !reused) expected.push(engine);
      if (!broken && ownerLives) kept.push(`${engine}.json`);
    }
    const stopped: number[] = [];
    const count = stopLeftovers(dir, { alive: (pid) => running.has(pid), programOf: (pid) => running.get(pid) ?? "", stop: (pid) => void stopped.push(pid), platform: windows ? "win32" : "linux" });
    expect(stopped.sort()).toEqual(expected.sort());
    expect(count).toBe(expected.length);
    expect(fs.readdirSync(dir).sort()).toEqual(kept.sort());
  });

  it.skipIf(process.platform === "win32")("a real one is found by its program and stopped", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "np-left-real-"));
    dirs.push(dir);
    const child = spawn("sleep", ["60"], { stdio: "ignore" });
    const over = new Promise((resolve) => child.once("exit", resolve));
    const forget = noteEngine(child.pid, "sleep", dir);
    expect(programOf(child.pid!)).toContain("sleep");
    expect(stopLeftovers(dir)).toBe(1);
    await over;
    expect(alive(child.pid!)).toBe(false);
    forget();
    expect(stopLeftovers(path.join(dir, "nowhere"))).toBe(0);
  });

  it("an engine answers no other website, shows no questions, and keeps prompts within this computer's memory", () => {
    const GB = 1_073_741_824;
    for (const [memory, kept] of [[4 * GB, "256"], [16 * GB, "512"], [64 * GB, "2048"], [1_024 * GB, "8192"]] as const) {
      expect(serverEnv("/engine/llama-server", { LLAMA_ARG_CORS_ORIGINS: "*" }, { cores: null, memoryBytes: memory })).toMatchObject({ LLAMA_ARG_CORS_ORIGINS: "localhost", LLAMA_ARG_ENDPOINT_SLOTS: "0", LLAMA_ARG_CACHE_RAM: kept });
    }
    const plan = { id: "m", kind: "image" as const, files: [{ part: "model" as const, path: "/m" }], hasGpu: false, slots: 1 };
    for (const [cores, installed, threads] of [[2, 32, 2], [2.9, 32, 2], [0.25, 32, 1], [32, 32, null], [null, 32, null]] as const) {
      const limits = { cores, memoryBytes: null };
      expect(threadsFor(limits, installed)).toBe(threads);
      expect(serverArgs(plan, 1, 1, new Set(), threads).includes("--threads")).toBe(threads !== null);
    }
    expect(serverEnv("/engine/llama-server", {}, { cores: 0.5, memoryBytes: null })).toMatchObject({ LLAMA_ARG_THREADS: "1" });
    expect(serverEnv("/engine/llama-server", { LLAMA_ARG_THREADS: "3" }, { cores: 0.5, memoryBytes: null })).toMatchObject({ LLAMA_ARG_THREADS: "3" });
    expect(serverEnv("/engine/llama-server", {}, { cores: null, memoryBytes: null })).not.toHaveProperty("LLAMA_ARG_THREADS");
  });
});
