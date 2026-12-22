import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { configDir, leaveRoamingProfile } from "./config";
import { collectEdrDeviceId } from "./edr";

const dirs: string[] = [];
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const AID = "0c4b1f3e5d6a7b8c9d0e1f2a3b4c5d6e";
const NEWER = "HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Services\\CSAgent\\Sim";
const OLDER = "HKEY_LOCAL_MACHINE\\SYSTEM\\CrowdStrike\\{9b03c1d9-3138-44ed-9fae-d9f4c034b88d}\\{16e0423f-7058-48c9-a204-725362b67639}\\Default";

describe("Falcon on Windows", () => {
  it.each([
    ["the newer place", { [NEWER]: AID }, AID],
    ["the older place", { [OLDER]: AID }, AID],
    ["an empty newer place", { [NEWER]: null, [OLDER]: AID }, AID],
    ["a key without its value", { [NEWER]: null, [OLDER]: null }, null],
    ["no sensor", {}, null],
  ] as const)("the device's own id is read from %s", (_, registry, expected) => {
    const exec = (_cmd: string, args: string[]) => {
      const key = args[1]!.replace("HKLM", "HKEY_LOCAL_MACHINE");
      const value = (registry as Record<string, string | null>)[key];
      return value === undefined ? { status: 1, stdout: "", stderr: "ERROR: The system was unable to find the specified registry key or value." } : { status: 0, stdout: `\r\n${key}\r\n${value ? `    AG    REG_BINARY    ${value.toUpperCase()}\r\n` : ""}\r\n`, stderr: "" };
    };
    expect(collectEdrDeviceId({ platform: "win32", exec: exec as never })?.device_id ?? null).toBe(expected);
  });
});

describe("the app's folder on Windows", () => {
  function profile() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "np-windows-"));
    dirs.push(root);
    vi.stubEnv("APPDATA", path.join(root, "Roaming"));
    vi.stubEnv("LOCALAPPDATA", path.join(root, "Local"));
    fs.mkdirSync(path.join(root, "Local", "neuronpool", "bin"), { recursive: true });
    return { old: path.join(root, "Roaming", "neuronpool"), here: path.join(root, "Local", "neuronpool", "data") };
  }
  const signedIn = (dir: string) => {
    fs.mkdirSync(path.join(dir, "models"), { recursive: true });
    fs.writeFileSync(path.join(dir, "config.json"), "mine");
  };

  it("a new computer never uses the folder that follows people to other computers", () => {
    const { here } = profile();
    expect(configDir("win32")).toBe(here);
    expect(leaveRoamingProfile("win32")).toBe(false);
  });

  it("an older one keeps its sign-in and models when they move, once", () => {
    const { old, here } = profile();
    signedIn(old);
    expect(configDir("win32")).toBe(old);
    expect(leaveRoamingProfile("win32")).toBe(true);
    expect(configDir("win32")).toBe(here);
    expect(fs.readFileSync(path.join(here, "config.json"), "utf8")).toBe("mine");
    expect(fs.existsSync(old)).toBe(false);
    signedIn(old);
    expect(leaveRoamingProfile("win32")).toBe(false);
    expect(configDir("win32")).toBe(here);
  });

  it("a folder that can't move is used where it is", () => {
    const { old } = profile();
    signedIn(old);
    vi.spyOn(fs, "renameSync").mockImplementation(() => {
      throw Object.assign(new Error("in use"), { code: "EPERM" });
    });
    expect(leaveRoamingProfile("win32")).toBe(false);
    expect(configDir("win32")).toBe(old);
    expect(leaveRoamingProfile("linux")).toBe(false);
  });
});
