import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const bin = (name) => path.join(root, "node_modules", ".bin", name);
const projects = [
  "tsconfig.json",
  "apps/web/tsconfig.json",
  "packages/host-agent/tsconfig.json",
  "packages/redteam/tsconfig.json",
  "packages/create-coordinator/tsconfig.json",
  "packages/conformance/tsconfig.json",
];

const types = projects.map((project) => ({ name: `types ${project}`, command: bin("tsc"), args: ["--noEmit", "-p", project] }));
const build = { name: "build", command: bin("wrangler"), args: ["deploy", "--dry-run", "--outdir", "dist/worker"], loud: true };
const install = { name: "install as Cloudflare does", command: "npx", args: ["-y", "npm@10.9.2", "ci", "--dry-run", "--ignore-scripts", "--no-audit", "--no-fund"] };
const notices = { name: "third-party notices", command: process.execPath, args: ["scripts/release/third-party-notices.mjs", "--check"] };
const tests = { name: "tests", command: bin("vitest"), args: ["run"], loud: true };

function run({ name, command, args, loud }) {
  return new Promise((resolve) => {
    const chunks = [];
    const child = spawn(command, args, { cwd: root, shell: process.platform === "win32" });
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (loud ? process.stdout.write(chunk) : chunks.push(chunk)));
    child.on("error", (error) => resolve({ name, code: 1, output: String(error) }));
    child.on("close", (code) => resolve({ name, code: code ?? 1, output: Buffer.concat(chunks).toString() }));
  });
}

const stages = process.argv[2] === "types" ? [types] : [[build], [...types, install, notices], [tests]];
for (const stage of stages) {
  const failed = (await Promise.all(stage.map(run))).filter((result) => result.code !== 0);
  for (const { name, code, output } of failed) console.error(`${output}\nFailed: ${name} (${code})`);
  if (failed.length > 0) process.exit(1);
}
