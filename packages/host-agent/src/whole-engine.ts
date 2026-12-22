import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { DownloadError, freeBytes } from "./download";

export type SetupTool = { url: string; sha256: string };
export type WholeEngine = { bin: string; tag: string; home: string };

const RELEASE = "https://github.com/mamba-org/micromamba-releases/releases/download/2.10.0-1";
const TOOLS: Record<string, SetupTool> = {
  x64: { url: `${RELEASE}/micromamba-linux-64`, sha256: "73ffc9f5294c552c6abf3c647a014e3076a19e6dccd01286302e923a1cba9d1d" },
  arm64: { url: `${RELEASE}/micromamba-linux-aarch64`, sha256: "5f052d6b83c48b49cadd4a1819600835e8d9d33052879a9b68c9880de90e4b07" },
};
const DOWNLOAD_MB: Record<string, number> = { x64: 235, arm64: 80 };
const ROOM_BYTES = 2 * 1024 ** 3;
const SETUP_LIMIT_MS = 30 * 60_000;
const PASSED_ON = ["TMPDIR", "LANG", "HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "all_proxy", "no_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR"];

function setUp(tool: string, home: string, work: string): Promise<void> {
  const env: NodeJS.ProcessEnv = { HOME: work, PATH: "/usr/bin:/bin" };
  for (const name of PASSED_ON) if (process.env[name]) env[name] = process.env[name];
  const args = ["create", "--yes", "--quiet", "--no-rc", "--root-prefix", path.join(work, "cache"), "--prefix", home, "--override-channels", "--channel", "conda-forge", "llama.cpp=*=cpu*"];
  return new Promise((resolve, reject) => {
    const child = spawn(tool, args, { env, stdio: ["ignore", "pipe", "pipe"], timeout: SETUP_LIMIT_MS });
    let said = "";
    const hear = (chunk: Buffer) => {
      said = (said + chunk.toString("utf8")).slice(-2_000);
    };
    child.stdout.on("data", hear);
    child.stderr.on("data", hear);
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new DownloadError(/no space left/i.test(said) ? "no_space" : "engine_failed", said.trim() || `the engine setup stopped with ${code}`))));
  });
}

function versionIn(home: string): string | null {
  const notes = path.join(home, "conda-meta");
  const held = fs.existsSync(notes) ? fs.readdirSync(notes).find((name) => /^llama\.cpp-[^-]+-.+\.json$/.test(name)) : undefined;
  return held?.split("-")[1] ?? null;
}

export async function wholeEngine(opts: { dir: string; arch: string; fetch: typeof fetch; now: number; log?: (line: string) => void; tool?: SetupTool }): Promise<WholeEngine | null> {
  const tool = opts.tool ?? TOOLS[opts.arch];
  if (!tool) return null;
  fs.mkdirSync(opts.dir, { recursive: true });
  if (freeBytes(opts.dir) < ROOM_BYTES) throw new DownloadError("no_space", "the engine needs 2 GB of free space to set up");
  opts.log?.(`Getting an engine that brings its own system files (about ${DOWNLOAD_MB[opts.arch] ?? 235} MB).`);
  const home = path.join(opts.dir, `whole-${opts.now}`);
  const work = `${home}.work`;
  try {
    fs.mkdirSync(work, { recursive: true });
    const res = await opts.fetch(tool.url, { headers: { "user-agent": "neuronpool" } });
    if (!res.ok) throw new DownloadError("download_failed", `engine setup download ${res.status}`);
    const bytes = Buffer.from(await res.arrayBuffer());
    if (createHash("sha256").update(bytes).digest("hex") !== tool.sha256) throw new DownloadError("damaged", "the engine setup download was damaged");
    const bin = path.join(work, "setup");
    fs.writeFileSync(bin, bytes, { mode: 0o755 });
    await setUp(bin, home, work);
    const version = versionIn(home);
    const server = path.join(home, "bin", "llama-server");
    if (!version || !fs.existsSync(server)) throw new DownloadError("engine_failed", "the engine setup left no engine");
    return { bin: server, tag: `b${version}`, home };
  } catch (error) {
    fs.rmSync(home, { recursive: true, force: true });
    throw error;
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
}
