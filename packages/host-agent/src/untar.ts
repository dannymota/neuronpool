import fs from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";

const BLOCK = 512;
const MOST_BYTES = 4 * 1024 ** 3 - 1;

export type TarEntry = { name: string; kind: "file" | "folder" | "link"; mode: number; to: string; body: Buffer };

function text(block: Buffer, at: number, length: number): string {
  const end = block.indexOf(0, at);
  return block.toString("utf8", at, end < 0 || end > at + length ? at + length : end);
}

function longFields(body: Buffer): Record<string, string> {
  const fields: Record<string, string> = {};
  for (let at = 0; at < body.length; ) {
    const space = body.indexOf(0x20, at);
    const length = Number(body.toString("latin1", at, space));
    if (space < 0 || !(length > 0) || at + length > body.length) throw new Error("damaged archive");
    const field = body.toString("utf8", space + 1, at + length - 1);
    const equals = field.indexOf("=");
    fields[field.slice(0, equals)] = field.slice(equals + 1);
    at += length;
  }
  return fields;
}

export function tarEntries(tar: Buffer): TarEntry[] {
  const entries: TarEntry[] = [];
  let long: { path?: string; linkpath?: string } = {};
  for (let at = 0; at + BLOCK <= tar.length; ) {
    const head = tar.subarray(at, at + BLOCK);
    if (head.every((byte) => byte === 0)) break;
    const summed = head.reduce((sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte), 0);
    const size = Number.parseInt(text(head, 124, 12).trim() || "0", 8);
    if (Number.parseInt(text(head, 148, 8).trim(), 8) !== summed || !(size >= 0) || at + BLOCK + size > tar.length) throw new Error("damaged archive");
    const body = tar.subarray(at + BLOCK, at + BLOCK + size);
    at += BLOCK + Math.ceil(size / BLOCK) * BLOCK;
    const type = String.fromCharCode(head[156]!);
    if (type === "x") {
      long = { ...long, ...longFields(body) };
      continue;
    }
    if (type === "L") {
      long.path = text(body, 0, body.length);
      continue;
    }
    if (type === "K") {
      long.linkpath = text(body, 0, body.length);
      continue;
    }
    const front = text(head, 257, 5) === "ustar" ? text(head, 345, 155) : "";
    const name = long.path ?? (front ? `${front}/${text(head, 0, 100)}` : text(head, 0, 100));
    const to = long.linkpath ?? text(head, 157, 100);
    const kind = type === "5" ? "folder" : type === "2" ? "link" : type === "0" || type === "\0" || type === "7" ? "file" : null;
    if (type !== "g") long = {};
    if (kind) entries.push({ name, kind, mode: Number.parseInt(text(head, 100, 8).trim() || "0", 8), to, body });
    else if (type === "1") throw new Error("unreadable archive");
  }
  return entries;
}

export function untar(archive: Buffer, home: string): void {
  const root = path.resolve(home);
  const inside = (target: string) => target === root || target.startsWith(root + path.sep);
  const links: Array<{ at: string; to: string }> = [];
  for (const entry of tarEntries(gunzipSync(archive, { maxOutputLength: MOST_BYTES }))) {
    const target = path.resolve(root, entry.name);
    if (!inside(target)) throw new Error("unsafe archive");
    if (entry.kind === "folder") {
      fs.mkdirSync(target, { recursive: true });
      continue;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (entry.kind === "file") fs.writeFileSync(target, entry.body, { mode: entry.mode & 0o111 ? 0o755 : 0o644 });
    else if (path.isAbsolute(entry.to) || !inside(path.resolve(path.dirname(target), entry.to))) throw new Error("unsafe archive");
    else links.push({ at: target, to: entry.to });
  }
  for (const { at, to } of links) fs.symlinkSync(to, at);
}
