import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { scratchFolder } from "./start.mjs";

const LEFT_OUT = /^(running\.json|\.write-\d+|\.scratch|\.backup-.*|.*\.sqlite-(wal|shm))$/;
const isDatabase = (name) => name.endsWith(".sqlite");

function walk(folder, found = []) {
  for (const entry of readdirSync(folder, { withFileTypes: true })) {
    if (LEFT_OUT.test(entry.name)) continue;
    const full = path.join(folder, entry.name);
    if (entry.isDirectory()) walk(full, found);
    else if (entry.isFile()) found.push(full);
  }
  return found;
}

function copyDatabase(from, to) {
  const database = new DatabaseSync(from, { readOnly: true, timeout: 30_000 });
  try {
    database.prepare("VACUUM INTO ?").run(to);
  } finally {
    database.close();
  }
}

export function copyData(from, to) {
  const target = (file) => {
    const at = path.join(to, path.relative(from, file));
    mkdirSync(path.dirname(at), { recursive: true });
    return at;
  };
  const copyFiles = () => {
    for (const file of walk(from).filter((name) => !isDatabase(name))) {
      const at = target(file);
      try {
        if (existsSync(at) && statSync(at).size === statSync(file).size) continue;
        copyFileSync(file, at);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
  };
  copyFiles();
  for (const file of walk(from).filter(isDatabase)) {
    try {
      copyDatabase(file, target(file));
    } catch (error) {
      if (existsSync(file)) throw error;
    }
  }
  copyFiles();
  const keys = path.join(to, "keys.json");
  if (existsSync(keys)) chmodSync(keys, 0o600);
}

async function toArchive(data) {
  if (process.stdout.isTTY) throw new Error("Send the backup to a file: node deploy/backup.mjs > neuronpool.tgz");
  if (!existsSync(path.join(data, "keys.json"))) throw new Error(`No NeuronPool data in ${data}. Set DATA_DIR to its folder.`);
  const folder = mkdtempSync(path.join(scratchFolder(data, data), ".backup-"));
  try {
    copyData(data, folder);
    const code = await new Promise((resolve, reject) => {
      const tar = spawn("tar", ["-czf", "-", "-C", folder, "."], { stdio: ["ignore", "inherit", "inherit"] });
      tar.once("error", reject);
      tar.once("close", resolve);
    });
    if (code !== 0) throw new Error("The backup could not be packed.");
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  await toArchive(path.resolve(process.env.DATA_DIR ?? path.join(root, ".neuronpool-data"))).catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
