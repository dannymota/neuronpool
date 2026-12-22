import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { forgetHeldKeys, generateHostKeys, KeysProblem, loadKeys, loadOrCreateKeys, persistKeys, sign, verify, type HostKeys } from "./keys";
import { createKeystore, KEYSTORE_SERVICE, type Keystore, type KeystoreExecFn, type KeystoreExecResult } from "./keystore";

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

type Weather = "fine" | "locked" | "slow";

class SystemStore {
  items = new Map<string, string>();
  weather: Weather = "fine";
  reads = 0;

  exec: KeystoreExecFn = (cmd, args, opts): KeystoreExecResult => {
    if (cmd === "security" && args[0] === "help") return { status: 0, stdout: "" };
    if (cmd === "powershell" && args.at(-1) === "echo ok") return { status: 0, stdout: "ok" };
    if (cmd === "secret-tool" && args.at(-1) === "__neuronpool_probe__") return { status: 1, stdout: "" };
    if (this.weather === "slow") return { status: null, stdout: "", error: new Error("ETIMEDOUT") };
    if (cmd === "security" && args[0] === "find-generic-password") {
      this.reads += 1;
      if (this.weather === "locked") return { status: 36, stdout: "", stderr: "User interaction is not allowed." };
      const value = this.items.get(args[2]!);
      return value === undefined ? { status: 44, stdout: "", stderr: "The specified item could not be found in the keychain." } : { status: 0, stdout: `${value}\n` };
    }
    if (cmd === "security" && args[0] === "-i") {
      if (this.weather === "locked") return { status: 1, stdout: "" };
      const found = /^add-generic-password -a (\S+) -s (\S+) -U -w (\S+)\n$/.exec(opts?.input ?? "");
      if (!found || found[2] !== KEYSTORE_SERVICE) return { status: 1, stdout: "" };
      this.items.set(found[1]!, found[3]!);
      return { status: 0, stdout: "" };
    }
    if (cmd === "powershell") {
      this.reads += 1;
      if (this.weather === "locked") return { status: 1, stdout: "", stderr: "Key not valid for use in specified state." };
      const script = args.at(-1)!;
      const input = opts?.input ?? "";
      if (script.includes("::Protect(")) return { status: 0, stdout: Buffer.from(`dpapi:${input}`).toString("base64") };
      const plain = Buffer.from(input.trim(), "base64").toString();
      return plain.startsWith("dpapi:") ? { status: 0, stdout: plain.slice(6) } : { status: 1, stdout: "" };
    }
    if (cmd === "secret-tool" && args[0] === "lookup") {
      this.reads += 1;
      if (this.weather === "locked") return { status: 1, stdout: "", stderr: "secret-tool: Cannot create an item in a locked collection" };
      const value = this.items.get(args.at(-1)!);
      return value === undefined ? { status: 1, stdout: "" } : { status: 0, stdout: value };
    }
    if (cmd === "secret-tool" && args[0] === "store") {
      if (this.weather === "locked") return { status: 1, stdout: "", stderr: "locked" };
      this.items.set(args.at(-1)!, opts?.input ?? "");
      return { status: 0, stdout: "" };
    }
    return { status: 127, stdout: "" };
  };
}

const dirs: string[] = [];
function freshDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "np-keys-sim-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  forgetHeldKeys();
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const same = (a: Uint8Array, b: Uint8Array) => Buffer.from(a).equals(Buffer.from(b));
const PLATFORMS = ["darwin", "win32", "linux", "file"] as const;

describe("a computer's keys through locked and slow key stores", () => {
  it.each(Array.from({ length: 48 }, (_, index) => 701 + index))("never replaces keys because a read failed, and always signs with the keys it advertised (seed %i)", (seed) => {
    const random = seeded(seed);
    const platform = PLATFORMS[seed % PLATFORMS.length]!;
    const dir = freshDir();
    const system = new SystemStore();
    const inner: Keystore = createKeystore({ dir, platform: platform === "file" ? "darwin" : platform, exec: system.exec, env: { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" }, forceFile: platform === "file" });
    expect(inner.kind).toBe(platform === "file" ? "file" : platform === "darwin" ? "macos" : platform === "win32" ? "windows" : "linux");
    let cutAfter = Number.POSITIVE_INFINITY;
    const store: Keystore = {
      kind: inner.kind,
      get: (name) => inner.get(name),
      set: (name, value) => {
        if (cutAfter <= 0) throw new Error("power cut");
        cutAfter -= 1;
        inner.set(name, value);
      },
    };

    let made = 0;
    let rotations = 0;
    const current: { sign: Uint8Array | null; seal: Uint8Array | null } = { sign: null, seal: null };
    let advertised: HostKeys | null = null;
    const note = (keys: HostKeys, wrote: number) => {
      if (wrote >= 1) current.sign = keys.signPriv;
      if (wrote >= 2) current.seal = keys.sealPriv;
    };
    const check = (keys: HostKeys, step: string) => {
      expect(current.sign && same(keys.signPriv, current.sign), `${step}: signing key is the last one stored`).toBe(true);
      expect(current.seal && same(keys.sealPriv, current.seal), `${step}: sealing key is the last one stored`).toBe(true);
      const message = new TextEncoder().encode(`${seed}:${step}`);
      expect(verify(keys.signPub, message, sign(keys.signPriv, message)), `${step}: public key matches the private key`).toBe(true);
    };

    for (let step = 0; step < 40; step += 1) {
      const move = random();
      const label = `step ${step} on ${platform} in ${system.weather} weather`;
      if (move < 0.15) system.weather = (["fine", "locked", "slow"] as const)[Math.floor(random() * 3)]!;
      else if (move < 0.55) {
        const first = current.sign === null;
        try {
          const keys = loadOrCreateKeys(dir, store);
          if (first) {
            made += 1;
            note(keys, 2);
          }
          check(keys, label);
          advertised = keys;
        } catch (error) {
          if (!(error instanceof KeysProblem)) throw error;
          expect(first && error.problem === "missing", `${label}: ${error.message}`).toBe(false);
          if (error.problem === "missing") expect(platform === "file" || system.weather === "fine", `${label}: missing only when the store could be read`).toBe(true);
          else expect(platform !== "file" && system.weather !== "fine", `${label}: unreadable only when the store was locked or slow`).toBe(true);
        }
      } else if (move < 0.8) {
        try {
          const keys = loadKeys(dir, store);
          if (keys) check(keys, label);
          else expect(current.sign === null || current.seal === null, `${label}: no keys only before any were stored`).toBe(true);
        } catch (error) {
          if (!(error instanceof KeysProblem)) throw error;
          expect(error.problem, label).toBe("unreadable");
        }
      } else if (current.sign !== null) {
        const next = generateHostKeys();
        cutAfter = random() < 0.2 ? Math.floor(random() * 2) : Number.POSITIVE_INFINITY;
        const before = cutAfter;
        try {
          persistKeys(next, dir, store);
          note(next, 2);
          rotations += 1;
        } catch {
          note(next, before);
        }
        cutAfter = Number.POSITIVE_INFINITY;
      }
    }
    expect(made).toBeLessThanOrEqual(1);
    if (advertised && system.weather === "fine" && rotations === 0) expect(same(loadOrCreateKeys(dir, store).sealPriv, advertised.sealPriv)).toBe(true);
    expect(fs.readdirSync(dir).filter((name) => name.endsWith(".new"))).toEqual([]);
  });

  it.each([761, 762, 763, 764])("reads the store once, then again only after the keys change on disk (seed %i)", (seed) => {
    const random = seeded(seed);
    const dir = freshDir();
    const made = loadOrCreateKeys(dir);
    const first = loadKeys(dir)!;
    expect(first.signPub).toBe(made.signPub);
    for (let turn = 0; turn < 5; turn += 1) expect(loadKeys(dir)).toBe(first);
    const next = generateHostKeys();
    const later = new Date(Date.now() + 5_000 + Math.floor(random() * 5_000));
    fs.writeFileSync(path.join(dir, "sign.ed25519.key"), Buffer.from(next.signPriv).toString("base64"));
    fs.writeFileSync(path.join(dir, "seal.x25519.key"), Buffer.from(next.sealPriv).toString("base64"));
    fs.writeFileSync(path.join(dir, "sign.ed25519.pub"), "stale words that are never trusted");
    fs.utimesSync(path.join(dir, "sign.ed25519.pub"), later, later);
    const seen = loadKeys(dir)!;
    expect(seen.signPub).toBe(next.signPub);
    expect(seen.sealPub).toBe(next.sealPub);
    fs.rmSync(path.join(dir, "sign.ed25519.key"));
    forgetHeldKeys();
    expect(() => loadOrCreateKeys(dir)).toThrowError(/keys are gone/);
    expect(fs.existsSync(path.join(dir, "sign.ed25519.key"))).toBe(false);
  });

  it.each(Array.from({ length: 24 }, (_, index) => 801 + index))("two homes of one person never share or lose keys, old shared entries included (seed %i)", (seed) => {
    const random = seeded(seed);
    const platform = (["darwin", "linux"] as const)[seed % 2]!;
    const system = new SystemStore();
    const homes = [freshDir(), freshDir()];
    const storeOf = (dir: string) => createKeystore({ dir, platform, exec: system.exec, env: { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" } });
    const older = random() < 0.7 ? generateHostKeys() : null;
    if (older) {
      system.items.set("sign.ed25519.key", Buffer.from(older.signPriv).toString("base64"));
      system.items.set("seal.x25519.key", Buffer.from(older.sealPriv).toString("base64"));
      fs.writeFileSync(path.join(homes[0]!, "sign.ed25519.pub"), older.signPub);
      fs.writeFileSync(path.join(homes[0]!, "seal.x25519.pub"), older.sealPub);
    }
    const known: (HostKeys | null)[] = [older, null];
    for (let step = 0; step < 20; step += 1) {
      const at = random() < 0.5 ? 0 : 1;
      const dir = homes[at]!;
      if (random() < 0.25 && known[at]) {
        const next = generateHostKeys();
        persistKeys(next, dir, storeOf(dir));
        known[at] = next;
      }
      const keys = loadOrCreateKeys(dir, storeOf(dir));
      if (known[at]) expect(keys.signPub, `seed ${seed} step ${step} home ${at}`).toBe(known[at]!.signPub);
      known[at] = keys;
      if (known[0] && known[1]) expect(known[0].signPub).not.toBe(known[1].signPub);
    }
  });

  it.each([861, 862, 863, 864])("a key cut short is named as damaged, never used and never replaced by itself (seed %i)", (seed) => {
    const random = seeded(seed);
    const dir = freshDir();
    loadOrCreateKeys(dir);
    forgetHeldKeys();
    const file = path.join(dir, random() < 0.5 ? "sign.ed25519.key" : "seal.x25519.key");
    const cut = fs.readFileSync(file, "utf8").slice(0, 1 + Math.floor(random() * 40));
    fs.writeFileSync(file, cut);
    expect(() => loadOrCreateKeys(dir)).toThrowError(/keys are damaged.*neuronpool keys new --force/);
    expect(fs.readFileSync(file, "utf8")).toBe(cut);
  });

  it.each([871, 872, 873, 874])("old shared keys that belong to another folder are never taken over (seed %i)", (seed) => {
    const system = new SystemStore();
    const dir = freshDir();
    const theirs = generateHostKeys();
    system.items.set("sign.ed25519.key", Buffer.from(theirs.signPriv).toString("base64"));
    system.items.set("seal.x25519.key", Buffer.from(theirs.sealPriv).toString("base64"));
    fs.writeFileSync(path.join(dir, "sign.ed25519.pub"), generateHostKeys().signPub);
    const store = createKeystore({ dir, platform: seed % 2 ? "darwin" : "linux", exec: system.exec, env: { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" } });
    expect(() => loadOrCreateKeys(dir, store)).toThrowError(/keys are gone/);
    expect(system.items.size).toBe(2);
  });
});
