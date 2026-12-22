import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  LAUNCHD_LABEL,
  SERVICE_PROBE_TTL_MS,
  SYSTEMD_UNIT,
  TASK_NAME,
  applyAutostart,
  enableHint,
  installService,
  isServiceInstalled,
  launchdPlistPath,
  renderLaunchdPlist,
  renderTaskSchedulerXml,
  systemdUnitPath,
  systemdWantsPath,
  taskSchedulerXmlPath,
  uninstallService,
} from "./service";

describe("launchd + systemd install-service", () => {
  it("renders a launchd plist at ~/Library/LaunchAgents/com.neuronpool.host.plist", () => {
    expect(launchdPlistPath("/Users/danny")).toBe(
      path.join("/Users/danny", "Library", "LaunchAgents", `${LAUNCHD_LABEL}.plist`),
    );
    const xml = renderLaunchdPlist({
      nodePath: "/usr/bin/node",
      cliPath: "/opt/neuronpool/cli.ts",
      runner: "mlx",
    });
    expect(xml).toContain(`<string>${LAUNCHD_LABEL}</string>`);
    expect(xml).toContain("<string>serve</string>");
    expect(xml).toContain("/opt/neuronpool/cli.ts");
    expect(xml).not.toContain("NEURONPOOL_API_URL");
    expect(xml).toContain("<string>mlx</string>");
    expect(xml).toContain("<key>RunAtLoad</key>");
    expect(xml).toMatch(/<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>/);
  });

  it("writes the launchd plist on darwin without touching the real home", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "neuronpool-launchd-"));
    const prev = process.env.NEURONPOOL_RUNNER;
    delete process.env.NEURONPOOL_RUNNER;
    try {
      const file = installService({ platform: "darwin", homedir: home });
      expect(file).toBe(launchdPlistPath(home));
      expect(fs.existsSync(file)).toBe(true);
      const xml = fs.readFileSync(file, "utf8");
      expect(xml).toContain(LAUNCHD_LABEL);
      expect(xml).toContain("serve");
      expect(xml).not.toContain("NEURONPOOL_RUNNER");
      expect(xml).toMatch(/<string>--import<\/string>\s*<string>file:\/\/\/[^<]*node_modules\/tsx\/[^<]+<\/string>/);
      expect(enableHint("darwin", file)).toContain("launchctl load");
      expect(enableHint("darwin", file)).toContain(file);
    } finally {
      if (prev === undefined) delete process.env.NEURONPOOL_RUNNER;
      else process.env.NEURONPOOL_RUNNER = prev;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("still writes a systemd user unit on linux", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "neuronpool-systemd-"));
    try {
      const file = installService({ platform: "linux", homedir: home });
      expect(file).toBe(systemdUnitPath(home));
      const unit = fs.readFileSync(file, "utf8");
      expect(unit).toContain("[Service]");
      expect(unit).toContain("neuronpool");
      expect(unit).toContain("serve");
      expect(unit).toMatch(/ExecStart=\S+ --import file:\/\/\/\S*node_modules\/tsx\/\S+ /);
      expect(enableHint("linux")).toContain("systemctl --user");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("renders a Task Scheduler task with node+cli, a logon trigger and env", () => {
    const xml = renderTaskSchedulerXml({
      user: "DESK\\danny",
      nodePath: "C:\\Program Files\\nodejs\\node.exe",
      cliPath: "C:\\neuronpool\\packages\\host-agent\\src\\cli.ts",
      runner: "llamacpp",
    });
    expect(xml).toContain("<LogonTrigger>");
    expect(xml).toContain("<Command>cmd.exe</Command>");
    expect(xml).toContain("C:\\Program Files\\nodejs\\node.exe");
    expect(xml).toContain("C:\\neuronpool\\packages\\host-agent\\src\\cli.ts");
    expect(xml).toContain("serve");
    expect(xml).not.toContain("NEURONPOOL_API_URL");
    expect(xml).toContain("NEURONPOOL_RUNNER=llamacpp");
    expect(xml).toContain("&amp;&amp;");
  });

  it("installs a Task Scheduler task on win32 (schtasks mocked)", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "neuronpool-win-"));
    const calls: Array<{ command: string; args: string[] }> = [];
    const prev = process.env.NEURONPOOL_RUNNER;
    delete process.env.NEURONPOOL_RUNNER;
    try {
      const file = installService({
        platform: "win32",
        homedir: home,
        exec: (command, args) => {
          calls.push({ command, args });
        },
      });
      expect(file).toBe(taskSchedulerXmlPath(path.join(home, "neuronpool")));
      expect(fs.existsSync(file)).toBe(true);
      const xml = fs.readFileSync(file).subarray(2).toString("utf16le");
      expect(xml).toContain("<LogonTrigger>");
      expect(xml).toContain("<Command>cmd.exe</Command>");
      expect(xml).toContain("serve");
      expect(xml).not.toContain("NEURONPOOL_RUNNER");
      expect(calls).toHaveLength(1);
      expect(calls[0].command).toBe("schtasks");
      expect(calls[0].args).toEqual(["/Create", "/TN", TASK_NAME, "/XML", file, "/F"]);
      expect(enableHint("win32")).toContain(`schtasks /Run /TN ${TASK_NAME}`);
    } finally {
      if (prev === undefined) delete process.env.NEURONPOOL_RUNNER;
      else process.env.NEURONPOOL_RUNNER = prev;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

type Call = { command: string; args: string[] };

const verbs = (calls: Call[]) => calls.map((c) => (c.args[0] === "/Query" ? `/Query ${c.args[1]}` : c.args[0]));
const probes = (calls: Call[]) => verbs(calls).filter((v) => v === "/Query /TN").length;
const listings = (calls: Call[]) => verbs(calls).filter((v) => v === "/Query /FO").length;

const taskRow = `"\\${TASK_NAME}","N/A","Ready"\r\n`;

describe("autostart install / uninstall", () => {
  const record = (calls: Call[]) => (command: string, args: string[]) => {
    calls.push({ command, args });
  };

  const fakeSystem = (home: string, fail?: string) => {
    const calls: Call[] = [];
    const wants = systemdWantsPath(home);
    let task = false;
    const exec = (command: string, args: string[]) => {
      calls.push({ command, args });
      const verb = command === "schtasks" ? args[0] : args[1];
      if (verb === fail) throw new Error(`${command} ${verb} failed (status 1)`);
      if (verb === "/Create") task = true;
      else if (verb === "/Delete") task = false;
      else if (verb === "/Query" && args[1] === "/FO") return task ? taskRow : "";
      else if (verb === "/Query" && !task) throw new Error("schtasks /Query failed (status 1): ERROR: The system cannot find the file specified.");
      else if (verb === "enable") {
        fs.mkdirSync(path.dirname(wants), { recursive: true });
        fs.rmSync(wants, { force: true });
        fs.symlinkSync(systemdUnitPath(home), wants, "file");
      } else if (verb === "disable") fs.rmSync(wants, { force: true });
    };
    return { calls, exec, wants, registered: () => task };
  };

  it("darwin: on writes the plist, off removes it, neither touches launchctl", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "neuronpool-autostart-mac-"));
    const calls: Call[] = [];
    try {
      applyAutostart(true, { platform: "darwin", homedir: home, exec: record(calls) });
      const file = launchdPlistPath(home);
      expect(fs.existsSync(file)).toBe(true);
      expect(fs.readFileSync(file, "utf8")).toContain("<key>RunAtLoad</key>");
      applyAutostart(false, { platform: "darwin", homedir: home, exec: record(calls) });
      expect(fs.existsSync(file)).toBe(false);
      expect(() => uninstallService({ platform: "darwin", homedir: home, exec: record(calls) })).not.toThrow();
      expect(calls).toEqual([]);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("linux: on writes + enables the user unit, off disables + removes it", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "neuronpool-autostart-linux-"));
    const sys = fakeSystem(home);
    const opts = { platform: "linux", homedir: home, exec: sys.exec };
    try {
      applyAutostart(true, opts);
      const file = systemdUnitPath(home);
      expect(fs.existsSync(file)).toBe(true);
      expect(fs.lstatSync(sys.wants).isSymbolicLink()).toBe(true);
      expect(sys.calls).toEqual([
        { command: "systemctl", args: ["--user", "daemon-reload"] },
        { command: "systemctl", args: ["--user", "enable", SYSTEMD_UNIT] },
        { command: "loginctl", args: ["enable-linger"] },
      ]);
      sys.calls.length = 0;
      applyAutostart(false, opts);
      expect(fs.existsSync(file)).toBe(false);
      expect(fs.existsSync(sys.wants)).toBe(false);
      expect(sys.calls).toEqual([
        { command: "systemctl", args: ["--user", "disable", SYSTEMD_UNIT] },
        { command: "systemctl", args: ["--user", "daemon-reload"] },
      ]);
      sys.calls.length = 0;
      uninstallService(opts);
      expect(sys.calls).toEqual([]);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("linux: the unit alone is not a login item until systemctl enables it", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "neuronpool-autostart-cli-"));
    const sys = fakeSystem(home);
    const opts = { platform: "linux", homedir: home, exec: sys.exec };
    try {
      installService(opts);
      expect(fs.existsSync(systemdUnitPath(home))).toBe(true);
      expect(isServiceInstalled(opts)).toBe(false);
      sys.exec("systemctl", ["--user", "enable", SYSTEMD_UNIT]);
      expect(isServiceInstalled(opts)).toBe(true);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("linux: a failing enable surfaces and leaves no login item", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "neuronpool-autostart-fail-"));
    const sys = fakeSystem(home, "enable");
    const opts = { platform: "linux", homedir: home, exec: sys.exec };
    try {
      expect(() => applyAutostart(true, opts)).toThrow(/systemctl enable failed/);
      expect(isServiceInstalled(opts)).toBe(false);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("linux: off removes the unit even when disable fails, and still reports it", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "neuronpool-autostart-stuck-"));
    const sys = fakeSystem(home);
    const opts = { platform: "linux", homedir: home, exec: sys.exec };
    try {
      applyAutostart(true, opts);
      const noBus = fakeSystem(home, "disable");
      expect(() => applyAutostart(false, { ...opts, exec: noBus.exec })).toThrow(
        /systemctl disable failed/,
      );
      expect(fs.existsSync(systemdUnitPath(home))).toBe(false);
      expect(fs.lstatSync(sys.wants).isSymbolicLink()).toBe(true);
      expect(isServiceInstalled(opts)).toBe(false);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("win32: off deletes the task and its XML (schtasks mocked)", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "neuronpool-autostart-win-"));
    const sys = fakeSystem(home);
    const opts = { platform: "win32", homedir: home, exec: sys.exec };
    const prev = process.env.NEURONPOOL_RUNNER;
    delete process.env.NEURONPOOL_RUNNER;
    try {
      applyAutostart(true, opts);
      const file = taskSchedulerXmlPath(path.join(home, "neuronpool"));
      expect(fs.existsSync(file)).toBe(true);
      expect(sys.calls).toEqual([{ command: "schtasks", args: ["/Create", "/TN", TASK_NAME, "/XML", file, "/F"] }]);
      sys.calls.length = 0;
      applyAutostart(false, opts);
      expect(fs.existsSync(file)).toBe(false);
      expect(sys.registered()).toBe(false);
      expect(sys.calls).toEqual([
        { command: "schtasks", args: ["/Query", "/TN", TASK_NAME] },
        { command: "schtasks", args: ["/Delete", "/TN", TASK_NAME, "/F"] },
      ]);
      sys.calls.length = 0;
      uninstallService(opts);
      expect(sys.calls).toEqual([
        { command: "schtasks", args: ["/Query", "/TN", TASK_NAME] },
        { command: "schtasks", args: ["/Query", "/FO", "CSV", "/NH"] },
      ]);
    } finally {
      if (prev === undefined) delete process.env.NEURONPOOL_RUNNER;
      else process.env.NEURONPOOL_RUNNER = prev;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("win32: a failing /Create surfaces and is not a login item", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "neuronpool-autostart-win-fail-"));
    const sys = fakeSystem(home, "/Create");
    const opts = { platform: "win32", homedir: home, exec: sys.exec };
    const prev = process.env.NEURONPOOL_RUNNER;
    delete process.env.NEURONPOOL_RUNNER;
    try {
      expect(() => applyAutostart(true, opts)).toThrow(/schtasks \/Create failed/);
      expect(isServiceInstalled(opts)).toBe(false);
      expect(() => applyAutostart(false, opts)).not.toThrow();
      expect(verbs(sys.calls)).toEqual(["/Create", "/Query /TN", "/Query /FO", "/Query /TN", "/Query /FO"]);
      expect(fs.existsSync(taskSchedulerXmlPath(path.join(home, "neuronpool")))).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.NEURONPOOL_RUNNER;
      else process.env.NEURONPOOL_RUNNER = prev;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("isServiceInstalled follows the registered login item on each platform", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "neuronpool-installed-"));
    const sys = fakeSystem(home);
    const prev = process.env.NEURONPOOL_RUNNER;
    delete process.env.NEURONPOOL_RUNNER;
    try {
      for (const platform of ["darwin", "linux", "win32"]) {
        const opts = { platform, homedir: home, exec: sys.exec };
        expect(isServiceInstalled(opts)).toBe(false);
        applyAutostart(true, opts);
        expect(isServiceInstalled(opts)).toBe(true);
        applyAutostart(false, opts);
        expect(isServiceInstalled(opts)).toBe(false);
      }
    } finally {
      if (prev === undefined) delete process.env.NEURONPOOL_RUNNER;
      else process.env.NEURONPOOL_RUNNER = prev;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("win32: the schtasks probe is cached for the TTL and a toggle clears it", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "neuronpool-probe-cache-"));
    const sys = fakeSystem(home);
    let now = 1_000_000;
    const opts = { platform: "win32", homedir: home, exec: sys.exec, now: () => now };
    const queries = () => probes(sys.calls);
    const prev = process.env.NEURONPOOL_RUNNER;
    delete process.env.NEURONPOOL_RUNNER;
    try {
      expect(isServiceInstalled(opts)).toBe(false);
      expect(isServiceInstalled(opts)).toBe(false);
      expect(queries()).toBe(1);
      now += SERVICE_PROBE_TTL_MS - 1;
      expect(isServiceInstalled(opts)).toBe(false);
      expect(queries()).toBe(1);
      now += 1;
      expect(isServiceInstalled(opts)).toBe(false);
      expect(queries()).toBe(2);
      expect(listings(sys.calls)).toBe(2);
      applyAutostart(true, opts);
      expect(isServiceInstalled(opts)).toBe(true);
      expect(queries()).toBe(3);
      expect(listings(sys.calls)).toBe(2);
      applyAutostart(false, opts);
      expect(queries()).toBe(4);
      expect(isServiceInstalled(opts)).toBe(false);
      expect(queries()).toBe(5);
      expect(sys.registered()).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.NEURONPOOL_RUNNER;
      else process.env.NEURONPOOL_RUNNER = prev;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("win32: an inconclusive /Query is cached as off for the TTL; a carried answer stands one grace TTL, then expires", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "neuronpool-probe-outage-"));
    const sys = fakeSystem(home);
    let outage: string | null = null;
    const exec = (command: string, args: string[]) => {
      if (outage && args[0] === "/Query") {
        sys.calls.push({ command, args });
        throw new Error(outage);
      }
      return sys.exec(command, args);
    };
    let now = 1_000_000;
    const opts = { platform: "win32", homedir: home, exec, now: () => now };
    const queries = () => probes(sys.calls);
    const prev = process.env.NEURONPOOL_RUNNER;
    delete process.env.NEURONPOOL_RUNNER;
    try {
      outage = "spawnSync schtasks ETIMEDOUT";
      expect(isServiceInstalled(opts)).toBe(false);
      expect(isServiceInstalled(opts)).toBe(false);
      expect(queries()).toBe(1);
      outage = null;
      expect(isServiceInstalled(opts)).toBe(false);
      expect(queries()).toBe(1);
      now += SERVICE_PROBE_TTL_MS;
      expect(isServiceInstalled(opts)).toBe(false);
      expect(queries()).toBe(2);
      applyAutostart(true, opts);
      expect(isServiceInstalled(opts)).toBe(true);
      expect(queries()).toBe(3);
      now += SERVICE_PROBE_TTL_MS;
      outage = "schtasks /Query failed (status 1): ERROR: Access is denied.";
      expect(isServiceInstalled(opts)).toBe(true);
      expect(queries()).toBe(4);
      now += SERVICE_PROBE_TTL_MS - 1;
      expect(isServiceInstalled(opts)).toBe(true);
      expect(queries()).toBe(4);
      now += 1;
      outage = null;
      expect(isServiceInstalled(opts)).toBe(true);
      expect(queries()).toBe(5);
      now += SERVICE_PROBE_TTL_MS;
      outage = "spawnSync schtasks ETIMEDOUT";
      expect(isServiceInstalled(opts)).toBe(true);
      expect(queries()).toBe(6);
      now += SERVICE_PROBE_TTL_MS;
      expect(isServiceInstalled(opts)).toBe(false);
      expect(isServiceInstalled(opts)).toBe(false);
      expect(queries()).toBe(7);
      now += SERVICE_PROBE_TTL_MS;
      outage = null;
      expect(isServiceInstalled(opts)).toBe(true);
      expect(queries()).toBe(8);
    } finally {
      if (prev === undefined) delete process.env.NEURONPOOL_RUNNER;
      else process.env.NEURONPOOL_RUNNER = prev;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("win32: a task deleted by hand on a localized Windows reads as off at the next TTL, with no grace period", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "neuronpool-probe-localized-"));
    const sys = fakeSystem(home);
    const german = "FEHLER: Das System kann die angegebene Datei nicht finden.";
    const exec = (command: string, args: string[]) => {
      if (args[0] === "/Query" && args[1] === "/TN" && !sys.registered()) {
        sys.calls.push({ command, args });
        throw new Error(`schtasks /Query failed (status 1): ${german}`);
      }
      return sys.exec(command, args);
    };
    let now = 1_000_000;
    const opts = { platform: "win32", homedir: home, exec, now: () => now };
    const queries = () => probes(sys.calls);
    const prev = process.env.NEURONPOOL_RUNNER;
    delete process.env.NEURONPOOL_RUNNER;
    try {
      expect(isServiceInstalled(opts)).toBe(false);
      expect(isServiceInstalled(opts)).toBe(false);
      expect(queries()).toBe(1);
      expect(listings(sys.calls)).toBe(1);
      applyAutostart(true, opts);
      expect(isServiceInstalled(opts)).toBe(true);
      expect(queries()).toBe(2);
      expect(listings(sys.calls)).toBe(1);
      sys.exec("schtasks", ["/Delete", "/TN", TASK_NAME, "/F"]);
      now += SERVICE_PROBE_TTL_MS;
      expect(isServiceInstalled(opts)).toBe(false);
      expect(queries()).toBe(3);
      expect(listings(sys.calls)).toBe(2);
      sys.exec("schtasks", ["/Create", "/TN", TASK_NAME]);
      now += SERVICE_PROBE_TTL_MS;
      expect(isServiceInstalled(opts)).toBe(true);
      expect(queries()).toBe(4);
      expect(listings(sys.calls)).toBe(2);
    } finally {
      if (prev === undefined) delete process.env.NEURONPOOL_RUNNER;
      else process.env.NEURONPOOL_RUNNER = prev;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("win32: off asks Task Scheduler fresh, so a cached answer never skips /Delete", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "neuronpool-probe-stale-"));
    const sys = fakeSystem(home);
    const opts = { platform: "win32", homedir: home, exec: sys.exec, now: () => 0 };
    try {
      expect(isServiceInstalled(opts)).toBe(false);
      sys.exec("schtasks", ["/Create", "/TN", TASK_NAME]);
      expect(isServiceInstalled(opts)).toBe(false);
      sys.calls.length = 0;
      uninstallService(opts);
      expect(verbs(sys.calls)).toEqual(["/Query /TN", "/Delete"]);
      expect(sys.registered()).toBe(false);
      expect(isServiceInstalled(opts)).toBe(false);
      expect(verbs(sys.calls)).toEqual(["/Query /TN", "/Delete", "/Query /TN", "/Query /FO"]);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("darwin / linux: the probe reads the file system every time, uncached, without schtasks", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "neuronpool-probe-file-"));
    const sys = fakeSystem(home);
    const now = () => 0;
    const prev = process.env.NEURONPOOL_RUNNER;
    delete process.env.NEURONPOOL_RUNNER;
    try {
      for (const platform of ["darwin", "linux"]) {
        const opts = { platform, homedir: home, exec: sys.exec, now };
        expect(isServiceInstalled(opts)).toBe(false);
        applyAutostart(true, opts);
        expect(isServiceInstalled(opts)).toBe(true);
        fs.rmSync(platform === "darwin" ? launchdPlistPath(home) : sys.wants, { force: true });
        expect(isServiceInstalled(opts)).toBe(false);
      }
      expect(sys.calls.filter((c) => c.command === "schtasks")).toEqual([]);
    } finally {
      if (prev === undefined) delete process.env.NEURONPOOL_RUNNER;
      else process.env.NEURONPOOL_RUNNER = prev;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("win32 uninstall when the registry query itself fails", () => {
  it("still runs /Delete when /Query fails for a reason other than a missing task", () => {
    const calls: Array<{ command: string; args: string[] }> = [];
    const exec = (command: string, args: string[]) => {
      calls.push({ command, args });
      if (command === "schtasks" && args[0] === "/Query") throw new Error("schtasks /Query failed (status 1): ERROR: Access is denied.");
    };
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "np-svc-"));
    try {
      uninstallService({ platform: "win32", exec, homedir: home });
      expect(verbs(calls)).toEqual(["/Query /TN", "/Query /FO", "/Delete"]);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("a localized 'cannot find' of an absent task is settled by the listing: off cleans up without an error", () => {
    const german = "FEHLER: Das System kann die angegebene Datei nicht finden.";
    const calls: Array<{ command: string; args: string[] }> = [];
    const exec = (command: string, args: string[]) => {
      calls.push({ command, args });
      if (args[0] === "/Query" && args[1] === "/FO") return `"\\Microsoft\\Windows\\Defrag\\ScheduledDefrag","N/V","Bereit"\r\n`;
      throw new Error(`schtasks ${args[0]} failed (status 1): ${german}`);
    };
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "np-svc-de-"));
    try {
      const file = taskSchedulerXmlPath(path.join(home, "neuronpool"));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "<Task/>");
      const opts = { platform: "win32", exec, homedir: home };
      expect(() => uninstallService(opts)).not.toThrow();
      expect(verbs(calls)).toEqual(["/Query /TN", "/Query /FO"]);
      expect(fs.existsSync(file)).toBe(false);
      expect(isServiceInstalled(opts)).toBe(false);
      expect(verbs(calls)).toEqual(["/Query /TN", "/Query /FO", "/Query /TN", "/Query /FO"]);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("a localized /Query failure on a task the listing still shows reads as registered, so a failed /Delete surfaces", () => {
    const german = "FEHLER: Zugriff verweigert";
    const calls: Array<{ command: string; args: string[] }> = [];
    const exec = (command: string, args: string[]) => {
      calls.push({ command, args });
      if (args[0] === "/Query" && args[1] === "/FO") return `"\\${TASK_NAME}","N/V","Bereit"\r\n`;
      throw new Error(`schtasks ${args[0]} failed (status 1): ${german}`);
    };
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "np-svc-de-denied-"));
    try {
      const file = taskSchedulerXmlPath(path.join(home, "neuronpool"));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "<Task/>");
      expect(() => uninstallService({ platform: "win32", exec, homedir: home })).toThrow(/schtasks \/Delete failed/);
      expect(verbs(calls)).toEqual(["/Query /TN", "/Query /FO", "/Delete"]);
      expect(fs.existsSync(file)).toBe(true);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("a /Delete that fails on a task /Query can see still surfaces", () => {
    const calls: Array<{ command: string; args: string[] }> = [];
    const exec = (command: string, args: string[]) => {
      calls.push({ command, args });
      if (args[0] === "/Delete") throw new Error("schtasks /Delete failed (status 1): ERROR: Access is denied.");
    };
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "np-svc-denied-"));
    try {
      expect(() => uninstallService({ platform: "win32", exec, homedir: home })).toThrow(/schtasks \/Delete failed/);
      expect(calls.map((c) => c.args[0])).toEqual(["/Query", "/Delete"]);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("a failed /Delete after an inconclusive /Query surfaces when a fresh /Query then sees the task", () => {
    const calls: Array<{ command: string; args: string[] }> = [];
    let outage = true;
    const exec = (command: string, args: string[]) => {
      calls.push({ command, args });
      if (args[0] === "/Query" && outage) throw new Error("schtasks /Query failed (status 1): ERROR: Access is denied.");
      if (args[0] === "/Delete") {
        outage = false;
        throw new Error("schtasks /Delete failed (status 1): ERROR: Access is denied.");
      }
    };
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "np-svc-recheck-"));
    try {
      expect(() => uninstallService({ platform: "win32", exec, homedir: home })).toThrow(/schtasks \/Delete failed/);
      expect(verbs(calls)).toEqual(["/Query /TN", "/Query /FO", "/Delete", "/Query /TN"]);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("an outage across /Query, /Delete and the re-query surfaces instead of leaving the task registered", () => {
    const outages: Array<(verb: string) => string> = [
      () => "spawnSync schtasks ETIMEDOUT",
      (verb) => `schtasks ${verb} failed (status 1): ERROR: Access is denied.`,
    ];
    for (const outage of outages) {
      const calls: Array<{ command: string; args: string[] }> = [];
      const exec = (command: string, args: string[]) => {
        calls.push({ command, args });
        throw new Error(outage(args[0]));
      };
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "np-svc-outage-"));
      try {
        const file = taskSchedulerXmlPath(path.join(home, "neuronpool"));
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, "<Task/>");
        expect(() => uninstallService({ platform: "win32", exec, homedir: home })).toThrow(outage("/Delete"));
        expect(verbs(calls)).toEqual(["/Query /TN", "/Query /FO", "/Delete", "/Query /TN", "/Query /FO"]);
        expect(fs.existsSync(file)).toBe(true);
      } finally {
        fs.rmSync(home, { recursive: true, force: true });
      }
    }
  });
});
