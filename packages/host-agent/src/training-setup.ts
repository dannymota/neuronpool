import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DownloadError, freeBytes } from "./download";

declare const NEURONPOOL_TRAINER: Record<string, string> | undefined;

const INSTALLER = "0.13.17";
const INSTALLER_FILES: Record<string, { name: string; sha256: string }> = {
  "darwin-arm64": { name: "uv-aarch64-apple-darwin.tar.gz", sha256: "12d7e5283a4107716389940d8b7b9eff3e5e8152edf3cf51b26d3a7b6736b4ab" },
  "linux-arm64": { name: "uv-aarch64-unknown-linux-gnu.tar.gz", sha256: "2eefc2d3869caf3d37b709ac7c06b5edf41fedae286a0c0d98f62ee20f8980b4" },
  "linux-x64": { name: "uv-x86_64-unknown-linux-gnu.tar.gz", sha256: "aed32e5d7f83da8d91dc5cd266791282eb2c4d0393ae825d26786d1cf72ac55c" },
  "win32-x64": { name: "uv-x86_64-pc-windows-msvc.zip", sha256: "36f0b1614657755db8782842a627bc56f293a6275cfc5d14fa2d62b215646a55" },
};
const PYTHON = "3.12";
const NEEDS = ["torch==2.15.0", "transformers==5.27.1", "safetensors==0.8.0", "numpy==2.5.5", "gguf==0.19.0", "pyarrow==26.0.1"];
const SETUP_BYTES = 8 * 1024 ** 3;

export type SetupOptions = { dir: string; signal: AbortSignal; log: (line: string) => void; fetch?: typeof fetch };

const short = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 12);

function run(bin: string, args: string[], env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { env, signal, stdio: ["ignore", "ignore", "pipe"] });
    let said = "";
    child.stderr.on("data", (chunk: Buffer) => {
      said = (said + chunk.toString("utf8")).slice(-2000);
    });
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new DownloadError("engine_failed", said.trim() || `setup stopped with ${code}`))));
  });
}

export function quietEnv(dir: string): NodeJS.ProcessEnv {
  const kept = ["PATH", "SystemRoot", "SYSTEMROOT", "TEMP", "TMP", "TMPDIR", "LANG", "LD_LIBRARY_PATH", "CUDA_VISIBLE_DEVICES", "HIP_VISIBLE_DEVICES", "ROCR_VISIBLE_DEVICES", "OMP_NUM_THREADS", "NEURONPOOL_TRAIN_DEVICE", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "SSL_CERT_FILE"];
  const env: NodeJS.ProcessEnv = { HOME: dir, USERPROFILE: dir, HF_HOME: path.join(dir, "hub"), HF_HUB_OFFLINE: "1", PYTHONUNBUFFERED: "1" };
  for (const name of kept) if (process.env[name]) env[name] = process.env[name];
  return env;
}

async function installer(opts: SetupOptions): Promise<string> {
  const asset = INSTALLER_FILES[`${process.platform}-${process.arch}`];
  if (!asset) throw new DownloadError("unsupported", "this computer can't train");
  const home = path.join(opts.dir, `setup-${INSTALLER}`);
  const name = process.platform === "win32" ? "uv.exe" : "uv";
  const find = () => [path.join(home, name), path.join(home, asset.name.replace(/\.(tar\.gz|zip)$/, ""), name)].find((file) => fs.existsSync(file));
  const held = find();
  if (held) return held;
  const res = await (opts.fetch ?? fetch)(`https://github.com/astral-sh/uv/releases/download/${INSTALLER}/${asset.name}`, { signal: opts.signal, headers: { "user-agent": "neuronpool" } });
  if (!res.ok) throw new DownloadError("download_failed", `setup download ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  if (createHash("sha256").update(bytes).digest("hex") !== asset.sha256) throw new DownloadError("damaged", "the setup download was damaged");
  fs.rmSync(home, { recursive: true, force: true });
  fs.mkdirSync(home, { recursive: true });
  const archive = path.join(home, asset.name);
  fs.writeFileSync(archive, bytes);
  await run("tar", ["-xf", archive, "-C", home], process.env, opts.signal);
  fs.rmSync(archive, { force: true });
  const bin = find();
  if (!bin) throw new DownloadError("engine_failed", "the setup tool is missing");
  fs.chmodSync(bin, 0o755);
  return bin;
}

export async function trainingPython(opts: SetupOptions): Promise<string> {
  fs.mkdirSync(opts.dir, { recursive: true });
  const env = path.join(opts.dir, `env-${short([PYTHON, process.platform, process.arch, ...NEEDS].join("|"))}`);
  const python = process.platform === "win32" ? path.join(env, "Scripts", "python.exe") : path.join(env, "bin", "python");
  const ready = path.join(env, "ready");
  if (fs.existsSync(ready) && fs.existsSync(python)) return python;
  if (freeBytes(opts.dir) < SETUP_BYTES) throw new DownloadError("no_space", "training needs 8 GB of free space to set up");
  opts.log("Setting up training on this computer. It happens once and takes a few minutes.");
  for (const entry of fs.readdirSync(opts.dir)) if (entry.startsWith("env-")) fs.rmSync(path.join(opts.dir, entry), { recursive: true, force: true });
  const bin = await installer(opts);
  const cache = path.join(opts.dir, "cache");
  const settings = { ...quietEnv(opts.dir), UV_CACHE_DIR: cache, UV_PYTHON_INSTALL_DIR: path.join(opts.dir, "python"), UV_NO_CONFIG: "1" };
  await run(bin, ["venv", "--quiet", "--managed-python", "--python", PYTHON, env], settings, opts.signal);
  await run(bin, ["pip", "install", "--quiet", "--python", python, "--torch-backend=auto", ...NEEDS], settings, opts.signal);
  fs.rmSync(cache, { recursive: true, force: true });
  fs.writeFileSync(ready, NEEDS.join("\n"));
  return python;
}

function trainerSource(): Record<string, string> {
  if (typeof NEURONPOOL_TRAINER !== "undefined") return NEURONPOOL_TRAINER;
  const folder = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "trainer");
  const names = fs.readdirSync(folder).filter((name) => name.endsWith(".py")).sort();
  return Object.fromEntries(names.map((name) => [name, fs.readFileSync(path.join(folder, name), "utf8")]));
}

export function trainerScript(dir: string): string {
  const source = trainerSource();
  const home = path.join(dir, `app-${short(JSON.stringify(source))}`);
  if (!fs.existsSync(path.join(home, "trainer.py"))) {
    for (const entry of fs.existsSync(dir) ? fs.readdirSync(dir) : []) if (entry.startsWith("app-")) fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
    fs.mkdirSync(home, { recursive: true });
    for (const [name, text] of Object.entries(source)) if (name !== "trainer.py") fs.writeFileSync(path.join(home, name), text);
    fs.writeFileSync(path.join(home, "trainer.py"), source["trainer.py"]!);
  }
  return path.join(home, "trainer.py");
}
