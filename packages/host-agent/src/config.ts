import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { APP_URL } from "@neuronpool/shared";
import { usingServer } from "./reach";

export type HostConfig = {
  apiUrl: string;
  hostToken?: string;
  hostId?: string;
  freshSignIn?: boolean;
  hostname?: string;
  poolId?: string;
  autoUpdate?: boolean;
  pinnedVersion?: string;
  pin?: string[];
  edrProvider?: string;
  schedule?: HostScheduleConfig;
  idle?: HostIdleConfig;
  models?: string[];
  engineNames?: Record<string, string>;
  telemetry?: boolean;
  autostart?: boolean;
  machine?: string;
};

export type HostScheduleConfig = {
  windows: string[];
  paused?: boolean;
};

export type HostIdleConfig = {
  pause_after_minutes?: number;
  assume_idle_when_unknown?: boolean;
  stop_runner?: boolean;
};

function windowsFolders(): { here: string; roaming: string } {
  const local = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
  const roaming = process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming");
  return { here: path.join(local, "neuronpool", "data"), roaming: path.join(roaming, "neuronpool") };
}

export function leaveRoamingProfile(platform: string = process.platform): boolean {
  if (platform !== "win32") return false;
  const { here, roaming } = windowsFolders();
  if (fs.existsSync(here) || !fs.existsSync(roaming)) return false;
  try {
    fs.mkdirSync(path.dirname(here), { recursive: true });
    fs.renameSync(roaming, here);
    return true;
  } catch {
    return false;
  }
}

export function configDir(platform: string = process.platform): string {
  const chosen = process.env.NEURONPOOL_CONFIG_DIR?.trim();
  if (chosen) return path.resolve(chosen);
  if (platform === "win32") {
    const { here, roaming } = windowsFolders();
    return !fs.existsSync(here) && fs.existsSync(roaming) ? roaming : here;
  }
  return path.join(os.homedir(), ".neuronpool");
}

export function modelsDir(platform: string = process.platform): string {
  return process.env.NEURONPOOL_MODELS_DIR ?? path.join(configDir(platform), "models");
}

export function configPath(platform: string = process.platform): string {
  return process.env.NEURONPOOL_CONFIG ?? path.join(configDir(platform), "config.json");
}

export class DamagedSettingsError extends Error {
  constructor(readonly file: string) {
    super(`The settings file ${file} is damaged. Fix it, or start over with: neuronpool login`);
  }
}

function readSettings(file: string): Record<string, unknown> | null {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  try {
    const saved: unknown = JSON.parse(text.replace(/^\uFEFF/, ""));
    return saved && typeof saved === "object" && !Array.isArray(saved) ? (saved as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function setAsideDamagedSettings(): string {
  const aside = `${configPath()}.damaged`;
  fs.renameSync(configPath(), aside);
  return aside;
}

export function loadConfig(): HostConfig {
  const file = configPath();
  const saved = readSettings(file);
  if (!saved) throw new DamagedSettingsError(file);
  const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
  const autoUpdateRaw = saved.autoUpdate ?? saved.auto_update;
  const config: HostConfig = {
    apiUrl: process.env.NEURONPOOL_API_URL ?? str(saved.apiUrl) ?? APP_URL,
    hostToken: process.env.NEURONPOOL_HOST_TOKEN ?? str(saved.hostToken),
    hostId: process.env.NEURONPOOL_HOST_ID ?? str(saved.hostId),
    hostname: str(saved.hostname) ?? os.hostname(),
    poolId: process.env.NEURONPOOL_POOL_ID ?? str(saved.poolId),
    pinnedVersion: str(saved.pinnedVersion) ?? str(saved.pinned_version),
    edrProvider: process.env.NEURONPOOL_EDR_PROVIDER ?? str(saved.edrProvider) ?? str(saved.edr_provider),
  };
  const pin = parsePinList(process.env.NEURONPOOL_PIN, saved.pin);
  if (pin !== undefined) config.pin = pin;
  const models = parseModelList(process.env.NEURONPOOL_MODELS, saved.models);
  if (models !== undefined) config.models = models;
  const names = saved.engineNames;
  if (names && typeof names === "object" && !Array.isArray(names)) {
    const kept = Object.entries(names as Record<string, unknown>).filter((pair): pair is [string, string] => typeof pair[1] === "string" && pair[1].length > 0);
    if (kept.length > 0) config.engineNames = Object.fromEntries(kept);
  }
  if (typeof saved.machine === "string") config.machine = saved.machine;
  if (saved.freshSignIn === true) config.freshSignIn = true;
  if (typeof autoUpdateRaw === "boolean") config.autoUpdate = autoUpdateRaw;
  const telemetry =
    parseOnOff(process.env.NEURONPOOL_TELEMETRY) ??
    parseOnOff(saved.telemetry) ??
    parseOnOff(saved.telemetry_enabled);
  if (telemetry !== undefined) config.telemetry = telemetry;
  const autostartRaw = saved.autostart ?? saved.auto_start;
  if (typeof autostartRaw === "boolean") config.autostart = autostartRaw;
  const schedule = parseSchedule(saved.schedule);
  if (schedule) config.schedule = schedule;
  const idle = parseIdle(saved.idle);
  if (idle) config.idle = idle;
  usingServer(config.apiUrl);
  asLoaded.set(config, fieldsOf(config));
  return config;
}

const asLoaded = new WeakMap<HostConfig, Record<string, string>>();
const OLDER_NAMES: Record<string, string> = { autoUpdate: "auto_update", pinnedVersion: "pinned_version", edrProvider: "edr_provider", telemetry: "telemetry_enabled", autostart: "auto_start" };
const SIGN_IN_FIELDS = ["apiUrl", "hostToken", "hostId"] as const;

function fieldsOf(config: HostConfig): Record<string, string> {
  return Object.fromEntries(Object.entries(config).filter(([, value]) => value !== undefined).map(([name, value]) => [name, JSON.stringify(value)]));
}

function parseSchedule(raw: unknown): HostScheduleConfig | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const windowsRaw = rec.windows;
  const windows: string[] = [];
  if (Array.isArray(windowsRaw)) {
    for (const v of windowsRaw) {
      if (typeof v === "string" && v.trim()) windows.push(v.trim());
    }
  }
  const schedule: HostScheduleConfig = { windows };
  if (typeof rec.paused === "boolean") schedule.paused = rec.paused;
  return schedule;
}

function parseIdle(raw: unknown): HostIdleConfig | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const idle: HostIdleConfig = {};
  const minutes = rec.pause_after_minutes ?? rec.pauseAfterMinutes;
  if (typeof minutes === "number" && Number.isFinite(minutes) && minutes >= 0) {
    idle.pause_after_minutes = minutes;
  }
  const assume = rec.assume_idle_when_unknown ?? rec.assumeIdleWhenUnknown;
  if (typeof assume === "boolean") idle.assume_idle_when_unknown = assume;
  const stop = rec.stop_runner ?? rec.stopRunner;
  if (typeof stop === "boolean") idle.stop_runner = stop;
  if (
    idle.pause_after_minutes === undefined &&
    idle.assume_idle_when_unknown === undefined &&
    idle.stop_runner === undefined
  ) {
    return undefined;
  }
  return idle;
}

function parseOnOff(raw: unknown): boolean | undefined {
  if (typeof raw === "boolean") return raw;
  if (typeof raw !== "string") return undefined;
  const v = raw.trim().toLowerCase();
  if (v === "1" || v === "true" || v === "yes" || v === "on") return true;
  if (v === "0" || v === "false" || v === "no" || v === "off") return false;
  return undefined;
}

function parsePinList(envPin: string | undefined, saved: unknown): string[] | undefined {
  return parseIdList(envPin, saved);
}

function parseModelList(envModels: string | undefined, saved: unknown): string[] | undefined {
  if (typeof envModels === "string" && envModels.trim() === "") return undefined;
  return parseIdList(envModels, saved);
}

function parseIdList(envValue: string | undefined, saved: unknown): string[] | undefined {
  if (typeof envValue === "string") {
    return envValue.split(",").map((s) => s.trim()).filter(Boolean);
  }
  if (Array.isArray(saved)) {
    return saved.filter((v): v is string => typeof v === "string").map((s) => s.trim()).filter(Boolean);
  }
  if (typeof saved === "string") {
    return saved.split(",").map((s) => s.trim()).filter(Boolean);
  }
  return undefined;
}

function savedSettings(): Record<string, unknown> {
  try {
    return readSettings(configPath()) ?? {};
  } catch {
    return {};
  }
}

export function savedServer(): string | undefined {
  const apiUrl = savedSettings().apiUrl;
  return typeof apiUrl === "string" ? apiUrl : undefined;
}

export function rememberServer(apiUrl: string): void {
  writeSettings({ ...savedSettings(), apiUrl });
}

function writeSettings(settings: object): void {
  const file = configPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fresh = `${file}.${process.pid}.new`;
  fs.writeFileSync(fresh, JSON.stringify(settings, null, 2), { mode: 0o600 });
  fs.chmodSync(fresh, 0o600);
  fs.renameSync(fresh, file);
}

export function saveConfig(cfg: HostConfig): void {
  const before = asLoaded.get(cfg);
  const after = fieldsOf(cfg);
  if (!before) return writeSettings(cfg);
  const changed = new Set([...Object.keys(before), ...Object.keys(after)].filter((name) => before[name] !== after[name]));
  const settings = savedSettings();
  if (changed.has("hostToken") || (changed.has("hostId") && settings.hostToken === undefined)) for (const name of SIGN_IN_FIELDS) changed.add(name);
  for (const name of changed) {
    delete settings[name];
    if (OLDER_NAMES[name]) delete settings[OLDER_NAMES[name]];
    if (after[name] !== undefined) settings[name] = JSON.parse(after[name]);
  }
  writeSettings(settings);
  asLoaded.set(cfg, after);
}

export function savedChoice(name: "models" | "engineNames"): unknown {
  return savedSettings()[name];
}

const THIS_COMPUTER = ["127.0.0.1", "localhost", "::1"];

export function reachThisComputerDirectly(env: NodeJS.ProcessEnv = process.env): void {
  if (!["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"].some((name) => env[name])) return;
  const listed = (env.NO_PROXY ?? env.no_proxy ?? "").split(",").map((name) => name.trim()).filter(Boolean);
  const all = [...new Set([...listed, ...THIS_COMPUTER])].join(",");
  env.NO_PROXY = all;
  env.no_proxy = all;
}
