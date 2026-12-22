import { copyFileSync, existsSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const settings = path.join(ROOT, ".dev.vars");

if (!existsSync(settings)) {
  copyFileSync(`${settings}.example`, settings);
  console.log("Created .dev.vars");
}

const { status } = spawnSync("npx", ["wrangler", "d1", "migrations", "apply", "neuronpool-db", "--local"], {
  cwd: ROOT,
  stdio: "inherit",
  env: { ...process.env, CI: "1" },
  shell: process.platform === "win32",
});
if (status !== 0) process.exit(status ?? 1);

console.log("\nReady. Run npm run dev, then open http://127.0.0.1:8787");
