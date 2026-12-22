import { inflateRawSync } from "node:zlib";
import fs from "node:fs";
import path from "node:path";

const END = 0x06054b50;
const ENTRY = 0x02014b50;
const LINK = 0o120000;
const KIND = 0o170000;
const MAX_FILE = 1024 ** 3;

export type ZipEntry = { name: string; mode: number; link: boolean; read: () => Buffer };

export function zipEntries(zip: Buffer): ZipEntry[] {
  let end = zip.length - 22;
  while (end >= 0 && zip.readUInt32LE(end) !== END) end -= 1;
  if (end < 0) throw new Error("not a zip file");
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  return Array.from({ length: count }, () => {
    if (zip.readUInt32LE(at) !== ENTRY) throw new Error("damaged zip file");
    const method = zip.readUInt16LE(at + 10);
    const packed = zip.readUInt32LE(at + 20);
    const size = zip.readUInt32LE(at + 24);
    const nameLength = zip.readUInt16LE(at + 28);
    const mode = zip.readUInt32LE(at + 38) >>> 16;
    const start = zip.readUInt32LE(at + 42);
    const name = zip.toString("utf8", at + 46, at + 46 + nameLength);
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
    const read = () => {
      if (size > MAX_FILE || (method !== 0 && method !== 8)) throw new Error("unreadable zip file");
      const data = start + 30 + zip.readUInt16LE(start + 26) + zip.readUInt16LE(start + 28);
      const body = zip.subarray(data, data + packed);
      const bytes = method === 0 ? Buffer.from(body) : inflateRawSync(body, { maxOutputLength: Math.max(1, size) });
      if (bytes.length !== size) throw new Error("damaged zip file");
      return bytes;
    };
    return { name, mode, link: (mode & KIND) === LINK, read };
  });
}

export function unzip(zip: Buffer, home: string): void {
  const root = path.resolve(home);
  const inside = (target: string) => target === root || target.startsWith(root + path.sep);
  const links: Array<{ at: string; to: string }> = [];
  for (const entry of zipEntries(zip)) {
    const target = path.resolve(root, entry.name);
    if (!inside(target)) throw new Error("unsafe zip file");
    if (entry.name.endsWith("/")) {
      fs.mkdirSync(target, { recursive: true });
      continue;
    }
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (entry.link) {
      const to = entry.read().toString("utf8");
      if (path.isAbsolute(to) || !inside(path.resolve(path.dirname(target), to))) throw new Error("unsafe zip file");
      links.push({ at: target, to });
      continue;
    }
    fs.writeFileSync(target, entry.read(), { mode: entry.mode & 0o111 ? 0o755 : 0o644 });
  }
  for (const { at, to } of links) fs.symlinkSync(to, at);
}
