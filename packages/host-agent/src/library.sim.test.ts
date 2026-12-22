import { createHash } from "node:crypto";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Library, LibraryModel } from "@neuronpool/shared";
import { sameFileAt, storedPath } from "./download";
import { ModelLibrary } from "./library";
import { forgetTrainingFiles, reuseTrainingFiles } from "./training";
import { EngineError } from "./engine";
import { StartError, type ModelServer, type ServerPlan } from "./model-server";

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

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const home = process.env.HOME;
const dirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  if (home === undefined) delete process.env.HOME;
  else process.env.HOME = home;
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("the models a computer holds", () => {
  it.each(Array.from({ length: 16 }, (_, index) => 1101 + index))("an engine stops before its files go, and a locked folder never stops later models (seed %i)", async (seed) => {
    const random = seeded(seed);
    const locksFiles = seed % 2 === 0;
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "np-library-sim-"));
    dirs.push(root);
    process.env.HOME = root;
    const dir = path.join(root, "models");
    const bytes = new Map<string, Buffer>();
    const catalog: LibraryModel[] = Array.from({ length: 5 }, (_, index) => {
      const body = Buffer.from(Array.from({ length: 64 + Math.floor(random() * 200) }, () => Math.floor(random() * 256)));
      const name = `model-${seed}-${index}.gguf`;
      const url = `https://huggingface.co/maker/model-${index}/resolve/main/${name}`;
      bytes.set(url, body);
      return { id: `maker/model-${index}`, alias: null, kind: "chat", attempt: 1, files: [{ part: "model", name, size: body.length, sha256: createHash("sha256").update(body).digest("hex"), urls: [url] }] };
    });
    const folderOf = (model: LibraryModel) => path.dirname(storedPath(dir, model.files[0]!));

    const running = new Map<string, number>();
    const stops: Promise<void>[] = [];
    const startServer = async (_engine: unknown, plan: ServerPlan): Promise<ModelServer> => {
      const folder = path.dirname(plan.files[0]!.path);
      running.set(folder, (running.get(folder) ?? 0) + 1);
      let end!: () => void;
      const closed = new Promise<void>((resolve) => {
        end = resolve;
      });
      let asked: Promise<void> | null = null;
      return {
        url: "http://127.0.0.1:9",
        closed,
        stop: () => {
          asked ??= wait(10 + Math.floor(random() * 120)).then(() => {
            running.set(folder, running.get(folder)! - 1);
            end();
          });
          stops.push(asked);
          return asked;
        },
      };
    };

    const deletedWhileRunning: string[] = [];
    const flaky = new Set<string>();
    let refused = 0;
    const realRemove = fs.rmSync.bind(fs);
    vi.spyOn(fs, "rmSync").mockImplementation((target, options) => {
      const full = String(target);
      const busy = [...running].some(([folder, count]) => count > 0 && (folder === full || folder.startsWith(full + path.sep)));
      if (busy) deletedWhileRunning.push(full);
      const locked = busy ? locksFiles : flaky.delete(full);
      if (locked) {
        refused += 1;
        throw Object.assign(new Error(`EBUSY: resource busy or locked, rmdir '${full}'`), { code: "EBUSY" });
      }
      return realRemove(target, options);
    });

    const unhandled: unknown[] = [];
    const note = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", note);
    const lines: string[] = [];
    const engine = { get: async () => ({ bin: "engine", backend: "cpu" as const, tag: null }), newest: async () => null };
    const library = new ModelLibrary({
      apiUrl: "https://neuronpool.org",
      hardware: { arch: "x64", cpu: "cpu", ram_gb: 64, gpus: [] },
      dir,
      engines: { text: engine, pictures: engine },
      startServer: startServer as never,
      fetch: (async (input: string | URL | Request) => new Response(new Uint8Array(bytes.get(String(input))!))) as typeof fetch,
      log: (line) => lines.push(line),
      tidyWaitMs: 15,
    });
    const settled = async () => {
      for (let turn = 0; turn < 400 && (library.busy() || library.report().some((row) => row.state === "waiting")); turn += 1) await wait(10);
      await Promise.all(stops);
      await wait(150);
    };

    let wanted: LibraryModel[] = [];
    let rev = 0;
    try {
      for (let round = 0; round < 10; round += 1) {
        const before = wanted;
        wanted = catalog.filter(() => random() < 0.5);
        if (random() < 0.3) for (const model of before) if (!wanted.includes(model)) flaky.add(folderOf(model));
        rev += 1;
        library.apply({ rev, models: wanted, training: null } satisfies Library);
        if (random() < 0.5) await wait(Math.floor(random() * 60));
        else await settled();
      }
      await settled();
      const story = `seed ${seed} locks ${locksFiles} refused ${refused}\n${lines.join("\n")}`;
      expect(deletedWhileRunning, story).toEqual([]);
      expect(unhandled, story).toEqual([]);
      expect(library.report().map((row) => `${row.id} ${row.state}`).sort(), story).toEqual(wanted.map((model) => `${model.id} ready`).sort());
      for (const model of catalog) expect(fs.existsSync(folderOf(model)), `${model.id}\n${story}`).toBe(wanted.includes(model));
      const last = catalog.find((model) => !wanted.includes(model)) ?? catalog[0]!;
      library.apply({ rev: rev + 1, models: [last], training: null });
      await settled();
      expect(library.report(), story).toEqual([{ id: last.id, state: "ready", done: 0, error: null }]);
    } finally {
      library.apply({ rev: rev + 2, models: [], training: null });
      await settled();
      process.off("unhandledRejection", note);
    }
  });

  it.each(Array.from({ length: 8 }, (_, index) => 1251 + index))("says it downloads a model only while it does, and calls it by name (seed %i)", async (seed) => {
    const random = seeded(seed);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "np-library-told-"));
    dirs.push(root);
    process.env.HOME = root;
    const dir = path.join(root, "models");
    const made = (["model", "mmproj"] as const).map((part) => {
      const body = Buffer.from(Array.from({ length: 4000 + Math.floor(random() * 4000) }, () => Math.floor(random() * 256)));
      return { body, file: { part, name: `${part}.gguf`, size: body.length, sha256: createHash("sha256").update(body).digest("hex"), urls: [`https://huggingface.co/maker/eyes/resolve/main/${part}.gguf`] } };
    });
    const model: LibraryModel = { id: "maker/eyes", name: "Eyes 1B", alias: "eyes", kind: "chat", attempt: 1, files: made.map(({ file }) => file) };
    const inPieces = (body: Buffer) =>
      new ReadableStream<Uint8Array>({
        async start(out) {
          for (let at = 0; at < body.length; at += 500) {
            out.enqueue(new Uint8Array(body.subarray(at, at + 500)));
            await wait(1);
          }
          out.close();
        },
      });
    const engine = { get: async () => ({ bin: "engine", backend: "cpu" as const, tag: null }), newest: async () => null };
    for (const run of ["first", "again"]) {
      const lines: string[] = [];
      let end!: () => void;
      const closed = new Promise<void>((resolve) => (end = resolve));
      const library = new ModelLibrary({
        apiUrl: "https://neuronpool.org",
        hardware: { arch: "x64", cpu: "cpu", ram_gb: 64, gpus: [] },
        dir,
        engines: { text: engine, pictures: engine },
        startServer: (async () => ({ url: "http://127.0.0.1:9", closed, stop: async () => end() })) as never,
        fetch: (async (input: string | URL | Request) => new Response(inPieces(made.find(({ file }) => file.urls[0] === String(input))!.body))) as typeof fetch,
        log: (line) => lines.push(line),
        tidyWaitMs: 15,
      });
      library.apply({ rev: 1, models: [model], training: null });
      for (let turn = 0; turn < 400 && library.report()[0]?.state !== "ready"; turn += 1) await wait(10);
      expect(lines.at(-1)).toBe("Eyes 1B is ready.");
      expect(lines.filter((line) => line.startsWith("Downloading")).length, lines.join("\n")).toBe(run === "first" ? 1 : 0);
      if (run === "again") expect(lines).toEqual(["Eyes 1B is ready."]);
      expect([library.nameOf("maker/eyes"), library.nameOf("eyes"), library.nameOf("other")]).toEqual(["Eyes 1B", "Eyes 1B", "other"]);
      await library.stop();
    }
  });

  it.each(Array.from({ length: 12 }, (_, index) => 1301 + index))("a file damaged on disk is downloaded again, once, and a sound one never is (seed %i)", async (seed) => {
    const random = seeded(seed);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "np-library-damage-"));
    dirs.push(root);
    process.env.HOME = root;
    const dir = path.join(root, "models");
    const body = Buffer.from(Array.from({ length: 400 }, () => Math.floor(random() * 256)));
    const url = "https://huggingface.co/maker/one/resolve/main/one.gguf";
    const model: LibraryModel = { id: "maker/one", alias: null, kind: "chat", attempt: 1, files: [{ part: "model", name: "one.gguf", size: body.length, sha256: createHash("sha256").update(body).digest("hex"), urls: [url] }] };
    const stored = storedPath(dir, model.files[0]!);
    let downloads = 0;
    const run = async (engineNotices: boolean, brokenEngine: boolean) => {
      const library = new ModelLibrary({
        apiUrl: "https://site.test",
        token: "token",
        dir,
        hardware: { arch: "arm64", cpu: "cpu", ram_gb: 16, gpus: [] },
        slots: 1,
        fetch: (async () => {
          downloads += 1;
          return new Response(new Uint8Array(body), { status: 200 });
        }) as typeof fetch,
        engines: { text: { get: async () => ({ bin: "engine", backend: "cpu", tag: "b1" }), newest: async () => null }, pictures: { get: async () => ({ bin: "engine", backend: "cpu", tag: "b1" }), newest: async () => null } },
        startServer: async (_engine: unknown, plan: ServerPlan): Promise<ModelServer> => {
          const sound = fs.readFileSync(plan.files[0]!.path).equals(body);
          if (brokenEngine || (engineNotices && !sound)) throw new StartError("start_failed");
          return { url: "http://127.0.0.1:1", closed: new Promise(() => {}), stop: async () => {} };
        },
      } as ConstructorParameters<typeof ModelLibrary>[0]);
      library.apply({ rev: 1, models: [model] } as Library);
      for (let tries = 0; tries < 200 && !["ready", "failed"].includes(library.report()[0]!.state); tries += 1) await wait(5);
      const { state } = library.report()[0]!;
      await library.stop();
      return state;
    };
    expect(await run(true, false)).toBe("ready");
    expect(downloads).toBe(1);
    const quiet = random() < 0.5;
    const whole = new Date(1_790_000_000_000 + seed * 1_000);
    fs.utimesSync(stored, whole, whole);
    expect(await run(true, false)).toBe("ready");
    expect(downloads).toBe(1);
    const broken = Buffer.from(body);
    const at = Math.floor(random() * 300);
    broken.fill(broken[at]! ^ 0xff, at, at + 40);
    fs.writeFileSync(stored, broken);
    if (quiet) fs.utimesSync(stored, whole, whole);
    expect(await run(quiet, false), `seed ${seed}, noticed by ${quiet ? "the engine" : "its date"}`).toBe("ready");
    expect(fs.readFileSync(stored).equals(body)).toBe(true);
    expect(downloads).toBe(2);
    expect(await run(true, true)).toBe("failed");
    expect(downloads).toBe(2);
  });

  it.each(Array.from({ length: 12 }, (_, index) => 1401 + index))("lists that arrive out of order never bring back a removed model or restart one (seed %i)", async (seed) => {
    const random = seeded(seed);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "np-library-late-"));
    dirs.push(root);
    process.env.HOME = root;
    const model = (id: string, attempt: number): LibraryModel => {
      const body = Buffer.from(id);
      return { id, alias: null, kind: "chat", attempt, files: [{ part: "model", name: "m.gguf", size: body.length, sha256: createHash("sha256").update(body).digest("hex"), urls: [`https://huggingface.co/${id}/resolve/main/m.gguf`] }] };
    };
    const lists: Library[] = [];
    for (let rev = 1; rev <= 8; rev += 1) lists.push({ rev, models: ["m/a", "m/b", "m/c"].filter(() => random() < 0.6).map((id) => model(id, 1 + Math.floor(random() * 2))) } as Library);
    const library = new ModelLibrary({
      apiUrl: "https://site.test",
      token: "token",
      dir: path.join(root, "models"),
      hardware: { arch: "arm64", cpu: "cpu", ram_gb: 16, gpus: [] },
      slots: 1,
      fetch: (async (url: string) => new Response(new URL(String(url)).pathname.split("/").slice(1, 3).join("/"))) as unknown as typeof fetch,
      engines: { text: { get: async () => ({ bin: "engine", backend: "cpu", tag: "b1" }), newest: async () => null }, pictures: { get: async () => ({ bin: "engine", backend: "cpu", tag: "b1" }), newest: async () => null } },
      startServer: async (): Promise<ModelServer> => ({ url: "http://127.0.0.1:1", closed: new Promise(() => {}), stop: async () => {} }),
    } as ConstructorParameters<typeof ModelLibrary>[0]);
    const arriving = [...lists];
    for (let at = arriving.length - 1; at > 0; at -= 1) {
      const other = Math.max(0, at - Math.floor(random() * 4));
      [arriving[at], arriving[other]] = [arriving[other]!, arriving[at]!];
    }
    let newest = lists[0]!;
    let seen = 0;
    for (const list of arriving) {
      library.apply(list);
      if (list.rev >= seen) newest = list;
      seen = Math.max(seen, list.rev);
      expect(library.rev).toBe(seen);
      expect(library.report().map((row) => row.id).sort(), `seed ${seed}`).toEqual(newest.models.map((row) => row.id).sort());
      await wait(Math.floor(random() * 8));
    }
    await library.stop();
  });

  it.each(Array.from({ length: 16 }, (_, index) => 1451 + index))("a model removed while it answers finishes the answer first, for a while, and quitting never waits (seed %i)", async (seed) => {
    const random = seeded(seed);
    freshRoot("np-library-answering-");
    const how = (["finishes", "hangs", "quits"] as const)[seed % 3]!;
    const answerMs = 40 + Math.floor(random() * 80);
    const open = new Set<ServerResponse>();
    let stopping = false;
    let stopped = false;
    const engine = createServer((_req, res) => {
      if (stopping) return res.destroy();
      open.add(res);
      if (how !== "finishes") return;
      setTimeout(() => {
        if (stopping) return res.destroy();
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "Whole." }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
      }, answerMs);
    });
    await new Promise<void>((resolve) => engine.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(engine.address() as AddressInfo).port}`;
    const library = new ModelLibrary({
      apiUrl: "https://site.test",
      hardware: { arch: "arm64", cpu: "cpu", ram_gb: 16, gpus: [] },
      dir: path.join(process.env.HOME!, "models"),
      fetch: (async () => new Response("bytes")) as unknown as typeof fetch,
      engines: { text: quietEngine, pictures: quietEngine },
      finishMs: how === "hangs" ? 60 : 5_000,
      startServer: (async () => ({
        url,
        closed: new Promise(() => {}),
        stop: async () => {
          stopping = true;
          for (const res of open) res.destroy();
          await wait(20);
          stopped = true;
        },
      })) as never,
    });
    try {
      library.apply({ rev: 1, models: [small("m/a", "bytes")], training: null });
      for (let turn = 0; turn < 200 && library.report()[0]?.state !== "ready"; turn += 1) await wait(5);
      const answer = library.complete({ model: "m/a", messages: [{ role: "user", content: "hi" }] }).then(
        (result) => result.content,
        () => "cut",
      );
      while (open.size === 0) await wait(2);
      const before = Date.now();
      library.apply({ rev: 2, models: [], training: null });
      expect(await library.models()).toEqual([]);
      if (how === "quits") {
        await library.stop();
        expect(stopped).toBe(true);
      }
      expect(await answer).toBe(how === "finishes" ? "Whole." : "cut");
      expect(Date.now() - before).toBeLessThan(2_000);
      for (let turn = 0; turn < 100 && !stopped; turn += 1) await wait(5);
      expect(stopped).toBe(true);
    } finally {
      await library.stop();
      engine.closeAllConnections();
      engine.close();
    }
  });

  const small = (id: string, text: string, urls = [`https://huggingface.co/${id}/resolve/main/m.gguf`]): LibraryModel => {
    const body = Buffer.from(text);
    return { id, alias: null, kind: "chat", attempt: 1, files: [{ part: "model", name: "m.gguf", size: body.length, sha256: createHash("sha256").update(body).digest("hex"), urls }] };
  };
  const quietEngine = { get: async () => ({ bin: "engine", backend: "cpu" as const, tag: "b1" }), newest: async () => null };
  const freshRoot = (name: string) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), name));
    dirs.push(root);
    process.env.HOME = root;
    return root;
  };

  it.each(Array.from({ length: 16 }, (_, index) => 1501 + index))("pauses, slow downloads and engines that stop never strand a model or start one while paused (seed %i)", async (seed) => {
    const random = seeded(seed);
    const root = freshRoot("np-library-pause-");
    let now = 1_790_000_000_000;
    let asleep = false;
    let slow: (() => void) | null = null;
    const startedAsleep: string[] = [];
    const ends = new Map<string, () => void>();
    const lines: string[] = [];
    const library = new ModelLibrary({
      apiUrl: "https://site.test",
      dir: path.join(root, "models"),
      hardware: { arch: "arm64", cpu: "cpu", ram_gb: 16, gpus: [] },
      now: () => now,
      log: (line) => lines.push(line),
      engines: { text: quietEngine, pictures: quietEngine },
      fetch: (async (url: string) => {
        const id = new URL(String(url)).pathname.split("/").slice(1, 3).join("/");
        if (id === "m/slow") await new Promise<void>((resolve) => (slow = resolve));
        return new Response(id);
      }) as unknown as typeof fetch,
      startServer: (async (_engine: unknown, plan: ServerPlan, signal: AbortSignal): Promise<ModelServer> => {
        const id = fs.readFileSync(plan.files[0]!.path, "utf8");
        if (asleep) startedAsleep.push(id);
        await wait(Math.floor(random() * 12));
        if (signal.aborted) throw new StartError("start_failed");
        let end!: () => void;
        const closed = new Promise<void>((resolve) => (end = resolve));
        ends.set(id, end);
        return { url: "http://127.0.0.1:1", closed, stop: async () => end() };
      }) as never,
    });
    const states = () => Object.fromEntries(library.report().map((row) => [row.id, row.state]));
    const until = async (done: () => boolean, what: string) => {
      for (let turn = 0; turn < 400 && !done(); turn += 1) await wait(5);
      expect(done(), `seed ${seed}: ${what}\n${JSON.stringify(library.report())}\n${lines.join("\n")}`).toBe(true);
    };
    library.apply({ rev: 1, models: ["m/a", "m/b", "m/slow"].map((id) => small(id, id)), training: null });
    const quick = () => states()["m/a"] === "ready" && states()["m/b"] === "ready";
    await until(quick, "quick models are ready while another downloads");
    const slowEndsAsleep = random() < 0.5;
    for (let round = 0; round < 6; round += 1) {
      now += 3 * 60_000 + Math.floor(random() * 60_000);
      if (random() < 0.5) ends.get(random() < 0.5 ? "m/a" : "m/b")!();
      if (random() < 0.5) await wait(Math.floor(random() * 10));
      asleep = true;
      await library.stop();
      if (round === 3 && slowEndsAsleep) slow!();
      await wait(Math.floor(random() * 15));
      expect(Object.values(states()).includes("ready"), `seed ${seed}`).toBe(false);
      asleep = false;
      await library.start();
      await until(quick, `both are back after pause ${round}`);
    }
    if (!slowEndsAsleep) slow!();
    await until(() => states()["m/slow"] === "ready", "the slow one arrives");
    expect(startedAsleep).toEqual([]);

    for (let stop = 0; stop < 8; stop += 1) {
      now += 4 * 60_000;
      ends.get("m/a")!();
      await wait(0);
      await until(() => states()["m/a"] === "ready", `stop ${stop}, minutes apart, starts it again`);
    }
    now += 60 * 60_000;
    for (let stop = 0; stop < 4; stop += 1) {
      now += 10_000;
      ends.get("m/a")!();
      await wait(0);
      if (stop < 3) await until(() => states()["m/a"] === "ready", `quick stop ${stop} starts it again`);
    }
    await until(() => states()["m/a"] === "failed", "four quick stops give up");
    expect(library.report().find((row) => row.id === "m/a")!.error).toBe("keeps_stopping");
    await library.stop();
    await library.start();
    await until(quick, "a pause and resume tries it again");
    await library.stop();
  });

  it.each(Array.from({ length: 12 }, (_, index) => 1551 + index))("a model that could not start for lack of internet tries again by itself, a few times, and never once removed (seed %i)", async (seed) => {
    const random = seeded(seed);
    const root = freshRoot("np-library-retry-");
    const away = Math.floor(random() * 8);
    const then = (["left", "removed", "paused"] as const)[seed % 3]!;
    let tries = 0;
    const library = new ModelLibrary({
      apiUrl: "https://site.test",
      dir: path.join(root, "models"),
      hardware: { arch: "arm64", cpu: "cpu", ram_gb: 16, gpus: [] },
      retryMs: then === "left" ? 2 : 60,
      engines: {
        text: {
          ...quietEngine,
          get: async () => {
            tries += 1;
            if (tries <= (then === "left" ? away : 1)) throw new EngineError("no internet");
            return quietEngine.get();
          },
        },
        pictures: quietEngine,
      },
      fetch: (async (url: string) => new Response(new URL(String(url)).pathname.split("/").slice(1, 3).join("/"))) as unknown as typeof fetch,
      startServer: (async () => ({ url: "http://127.0.0.1:1", closed: new Promise<void>(() => {}), stop: async () => {} })) as never,
    });
    library.apply({ rev: 1, models: [small("m/a", "m/a")], training: null });
    const settled = () => ["ready", "failed"].includes(library.report()[0]!.state);
    for (let turn = 0; turn < 400 && !settled(); turn += 1) await wait(5);
    if (then === "paused") {
      await library.stop();
      await library.start();
      for (let turn = 0; turn < 400 && library.report()[0]!.state !== "ready"; turn += 1) await wait(1);
      const seen = new Set<string>();
      library.onChange(() => seen.add(library.report()[0]!.state));
      await wait(150);
      expect([...seen]).toEqual([]);
      expect(library.report()[0]!.state).toBe("ready");
      expect(tries).toBe(2);
      return;
    }
    if (then === "removed") {
      library.apply({ rev: 2, models: [], training: null });
      await wait(150);
      expect(tries).toBe(1);
      expect(library.report()).toEqual([]);
      return;
    }
    await wait(250);
    expect(library.report()[0]!.state, `seed ${seed} away ${away}`).toBe(away <= 4 ? "ready" : "failed");
    expect(tries).toBe(Math.min(away, 4) + 1);
  });

  it.each([1601, 1602, 1603, 1604])("a model in pieces starts from files kept elsewhere under other names, on drives without links (seed %i)", async (seed) => {
    const random = seeded(seed);
    const root = freshRoot("np-library-pieces-");
    const pieces = Array.from({ length: 2 + Math.floor(random() * 3) }, (_, index) => `piece ${index} of ${seed}`);
    const files = pieces.map((text, index) => {
      const body = Buffer.from(text);
      return { part: index === 0 ? ("model" as const) : ("more" as const), name: `big-0000${index + 1}-of-0000${pieces.length}.gguf`, size: body.length, sha256: createHash("sha256").update(body).digest("hex"), urls: [`https://huggingface.co/maker/big/resolve/main/big-0000${index + 1}-of-0000${pieces.length}.gguf`] };
    });
    const blobs = path.join(root, ".cache", "huggingface", "hub", "models--maker--big", "blobs");
    fs.mkdirSync(blobs, { recursive: true });
    for (const [index, file] of files.entries()) if (random() < 0.7) fs.writeFileSync(path.join(blobs, file.sha256), pieces[index]!);
    const refuse = (code: string) => () => {
      throw Object.assign(new Error(code), { code });
    };
    if (seed % 2 === 0) vi.spyOn(fs, "linkSync").mockImplementation(refuse("EXDEV"));
    if (seed % 4 === 0) vi.spyOn(fs, "symlinkSync").mockImplementation(refuse("EPERM"));
    const read: string[][] = [];
    const library = new ModelLibrary({
      apiUrl: "https://site.test",
      dir: path.join(root, "models"),
      hardware: { arch: "arm64", cpu: "cpu", ram_gb: 16, gpus: [] },
      engines: { text: quietEngine, pictures: quietEngine },
      fetch: (async (url: string) => new Response(pieces[files.findIndex((file) => file.urls[0] === String(url))])) as unknown as typeof fetch,
      startServer: (async (_engine: unknown, plan: ServerPlan): Promise<ModelServer> => {
        const folder = path.dirname(plan.files[0]!.path);
        read.push(files.map((file) => fs.readFileSync(path.join(folder, file.name), "utf8")));
        expect(path.basename(plan.files[0]!.path)).toBe(files[0]!.name);
        return { url: "http://127.0.0.1:1", closed: new Promise(() => {}), stop: async () => {} };
      }) as never,
    });
    library.apply({ rev: 1, models: [{ id: "maker/big", alias: null, kind: "chat", attempt: 1, files }], training: null });
    for (let turn = 0; turn < 300 && library.busy(); turn += 1) await wait(5);
    expect(library.report()).toEqual([{ id: "maker/big", state: "ready", done: 0, error: null }]);
    expect(read).toEqual([pieces]);
    await library.stop();
  });

  it.each([true, false])("a training that ended leaves its result and none of the owner's files (links work: %s)", (links) => {
    const root = freshRoot("np-library-training-");
    const training = path.join(root, "training");
    const examples = path.join(training, "files", "a04fdf3bc281eecc", "examples.jsonl");
    const result = path.join(training, "work", "t1", "result", "model.gguf");
    for (const file of [examples, result]) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `bytes of ${path.basename(file)}`);
    }
    if (!links) {
      vi.spyOn(fs, "linkSync").mockImplementation(() => {
        throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      });
    }
    const kept = path.join(root, "models", "0123456789abcdef", "model.gguf");
    sameFileAt(result, kept, false);
    expect(forgetTrainingFiles(training)).toBe(true);
    expect(fs.existsSync(examples)).toBe(false);
    expect(fs.readFileSync(kept, "utf8")).toBe("bytes of model.gguf");
    expect(forgetTrainingFiles(training)).toBe(true);
  });

  it.each([1651, 1652, 1653, 1654, 1655, 1656, 1657, 1658])("a trained model starts from the files its training already fetched (seed %i)", (seed) => {
    const random = seeded(seed);
    const root = freshRoot("np-library-reuse-");
    const training = path.join(root, "training");
    const models = path.join(root, "models");
    const links = random() < 0.5;
    const over = random() < 0.7;
    const wanted = Array.from({ length: 4 }, (_, at) => ({ part: "model" as const, name: `part-${at}.gguf`, size: 6, sha256: `${at}`.repeat(64), urls: [] }));
    const held = wanted.map(() => (["whole", "short", "none", "both"] as const)[Math.floor(random() * 4)]!);
    const put = (file: string, text: string) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    };
    for (const [at, file] of wanted.entries()) {
      if (held[at] !== "none") put(storedPath(path.join(training, "files"), file), held[at] === "short" ? "cut" : "engine");
      if (held[at] === "both") put(storedPath(models, file), "stayed");
    }
    const examples = path.join(training, "files", "a04fdf3bc281eecc", "examples.jsonl");
    put(examples, "private");
    if (!links) {
      vi.spyOn(fs, "linkSync").mockImplementation(() => {
        throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      });
    }
    reuseTrainingFiles(training, models, wanted, over);
    if (!over) for (const [at, file] of wanted.entries()) expect(fs.existsSync(storedPath(path.join(training, "files"), file))).toBe(held[at] !== "none");
    forgetTrainingFiles(training);
    for (const [at, file] of wanted.entries()) {
      const spot = storedPath(models, file);
      const text = fs.existsSync(spot) ? fs.readFileSync(spot, "utf8") : null;
      expect(text).toBe(held[at] === "both" ? "stayed" : held[at] === "whole" && (links || over) ? "engine" : null);
    }
    expect(fs.existsSync(examples)).toBe(false);
  });

  it.each(Array.from({ length: 30 }, (_, index) => 1701 + index))("computers that share a models folder never take each other's files or yours (seed %i)", async (seed) => {
    const random = seeded(seed);
    const root = freshRoot("np-library-shared-");
    const dir = path.join(root, "models");
    const yours = path.join(dir, "0123456789abcdef", "copied-in.gguf");
    fs.mkdirSync(path.dirname(yours), { recursive: true });
    fs.writeFileSync(yours, "yours");
    const names = ["m/a", "m/b", "m/c"];
    const libraries = [0, 1, 2].map((at) => ({
      held: [] as string[],
      rev: 0,
      library: new ModelLibrary({
        apiUrl: "https://site.test",
        dir,
        home: path.join(root, `home-${at}`),
        hardware: { arch: "arm64", cpu: "cpu", ram_gb: 16, gpus: [] },
        engines: { text: quietEngine, pictures: quietEngine },
        fetch: (async (url: string) => new Response(new URL(String(url)).pathname.split("/").slice(1, 3).join("/"))) as unknown as typeof fetch,
        startServer: (async () => ({ url: "http://127.0.0.1:1", closed: new Promise(() => {}), stop: async () => {} })) as never,
        tidyWaitMs: 5,
      }),
    }));
    const settle = async () => {
      for (let turn = 0; turn < 400 && libraries.some(({ library }) => library.busy()); turn += 1) await wait(5);
      await wait(15);
    };
    const give = (one: (typeof libraries)[number], held: string[]) => {
      one.held = held;
      one.library.apply({ rev: ++one.rev, models: held.map((id) => small(id, id)), training: null });
    };
    for (let turn = 0; turn < 8; turn += 1) {
      give(libraries[Math.floor(random() * 3)]!, names.filter(() => random() < 0.5));
      await settle();
      for (const { held, library } of libraries) {
        expect(library.report().map((row) => [row.id, row.state]).sort()).toEqual(held.map((id) => [id, "ready"]).sort());
        for (const id of held) expect(fs.readFileSync(storedPath(dir, small(id, id).files[0]!), "utf8")).toBe(id);
      }
      const used = new Set(libraries.flatMap(({ held }) => held));
      expect(fs.readdirSync(dir).filter((name) => /^[0-9a-f]{16}$/.test(name)).length).toBe(used.size + 1);
    }
    for (const one of libraries) give(one, []);
    await settle();
    expect(fs.readdirSync(dir).filter((name) => /^[0-9a-f]{16}$/.test(name))).toEqual(["0123456789abcdef"]);
    expect(fs.readFileSync(yours, "utf8")).toBe("yours");
    for (const { library } of libraries) await library.stop();
  });

  it("a models folder it cannot write to is named instead of ending the app", async () => {
    const root = freshRoot("np-library-locked-");
    const dir = path.join(root, "models");
    fs.mkdirSync(dir);
    fs.chmodSync(dir, 0o555);
    const lines: string[] = [];
    const make = (at: string) => new ModelLibrary({ apiUrl: "https://site.test", dir: at, hardware: { arch: "arm64", cpu: "cpu", ram_gb: 16, gpus: [] }, engines: { text: quietEngine, pictures: quietEngine }, fetch: (async () => new Response("m/a")) as unknown as typeof fetch, log: (line) => lines.push(line) });
    try {
      for (const library of [make(dir), make(path.join(dir, "inside"))]) {
        library.apply({ rev: 1, models: [small("m/a", "m/a")], training: null });
        for (let turn = 0; turn < 300 && library.busy(); turn += 1) await wait(5);
        expect(library.report()).toEqual([{ id: "m/a", state: "failed", done: 0, error: "folder_locked" }]);
      }
      expect(lines.join("\n")).toContain("NEURONPOOL_MODELS_DIR");
    } finally {
      fs.chmodSync(dir, 0o755);
    }
  });
});
