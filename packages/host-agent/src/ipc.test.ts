import { EARNINGS_HOLDBACK_MS } from "@neuronpool/shared";
import { createServer } from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { HostConfig } from "./config";
import { loadConfig, saveConfig } from "./config";
import {
  applyIpcConfigPatch,
  createDaemonIpcHandlers,
  DEFAULT_IPC_PORT,
  extractIpcToken,
  fetchIpcEarnings,
  fetchIpcPool,
  ipcAuthPath,
  loadOrCreateIpcAuth,
  sanitizeJobEvent,
  startIpcServer,
  tokensEqual,
  type IpcHandlers,
  type IpcServerHandle,
  type IpcState,
} from "./ipc";
import { applyAutostart, installService, isServiceInstalled, SERVICE_PROBE_TTL_MS, TASK_NAME } from "./service";

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "np-ipc-"));
}

function verb(args: string[]): string {
  return args[0] === "/Query" ? `/Query ${args[1]}` : args[0];
}

function baseState(over: Partial<IpcState> = {}): IpcState {
  return {
    online: true,
    model: "llama-3.2-1b-instruct",
    models: ["llama-3.2-1b-instruct"],
    jobs_in_flight: 0,
    jobs_today: 2,
    paused_reason: null,
    state: "active",
    earnings_today_microusd: 1_000,
    earnings_7d_microusd: 5_000,
    jobs_7d: 4,
    tokens_7d: 100,
    released_microusd: 4_000,
    held_microusd: 1_000,
    pool: null,
    schedule: { windows: [], paused: false },
    idle: { pause_after_minutes: null, assume_idle_when_unknown: false, stop_runner: false },
    autostart: false,
    host_id: "host_1",
    ...over,
  };
}

function handlers(state: IpcState = baseState()): IpcHandlers & { paused: boolean; lastPatch: unknown } {
  const box = { paused: false, lastPatch: null as unknown, state };
  return {
    get paused() {
      return box.paused;
    },
    get lastPatch() {
      return box.lastPatch;
    },
    getState: () => ({ ...box.state, paused_reason: box.paused ? "manual" : box.state.paused_reason }),
    pause: () => {
      box.paused = true;
      box.state = { ...box.state, paused_reason: "manual", state: "paused:manual", schedule: { ...box.state.schedule, paused: true } };
      return box.state;
    },
    resume: () => {
      box.paused = false;
      box.state = { ...box.state, paused_reason: null, state: "active", schedule: { ...box.state.schedule, paused: false } };
      return box.state;
    },
    applyConfig: (patch) => {
      box.lastPatch = patch;
      if (patch.schedule?.windows) box.state = { ...box.state, schedule: { windows: patch.schedule.windows, paused: patch.schedule.paused ?? box.state.schedule.paused } };
      if (typeof patch.autostart === "boolean") box.state = { ...box.state, autostart: patch.autostart };
      return box.state;
    },
  };
}

async function readUntil(reader: ReadableStreamDefaultReader<Uint8Array>, needle: string, maxReads = 8): Promise<string> {
  let acc = "";
  for (let i = 0; i < maxReads; i++) {
    const { value, done } = await reader.read();
    if (done) break;
    acc += new TextDecoder().decode(value);
    if (acc.includes(needle)) return acc;
  }
  return acc;
}

async function started(dir: string, h: IpcHandlers, token?: string): Promise<IpcServerHandle> {
  return startIpcServer({ handlers: h, dir, port: 0, token });
}

async function req(
  handle: IpcServerHandle,
  pathname: string,
  init: { method?: string; token?: string | null; header?: "bearer" | "x"; body?: string } = {},
): Promise<{ status: number; json: unknown; text: string }> {
  const headers: Record<string, string> = {};
  if (init.token !== null) {
    const tok = init.token ?? handle.token;
    if (init.header === "x") headers["X-NeuronPool-Ipc-Token"] = tok;
    else headers.Authorization = `Bearer ${tok}`;
  }
  if (init.body != null) headers["Content-Type"] = "application/json";
  const res = await fetch(`${handle.url}${pathname}`, {
    method: init.method ?? "GET",
    headers,
    body: init.body,
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, json, text };
}

describe("ipc auth helpers", () => {
  it("persists a per-install token in ipc.json", () => {
    const dir = tmpDir();
    try {
      const first = loadOrCreateIpcAuth(dir, DEFAULT_IPC_PORT);
      expect(first.host).toBe("127.0.0.1");
      expect(first.port).toBe(DEFAULT_IPC_PORT);
      expect(first.token.length).toBeGreaterThanOrEqual(32);
      const file = JSON.parse(fs.readFileSync(ipcAuthPath(dir), "utf8")) as { token: string; host: string };
      expect(file.token).toBe(first.token);
      expect(file.host).toBe("127.0.0.1");
      const again = loadOrCreateIpcAuth(dir);
      expect(again.token).toBe(first.token);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("compares tokens in constant time and rejects length mismatch", () => {
    expect(tokensEqual("abc", "abc")).toBe(true);
    expect(tokensEqual("abc", "abd")).toBe(false);
    expect(tokensEqual("abc", "ab")).toBe(false);
  });

  it("reads Bearer and X-NeuronPool-Ipc-Token", () => {
    expect(
      extractIpcToken({ headers: { authorization: "Bearer secret-token" } } as never),
    ).toBe("secret-token");
    expect(
      extractIpcToken({ headers: { "x-neuronpool-ipc-token": "header-token" } } as never),
    ).toBe("header-token");
    expect(extractIpcToken({ headers: {} } as never)).toBeNull();
  });

  it("strips unknown fields from job events so prompts never leak", () => {
    const dirty = { id: "job_1", model: "m", status: "started" as const, prompt: "SECRET", response: "nope" };
    expect(sanitizeJobEvent(dirty)).toEqual({ id: "job_1", model: "m", status: "started" });
    expect(sanitizeJobEvent(dirty)).not.toHaveProperty("prompt");
    expect(sanitizeJobEvent(dirty)).not.toHaveProperty("response");
  });
});

describe("ipc HTTP", () => {
  const handles: IpcServerHandle[] = [];
  const dirs: string[] = [];

  afterEach(async () => {
    await Promise.all(handles.splice(0).map((h) => h.close().catch(() => undefined)));
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("rejects missing token", async () => {
    const dir = tmpDir();
    dirs.push(dir);
    const handle = await started(dir, handlers());
    handles.push(handle);
    const res = await req(handle, "/state", { token: null });
    expect(res.status).toBe(401);
    expect(res.json).toEqual({ error: "missing_token" });
  });

  it("rejects a wrong token", async () => {
    const dir = tmpDir();
    dirs.push(dir);
    const handle = await started(dir, handlers());
    handles.push(handle);
    const res = await req(handle, "/state", { token: "not-the-token-value-at-all" });
    expect(res.status).toBe(401);
    expect(res.json).toMatchObject({ error: "invalid_token" });
  });

  it("GET /state returns live daemon fields with a Bearer token", async () => {
    const dir = tmpDir();
    dirs.push(dir);
    const handle = await started(dir, handlers());
    handles.push(handle);
    const res = await req(handle, "/state");
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({
      online: true,
      model: "llama-3.2-1b-instruct",
      jobs_in_flight: 0,
      paused_reason: null,
      earnings_today_microusd: 1_000,
    });
    expect(res.json).not.toHaveProperty("prompt");
    expect(res.json).not.toHaveProperty("response");
  });

  it("accepts X-NeuronPool-Ipc-Token", async () => {
    const dir = tmpDir();
    dirs.push(dir);
    const handle = await started(dir, handlers());
    handles.push(handle);
    const res = await req(handle, "/state", { header: "x" });
    expect(res.status).toBe(200);
  });

  it("POST /pause and /resume flip the paused flag", async () => {
    const dir = tmpDir();
    dirs.push(dir);
    const h = handlers();
    const handle = await started(dir, h);
    handles.push(handle);
    const paused = await req(handle, "/pause", { method: "POST" });
    expect(paused.status).toBe(200);
    expect(paused.json).toMatchObject({ paused_reason: "manual", state: "paused:manual" });
    const resumed = await req(handle, "/resume", { method: "POST" });
    expect(resumed.json).toMatchObject({ paused_reason: null, state: "active" });
  });

  it("POST /config writes schedule windows", async () => {
    const dir = tmpDir();
    dirs.push(dir);
    const h = handlers();
    const handle = await started(dir, h);
    handles.push(handle);
    const res = await req(handle, "/config", {
      method: "POST",
      body: JSON.stringify({ schedule: { windows: ["mon-fri 22:00-08:00"] }, autostart: true }),
    });
    expect(res.status).toBe(200);
    expect(res.json).toMatchObject({
      schedule: { windows: ["mon-fri 22:00-08:00"] },
      autostart: true,
    });
  });

  it("GET /events is SSE and requires a token", async () => {
    const dir = tmpDir();
    dirs.push(dir);
    const handle = await started(dir, handlers());
    handles.push(handle);
    const denied = await req(handle, "/events", { token: null });
    expect(denied.status).toBe(401);

    const ac = new AbortController();
    const res = await fetch(`${handle.url}/events`, {
      headers: { Authorization: `Bearer ${handle.token}` },
      signal: ac.signal,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toMatch(/text\/event-stream/);
    const reader = res.body!.getReader();
    const chunk = await readUntil(reader, "event: state");
    expect(chunk).toContain("event: state");
    expect(chunk).not.toMatch(/prompt|response/);
    ac.abort();
  });

  it("binds 127.0.0.1 only and writes the bound port to ipc.json", async () => {
    const dir = tmpDir();
    dirs.push(dir);
    const handle = await started(dir, handlers());
    handles.push(handle);
    expect(handle.host).toBe("127.0.0.1");
    expect(handle.port).toBeGreaterThan(0);
    const saved = JSON.parse(fs.readFileSync(ipcAuthPath(dir), "utf8")) as { host: string; port: number };
    expect(saved.host).toBe("127.0.0.1");
    expect(saved.port).toBe(handle.port);
    expect(handle.url).toBe(`http://127.0.0.1:${handle.port}`);
  });

  it("emits sanitized job events over SSE", async () => {
    const dir = tmpDir();
    dirs.push(dir);
    const handle = await started(dir, handlers());
    handles.push(handle);
    const ac = new AbortController();
    const res = await fetch(`${handle.url}/events`, {
      headers: { Authorization: `Bearer ${handle.token}` },
      signal: ac.signal,
    });
    const reader = res.body!.getReader();
    await readUntil(reader, "event: state");
    handle.emitJob({
      id: "job_9",
      model: "llama-3.2-1b-instruct",
      status: "started",
      // @ts-expect-error intentional leak attempt
      prompt: "do not leak",
    });
    const next = await reader.read();
    const chunk = new TextDecoder().decode(next.value);
    expect(chunk).toContain("event: job");
    expect(chunk).toContain("job_9");
    expect(chunk).not.toContain("do not leak");
    ac.abort();
  });
});

describe("daemon IPC handlers", () => {
  it("pause/resume and POST /config persist through config.json", async () => {
    const dir = tmpDir();
    const file = path.join(dir, "config.json");
    const prev = process.env.NEURONPOOL_CONFIG;
    process.env.NEURONPOOL_CONFIG = file;
    try {
      saveConfig({
        apiUrl: "http://127.0.0.1:1",
        hostId: "host_cfg",
        models: ["llama-3.2-1b-instruct"],
        schedule: { windows: [] },
      });
      const installs: Array<{ enabled: boolean; apiUrl: string }> = [];
      const h = createDaemonIpcHandlers({
        runtime: () => ({
          online: true,
          models: ["llama-3.2-1b-instruct"],
          jobsInFlight: 1,
          jobsToday: 0,
          hostId: "host_cfg",
        }),
        gate: (cfg) =>
          cfg.schedule?.paused
            ? { state: "paused:manual", pausedReason: "manual" }
            : { state: "active", pausedReason: null },
        autostart: (enabled, cfg) => installs.push({ enabled, apiUrl: cfg.apiUrl }),
        installed: () => false,
      });
      const handle = await startIpcServer({ handlers: h, dir, port: 0 });
      try {
        await req(handle, "/pause", { method: "POST" });
        expect(loadConfig().schedule?.paused).toBe(true);
        const patched = await req(handle, "/config", {
          method: "POST",
          body: JSON.stringify({
            schedule: { windows: ["mon-fri 22:00-08:00"] },
            idle: { pause_after_minutes: 5 },
            autostart: true,
          }),
        });
        expect(patched.status).toBe(200);
        const cfg = loadConfig();
        expect(cfg.schedule?.windows).toEqual(["mon-fri 22:00-08:00"]);
        expect(cfg.idle?.pause_after_minutes).toBe(5);
        expect(cfg.autostart).toBe(true);
        expect(installs).toEqual([{ enabled: true, apiUrl: "http://127.0.0.1:1" }]);
        const state = patched.json as IpcState;
        expect(state.jobs_in_flight).toBe(1);
        expect(state.autostart).toBe(true);
        await req(handle, "/resume", { method: "POST" });
        expect(loadConfig().schedule?.paused).toBe(false);
      } finally {
        await handle.close();
      }
    } finally {
      if (prev === undefined) delete process.env.NEURONPOOL_CONFIG;
      else process.env.NEURONPOOL_CONFIG = prev;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("autostart → login item", () => {
    const runtime = () => ({ online: true, models: [], jobsInFlight: 0, jobsToday: 0, hostId: "host_cfg" });
    const gate = () => ({ state: "active", pausedReason: null });
    const inMemory = (initial: HostConfig) => {
      const box = { cfg: initial, saves: 0 };
      return {
        box,
        load: () => ({ ...box.cfg }),
        save: (cfg: HostConfig) => {
          box.cfg = cfg;
          box.saves += 1;
        },
      };
    };

    it("true registers and false removes the login item, each saved as the record of intent", async () => {
      const store = inMemory({ apiUrl: "http://127.0.0.1:1" });
      const calls: boolean[] = [];
      const h = createDaemonIpcHandlers({ runtime, gate, ...store, autostart: (enabled) => calls.push(enabled), installed: () => false });
      expect((await h.applyConfig({ autostart: true })).autostart).toBe(true);
      expect(store.box.cfg.autostart).toBe(true);
      expect((await h.applyConfig({ autostart: false })).autostart).toBe(false);
      expect(store.box.cfg.autostart).toBe(false);
      expect(calls).toEqual([true, false]);
    });

    it("leaves the login item alone when the patch has no autostart", async () => {
      const store = inMemory({ apiUrl: "http://127.0.0.1:1", autostart: true });
      const calls: boolean[] = [];
      const h = createDaemonIpcHandlers({ runtime, gate, ...store, autostart: (enabled) => calls.push(enabled), installed: () => false });
      const state = await h.applyConfig({ schedule: { windows: ["mon-fri 22:00-08:00"] }, idle: { pause_after_minutes: 3 } });
      expect(calls).toEqual([]);
      expect(state.autostart).toBe(true);
      expect(store.box.cfg.autostart).toBe(true);
      expect(store.box.cfg.idle?.pause_after_minutes).toBe(3);
    });

    it("shows a CLI install-service as on even without the config flag", async () => {
      const store = inMemory({ apiUrl: "http://127.0.0.1:1" });
      let onDisk = true;
      const h = createDaemonIpcHandlers({ runtime, gate, ...store, autostart: () => undefined, installed: () => onDisk });
      expect((await h.getState()).autostart).toBe(true);
      expect(store.box.cfg.autostart).toBeUndefined();
      onDisk = false;
      expect((await h.getState()).autostart).toBe(false);
      await h.applyConfig({ autostart: true });
      expect((await h.getState()).autostart).toBe(true);
    });

    it("win32: two state builds inside the TTL spawn one schtasks query; a toggle re-asks at once", async () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "np-ipc-win-"));
      const calls: string[] = [];
      let task = false;
      let now = 1_000_000;
      const exec = (_command: string, args: string[]) => {
        calls.push(verb(args));
        if (args[0] === "/Create") task = true;
        else if (args[0] === "/Delete") task = false;
        else if (args[0] === "/Query" && args[1] === "/FO") return task ? `"\\${TASK_NAME}","N/A","Ready"\r\n` : "";
        else if (args[0] === "/Query" && !task) throw new Error("schtasks /Query failed (status 1): ERROR: The system cannot find the file specified.");
      };
      const svc = { platform: "win32", homedir: home, exec, now: () => now };
      const queries = () => calls.filter((v) => v === "/Query /TN").length;
      const store = inMemory({ apiUrl: "http://127.0.0.1:1" });
      const h = createDaemonIpcHandlers({
        runtime,
        gate,
        ...store,
        autostart: (enabled, cfg) => applyAutostart(enabled, svc),
        installed: () => isServiceInstalled(svc),
      });
      const prev = process.env.NEURONPOOL_RUNNER;
      delete process.env.NEURONPOOL_RUNNER;
      try {
        installService(svc);
        expect((await h.getState()).autostart).toBe(true);
        expect((await h.getState()).autostart).toBe(true);
        expect(queries()).toBe(1);
        expect((await h.applyConfig({ autostart: false })).autostart).toBe(false);
        expect(calls).toEqual(["/Create", "/Query /TN", "/Query /TN", "/Delete", "/Query /TN", "/Query /FO"]);
        expect((await h.getState()).autostart).toBe(false);
        expect(queries()).toBe(3);
        now += SERVICE_PROBE_TTL_MS;
        expect((await h.getState()).autostart).toBe(false);
        expect(queries()).toBe(4);
      } finally {
        if (prev === undefined) delete process.env.NEURONPOOL_RUNNER;
        else process.env.NEURONPOOL_RUNNER = prev;
        fs.rmSync(home, { recursive: true, force: true });
      }
    });

    it("win32: an outage while turning off surfaces as autostart_failed and leaves the flag on", async () => {
      const dir = tmpDir();
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "np-ipc-win-outage-"));
      const calls: string[] = [];
      const exec = (_command: string, args: string[]) => {
        calls.push(verb(args));
        throw new Error("spawnSync schtasks ETIMEDOUT");
      };
      const svc = { platform: "win32", homedir: home, exec };
      const store = inMemory({ apiUrl: "http://127.0.0.1:1", autostart: true });
      const h = createDaemonIpcHandlers({
        runtime,
        gate,
        ...store,
        autostart: (enabled, cfg) => applyAutostart(enabled, svc),
        installed: () => isServiceInstalled(svc),
      });
      const handle = await started(dir, h);
      try {
        const res = await req(handle, "/config", { method: "POST", body: JSON.stringify({ autostart: false }) });
        expect(res.status).toBe(500);
        expect(res.json).toEqual({
          error: "autostart_failed",
          message: "start at login could not be turned off: spawnSync schtasks ETIMEDOUT",
        });
        expect(calls).toEqual(["/Query /TN", "/Query /FO", "/Delete", "/Query /TN", "/Query /FO"]);
        expect(store.box.saves).toBe(0);
        expect(store.box.cfg.autostart).toBe(true);
        expect((await req(handle, "/state")).json).toMatchObject({ autostart: true });
      } finally {
        await handle.close();
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(home, { recursive: true, force: true });
      }
    });

    it("win32: on a localized Windows, off after the task was deleted by hand succeeds and reports off", async () => {
      const dir = tmpDir();
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "np-ipc-win-de-"));
      const german = "FEHLER: Das System kann die angegebene Datei nicht finden.";
      const calls: string[] = [];
      const exec = (_command: string, args: string[]) => {
        calls.push(verb(args));
        if (args[0] === "/Create") return;
        if (args[0] === "/Query" && args[1] === "/FO") return `"\\Microsoft\\Windows\\Defrag\\ScheduledDefrag","N/V","Bereit"\r\n`;
        throw new Error(`schtasks ${args[0]} failed (status 1): ${german}`);
      };
      const svc = { platform: "win32", homedir: home, exec };
      const store = inMemory({ apiUrl: "http://127.0.0.1:1", autostart: true });
      const h = createDaemonIpcHandlers({
        runtime,
        gate,
        ...store,
        autostart: (enabled, cfg) => applyAutostart(enabled, svc),
        installed: () => isServiceInstalled(svc),
      });
      const handle = await started(dir, h);
      const prev = process.env.NEURONPOOL_RUNNER;
      delete process.env.NEURONPOOL_RUNNER;
      try {
        const file = installService(svc);
        expect(fs.existsSync(file)).toBe(true);
        const res = await req(handle, "/config", { method: "POST", body: JSON.stringify({ autostart: false }) });
        expect(res.status).toBe(200);
        expect(res.json).toMatchObject({ autostart: false });
        expect(calls).toEqual(["/Create", "/Query /TN", "/Query /FO", "/Query /TN", "/Query /FO"]);
        expect(fs.existsSync(file)).toBe(false);
        expect(store.box.saves).toBe(1);
        expect(store.box.cfg.autostart).toBe(false);
        expect((await req(handle, "/state")).json).toMatchObject({ autostart: false });
      } finally {
        if (prev === undefined) delete process.env.NEURONPOOL_RUNNER;
        else process.env.NEURONPOOL_RUNNER = prev;
        await handle.close();
        fs.rmSync(dir, { recursive: true, force: true });
        fs.rmSync(home, { recursive: true, force: true });
      }
    });

    it("reports an installer failure as autostart_failed and saves nothing", async () => {
      const dir = tmpDir();
      const store = inMemory({ apiUrl: "http://127.0.0.1:1", schedule: { windows: [] } });
      const h = createDaemonIpcHandlers({
        runtime,
        gate,
        ...store,
        autostart: () => {
          throw new Error("EACCES: ~/Library/LaunchAgents");
        },
        installed: () => false,
      });
      const handle = await started(dir, h);
      try {
        const res = await req(handle, "/config", {
          method: "POST",
          body: JSON.stringify({ schedule: { windows: ["sat-sun 00:00-23:59"] }, autostart: true }),
        });
        expect(res.status).toBe(500);
        expect(res.json).toEqual({
          error: "autostart_failed",
          message: "start at login could not be turned on: EACCES: ~/Library/LaunchAgents",
        });
        expect(store.box.saves).toBe(0);
        expect(store.box.cfg.autostart).toBeUndefined();
        expect(store.box.cfg.schedule?.windows).toEqual([]);
        expect((await req(handle, "/state")).json).toMatchObject({ autostart: false });
      } finally {
        await handle.close();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it("rejects an invalid schedule window", () => {
    const cfg: HostConfig = { apiUrl: "http://127.0.0.1:1" };
    expect(() => applyIpcConfigPatch(cfg, { schedule: { windows: ["not-a-window"] } })).toThrow(/sharing hours/);
  });
});

describe("ipc earnings + pool snapshots", () => {
  it("reports what this host served and earned (today + 7 days), not buyer spend", async () => {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const calls: Array<[number | undefined, number | undefined]> = [];
    const now = start.getTime() + 3_600_000;
    const snap = await fetchIpcEarnings(
      {
        getBalance: async () => ({ credits_microusd: 999, host_earnings_microusd: 9, host_held_microusd: 1 }),
        getHostEarnings: async (since, limit) => {
          calls.push([since, limit]);
          const today = since === start.getTime();
          return {
            window: { since: since ?? 0, until: now },
            totals: today ? { jobs: 1, total_tokens: 2, earned_microusd: 5 } : { jobs: 2, total_tokens: 7, earned_microusd: 12 },
            jobs: [],
          };
        },
      },
      now,
    );
    expect(calls).toEqual([
      [now - EARNINGS_HOLDBACK_MS, 0],
      [start.getTime(), 0],
    ]);
    expect(snap.today_jobs).toBe(1);
    expect(snap.today_microusd).toBe(5);
    expect(snap.last7d_microusd).toBe(12);
    expect(snap.last7d_jobs).toBe(2);
    expect(snap.last7d_tokens).toBe(7);
    expect(snap.released_microusd).toBe(9);
    expect(JSON.stringify(snap)).not.toMatch(/prompt|response|messages/);
  });

  it("returns pool members online and the first live invite URL", async () => {
    const pool = await fetchIpcPool(
      {
        poolDetail: async () => ({
          pool: {
            id: "pool_1",
            name: "friends",
            role: "owner",
            split_mode: "host_owner",
            allow_public_spend: 0,
          },
          members: [{ account_id: "a", role: "owner" }],
          hosts: [
            {
              id: "h1",
              hostname: "studio-linux",
              os: "linux",
              runner: "llamacpp",
              online: true,
              revoked_at: null,
            },
            { id: "h2", online: false },
            { id: "h3", hostname: "old-box", online: false, revoked_at: 1 },
          ],
          counts: { members: 1, hosts: 3, online_hosts: 1 },
        }),
        listPoolInvites: async () => ({
          invites: [
            { url: "https://example.test/join/dead", role: "member", revoked_at: 1, expires_at: null },
            { url: "https://example.test/join/admin", role: "admin", revoked_at: null, expires_at: null },
            { url: "https://example.test/join/used", role: "member", uses: 2, max_uses: 2, revoked_at: null, expires_at: null },
            { url: "https://example.test/join/live", role: "member", revoked_at: null, expires_at: null },
          ],
        }),
      },
      { apiUrl: "http://127.0.0.1:1", poolId: "pool_1" },
    );
    expect(pool).toMatchObject({
      id: "pool_1",
      name: "friends",
      split_mode: "host_owner",
      allow_public_spend: 0,
      online_hosts: 1,
      invite_url: "https://example.test/join/live",
    });
    expect(pool?.hosts.filter((h) => h.online)).toHaveLength(1);
    expect(pool?.hosts).toEqual([
      {
        id: "h1",
        hostname: "studio-linux",
        os: "linux",
        runner: "llamacpp",
        online: true,
        revoked_at: null,
      },
      { id: "h2", hostname: null, os: null, runner: null, online: false, revoked_at: null },
      { id: "h3", hostname: "old-box", os: null, runner: null, online: false, revoked_at: 1 },
    ]);
  });

  it("returns null when the host has not joined a pool", async () => {
    const pool = await fetchIpcPool(
      {
        poolDetail: async () => {
          throw new Error("should not fetch");
        },
      },
      { apiUrl: "http://127.0.0.1:1" },
    );
    expect(pool).toBeNull();
  });
});

describe("ipc bind guard", () => {
  it("owns 127.0.0.1:<port> (loopback bind)", async () => {
    const dir = tmpDir();
    const handle = await startIpcServer({ handlers: handlers(), dir, port: 0 });
    const probe = createServer();
    let err: NodeJS.ErrnoException | null = null;
    try {
      await new Promise<void>((resolve, reject) => {
        probe.once("error", reject);
        probe.listen(handle.port, "127.0.0.1", () => resolve());
      });
    } catch (e) {
      err = e as NodeJS.ErrnoException;
    } finally {
      probe.close();
      await handle.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
    expect(err?.code).toBe("EADDRINUSE");
  });
});
