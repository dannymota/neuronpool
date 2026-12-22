import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createKeystore,
  fileKeystore,
  KEYSTORE_SERVICE,
  type KeystoreExecFn,
  type KeystoreExecResult,
} from "./keystore";

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "np-keystore-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

const NAME = "sign.ed25519.key";
const SECRET = "opaque-test-secret";

function missing(cmd = "missing"): KeystoreExecResult {
  return { status: null, stdout: "", stderr: `${cmd} not found`, error: new Error("ENOENT") };
}

function failed(status = 1, stderr = "fail"): KeystoreExecResult {
  return { status, stdout: "", stderr };
}

describe("fileKeystore", () => {
  it("get returns null when the named secret has not been stored", () => {
    const store = fileKeystore(dir);
    expect(store.kind).toBe("file");
    expect(store.get(NAME)).toBeNull();
  });

  it("set writes 0600 and get round-trips the value", () => {
    const store = fileKeystore(dir);
    store.set(NAME, SECRET);
    expect(store.get(NAME)).toBe(SECRET);
    const file = path.join(dir, NAME);
    expect(fs.existsSync(file)).toBe(true);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });

  it("creates the directory 0700 on first set", () => {
    const nested = path.join(dir, "nested");
    const store = fileKeystore(nested);
    store.set(NAME, SECRET);
    expect(fs.statSync(nested).mode & 0o777).toBe(0o700);
  });
});

describe("createKeystore file fallback", () => {
  it("uses the 0600 file backend when no OS keychain is available", () => {
    const store = createKeystore({
      dir,
      platform: "linux",
      env: {},
      exec: () => missing("secret-tool"),
    });
    expect(store.kind).toBe("file");
    store.set(NAME, SECRET);
    expect(store.get(NAME)).toBe(SECRET);
    expect(fs.statSync(path.join(dir, NAME)).mode & 0o777).toBe(0o600);
  });

  it("honours NEURONPOOL_KEYSTORE=file even on darwin", () => {
    const store = createKeystore({
      dir,
      platform: "darwin",
      env: { NEURONPOOL_KEYSTORE: "file" },
      exec: () => {
        throw new Error("OS keychain must not be probed when forced to file");
      },
    });
    expect(store.kind).toBe("file");
    store.set(NAME, SECRET);
    expect(store.get(NAME)).toBe(SECRET);
  });
});

type Call = { cmd: string; args: string[]; input?: string };

function secretOnArgv(calls: Call[]): boolean {
  return calls.some((c) => c.args.includes(SECRET) || c.args.some((a) => a.includes(SECRET)));
}

function fakeMacos(): { exec: KeystoreExecFn; calls: Call[] } {
  const vault = new Map<string, string>();
  const calls: Call[] = [];
  const exec: KeystoreExecFn = (cmd, args, opts) => {
    calls.push({ cmd, args, input: opts?.input });
    if (cmd !== "security") return missing(cmd);
    if (args.includes("find-generic-password")) {
      const account = args[args.indexOf("-a") + 1]!;
      const val = vault.get(account);
      if (val === undefined) return failed(44, "not found");
      return { status: 0, stdout: `${val}\n` };
    }
    if (args.includes("-i")) {
      const input = opts?.input ?? "";
      const account = /(?:^|\s)-a\s+(\S+)/.exec(input)?.[1];
      const value = /(?:^|\s)-w\s+(\S+)/.exec(input)?.[1];
      if (!account || value === undefined) return failed(1, "bad stdin command");
      vault.set(account, value);
      return { status: 0, stdout: "" };
    }
    return { status: 0, stdout: "ok" };
  };
  return { exec, calls };
}

function fakeLinux(): { exec: KeystoreExecFn; calls: Call[] } {
  const vault = new Map<string, string>();
  const calls: Call[] = [];
  const exec: KeystoreExecFn = (cmd, args, opts) => {
    calls.push({ cmd, args, input: opts?.input });
    if (cmd !== "secret-tool") return missing(cmd);
    if (args[0] === "store") {
      const account = args[args.indexOf("account") + 1]!;
      vault.set(account, opts?.input ?? "");
      return { status: 0, stdout: "" };
    }
    if (args[0] === "lookup") {
      const account = args[args.indexOf("account") + 1]!;
      const val = vault.get(account);
      if (val === undefined) return failed(1, "not found");
      return { status: 0, stdout: val };
    }
    return { status: 0, stdout: "" };
  };
  return { exec, calls };
}

function fakeWindows(): { exec: KeystoreExecFn; calls: Call[] } {
  const calls: Call[] = [];
  const exec: KeystoreExecFn = (cmd, args, opts) => {
    calls.push({ cmd, args, input: opts?.input });
    if (cmd !== "powershell") return missing(cmd);
    const script = args.join(" ");
    const input = opts?.input ?? "";
    if (script.includes("ProtectedData") && script.includes("Protect") && !script.includes("Unprotect")) {
      return { status: 0, stdout: Buffer.from(input, "utf8").toString("base64") };
    }
    if (script.includes("Unprotect")) {
      return { status: 0, stdout: Buffer.from(input, "base64").toString("utf8") };
    }
    return { status: 0, stdout: "ok" };
  };
  return { exec, calls };
}

const dbusEnv = { DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/np-fake-bus" };

describe("macOS security CLI backend", () => {
  it("stores via security -i (secret on stdin) and reads with find-generic-password -w", () => {
    const { exec, calls } = fakeMacos();
    const store = createKeystore({ dir, platform: "darwin", exec, env: {} });
    expect(store.kind).toBe("macos");
    store.set(NAME, SECRET);
    expect(store.get(NAME)).toBe(SECRET);

    const setCall = calls.find((c) => c.args.includes("-i"));
    expect(setCall).toBeDefined();
    expect(setCall!.input).toContain("add-generic-password");
    expect(setCall!.input).toContain(`-s ${KEYSTORE_SERVICE}`);
    expect(setCall!.input).toContain(`-a ${NAME}`);
    expect(setCall!.input).toContain(`-w ${SECRET}`);
    expect(secretOnArgv(calls)).toBe(false);
    expect(fs.existsSync(path.join(dir, NAME))).toBe(false);
  });
});

describe("Linux secret-tool backend", () => {
  it("stores via secret-tool store (secret on stdin) and reads with lookup", () => {
    const { exec, calls } = fakeLinux();
    const store = createKeystore({ dir, platform: "linux", exec, env: dbusEnv });
    expect(store.kind).toBe("linux");
    store.set(NAME, SECRET);
    expect(store.get(NAME)).toBe(SECRET);

    const setCall = calls.find((c) => c.cmd === "secret-tool" && c.args[0] === "store");
    expect(setCall).toBeDefined();
    expect(setCall!.args).toContain("service");
    expect(setCall!.args).toContain(KEYSTORE_SERVICE);
    expect(setCall!.args).toContain("account");
    expect(setCall!.args.some((arg) => arg.startsWith(`${NAME}.`))).toBe(true);
    expect(setCall!.input).toBe(SECRET);
    expect(secretOnArgv(calls)).toBe(false);
    expect(fs.existsSync(path.join(dir, NAME))).toBe(false);
  });

  it("falls back to 0600 files when secret-service is unavailable (no dbus)", () => {
    const { exec } = fakeLinux();
    const store = createKeystore({ dir, platform: "linux", exec, env: {} });
    expect(store.kind).toBe("file");
    store.set(NAME, SECRET);
    expect(store.get(NAME)).toBe(SECRET);
    expect(fs.statSync(path.join(dir, NAME)).mode & 0o777).toBe(0o600);
  });
});

describe("Windows DPAPI backend", () => {
  it("protects via PowerShell stdin and stores ciphertext, not plaintext", () => {
    const { exec, calls } = fakeWindows();
    const store = createKeystore({ dir, platform: "win32", exec, env: {} });
    expect(store.kind).toBe("windows");
    store.set(NAME, SECRET);
    expect(store.get(NAME)).toBe(SECRET);

    expect(secretOnArgv(calls)).toBe(false);
    const protect = calls.find((c) => c.args.join(" ").includes("Protect") && !c.args.join(" ").includes("Unprotect"));
    expect(protect).toBeDefined();
    expect(protect!.input).toBe(SECRET);
    expect(fs.existsSync(path.join(dir, NAME))).toBe(false);
    expect(fs.existsSync(path.join(dir, `${NAME}.dpapi`))).toBe(true);
    expect(fs.statSync(path.join(dir, `${NAME}.dpapi`)).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(path.join(dir, `${NAME}.dpapi`), "utf8")).not.toBe(SECRET);
  });
});

describe("OS keystore fallback", () => {
  it("prefers the OS value over a leftover 0600 file", () => {
    fileKeystore(dir).set(NAME, "stale-file-secret");
    const { exec } = fakeMacos();
    const store = createKeystore({ dir, platform: "darwin", exec, env: {} });
    store.set(NAME, SECRET);
    expect(store.get(NAME)).toBe(SECRET);
    expect(fs.existsSync(path.join(dir, NAME))).toBe(false);
  });

  it("falls back to the 0600 file store when the OS backend fails to set", () => {
    const exec: KeystoreExecFn = (cmd, args) => {
      if (cmd !== "security") return missing(cmd);
      if (args.includes("-i")) return failed(1, "keychain locked");
      if (args.includes("find-generic-password")) return failed(44, "not found");
      return { status: 0, stdout: "ok" };
    };
    const store = createKeystore({ dir, platform: "darwin", exec, env: {} });
    expect(store.kind).toBe("macos");
    store.set(NAME, SECRET);
    expect(store.get(NAME)).toBe(SECRET);
    expect(fs.readFileSync(path.join(dir, NAME), "utf8")).toBe(SECRET);
    expect(fs.statSync(path.join(dir, NAME)).mode & 0o777).toBe(0o600);
  });

  it("loads a file identity when the keychain is empty (migration / CI)", () => {
    fileKeystore(dir).set(NAME, SECRET);
    const { exec } = fakeMacos();
    const store = createKeystore({ dir, platform: "darwin", exec, env: {} });
    expect(store.get(NAME)).toBe(SECRET);
  });
});
