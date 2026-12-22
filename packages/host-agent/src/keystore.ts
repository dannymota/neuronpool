import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export type KeystoreKind = "file" | "macos" | "windows" | "linux";

export type Keystore = {
  readonly kind: KeystoreKind;
  get(name: string): string | null;
  set(name: string, value: string): void;
  shared?(name: string): string | null;
};

export type KeystoreExecResult = {
  status: number | null;
  stdout: string;
  stderr?: string;
  error?: unknown;
};

export type KeystoreExecFn = (
  cmd: string,
  args: string[],
  opts?: { input?: string },
) => KeystoreExecResult;

export type CreateKeystoreOptions = {
  dir: string;
  platform?: string;
  exec?: KeystoreExecFn;
  env?: NodeJS.ProcessEnv;
  forceFile?: boolean;
};

export const KEYSTORE_SERVICE = "com.neuronpool.host";

export class KeystoreUnreadable extends Error {
  constructor(readonly kind: KeystoreKind) {
    super(`${kind} keystore could not be read`);
  }
}

const MACOS_ITEM_NOT_FOUND = 44;

const SAFE = /^[A-Za-z0-9._+/=-]+$/;

function assertSafeToken(value: string): void {
  if (!SAFE.test(value)) throw new Error("keystore token rejected");
}

function invoke(exec: KeystoreExecFn, cmd: string, args: string[], opts?: { input?: string }): KeystoreExecResult {
  try {
    return exec(cmd, args, opts);
  } catch (error) {
    return { status: null, stdout: "", error };
  }
}

function binaryPresent(res: KeystoreExecResult): boolean {
  if (res.error) return false;
  return res.status !== null;
}

function ok(res: KeystoreExecResult): boolean {
  return !res.error && res.status === 0;
}

export function defaultKeystoreExec(cmd: string, args: string[], opts?: { input?: string }): KeystoreExecResult {
  const res = spawnSync(cmd, args, {
    encoding: "utf8",
    timeout: 8000,
    input: opts?.input,
  });
  return {
    status: res.status,
    stdout: typeof res.stdout === "string" ? res.stdout : "",
    stderr: typeof res.stderr === "string" ? res.stderr : "",
    error: res.error,
  };
}

function write0600(dir: string, name: string, value: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
  }
  const file = path.join(dir, name);
  const fresh = `${file}.${process.pid}.new`;
  fs.writeFileSync(fresh, value, { mode: 0o600 });
  fs.chmodSync(fresh, 0o600);
  fs.renameSync(fresh, file);
}

export function fileKeystore(dir: string): Keystore {
  return {
    kind: "file",
    get(name: string): string | null {
      const file = path.join(dir, name);
      if (!fs.existsSync(file)) return null;
      return fs.readFileSync(file, "utf8").trim();
    },
    set(name: string, value: string): void {
      write0600(dir, name, value);
    },
  };
}

function macosKeystore(exec: KeystoreExecFn): Keystore {
  return {
    kind: "macos",
    get(name: string): string | null {
      assertSafeToken(name);
      const res = invoke(exec, "security", [
        "find-generic-password",
        "-a",
        name,
        "-s",
        KEYSTORE_SERVICE,
        "-w",
      ]);
      if (!res.error && res.status === MACOS_ITEM_NOT_FOUND) return null;
      if (!ok(res)) throw new KeystoreUnreadable("macos");
      const value = res.stdout.trim();
      return value.length > 0 ? value : null;
    },
    set(name: string, value: string): void {
      assertSafeToken(name);
      assertSafeToken(value);
      const res = invoke(exec, "security", ["-i"], {
        input: `add-generic-password -a ${name} -s ${KEYSTORE_SERVICE} -U -w ${value}\n`,
      });
      if (!ok(res)) throw new Error("macos keychain set failed");
    },
  };
}

function macosAvailable(exec: KeystoreExecFn): boolean {
  return binaryPresent(invoke(exec, "security", ["help"]));
}

const DPAPI_PROTECT = [
  "Add-Type -AssemblyName System.Security",
  "$b = [System.Text.Encoding]::UTF8.GetBytes([Console]::In.ReadToEnd())",
  "$p = [System.Security.Cryptography.ProtectedData]::Protect($b, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
  "[Console]::Out.Write([Convert]::ToBase64String($p))",
].join("; ");

const DPAPI_UNPROTECT = [
  "Add-Type -AssemblyName System.Security",
  "$p = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())",
  "$b = [System.Security.Cryptography.ProtectedData]::Unprotect($p, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
  "[Console]::Out.Write([System.Text.Encoding]::UTF8.GetString($b))",
].join("; ");

function windowsKeystore(dir: string, exec: KeystoreExecFn): Keystore {
  const ps = (script: string, input: string): KeystoreExecResult =>
    invoke(exec, "powershell", ["-NoProfile", "-NonInteractive", "-Command", script], { input });

  return {
    kind: "windows",
    get(name: string): string | null {
      const file = path.join(dir, `${name}.dpapi`);
      if (!fs.existsSync(file)) return null;
      const blob = fs.readFileSync(file, "utf8").trim();
      const res = ps(DPAPI_UNPROTECT, blob);
      if (!ok(res)) throw new KeystoreUnreadable("windows");
      const value = res.stdout.trim();
      return value.length > 0 ? value : null;
    },
    set(name: string, value: string): void {
      const res = ps(DPAPI_PROTECT, value);
      if (!ok(res) || !res.stdout.trim()) throw new Error("windows dpapi set failed");
      write0600(dir, `${name}.dpapi`, res.stdout.trim());
    },
  };
}

function windowsAvailable(exec: KeystoreExecFn): boolean {
  return binaryPresent(
    invoke(exec, "powershell", ["-NoProfile", "-NonInteractive", "-Command", "echo ok"]),
  );
}

function linuxKeystore(exec: KeystoreExecFn): Keystore {
  return {
    kind: "linux",
    get(name: string): string | null {
      assertSafeToken(name);
      const res = invoke(exec, "secret-tool", ["lookup", "service", KEYSTORE_SERVICE, "account", name]);
      if (!res.error && res.status === 1 && !res.stdout.trim() && !res.stderr?.trim()) return null;
      if (!ok(res)) throw new KeystoreUnreadable("linux");
      const value = res.stdout.trim();
      return value.length > 0 ? value : null;
    },
    set(name: string, value: string): void {
      assertSafeToken(name);
      const res = invoke(
        exec,
        "secret-tool",
        ["store", "--label", `NeuronPool ${name}`, "service", KEYSTORE_SERVICE, "account", name],
        { input: value },
      );
      if (!ok(res)) throw new Error("linux secret-tool set failed");
    },
  };
}

function linuxAvailable(exec: KeystoreExecFn, env: NodeJS.ProcessEnv): boolean {
  if (!env.DBUS_SESSION_BUS_ADDRESS) return false;
  return binaryPresent(
    invoke(exec, "secret-tool", ["lookup", "service", KEYSTORE_SERVICE, "account", "__neuronpool_probe__"]),
  );
}

function preferring(os: Keystore, file: Keystore, dir: string): Keystore {
  const perFolder = os.kind === "windows";
  const folder = createHash("sha256").update(path.resolve(dir)).digest("hex").slice(0, 12);
  const ownName = (name: string) => (perFolder ? name : `${name}.${folder}`);
  return {
    kind: os.kind,
    get(name: string): string | null {
      return file.get(name) ?? os.get(ownName(name));
    },
    ...(perFolder ? {} : { shared: (name: string) => os.get(name) }),
    set(name: string, value: string): void {
      try {
        os.set(ownName(name), value);
        const leftover = path.join(dir, name);
        if (fs.existsSync(leftover) && fs.statSync(leftover).isFile()) {
          try {
            fs.unlinkSync(leftover);
          } catch {
          }
        }
      } catch {
        file.set(name, value);
      }
    },
  };
}

function envOf(opts: CreateKeystoreOptions): NodeJS.ProcessEnv {
  return opts.env ?? process.env;
}

function forceFile(opts: CreateKeystoreOptions): boolean {
  if (opts.forceFile) return true;
  return envOf(opts).NEURONPOOL_KEYSTORE === "file";
}

export function createKeystore(opts: CreateKeystoreOptions): Keystore {
  const file = fileKeystore(opts.dir);
  if (forceFile(opts)) return file;
  const env = envOf(opts);
  if (env.VITEST && !opts.exec) return file;

  const exec = opts.exec ?? defaultKeystoreExec;
  const platform = opts.platform ?? process.platform;
  let os: Keystore | null = null;
  let available = false;
  if (platform === "darwin") {
    os = macosKeystore(exec);
    available = macosAvailable(exec);
  } else if (platform === "win32") {
    os = windowsKeystore(opts.dir, exec);
    available = windowsAvailable(exec);
  } else if (platform === "linux") {
    os = linuxKeystore(exec);
    available = linuxAvailable(exec, env);
  }
  if (!os || !available) return file;
  return preferring(os, file, opts.dir);
}
