#!/usr/bin/env -S npx tsx
import { spawn } from "node:child_process";
import { run, type RunIo } from "./run";

function spawnWrangler(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(argv[0] ?? "wrangler", argv.slice(1), { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer | string) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      stderr += String(chunk);
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

const io: RunIo = {
  log: (m) => console.log(m),
  error: (m) => console.error(m),
  runCommand: spawnWrangler,
};

run(process.argv.slice(2), io)
  .then((code) => {
    if (code !== 0) process.exit(code);
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
