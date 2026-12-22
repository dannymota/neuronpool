import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { configDir } from "./config";

type Note = { engine: number; owner: number; bin: string };

const notesDir = () => path.join(configDir(), "running");

export function noteEngine(engine: number | undefined, bin: string, dir = notesDir()): () => void {
  if (!engine) return () => {};
  const file = path.join(dir, `${engine}.json`);
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ engine, owner: process.pid, bin } satisfies Note));
  } catch {
    return () => {};
  }
  return () => fs.rmSync(file, { force: true });
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function programOf(pid: number, platform: string = process.platform): string {
  const [tool, args] = platform === "win32" ? ["tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"]] as const : ["ps", ["-ww", "-p", String(pid), "-o", "args="]] as const;
  return spawnSync(tool, args, { encoding: "utf8", timeout: 5_000 }).stdout ?? "";
}

function readNote(file: string): Note | null {
  try {
    const note = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<Note>;
    return Number.isInteger(note.engine) && note.engine! > 1 && Number.isInteger(note.owner) && typeof note.bin === "string" && note.bin ? (note as Note) : null;
  } catch {
    return null;
  }
}

export type Processes = { alive: (pid: number) => boolean; programOf: (pid: number) => string; stop: (pid: number) => void; platform: string };

const REAL: Processes = { alive, programOf, stop: (pid) => process.kill(pid, "SIGKILL"), platform: process.platform };

export function stopLeftovers(dir = notesDir(), on: Processes = REAL): number {
  let stopped = 0;
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  for (const name of names) {
    const file = path.join(dir, name);
    const note = readNote(file);
    if (note && note.owner !== process.pid && on.alive(note.owner)) continue;
    const started = note && (on.platform === "win32" ? path.win32.basename(note.bin) : note.bin);
    if (started && on.alive(note.engine) && on.programOf(note.engine).includes(started)) {
      try {
        on.stop(note.engine);
        stopped += 1;
      } catch {
        continue;
      }
    }
    fs.rmSync(file, { force: true });
  }
  return stopped;
}
