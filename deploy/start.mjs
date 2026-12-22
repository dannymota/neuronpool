import { execFileSync } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, rmSync, statfsSync, statSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";

export const BEAT_MS = 5_000;
export const QUIET_MS = 20_000;
export const LOW_BYTES = 200_000_000;
const LOCK = "running.json";
const OLD_DATA = ".wrangler-state";

export class StartProblem extends Error {}

export function portFrom(value) {
  if (value === undefined || value === "") return 8787;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) throw new StartProblem(`PORT is "${value}". Use a number from 1 to 65535, such as 8787.`);
  return port;
}

export function checkAddress(value) {
  if (!value) return;
  const url = URL.canParse(value) ? new URL(value) : null;
  if (!url || !["http:", "https:"].includes(url.protocol)) throw new StartProblem(`APP_URL is "${value}". Use a full address, such as https://pool.example.com.`);
  if (url.pathname !== "/" || url.search || url.hash) throw new StartProblem(`APP_URL is "${value}". Use the address alone, such as ${url.origin}. NeuronPool needs a domain or port of its own, not a folder.`);
}

export function checkFolder(folder, user = process.getuid?.()) {
  const who = user === undefined ? "" : ` as user ${user}`;
  const fix = user === undefined ? "Allow it, or set DATA_DIR to another folder." : `Run: chown -R ${user} ${folder}, or set DATA_DIR to another folder.`;
  try {
    mkdirSync(folder, { recursive: true });
    accessSync(folder, constants.R_OK | constants.W_OK | constants.X_OK);
    const probe = path.join(folder, `.write-${process.pid}`);
    writeFileSync(probe, "");
    rmSync(probe);
  } catch (error) {
    if (error.code === "ENOSPC") throw new StartProblem(`The disk that holds ${folder} is full. Free some space, then start again.`);
    throw new StartProblem(`NeuronPool can't write to ${folder}${who} (${error.code}). ${fix}`);
  }
  if (existsSync(path.join(folder, OLD_DATA)) && !existsSync(path.join(folder, "keys.json")))
    throw new StartProblem(`${path.join(folder, OLD_DATA)} holds data from an older version, which this version can't read. Nothing was changed. To start empty, move that folder somewhere else first.`);
}

export function scratchFolder(folder, wanted = os.tmpdir()) {
  const probe = path.join(wanted, `.neuronpool-${process.pid}`);
  try {
    writeFileSync(probe, "");
    rmSync(probe);
    return wanted;
  } catch {
    const own = path.join(folder, ".scratch");
    rmSync(own, { recursive: true, force: true });
    mkdirSync(own, { recursive: true });
    return own;
  }
}

export function readLock(folder) {
  try {
    const file = path.join(folder, LOCK);
    const lock = JSON.parse(readFileSync(file, "utf8"));
    return Number.isInteger(lock?.pid) ? { ...lock, touched: statSync(file).mtimeMs } : null;
  } catch {
    return null;
  }
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

export function heldBy(lock, { now, machine = os.hostname(), pid = process.pid, isAlive = alive }) {
  if (!lock || now - lock.touched >= QUIET_MS) return false;
  if (lock.machine !== machine) return true;
  return lock.pid !== pid && isAlive(lock.pid);
}

export async function takeFolder(folder, { wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), clock = Date.now, log = console.log, ...who } = {}) {
  const started = clock();
  let said = false;
  for (let lock = readLock(folder); heldBy(lock, { now: clock(), ...who }); lock = readLock(folder)) {
    if (clock() - started > QUIET_MS + BEAT_MS) throw new StartProblem(`Another NeuronPool server is using ${folder}. Stop it first, or set DATA_DIR to another folder.`);
    if (!said) log(`Waiting for another server to let go of ${folder}.`);
    said = true;
    await wait(1_000);
  }
  const before = readLock(folder);
  if (before && before.machine === (who.machine ?? os.hostname())) stopLeftovers(before.helpers ?? []);
}

export function markFolder(folder, helpers, machine = os.hostname()) {
  writeFileSync(path.join(folder, LOCK), JSON.stringify({ pid: process.pid, machine, helpers }));
}

export function leaveFolder(folder) {
  if (readLock(folder)?.pid === process.pid) rmSync(path.join(folder, LOCK), { force: true });
}

const ps = (...args) => {
  try {
    return execFileSync("ps", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return "";
  }
};

export function helpersOf(pid) {
  return ps("-A", "-o", "pid=,ppid=,comm=")
    .split("\n")
    .flatMap((line) => {
      const [, own, parent, command] = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line) ?? [];
      return Number(parent) === pid && /workerd/.test(command) ? [Number(own)] : [];
    });
}

function stopLeftovers(helpers) {
  for (const pid of helpers) {
    if (!/^\s*1\s+.*workerd/.test(ps("-o", "ppid=,comm=", "-p", String(pid)))) continue;
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  }
}

export function checkPort(host, port) {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", (error) => {
      if (error.code === "EADDRINUSE") reject(new StartProblem(`Port ${port} is in use. Stop the program that uses it, or set PORT to another number.`));
      else if (error.code === "EACCES") reject(new StartProblem(`Port ${port} needs administrator rights. Set PORT to a number above 1023.`));
      else reject(new StartProblem(`HOST is "${host}", which is not an address of this computer (${error.code}). Leave HOST out to use every address.`));
    });
    probe.listen(port, host, () => probe.close(() => resolve()));
  });
}

export function freeSpace(folder) {
  const stats = statfsSync(folder);
  return stats.bavail * stats.bsize;
}

export function spaceState(folder, free = freeSpace) {
  const left = free(folder);
  return left < LOW_BYTES ? { ok: false, problem: "disk_full", free_mb: Math.floor(left / 1_000_000) } : { ok: true };
}
