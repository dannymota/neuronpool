import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isPackaged } from "./build";
import { configDir, savedChoice } from "./config";
import { assertSupportedHost, resolveRunnerId, type BackendRunnerId } from "./runner";

export const LAUNCHD_LABEL = "com.neuronpool.host";
export const TASK_NAME = "NeuronpoolHost";

export type InstallServiceOpts = {
  platform?: string;
  homedir?: string;
  user?: string;
  exec?: (command: string, args: string[]) => string | void;
  now?: () => number;
  env?: NodeJS.ProcessEnv;
};

const PLACES = ["NEURONPOOL_CONFIG_DIR", "NEURONPOOL_CONFIG", "NEURONPOOL_KEYS_DIR", "NEURONPOOL_MODELS_DIR", "NEURONPOOL_MODEL_PATH", "HF_HOME"];
const KEPT_SETTINGS = [
  ...PLACES,
  ...["LLAMA_URL", "MLX_URL", "OLLAMA_URL", "VLLM_URL", "STT_URL", "IMAGE_URL", "MLX_MODEL", "VLLM_MODEL", "VLLM_TP", "VLLM_BIN", "LLAMA_SERVER_BIN", "MLX_SERVER_BIN", "GPU_LAYERS", "EMBEDDING", "MODELS", "MODEL_NAMES", "PIN", "KEYSTORE", "AIR_GAPPED", "TELEMETRY", "PYTHON", "TRAINER", "TRAIN_DEVICE", "EDR_PROVIDER", "IPC_PORT"].map((name) => `NEURONPOOL_${name}`),
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
];

export function keptSettings(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const name of KEPT_SETTINGS) {
    const value = env[name];
    if (!value || /[\r\n"%]/.test(value) || (name.endsWith("_PROXY") && value.includes("@"))) continue;
    if (name === "NEURONPOOL_MODELS" && savedChoice("models") !== undefined) continue;
    if (name === "NEURONPOOL_MODEL_NAMES" && savedChoice("engineNames") !== undefined) continue;
    kept[name] = PLACES.includes(name) ? path.resolve(value) : value;
  }
  return kept;
}

type Settings = Record<string, string>;

const withRunner = (settings: Settings | undefined, runner: BackendRunnerId | undefined): Array<[string, string]> => Object.entries({ ...(runner ? { NEURONPOOL_RUNNER: runner } : {}), ...settings });

export const SYSTEMD_UNIT = "neuronpool-host.service";

export const SERVICE_PROBE_TTL_MS = 30_000;

type Exec = (command: string, args: string[]) => string | void;

const win32ProbeCache = new WeakMap<Exec, { at: number; definiteAt?: number; registered: boolean }>();

export function launchdPlistPath(homedir: string): string {
  return path.join(homedir, "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`);
}

export function systemdUnitPath(homedir: string): string {
  return path.join(homedir, ".config", "systemd", "user", SYSTEMD_UNIT);
}

export function systemdWantsPath(homedir: string): string {
  return path.join(homedir, ".config", "systemd", "user", "default.target.wants", SYSTEMD_UNIT);
}

export function taskSchedulerXmlPath(dir: string): string {
  return path.join(dir, `${TASK_NAME}.xml`);
}

function command(opts: { nodePath: string; cliPath: string | null; tsxImport?: string }): string[] {
  return opts.cliPath === null ? [opts.nodePath, "serve"] : [opts.nodePath, "--import", opts.tsxImport ?? "tsx", opts.cliPath, "serve"];
}

const quoted = (part: string) => (/\s/.test(part) ? `"${part}"` : part);

export const TASK_RESTART_INTERVAL = "PT1M";

export function encodeTaskXml(xml: string): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, "utf16le")]);
}

export function windowsUser(env: NodeJS.ProcessEnv = process.env): string {
  const name = env.USERNAME || os.userInfo().username;
  return env.USERDOMAIN ? `${env.USERDOMAIN}\\${name}` : name;
}

export function renderTaskSchedulerXml(opts: {
  user: string;
  nodePath: string;
  cliPath: string | null;
  runner?: BackendRunnerId;
  settings?: Settings;
  tsxImport?: string;
}): string {
  const rawArgs =
    "/c " +
    withRunner(opts.settings, opts.runner).map(([name, value]) => `set "${name}=${value}" && `).join("") +
    command(opts)
      .map((part) => (part === "serve" || part === "--import" ? part : `"${part}"`))
      .join(" ");
  const args = escapeXml(rawArgs);
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>NeuronPool Windows host agent (llama.cpp)</Description>
    <URI>\\${TASK_NAME}</URI>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>${escapeXml(opts.user)}</UserId>
    </LogonTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${escapeXml(opts.user)}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RestartOnFailure>
      <Interval>${TASK_RESTART_INTERVAL}</Interval>
      <Count>3</Count>
    </RestartOnFailure>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>cmd.exe</Command>
      <Arguments>${args}</Arguments>
    </Exec>
  </Actions>
</Task>
`;
}

function launchdLogPath(home: string): string {
  return path.join(home, "Library", "Logs", "NeuronPool.log");
}

export function renderLaunchdPlist(opts: {
  nodePath: string;
  cliPath: string | null;
  runner?: BackendRunnerId;
  settings?: Settings;
  tsxImport?: string;
  log?: string;
}): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${command(opts)
  .map((part) => `    <string>${escapeXml(part)}</string>`)
  .join("\n")}
  </array>${withRunner(opts.settings, opts.runner).length > 0 ? `\n  <key>EnvironmentVariables</key>\n  <dict>${withRunner(opts.settings, opts.runner).map(([name, value]) => `\n    <key>${name}</key>\n    <string>${escapeXml(value)}</string>`).join("")}\n  </dict>` : ""}
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>60</integer>${opts.log ? `\n  <key>StandardOutPath</key>\n  <string>${escapeXml(opts.log)}</string>\n  <key>StandardErrorPath</key>\n  <string>${escapeXml(opts.log)}</string>` : ""}
  <key>ExitTimeOut</key>
  <integer>60</integer>
</dict>
</plist>
`;
}

export function renderSystemdUnit(opts: { nodePath: string; cliPath: string | null; tsxImport?: string; runner?: BackendRunnerId; settings?: Settings }): string {
  return `[Unit]
Description=NeuronPool Linux host agent (llama.cpp)
After=network-online.target

[Service]
Type=simple
${withRunner(opts.settings, opts.runner).map(([name, value]) => `Environment="${name}=${value.replace(/\\/g, "\\\\")}"\n`).join("")}ExecStart=${command(opts).map(quoted).join(" ")}
Restart=on-failure
RestartSec=5
KillMode=mixed
TimeoutStopSec=60

[Install]
WantedBy=default.target
`;
}

export function resolveTsxImport(): string {
  return pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
}

function chosenRunner(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): BackendRunnerId | undefined {
  return env.NEURONPOOL_RUNNER ? resolveRunnerId(platform, env.NEURONPOOL_RUNNER) : undefined;
}

export function installService(opts: InstallServiceOpts = {}): string {
  const platform = opts.platform ?? process.platform;
  const home = opts.homedir ?? os.homedir();
  assertSupportedHost(platform);
  const packaged = isPackaged();
  const cli = packaged ? null : fileURLToPath(new URL("./cli.ts", import.meta.url));
  const tsxImport = packaged ? undefined : resolveTsxImport();
  const env = opts.env ?? process.env;
  const settings = keptSettings(env);
  if (platform === "win32") {
    const runner = chosenRunner("win32", env);
    const dir = opts.homedir ? path.join(opts.homedir, "neuronpool") : configDir("win32");
    fs.mkdirSync(dir, { recursive: true });
    const file = taskSchedulerXmlPath(dir);
    fs.writeFileSync(file, encodeTaskXml(renderTaskSchedulerXml({ user: opts.user ?? windowsUser(), nodePath: process.execPath, cliPath: cli, runner, settings, tsxImport })));
    const exec = opts.exec ?? defaultExec;
    win32ProbeCache.delete(exec);
    exec("schtasks", ["/Create", "/TN", TASK_NAME, "/XML", file, "/F"]);
    return file;
  }
  if (platform === "darwin") {
    const file = launchdPlistPath(home);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const runner = chosenRunner("darwin", env);
    fs.writeFileSync(
      file,
      renderLaunchdPlist({
        log: launchdLogPath(home),
        nodePath: process.execPath,
        cliPath: cli,
        runner,
        settings,
        tsxImport,
      }),
    );
    return file;
  }
  const file = systemdUnitPath(home);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    renderSystemdUnit({ nodePath: process.execPath, cliPath: cli, runner: chosenRunner("linux", env), settings, tsxImport }),
  );
  return file;
}

const LOG_MOST_BYTES = 5_000_000;

export function trimServiceLog(home: string = os.homedir()): void {
  const file = launchdLogPath(home);
  try {
    if (fs.statSync(file).size > LOG_MOST_BYTES) fs.truncateSync(file, 0);
  } catch {}
}

export function uninstallService(opts: InstallServiceOpts = {}): void {
  const platform = opts.platform ?? process.platform;
  const exec = opts.exec ?? defaultExec;
  const file = serviceFilePath(platform, opts);
  if (platform === "win32") {
    win32ProbeCache.delete(exec);
    const state = queryTaskState(exec);
    if (state !== "absent") {
      try {
        exec("schtasks", ["/Delete", "/TN", TASK_NAME, "/F"]);
      } catch (err) {
        if (state === "registered" || queryTaskState(exec) !== "absent") throw err;
      }
    }
    fs.rmSync(file, { force: true });
    return;
  }
  if (platform === "darwin") {
    fs.rmSync(file, { force: true });
    return;
  }
  if (!fs.existsSync(file)) return;
  try {
    exec("systemctl", ["--user", "disable", SYSTEMD_UNIT]);
  } finally {
    fs.rmSync(file, { force: true });
  }
  exec("systemctl", ["--user", "daemon-reload"]);
}

export function isServiceInstalled(opts: InstallServiceOpts = {}): boolean {
  const platform = opts.platform ?? process.platform;
  if (platform === "win32") {
    const exec = opts.exec ?? defaultExec;
    const now = (opts.now ?? Date.now)();
    const hit = win32ProbeCache.get(exec);
    if (hit && now - hit.at < SERVICE_PROBE_TTL_MS) return hit.registered;
    const state = queryTaskState(exec);
    if (state === "unknown") {
      if (hit?.definiteAt !== undefined && now - hit.definiteAt < 2 * SERVICE_PROBE_TTL_MS) {
        win32ProbeCache.set(exec, { ...hit, at: now });
        return hit.registered;
      }
      win32ProbeCache.set(exec, { at: now, registered: false });
      return false;
    }
    const registered = state === "registered";
    win32ProbeCache.set(exec, { at: now, definiteAt: now, registered });
    return registered;
  }
  const home = opts.homedir ?? os.homedir();
  return fs.existsSync(platform === "darwin" ? launchdPlistPath(home) : systemdWantsPath(home));
}

function serviceFilePath(platform: string, opts: InstallServiceOpts): string {
  if (platform === "win32") {
    return taskSchedulerXmlPath(opts.homedir ? path.join(opts.homedir, "neuronpool") : configDir("win32"));
  }
  const home = opts.homedir ?? os.homedir();
  return platform === "darwin" ? launchdPlistPath(home) : systemdUnitPath(home);
}

export function serviceFileServer(opts: InstallServiceOpts = {}): string | null {
  const platform = opts.platform ?? process.platform;
  let text: string;
  try {
    const bytes = fs.readFileSync(serviceFilePath(platform, opts));
    text = bytes[0] === 0xff && bytes[1] === 0xfe ? bytes.subarray(2).toString("utf16le") : bytes.toString("utf8");
  } catch {
    return null;
  }
  const found = /NEURONPOOL_API_URL(?:=|<\/key>\s*<string>)([^\s"<&]+)/.exec(text);
  return found ? found[1]! : null;
}

export function serverBehindStaleService(env: string | undefined, saved: string | undefined, opts: InstallServiceOpts = {}): string | null {
  if (!env || !saved || env === saved) return null;
  return serviceFileServer(opts) === env ? saved : null;
}

export function applyAutostart(enabled: boolean, opts: InstallServiceOpts = {}): void {
  if (!enabled) {
    uninstallService(opts);
    return;
  }
  installService(opts);
  const platform = opts.platform ?? process.platform;
  if (platform !== "win32" && platform !== "darwin") {
    startsWithComputer(opts);
  }
}

export function startsWithComputer(opts: InstallServiceOpts = {}): { afterSignOut: boolean } {
  const exec = opts.exec ?? defaultExec;
  exec("systemctl", ["--user", "daemon-reload"]);
  exec("systemctl", ["--user", "enable", SYSTEMD_UNIT]);
  try {
    exec("loginctl", ["enable-linger"]);
    return { afterSignOut: true };
  } catch {
    return { afterSignOut: false };
  }
}

export function startsWithComputerCopy(done: { afterSignOut: boolean }, user = os.userInfo().username): string[] {
  return [
    `Starts with this computer. Start it now with: systemctl --user start ${SYSTEMD_UNIT}`,
    ...(done.afterSignOut ? [] : [`It stops when you sign out. To keep it running, run: sudo loginctl enable-linger ${user}`]),
  ];
}

export function enableHint(platform = process.platform, file?: string): string {
  if (platform === "darwin") {
    const plist = file ?? launchdPlistPath(os.homedir());
    return `enable with: launchctl load ${plist}`;
  }
  if (platform === "win32") {
    return `enable with: schtasks /Run /TN ${TASK_NAME}`;
  }
  return `enable with: systemctl --user daemon-reload && systemctl --user enable --now ${SYSTEMD_UNIT}`;
}

function queryTaskState(exec: Exec): "registered" | "absent" | "unknown" {
  try {
    exec("schtasks", ["/Query", "/TN", TASK_NAME]);
    return "registered";
  } catch {
  }
  let listing: string | void;
  try {
    listing = exec("schtasks", ["/Query", "/FO", "CSV", "/NH"]);
  } catch {
    return "unknown";
  }
  const rows = (listing ?? "").split(/\r?\n/);
  return rows.some((row) => row.includes(`\\${TASK_NAME}`)) ? "registered" : "absent";
}

function defaultExec(command: string, args: string[]): string {
  const res = spawnSync(command, args, { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: 15_000 });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    const detail = res.stderr?.trim();
    throw new Error(
      `${command} ${args.join(" ")} failed (status ${res.status ?? "unknown"})${detail ? `: ${detail}` : ""}`,
    );
  }
  return res.stdout ?? "";
}

function escapeXml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}
