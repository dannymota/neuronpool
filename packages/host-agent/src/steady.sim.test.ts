import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { ENGINE_REPOS, type Library, type LibraryModel } from "@neuronpool/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JobGoneError } from "./abort";
import type { HostConfig } from "./config";
import { hasRoomFor, partPath, spareFor, storedPath } from "./download";
import { EngineStore } from "./engine";
import { chosenCards, detectHardware, type ExecFn } from "./hardware";
import { IdleWatch } from "./idle";
import { ModelLibrary, type LibraryNews } from "./library";
import { cameFromElsewhere, machineMark } from "./machine";
import { startLimitMs, type ModelServer } from "./model-server";
import { looksLikeNetworkError, unreachableCopy } from "./reach";
import { LlamaCppRunner } from "./runner";
import { EngineRefusedError } from "./runners/openai";
import { evaluateServeGate, oneAtATime, pauseNews, pausePollMs, runsAlready, untilHeard } from "./serve";
import { untar } from "./untar";

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const seeds = (from: number, count: number) => Array.from({ length: count }, (_, at) => from + at);
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const dirs: string[] = [];
const folder = (name: string) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `np-${name}-`));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("knowing when someone uses the computer", () => {
  it.each(seeds(4001, 30))("looks only when asked to, never twice at once, and never shares on an old look (seed %i)", async (seed) => {
    const random = seeded(seed);
    let clock = 0;
    let idle: number | null = 0;
    let looks = 0;
    let atOnce = 0;
    const watch = new IdleWatch(
      async () => {
        looks += 1;
        atOnce += 1;
        expect(atOnce).toBe(1);
        await wait(0);
        atOnce -= 1;
        if (random() < 0.1) throw new Error("probe failed");
        return idle;
      },
      5_000,
      () => clock,
    );
    const off: HostConfig = { apiUrl: "https://a.test" };
    for (let step = 0; step < 20; step += 1) {
      watch.read(off);
      await watch.now({ ...off, schedule: { windows: [], paused: true }, idle: { pause_after_minutes: 5 } });
    }
    expect(looks).toBe(0);
    const on: HostConfig = { ...off, idle: { pause_after_minutes: 5 } };
    for (let step = 0; step < 60; step += 1) {
      clock += Math.floor(random() * 4_000);
      const changed = random() < 0.2;
      if (changed) {
        idle = random() < 0.3 ? null : Math.floor(random() * 900);
        clock += 5_000;
      }
      const before = looks;
      const [got] = await Promise.all([watch.now(on), watch.now(on), Promise.resolve(watch.read(on))]);
      expect(looks - before).toBeLessThanOrEqual(1);
      if (changed) expect([idle, null]).toContain(got);
    }
    expect(looks).toBeLessThanOrEqual(Math.ceil(clock / 5_000) + 1);
  });

  it.each(seeds(4041, 40))("says why it is paused, and until when only for sharing hours (seed %i)", (seed) => {
    const random = seeded(seed);
    const now = new Date(2026, 11, 21, Math.floor(random() * 24), Math.floor(random() * 60));
    const windows = random() < 0.5 ? ["daily 22:00-08:00"] : [];
    const idleSeconds = random() < 0.3 ? null : Math.floor(random() * 1_200);
    const manualPause = random() < 0.2;
    const pauseAfterMinutes = random() < 0.6 ? 10 : 0;
    const assumeIdleWhenUnknown = random() < 0.3;
    const gate = evaluateServeGate({ now, windows, idleSeconds, manualPause, pauseAfterMinutes, assumeIdleWhenUnknown });
    const open = windows.length === 0 || now.getHours() >= 22 || now.getHours() < 8;
    const wanted = manualPause ? "manual" : !open ? "schedule" : pauseAfterMinutes === 0 ? null : idleSeconds === null ? (assumeIdleWhenUnknown ? null : "unknown_idle") : idleSeconds >= 600 ? null : "owner_active";
    expect(gate.pausedReason).toBe(wanted);
    const news = pauseNews(gate, now, windows);
    expect(news?.reason ?? null).toBe(wanted);
    if (wanted === "schedule") expect(new Date(news!.until!).getHours()).toBe(22);
    else expect(news?.until).toBeUndefined();
    if (wanted === "owner_active" || wanted === "unknown_idle") expect(pausePollMs(gate, now, windows)).toBe(5_000);
  });
});

describe("telling the site", () => {
  it.each(seeds(4101, 40))("the last thing said is the last thing true, one message at a time (seed %i)", async (seed) => {
    const random = seeded(seed);
    let paused = false;
    let heard: boolean | null = null;
    let atOnce = 0;
    let sent = 0;
    const beat = oneAtATime(async () => {
      sent += 1;
      atOnce += 1;
      expect(atOnce).toBe(1);
      const said = paused;
      await wait(Math.floor(random() * 4));
      heard = said;
      atOnce -= 1;
      if (random() < 0.1) throw new Error("lost");
    });
    const all: Promise<unknown>[] = [];
    let asked = 0;
    for (let step = 0; step < 30; step += 1) {
      if (random() < 0.5) paused = !paused;
      asked += 1;
      all.push(beat().catch(() => {}));
      if (random() < 0.4) await wait(Math.floor(random() * 5));
    }
    await Promise.all(all);
    expect(heard).toBe(paused);
    expect(sent).toBeLessThanOrEqual(asked);
  });

  it.each(seeds(4151, 20))("a site that is briefly away is asked again, and a refusal ends at once (seed %i)", async (seed) => {
    const random = seeded(seed);
    const away = Math.floor(random() * 12);
    const refusal = random() < 0.4;
    const waits: number[] = [];
    const lines: string[] = [];
    let asks = 0;
    const ask = async () => {
      asks += 1;
      if (asks <= away) throw random() < 0.5 ? new TypeError("fetch failed") : new Error(`register ${[429, 500, 502, 503][Math.floor(random() * 4)]}: busy`);
      if (refusal) throw new Error('register 403: {"error":"host_revoked"}');
      return "in";
    };
    const got = await untilHeard(ask, (line) => lines.push(line), async (ms) => waits.push(ms)).catch((error: Error) => error.message);
    expect(got).toBe(refusal ? 'register 403: {"error":"host_revoked"}' : "in");
    expect(asks).toBe(away + 1);
    expect(waits.every((ms, at) => ms === Math.min(60_000, 2_000 * 2 ** at))).toBe(true);
    if (away > 0) expect(lines[0]).toMatch(/Still trying\.$/);
    for (const [at, line] of lines.entries()) if (at > 0) expect(line).not.toBe(lines[at - 1]);
  });

  it("a second copy sees the first, and nothing else on that port counts", async () => {
    const dir = folder("copies");
    const token = "t".repeat(32);
    expect(await runsAlready(dir)).toBe(false);
    let answer: () => [number, unknown] = () => [200, { jobs_in_flight: 0 }];
    const server = http.createServer((req, res) => {
      const [status, body] = req.headers.authorization === `Bearer ${token}` && req.url === "/state" ? answer() : [401, {}];
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    fs.writeFileSync(path.join(dir, "ipc.json"), JSON.stringify({ host: "127.0.0.1", port: (server.address() as AddressInfo).port, token }));
    expect(await runsAlready(dir)).toBe(true);
    answer = () => [200, { hello: "another program" }];
    expect(await runsAlready(dir)).toBe(false);
    answer = () => [401, {}];
    expect(await runsAlready(dir)).toBe(false);
    await new Promise((resolve) => server.close(resolve));
    expect(await runsAlready(dir)).toBe(false);
    fs.writeFileSync(path.join(dir, "ipc.json"), "{");
    expect(await runsAlready(dir)).toBe(false);
  });

  it("settings copied to another computer are noticed, and an unknown computer is left alone", () => {
    const one = machineMark("linux", () => "aaaa");
    const two = machineMark("linux", () => "bbbb");
    expect(one).not.toBe(two);
    expect(one).toBe(machineMark("linux", () => "aaaa"));
    expect(one).not.toContain("aaaa");
    expect(machineMark("linux", () => null)).toBeNull();
    expect(machineMark("linux", () => "uninitialized")).toBeNull();
    const cfg: HostConfig = { apiUrl: "https://a.test", hostId: "h", machine: one! };
    expect(cameFromElsewhere(cfg, two)).toBe(true);
    expect(cameFromElsewhere(cfg, one)).toBe(false);
    expect(cameFromElsewhere(cfg, null)).toBe(false);
    expect(cameFromElsewhere({ ...cfg, machine: undefined }, two)).toBe(false);
    expect(cameFromElsewhere({ ...cfg, hostId: undefined }, two)).toBe(false);
  });

  it("a wrong clock, a company certificate and a proxy each get their own way out", () => {
    const wrapped = (code: string, message = "") => new TypeError("fetch failed", { cause: Object.assign(new Error(message), { code }) });
    const say = (error: unknown, env: NodeJS.ProcessEnv = {}) => unreachableCopy(error, "https://pool.test", env, new Date(2019, 0, 2));
    expect(say(wrapped("CERT_NOT_YET_VALID"))).toContain("Jan 2, 2019");
    expect(say(new Error("certificate has expired"))).toContain("Correct the date");
    for (const code of ["SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"]) {
      expect(say(wrapped(code))).toContain("NODE_EXTRA_CA_CERTS");
      expect(looksLikeNetworkError(Object.assign(new Error("x"), { code }))).toBe(true);
    }
    expect(say(wrapped("ECONNREFUSED"), { HTTPS_PROXY: "http://user:secret@proxy:1" })).toBe("We couldn't reach NeuronPool at pool.test. Check the internet connection and the proxy set in HTTPS_PROXY, then try again.");
    expect(say(wrapped("ECONNREFUSED"))).toBe("We couldn't reach NeuronPool at pool.test. Check your internet connection and try again.");
    expect(looksLikeNetworkError(new Error("model_not_ready"))).toBe(false);
  });
});

const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");

describe.skipIf(process.platform === "win32")("getting the engine", () => {
  function packed(root: string): Buffer {
    const stage = path.join(root, "stage");
    const deep = path.join(stage, "build", "a".repeat(60), "b".repeat(60), "bin");
    fs.mkdirSync(deep, { recursive: true });
    fs.writeFileSync(path.join(deep, "llama-server"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    fs.writeFileSync(path.join(deep, "libx.so.1.2"), Buffer.alloc(300_000, 7));
    fs.symlinkSync("libx.so.1.2", path.join(deep, "libx.so"));
    const at = path.join(root, "engine.tar.gz");
    const made = spawnSync("tar", ["-czf", at, "-C", stage, "build"], { encoding: "utf8" });
    if (made.status !== 0) throw new Error(made.stderr);
    return fs.readFileSync(at);
  }

  it.each(seeds(4201, 24))("one download serves every asker, goes on where a line dropped, and says how far it is (seed %i)", async (seed) => {
    const random = seeded(seed);
    const root = folder("engine-drops");
    const body = Buffer.concat([packed(root)]);
    const name = `llama-b${seed}-bin-ubuntu-x64.tar.gz`;
    const url = `https://github.com/${ENGINE_REPOS.text}/releases/download/b${seed}/${name}`;
    const releases = [{ tag_name: `b${seed}`, draft: false, assets: [{ name, size: body.length, browser_download_url: url, digest: `sha256:${sha(body)}` }] }];
    let drops = Math.floor(random() * 5);
    let sent = 0;
    const seen: number[] = [];
    const make = () =>
      new EngineStore({
        product: "text",
        platform: "linux",
        arch: "x64",
        gpus: [],
        dir: path.join(root, "home"),
        apiUrl: "https://site.example",
        onProgress: (percent) => seen.push(percent),
        fetch: (async (input: string | URL | Request, init?: RequestInit) => {
          if (String(input) !== url) return Response.json({ releases });
          const from = Number(/bytes=(\d+)-/.exec(new Headers(init?.headers).get("range") ?? "")?.[1] ?? 0);
          let at = from;
          const cut = drops > 0 ? from + Math.floor((body.length - from) * random()) : Infinity;
          drops -= 1;
          const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
              if (at >= cut) return controller.error(new Error("connection reset"));
              if (at >= body.length) return controller.close();
              const end = Math.min(body.length, at + 97, cut);
              sent += end - at;
              controller.enqueue(new Uint8Array(body.subarray(at, end)));
              at = end;
            },
          });
          return new Response(stream, { status: from > 0 ? 206 : 200 });
        }) as typeof fetch,
      });
    const before = process.env.PATH;
    process.env.PATH = "/nowhere";
    try {
      let store = make();
      let engine: Awaited<ReturnType<EngineStore["get"]>> | null = null;
      for (let press = 0; press < 3 && !engine; press += 1) {
        const [one, two] = await Promise.all([store.get().catch(() => null), store.get().catch(() => null)]);
        expect(one).toBe(two);
        engine = one;
        store = make();
      }
      expect(engine, `seed ${seed}`).not.toBeNull();
      expect(sent).toBe(body.length);
      expect(seen.every((percent, at) => percent <= 99 && (at === 0 || percent >= seen[at - 1]!))).toBe(true);
      const beside = path.dirname(engine!.bin);
      expect(fs.readlinkSync(path.join(beside, "libx.so"))).toBe("libx.so.1.2");
      expect(fs.statSync(path.join(beside, "libx.so")).size).toBe(300_000);
      expect(fs.readdirSync(path.join(root, "home", "text")).sort()).toEqual([`b${seed}-cpu`, "engine.json"]);
    } finally {
      process.env.PATH = before;
    }
  });

  it("an archive that reaches outside its folder or is damaged is refused", () => {
    const root = folder("untar");
    const stage = path.join(root, "stage");
    fs.mkdirSync(stage);
    fs.symlinkSync("/etc/hosts", path.join(stage, "out"));
    spawnSync("tar", ["-czf", path.join(root, "out.tar.gz"), "-C", stage, "out"]);
    expect(() => untar(fs.readFileSync(path.join(root, "out.tar.gz")), path.join(root, "home"))).toThrow("unsafe archive");
    fs.rmSync(path.join(stage, "out"));
    fs.symlinkSync("../../../secret", path.join(stage, "up"));
    spawnSync("tar", ["-czf", path.join(root, "up.tar.gz"), "-C", stage, "up"]);
    expect(() => untar(fs.readFileSync(path.join(root, "up.tar.gz")), path.join(root, "home"))).toThrow("unsafe archive");
    expect(() => untar(Buffer.from("not an archive"), path.join(root, "home"))).toThrow();
  });
});

describe("cards chosen by their owner", () => {
  it.each(seeds(4301, 40))("CUDA_VISIBLE_DEVICES decides which cards count (seed %i)", async (seed) => {
    const random = seeded(seed);
    const cards = Array.from({ length: 1 + Math.floor(random() * 4) }, (_, at) => ({ name: `RTX ${4000 + at}`, uuid: `GPU-${at}${sha(Buffer.from(String(seed + at))).slice(0, 8)}` }));
    const exec: ExecFn = (cmd, args) => {
      if (cmd !== "nvidia-smi") return { status: 127, stdout: "", stderr: "", error: new Error("ENOENT") } as ReturnType<ExecFn>;
      const rows = args.some((arg) => arg.includes("uuid")) ? cards.map((card) => card.uuid) : cards.map((card) => `${card.name}, 24576`);
      return { status: 0, stdout: `${rows.join("\n")}\n`, stderr: "" } as ReturnType<ExecFn>;
    };
    const picks = cards.map((_, at) => at).filter(() => random() < 0.5);
    const byId = random() < 0.5;
    const kind = random();
    const value = kind < 0.2 ? undefined : kind < 0.3 ? "" : kind < 0.4 ? "-1" : picks.map((at) => (byId ? cards[at]!.uuid.slice(0, 8) : String(at))).join(",");
    const wanted = kind < 0.2 ? cards.map((_, at) => at) : kind < 0.4 ? [] : picks;
    const env = value === undefined ? {} : { CUDA_VISIBLE_DEVICES: value };
    const { gpus } = await detectHardware({ platform: "linux", arch: "x64", cpuModel: "c", totalMemBytes: 2 ** 35, exec, env });
    expect(gpus.map((gpu) => gpu.model)).toEqual(wanted.map((at) => cards[at]!.name));
    expect(chosenCards(env, exec)).toEqual(value === undefined ? null : wanted);
    expect(chosenCards({ CUDA_VISIBLE_DEVICES: "GPU-unknown" }, exec)).toBeNull();
  });

  it.each(["Card series", "Card Series", "Card Model"])("an AMD card is named whatever the tool calls it (%s)", async (label) => {
    const exec: ExecFn = (cmd) => (cmd === "rocm-smi" ? { status: 0, stdout: JSON.stringify({ card0: { "Card Vendor": "AMD", "Card SKU": "N/A", [label]: "Radeon RX 7900 XTX", "VRAM Total Memory (B)": String(24 * 1024 ** 3) } }), stderr: "" } : { status: 127, stdout: "", stderr: "", error: new Error("ENOENT") }) as ReturnType<ExecFn>;
    const { gpus } = await detectHardware({ platform: "linux", arch: "x64", cpuModel: "c", totalMemBytes: 2 ** 35, exec, env: {} });
    expect(gpus).toEqual([{ vendor: "amd", model: "Radeon RX 7900 XTX", vram_gb: 24 }]);
  });
});

function modelOf(id: string, size: number, parts = 1): LibraryModel {
  return { id, alias: null, kind: "chat", attempt: 1, files: Array.from({ length: parts }, (_, at) => ({ part: at === 0 ? ("model" as const) : ("more" as const), name: `${id.replace("/", "-")}-${at}.gguf`, size, sha256: sha(Buffer.from(`${id}${at}`)), urls: [`https://huggingface.co/${id}/resolve/main/${at}.gguf`] })) };
}

function libraryWith(dir: string, more: Partial<ConstructorParameters<typeof ModelLibrary>[0]> = {}) {
  const engine = { get: async () => ({ bin: "engine", backend: "cpu" as const, tag: null }), newest: async () => null };
  return new ModelLibrary({ apiUrl: "https://neuronpool.org", hardware: { arch: "x64", cpu: "cpu", ram_gb: 64, gpus: [] }, dir, engines: { text: engine, pictures: engine }, ...more });
}

describe("room for a model", () => {
  it.each(seeds(4401, 40))("a model in parts is refused before its first byte when the whole does not fit (seed %i)", (seed) => {
    const random = seeded(seed);
    const dir = folder("room");
    const size = 1_000 + Math.floor(random() * 5_000);
    const model = modelOf("maker/big", size, 1 + Math.floor(random() * 5));
    let missing = 0;
    for (const file of model.files) {
      const at = storedPath(dir, file);
      const kept = random() < 0.3 ? size : random() < 0.4 ? Math.floor(random() * size) : 0;
      if (kept > 0) {
        fs.mkdirSync(path.dirname(at), { recursive: true });
        fs.writeFileSync(kept === size ? at : partPath(at, file.urls[0]!, true), Buffer.alloc(kept));
      }
      missing += size - kept;
    }
    const opts = { dir, apiUrl: "https://neuronpool.org" };
    expect(hasRoomFor(model.files, opts, missing + spareFor(missing))).toBe(true);
    expect(hasRoomFor(model.files, opts, missing + spareFor(missing) - 1)).toBe(missing === 0);
  });

  it("a model that takes long to read gets longer to start", () => {
    expect(startLimitMs(1_000)).toBe(600_000);
    expect(startLimitMs(400e9)).toBeGreaterThan(3 * 3_600_000);
  });
});

describe("news about models", () => {
  it.each(seeds(4501, 12))("a download is told by whole percents, and a change of state at once (seed %i)", async (seed) => {
    const random = seeded(seed);
    const dir = folder("news");
    const size = 40_000 + Math.floor(random() * 40_000);
    const body = Buffer.alloc(size, seed % 251);
    const model = modelOf("maker/one", size);
    model.files[0]!.sha256 = sha(body);
    const news: LibraryNews[] = [];
    const reports = new Set<string>();
    const library = libraryWith(dir, {
      fetch: (async () => {
        let at = 0;
        return new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              if (at >= size) return controller.close();
              controller.enqueue(new Uint8Array(body.subarray(at, at + 40)));
              at += 40;
            },
          }),
        );
      }) as unknown as typeof fetch,
      startServer: (async (): Promise<ModelServer> => ({ url: "http://127.0.0.1:9", closed: new Promise(() => {}), stop: async () => {} })) as never,
    });
    let state = "";
    library.onChange((kind) => {
      const row = library.report()[0];
      reports.add(JSON.stringify(row));
      if (row && row.state !== state) expect(kind).toBe("state");
      state = row?.state ?? "";
      news.push(kind);
    });
    library.apply({ rev: 1, models: [model], training: null } satisfies Library);
    for (let turn = 0; turn < 600 && library.report()[0]!.state !== "ready"; turn += 1) await wait(5);
    expect(library.report()[0]!.state).toBe("ready");
    expect(news.filter((kind) => kind === "progress").length).toBeGreaterThan(500);
    expect(reports.size).toBeLessThanOrEqual(106);
  });

  it.each(seeds(4551, 20))("an engine that fails question after question is started again, and one refused question never counts (seed %i)", async (seed) => {
    const random = seeded(seed);
    const dir = folder("fails");
    const body = Buffer.from("model");
    const model = modelOf("maker/one", body.length);
    model.files[0]!.sha256 = sha(body);
    let starts = 0;
    const library = libraryWith(dir, {
      fetch: (async () => new Response(new Uint8Array(body))) as unknown as typeof fetch,
      startServer: (async (): Promise<ModelServer> => {
        starts += 1;
        let end!: () => void;
        const closed = new Promise<void>((resolve) => (end = resolve));
        return { url: "http://127.0.0.1:9", closed, stop: async () => end() };
      }) as never,
    });
    library.apply({ rev: 1, models: [model], training: null });
    const ready = async () => {
      for (let turn = 0; turn < 400 && library.report()[0]!.state !== "ready"; turn += 1) await wait(2);
      expect(library.report()[0]!.state).toBe("ready");
    };
    await ready();
    const answers = vi.spyOn(LlamaCppRunner.prototype, "complete");
    let inARow = 0;
    let wanted = 1;
    for (let step = 0; step < 25 && wanted < 4; step += 1) {
      const kind = random();
      if (kind < 0.55) answers.mockRejectedValueOnce(new Error("llamacpp 500"));
      else if (kind < 0.7) answers.mockRejectedValueOnce(new EngineRefusedError("request_refused:invalid_request"));
      else if (kind < 0.8) answers.mockRejectedValueOnce(new JobGoneError("job", 409));
      else answers.mockResolvedValueOnce({ content: "hi", prompt_tokens: 1, completion_tokens: 1 });
      await library.complete({ model: "maker/one", messages: [] }).catch(() => {});
      inARow = kind < 0.55 ? inARow + 1 : kind < 0.8 ? inARow : 0;
      if (inARow === 3) {
        inARow = 0;
        wanted += 1;
        await wait(5);
      }
      await ready();
      expect(starts).toBe(wanted);
    }
  });
});
