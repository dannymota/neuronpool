import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig, rememberServer, saveConfig, savedServer } from "./config";
import { applyAutostart, installService, keptSettings, isServiceInstalled, serverBehindStaleService, serviceFileServer, systemdWantsPath, TASK_NAME } from "./service";

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const HOSTED = "https://neuronpool.org";
const PLATFORMS = ["darwin", "linux", "win32"] as const;

class TaskScheduler {
  readonly tasks = new Map<string, string>();
  constructor(private readonly signedIn: string, private readonly home = "") {}

  exec = (command: string, args: string[]): string => {
    if (command === "systemctl") {
      const wants = systemdWantsPath(this.home);
      if (args.includes("enable")) {
        fs.mkdirSync(path.dirname(wants), { recursive: true });
        fs.writeFileSync(wants, "");
      }
      if (args.includes("disable")) fs.rmSync(wants, { force: true });
      return "";
    }
    if (command !== "schtasks") throw new Error(`unexpected ${command}`);
    const named = args[args.indexOf("/TN") + 1];
    if (args[0] === "/Query") {
      if (!args.includes("/TN")) return [...this.tasks.keys()].map((name) => `"\\${name}","N/A","Ready"`).join("\r\n");
      if (!this.tasks.has(named!)) throw new Error("ERROR: The system cannot find the file specified.");
      return "";
    }
    if (args[0] === "/Delete") {
      if (!this.tasks.delete(named!)) throw new Error("ERROR: The system cannot find the file specified.");
      return "";
    }
    if (args[0] !== "/Create") throw new Error(`unexpected schtasks ${args[0]}`);
    const bytes = fs.readFileSync(args[args.indexOf("/XML") + 1]!);
    const declared = /encoding="([^"]+)"/.exec(bytes.toString("latin1").replace(/\0/g, ""))?.[1];
    const utf16 = bytes[0] === 0xff && bytes[1] === 0xfe;
    if ((declared === "UTF-16") !== utf16) throw new Error("ERROR: The task XML is malformed. (1,40)::ERROR: unable to switch the encoding");
    const xml = utf16 ? bytes.subarray(2).toString("utf16le") : bytes.toString("utf8");
    const logon = /<LogonTrigger>([\s\S]*?)<\/LogonTrigger>/.exec(xml)?.[1] ?? "";
    const who = /<UserId>([^<]*)<\/UserId>/.exec(logon)?.[1]?.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
    if (who !== this.signedIn) throw new Error("ERROR: Access is denied.");
    const interval = /<RestartOnFailure>\s*<Interval>PT(\d+)([SMH])<\/Interval>/.exec(xml);
    if (interval && interval[2] === "S" && Number(interval[1]) < 60) throw new Error("ERROR: The task XML contains a value which is incorrectly formatted or out of range. (Interval)");
    this.tasks.set(named!, xml);
    return "SUCCESS";
  };
}

describe("start at sign-in", () => {
  let home = "";
  const kept = { config: process.env.NEURONPOOL_CONFIG, api: process.env.NEURONPOOL_API_URL };

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "np-service-"));
    process.env.NEURONPOOL_CONFIG = path.join(home, "config.json");
    delete process.env.NEURONPOOL_API_URL;
  });

  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
    if (kept.config === undefined) delete process.env.NEURONPOOL_CONFIG;
    else process.env.NEURONPOOL_CONFIG = kept.config;
    if (kept.api === undefined) delete process.env.NEURONPOOL_API_URL;
    else process.env.NEURONPOOL_API_URL = kept.api;
  });

  it.each([201, 202, 203, 204, 205, 206, 207, 208])("always follows the server the person last signed in to (seed %i)", (seed) => {
    const random = seeded(seed);
    const platform = PLATFORMS[Math.floor(random() * PLATFORMS.length)]!;
    const user = `DESK${seed}\\ana`;
    const windows = new TaskScheduler(user, home);
    const opts = { platform, homedir: home, exec: windows.exec, user };
    const servers = [HOSTED, "http://127.0.0.1:21290", `https://pool${seed}.example.test`];
    let signedIn = HOSTED;
    let on = false;
    for (let step = 0; step < 30; step += 1) {
      const move = Math.floor(random() * 4);
      if (move === 0) {
        signedIn = servers[Math.floor(random() * servers.length)]!;
        rememberServer(signedIn);
      } else if (move === 1) {
        const fromInstaller = servers[Math.floor(random() * servers.length)]!;
        process.env.NEURONPOOL_API_URL = fromInstaller;
        rememberServer(loadConfig().apiUrl);
        delete process.env.NEURONPOOL_API_URL;
        signedIn = fromInstaller;
        applyAutostart(true, opts);
        on = true;
      } else if (move === 2) {
        applyAutostart(false, opts);
        on = false;
      } else {
        saveConfig({ ...loadConfig(), hostname: `box-${step}` });
      }
      expect(isServiceInstalled({ ...opts, now: () => step * 60_000 }), `step ${step}`).toBe(on);
      expect(serviceFileServer(opts)).toBeNull();
      expect(loadConfig().apiUrl).toBe(signedIn);
      expect(savedServer() ?? HOSTED).toBe(signedIn);
    }
  });

  it.each([211, 212, 213])("registers on Windows for the signed-in person without administrator rights (seed %i)", (seed) => {
    const random = seeded(seed);
    const user = `${random() < 0.5 ? "CORP" : "DESKTOP-7Q2"}\\${["ana", "José Núñez", "R&D <ops>"][Math.floor(random() * 3)]}`;
    const windows = new TaskScheduler(user);
    const file = installService({ platform: "win32", homedir: home, exec: windows.exec, user });
    const bytes = fs.readFileSync(file);
    expect([bytes[0], bytes[1]]).toEqual([0xff, 0xfe]);
    const xml = windows.tasks.get(TASK_NAME)!;
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-16"?>')).toBe(true);
    expect(xml.match(/<UserId>/g)?.length).toBe(2);
    expect(xml).toContain("<RunLevel>LeastPrivilege</RunLevel>");
    expect(xml).not.toContain("NEURONPOOL_API_URL");
    expect(() => installService({ platform: "win32", homedir: home, exec: new TaskScheduler("OTHER\\person").exec, user })).toThrow(/Access is denied/);
  });

  it.each([221, 222, 223])("leaves the hosted address behind when an older start-at-sign-in file still names it (seed %i)", (seed) => {
    const random = seeded(seed);
    const platform = random() < 0.5 ? "darwin" : "linux";
    const opts = { platform, homedir: home };
    const file = installService(opts);
    const mine = `http://10.0.${seed % 200}.4:8787`;
    const old =
      platform === "darwin"
        ? fs.readFileSync(file, "utf8").replace("<key>RunAtLoad</key>", `<key>EnvironmentVariables</key>\n  <dict>\n    <key>NEURONPOOL_API_URL</key>\n    <string>${HOSTED}</string>\n  </dict>\n  <key>RunAtLoad</key>`)
        : fs.readFileSync(file, "utf8").replace("Type=simple", `Type=simple\nEnvironment=NEURONPOOL_API_URL=${HOSTED}`);
    fs.writeFileSync(file, old);
    rememberServer(mine);
    expect(serviceFileServer(opts)).toBe(HOSTED);
    expect(serverBehindStaleService(HOSTED, savedServer(), opts)).toBe(mine);
    expect(serverBehindStaleService("https://chosen.example.test", savedServer(), opts)).toBeNull();
    expect(serverBehindStaleService(HOSTED, undefined, opts)).toBeNull();
    installService(opts);
    expect(serviceFileServer(opts)).toBeNull();
    expect(serverBehindStaleService(HOSTED, savedServer(), opts)).toBeNull();
  });

  it.skipIf(process.platform === "win32").each([911, 912, 913])("the settings file holds the sign-in key, so only its owner can read it (seed %i)", (seed) => {
    const random = seeded(seed);
    const file = process.env.NEURONPOOL_CONFIG!;
    fs.writeFileSync(file, JSON.stringify({ hostToken: "ht" }), { mode: 0o644 });
    for (let step = 0; step < 6; step += 1) {
      if (random() < 0.5) saveConfig({ ...loadConfig(), hostname: `h${step}` });
      else rememberServer(`https://s${step}.test`);
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      expect(loadConfig().hostToken).toBe("ht");
    }
  });

  it.each(Array.from({ length: 12 }, (_, index) => 231 + index))("keeps the settings the computer was set up with, and no secret (seed %i)", (seed) => {
    const random = seeded(seed);
    const platform = PLATFORMS[seed % 3]!;
    const user = "DESK\\ana";
    const possible: Record<string, string> = {
      NEURONPOOL_RUNNER: "ollama",
      NEURONPOOL_OLLAMA_URL: "http://127.0.0.1:11999/?a=1&b=2",
      NEURONPOOL_MODELS_DIR: "/Volumes/Big Drive/models",
      NEURONPOOL_KEYSTORE: "file",
      NEURONPOOL_MODELS: "a,b",
      HTTPS_PROXY: "http://proxy.example:3128",
      HF_HOME: "/srv/hf",
    };
    const env = Object.fromEntries(Object.entries(possible).filter(() => random() < 0.6));
    const secrets = { NEURONPOOL_HOST_TOKEN: "ht-neuronpool-secret", HF_TOKEN: "hf_secret", HTTP_PROXY: "http://ana:secret@proxy.example", NEURONPOOL_API_URL: "https://secret.example" };
    const file = installService({ platform, homedir: home, user, exec: new TaskScheduler(user, home).exec, env: { ...env, ...secrets } });
    const bytes = fs.readFileSync(file);
    const text = platform === "win32" ? bytes.subarray(2).toString("utf16le") : bytes.toString("utf8");
    const plain = text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
    for (const [name, value] of Object.entries(possible)) {
      const written = platform === "win32" ? `set "${name}=${value}" && ` : platform === "darwin" ? `<key>${name}</key>\n    <string>${value}</string>` : `Environment="${name}=${value}"\n`;
      expect(plain.includes(written), `${platform} ${name}`).toBe(name in env);
    }
    expect(plain).not.toContain("secret");
    saveConfig({ apiUrl: HOSTED, models: ["a", "b"] });
    expect(keptSettings({ NEURONPOOL_MODELS: "a,b" })).toEqual({});
  });

  it.each(Array.from({ length: 16 }, (_, index) => 251 + index))("two commands writing settings at once keep both changes, and values set outside are not saved (seed %i)", (seed) => {
    const random = seeded(seed);
    const outside = { NEURONPOOL_MODELS: "from-outside", NEURONPOOL_PIN: "pinned-outside", NEURONPOOL_TELEMETRY: "0" };
    const before = Object.fromEntries(Object.keys(outside).map((name) => [name, process.env[name]]));
    fs.writeFileSync(process.env.NEURONPOOL_CONFIG!, JSON.stringify({ apiUrl: HOSTED, hostToken: "t0", auto_update: true, pinned_version: "0.0.9", telemetry: true, note: "kept" }));
    const expected: Record<string, unknown> = { hostToken: "t0", paused: undefined, poolId: undefined, autoUpdate: true, pinnedVersion: "0.0.9" };
    try {
      Object.assign(process.env, outside);
      const open = [loadConfig(), loadConfig(), loadConfig()];
      for (let step = 0; step < 20; step += 1) {
        const at = Math.floor(random() * open.length);
        const cfg = open[at]!;
        const move = Math.floor(random() * 5);
        if (move === 0) cfg.schedule = { windows: [], paused: (expected.paused = !cfg.schedule?.paused) as boolean };
        else if (move === 1) cfg.poolId = (expected.poolId = `pool-${step}`) as string;
        else if (move === 2) cfg.autoUpdate = (expected.autoUpdate = !cfg.autoUpdate) as boolean;
        else if (move === 3) cfg.hostToken = (expected.hostToken = `t${step}`) as string;
        else {
          cfg.pinnedVersion = undefined;
          expected.pinnedVersion = undefined;
        }
        saveConfig(cfg);
        open[at] = loadConfig();
        const saved = JSON.parse(fs.readFileSync(process.env.NEURONPOOL_CONFIG!, "utf8"));
        const now = loadConfig();
        const story = `seed ${seed} step ${step} move ${move}`;
        expect({ hostToken: now.hostToken, paused: now.schedule?.paused, poolId: now.poolId, autoUpdate: now.autoUpdate, pinnedVersion: now.pinnedVersion }, story).toEqual(expected);
        expect([saved.models, saved.pin, saved.telemetry, saved.note, saved.apiUrl], story).toEqual([undefined, undefined, true, "kept", HOSTED]);
      }
    } finally {
      for (const [name, value] of Object.entries(before)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });

  it("a computer that finishes starting does not undo a sign-in made meanwhile", () => {
    fs.writeFileSync(process.env.NEURONPOOL_CONFIG!, JSON.stringify({ apiUrl: HOSTED, hostToken: "old" }));
    const starting = loadConfig();
    const signingIn = loadConfig();
    signingIn.hostToken = "new";
    saveConfig(signingIn);
    starting.hostId = "h1";
    saveConfig(starting);
    expect(loadConfig()).toMatchObject({ hostToken: "new", hostId: "h1" });
  });

  it("a computer signed in to a server named outside remembers that server with its sign-in", () => {
    process.env.NEURONPOOL_API_URL = "https://pool.example.test";
    const cfg = loadConfig();
    cfg.hostToken = "ht";
    saveConfig(cfg);
    delete process.env.NEURONPOOL_API_URL;
    expect(loadConfig().apiUrl).toBe("https://pool.example.test");
  });
});
