import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { awayCommand, engineAwayCopy, getCommand, helpText, logoutCommand, openSettings, optionProblem, printable, removeCommand, resumedCopy, type LibraryClient } from "./cli";
import { DamagedSettingsError, loadConfig, reachThisComputerDirectly, saveConfig, type HostConfig } from "./config";
import { AnswerStoppedError, JobGoneError } from "./abort";
import { parseWindow, isInWindow } from "./schedule";
import { DayCount, executeJob, gateFromConfig, servingCopy, troubleCopy } from "./serve";
import { installCrashReporter } from "./telemetry";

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

const promised = helpText("https://site.test")
  .split("\n")
  .flatMap((line) => {
    const cmd = /^ {2}([a-z-]+)/.exec(line)?.[1];
    return cmd ? [...line.matchAll(/(--[a-z-]+)( <[^>]+>| [A-Z]\w+| speech| ht-)?/g)].map((found) => ({ cmd, option: found[1]!, valued: found[2] !== undefined })) : [];
  });

describe("what people type after a command", () => {
  it("every option in the help is accepted, and no slip of a letter is taken for it", () => {
    expect(promised.length).toBeGreaterThan(10);
    const random = seeded(31);
    for (const { cmd, option, valued } of promised) {
      expect(optionProblem(cmd, valued ? [option, "value"] : [option]), `${cmd} ${option}`).toBeNull();
      if (valued) expect(optionProblem(cmd, [option]), `${cmd} ${option} alone`).toBe(`${option} needs a value.`);
      const at = 2 + Math.floor(random() * (option.length - 2));
      const slip = `${option.slice(0, at)}${option.slice(at + 1)}`;
      expect(optionProblem(cmd, [slip]), `${cmd} ${slip}`).toBe(`Unknown option ${slip}.`);
    }
    expect(optionProblem("update", ["now"])).toBe("Unknown word now.");
    expect(optionProblem("get", ["qwen3.5", "2b", "--version", "Q4_K_M"])).toBeNull();
    expect(optionProblem("schedule", ["add", "mon-fri 22:00-08:00"])).toBeNull();
  });

  it.each(Array.from({ length: 40 }, (_, index) => 51 + index))("resume promises questions only when the computer takes them (seed %i)", (seed) => {
    const random = seeded(seed);
    const start = Math.floor(random() * 24);
    const end = (start + 1 + Math.floor(random() * 22)) % 24;
    const hour = (value: number) => `${String(value).padStart(2, "0")}:00`;
    const cfg = {
      schedule: { paused: false, windows: random() < 0.6 ? [`mon-sun ${hour(start)}-${hour(end)}`] : [] },
      idle: random() < 0.5 ? { pause_after_minutes: 1 + Math.floor(random() * 20) } : undefined,
    } as HostConfig;
    const now = new Date(2026, 11, 1 + Math.floor(random() * 28), Math.floor(random() * 24), Math.floor(random() * 60));
    const idle = Math.floor(random() * 1_800);
    const { state } = gateFromConfig(cfg, now, idle);
    const said = resumedCopy(cfg, now, idle);
    expect(said === "This computer takes questions again.", `${state}: ${said}`).toBe(state === "active");
    if (state === "paused:schedule") expect(said).toContain(new Date(2026, 0, 1, start).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }));
    if (state === "paused:owner_active") expect(said).toContain(`${cfg.idle!.pause_after_minutes} minute`);
  });

  it.each(Array.from({ length: 30 }, (_, index) => 301 + index))("away shares only once nobody uses the computer, and off undoes it (seed %i)", async (seed) => {
    const random = seeded(seed);
    const said: string[] = [];
    for (const kind of ["log", "error"] as const) vi.spyOn(console, kind).mockImplementation((...line: unknown[]) => void said.push(line.join(" ")));
    const cfg: HostConfig = { apiUrl: "https://site.test", schedule: { windows: [], paused: false }, idle: random() < 0.3 ? { stop_runner: true } : undefined };
    const kept = cfg.idle?.stop_runner;
    let saves = 0;
    let minutes: number | null = null;
    for (let step = 0; step < 12; step += 1) {
      const given = Math.floor(random() * 30) + 1;
      const typed = [["on"], ["on", String(given)], ["off"], ["on", "0"], ["on", "1.5"], ["on", "soon"], ["off", "5"], [], ["on", "5", "6"]][Math.floor(random() * 9)]!;
      const good = typed.length === 1 || (typed.length === 2 && typed[1] === String(given) && typed[0] === "on");
      const before = saves;
      const blind = random() < 0.3;
      process.exitCode = 0;
      said.length = 0;
      await awayCommand(typed, cfg, () => void (saves += 1), { idleSeconds: blind ? null : 0 });
      expect(process.exitCode, typed.join(" ")).toBe(good ? 0 : 1);
      expect(saves - before).toBe(good ? 1 : 0);
      if (good) minutes = typed[0] === "off" ? null : typed[1] ? given : 5;
      if (good && typed[0] === "on") expect(said.join(" ").includes("can't tell when you're away")).toBe(blind);
      expect(cfg.idle?.stop_runner).toBe(kept);
      expect(gateFromConfig(cfg, new Date(), 0).state).toBe(minutes === null ? "active" : "paused:owner_active");
      expect(gateFromConfig(cfg, new Date(), (minutes ?? 0) * 60 + 1).state).toBe("active");
    }
    process.exitCode = 0;
  });

  it.each([91, 92, 93, 94])("a proxy never stands between the app and its own engine (seed %i)", (seed) => {
    const random = seeded(seed);
    const kept = random() < 0.5 ? "intranet.test,localhost" : undefined;
    const env: NodeJS.ProcessEnv = { ...(random() < 0.5 ? { https_proxy: "http://p.test" } : { HTTP_PROXY: "http://p.test" }), ...(kept ? { no_proxy: kept } : {}) };
    reachThisComputerDirectly(env);
    reachThisComputerDirectly(env);
    const names = env.NO_PROXY!.split(",");
    expect(env.no_proxy).toBe(env.NO_PROXY);
    expect(new Set(names).size).toBe(names.length);
    for (const name of ["127.0.0.1", "localhost", ...(kept?.split(",") ?? [])]) expect(names).toContain(name);
    const none: NodeJS.ProcessEnv = {};
    reachThisComputerDirectly(none);
    expect(none).toEqual({});
  });

  it("names from other people cannot steer the terminal", () => {
    const random = seeded(7);
    for (let turn = 0; turn < 200; turn += 1) {
      const text = String.fromCodePoint(...Array.from({ length: 30 }, () => Math.floor(random() * 0x2100)).filter((code) => code < 0xd800));
      const shown = printable(text);
      expect(shown).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e]/);
    }
    expect(printable("Ana\u001b[2J’s pool\n👩‍💻 مرحبا")).toBe("Ana[2J’s pool\n👩‍💻 مرحبا");
  });

  it.each([71, 72, 73, 74, 75, 76])("a crash is shown, reported once an hour, and always ends the app (seed %i)", async (seed) => {
    const random = seeded(seed);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "np-crash-"));
    const shown = vi.spyOn(console, "error").mockImplementation(() => {});
    const added: Array<(error: unknown) => void> = [];
    const listen = vi.spyOn(process, "on").mockImplementation(((event: string, listener: (error: unknown) => void) => {
      if (event === "uncaughtException") added.push(listener);
      return process;
    }) as never);
    let now = 1_790_000_000_000;
    const reported = new Map<string, number>();
    let sent = 0;
    try {
      for (let start = 0; start < 12; start += 1) {
        now += Math.floor(random() * 40 * 60_000);
        const name = random() < 0.5 ? "first" : "second";
        const siteHangs = random() < 0.2;
        const codes: number[] = [];
        installCrashReporter({ apiUrl: "https://site.test", telemetry: true }, {
          env: {},
          now: () => now,
          toldFile: path.join(dir, "told.json"),
          exit: (code) => codes.push(code),
          fetchImpl: (async () => {
            sent += 1;
            if (siteHangs) await new Promise(() => {});
            return new Response("{}");
          }) as unknown as typeof fetch,
        });
        const crash = Object.assign(new Error(name), { stack: name });
        const from = sent;
        added.at(-1)!(crash);
        added.at(-1)!(crash);
        await vi.waitFor(() => expect(codes).toEqual([1]), { timeout: 4_000, interval: 5 });
        const due = !reported.has(name) || now - reported.get(name)! >= 60 * 60_000;
        if (due) reported.set(name, now);
        expect(sent - from, `seed ${seed} start ${start}`).toBe(due ? 1 : 0);
        expect(shown).toHaveBeenLastCalledWith(crash);
      }
    } finally {
      listen.mockRestore();
      shown.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it("an engine that is off is named, with what to do", () => {
    expect(engineAwayCopy({ NEURONPOOL_RUNNER: "ollama" })).toBe("Ollama isn't answering at http://127.0.0.1:11434. Start Ollama, then run neuronpool serve again.");
    expect(engineAwayCopy({ NEURONPOOL_RUNNER: "vllm" })).toContain("vLLM");
  });

  it("answers counted today start again at midnight", () => {
    let now = new Date(2026, 11, 21, 23, 50);
    const count = new DayCount(() => now);
    count.add();
    count.add();
    expect(count.today()).toBe(2);
    now = new Date(2026, 11, 22, 0, 1);
    expect(count.today()).toBe(0);
    count.add();
    expect(count.today()).toBe(1);
  });
});

describe("models named the way people type them", () => {
  const catalog = ["huggingfacetb/smollm2-360m-instruct", "huggingfacetb/smollm2-135m-instruct", "qwen/qwen3.5-2b", "qwen/qwen3.5-2b-coder", "google/gemma-4-e4b"].map((id) => ({ id, name: id.split("/")[1]!.replaceAll("-", " ").toUpperCase(), repo: id, size: 1_000, computer: { id: "mine" } }));

  function run() {
    const removed: string[] = [];
    const said: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => void said.push(line));
    vi.spyOn(console, "error").mockImplementation((line: string) => void said.push(line));
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    const client = {
      heldModels: async () => catalog,
      findModels: async (words: string) => catalog.filter((model) => words.split(" ").every((word) => model.id.includes(word))),
      addModel: async (_: string, model: { id: string }) => ({ ...model, name: model.id, size: 1_000 }),
      removeModel: async (_: string, id: string) => void removed.push(id),
    } as unknown as LibraryClient;
    return { removed, said, exit, client };
  }

  it.each(Array.from({ length: 30 }, (_, index) => 301 + index))("remove takes the words get took, and asks when two models fit (seed %i)", async (seed) => {
    const random = seeded(seed);
    const { removed, said, client } = run();
    try {
      const model = catalog[Math.floor(random() * catalog.length)]!;
      const parts = model.id.split(/[/-]/).filter(() => random() < 0.6);
      const words = parts.length > 0 ? parts : [model.id];
      const fits = catalog.filter((one) => words.every((word) => one.id.includes(word)));
      const exact = catalog.find((one) => one.id === words.join(" ") || one.id.endsWith(`/${words.join(" ")}`) || one.name.toLowerCase() === words.join(" "));
      await removeCommand(words.map((word) => (random() < 0.3 ? word.toUpperCase() : word)), { hostId: "mine" } as HostConfig, client);
      const story = `${words.join(" ")}: ${said.join(" | ")}`;
      if (exact || fits.length === 1) expect(removed, story).toEqual([(exact ?? fits[0]!).id]);
      else {
        expect(removed, story).toEqual([]);
        for (const one of fits) expect(said.join("\n")).toContain(`neuronpool remove ${one.id}`);
      }
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("get works right after login, before the computer was ever shared", async () => {
    for (const [cfg, works] of [[{ hostToken: "t" }, true], [{ hostToken: "t", hostId: "mine" }, true], [{}, false]] as const) {
      const { said, exit, client } = run();
      const known = { ...cfg } as HostConfig;
      const introduce = vi.fn(async () => void (known.hostId = "mine"));
      try {
        await getCommand(["qwen3.5", "2b"], known, client, introduce);
        expect(introduce).toHaveBeenCalledTimes("hostToken" in cfg && !("hostId" in cfg) ? 1 : 0);
        expect(said[0]).toMatch(works ? /^Adding qwen\/qwen3\.5-2b/ : /^Sign in first/);
        expect(exit).toHaveBeenCalledTimes(works ? 0 : 1);
      } finally {
        vi.restoreAllMocks();
      }
    }
  });
});

const NAMES = [
  ["sun", "sunday"],
  ["mon", "monday"],
  ["tue", "tues", "tuesday"],
  ["wed", "wednesday"],
  ["thu", "thurs", "thursday"],
  ["fri", "friday"],
  ["sat", "saturday"],
];
const DAYS: Array<[string, number[]]> = [
  ["", [0, 1, 2, 3, 4, 5, 6]],
  ["daily ", [0, 1, 2, 3, 4, 5, 6]],
  ["Every day ", [0, 1, 2, 3, 4, 5, 6]],
  ["weekdays ", [1, 2, 3, 4, 5]],
  ["Weekends, ", [0, 6]],
];

describe("sharing hours the way people write them", () => {
  it.each(Array.from({ length: 80 }, (_, index) => 401 + index))("mean the same however they are written (seed %i)", (seed) => {
    const random = seeded(seed);
    const pick = <T,>(list: readonly T[]) => list[Math.floor(random() * list.length)]!;
    const cased = (word: string) => pick([word, word.toUpperCase(), word[0]!.toUpperCase() + word.slice(1)]);
    const start = Math.floor(random() * 96) * 15;
    const end = (start + 15 + Math.floor(random() * 94) * 15) % 1_440;
    const clock = (minutes: number) => {
      const [h, m] = [Math.floor(minutes / 60), minutes % 60];
      const mm = String(m).padStart(2, "0");
      const half = h < 12 ? "am" : "pm";
      return pick([`${h}:${mm}`, `${String(h).padStart(2, "0")}:${mm}`, `${h % 12 || 12}:${mm}${half}`, `${h % 12 || 12}:${mm} ${half.toUpperCase()}`, ...(m === 0 ? [`${h % 12 || 12}${half}`] : [])]);
    };
    let [words, days] = pick(DAYS);
    if (random() < 0.7) {
      const from = Math.floor(random() * 7);
      const length = 1 + Math.floor(random() * 6);
      days = Array.from({ length }, (_, at) => (from + at) % 7);
      const name = (day: number) => cased(pick(NAMES[day]!));
      const range = length > 1 && random() < 0.6;
      words = `${range ? `${name(from)}${pick(["-", " - ", " to ", "\u2013"])}${name(days.at(-1)!)}` : days.map(name).join(pick([",", ", ", " ", " and "]))} `;
    }
    const spec = `${words}${clock(start)}${pick(["-", " - ", " to ", "\u2013", " until "])}${clock(end)}`;
    const read = parseWindow(spec);
    expect([[...read.days].sort(), read.startMinutes, read.endMinutes], spec).toEqual([[...days].sort(), start, end]);
  });

  it("that cannot be read never share the computer, and say so", () => {
    for (const spec of ["whenever", "mon-fri 9-5", "mon-fri 25:00-08:00", "funday 22:00-08:00", "mon-fri 13pm-8am", "mon-fri 22:00-22:00", "mon-fri 22:60-23:00", "mon-tue-wed 10pm-8am", "22:00"]) {
      expect(() => parseWindow(spec), spec).toThrow(`"${spec}" can't be read as sharing hours.`);
      const cfg = { schedule: { windows: [spec], paused: false } } as HostConfig;
      for (let hour = 0; hour < 168; hour += 1) expect(isInWindow(new Date(2026, 0, 4, hour), [spec]), spec).toBe(false);
      const { state } = gateFromConfig(cfg, new Date(), null);
      expect(servingCopy(state, [spec])).toContain(`"${spec}"`);
    }
  });
});

describe("settings and sign-in on this computer", () => {
  const dirs: string[] = [];
  const kept = process.env.NEURONPOOL_CONFIG;
  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
    if (kept === undefined) delete process.env.NEURONPOOL_CONFIG;
    else process.env.NEURONPOOL_CONFIG = kept;
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });
  const settingsFile = (text: string) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "np-settings-"));
    dirs.push(dir);
    process.env.NEURONPOOL_CONFIG = path.join(dir, "config.json");
    fs.writeFileSync(process.env.NEURONPOOL_CONFIG, text);
    return process.env.NEURONPOOL_CONFIG;
  };

  it.each(Array.from({ length: 24 }, (_, index) => 501 + index))("a settings file cut short is named, kept, and replaced only by signing in (seed %i)", (seed) => {
    const random = seeded(seed);
    const whole = JSON.stringify({ apiUrl: "https://site.test", hostToken: "ht-neuronpool-x", hostId: "h", schedule: { windows: ["daily 10pm-8am"] } }, null, 2);
    const text = whole.slice(0, Math.floor(random() * (whole.length - 1)));
    const file = settingsFile(text);
    const said: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line) => void said.push(String(line)));
    expect(() => loadConfig()).toThrow(DamagedSettingsError);
    expect(openSettings("serve")).toBeNull();
    expect(process.exitCode).toBe(1);
    expect(said.join()).toContain(file);
    expect(fs.readFileSync(file, "utf8")).toBe(text);
    const cfg = openSettings("login")!;
    expect(cfg.hostToken).toBeUndefined();
    expect(fs.readFileSync(`${file}.damaged`, "utf8")).toBe(text);
    saveConfig({ ...cfg, hostToken: "ht-neuronpool-y" });
    expect(loadConfig().hostToken).toBe("ht-neuronpool-y");
  });

  it("settings saved by Notepad are read, and signing out leaves everything but the sign-in", () => {
    settingsFile(`\uFEFF${JSON.stringify({ apiUrl: "https://site.test", hostToken: "ht-neuronpool-x", hostId: "h", schedule: { windows: ["daily 10pm-8am"] } })}`);
    const cfg = loadConfig();
    expect(cfg.hostToken).toBe("ht-neuronpool-x");
    const said: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line) => void said.push(String(line)));
    vi.spyOn(console, "error").mockImplementation((line) => void said.push(String(line)));
    logoutCommand(cfg, saveConfig, { NEURONPOOL_HOST_TOKEN: "ht-neuronpool-x" });
    expect(loadConfig().hostToken).toBe("ht-neuronpool-x");
    logoutCommand(cfg, saveConfig, {});
    expect(said.at(-1)).toContain("https://site.test/dashboard/machines");
    const after = loadConfig();
    expect([after.hostToken, after.hostId, after.apiUrl, after.schedule?.windows]).toEqual([undefined, undefined, "https://site.test", ["daily 10pm-8am"]]);
    logoutCommand(after, saveConfig, {});
    expect(said.at(-1)).toBe("This computer is not signed in.");
  });

  it("why a question went unanswered is told without repeating the question", async () => {
    const secret = "my secret question";
    const cases: Array<[unknown, RegExp | null]> = [
      [new JobGoneError("j", 404), /another computer/],
      [new AnswerStoppedError("j"), /another computer/],
      [new Error("request_refused:context_length_exceeded"), /longer than M can read/],
      [new Error("request_refused:invalid_tools"), /can't take/],
      [new Error("request_refused:constructor"), null],
      [new Error("out_of_memory"), /ran out of memory/],
      [new Error("runner_unavailable"), /Start Ollama/],
      [new Error(`the engine choked on ${secret}`), null],
    ];
    for (const [error, says] of cases) {
      const heard: unknown[] = [];
      const client = { start: async () => {}, push: async () => {}, complete: async () => {}, fail: async () => {} };
      const runner = { complete: async () => Promise.reject(error) };
      const status = await executeJob(client as never, runner as never, { id: "j", model: "M", request: { messages: [{ role: "user", content: secret }] } } as never, { onTrouble: (trouble) => heard.push(trouble) });
      if (error instanceof AnswerStoppedError) continue;
      expect([status, heard]).toEqual(["failed", [error]]);
      const said = troubleCopy(error, "M", { NEURONPOOL_RUNNER: "ollama" });
      if (says) expect(said).toMatch(says);
      else expect(said).toBeNull();
    }
  });
});
