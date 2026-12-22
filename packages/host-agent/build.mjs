#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..");
const entry = path.join(here, "src", "cli.ts");
const outDir = path.join(repoRoot, "dist", "release");


export const TARGETS = {
  "linux-x64": { bunTarget: "bun-linux-x64", asset: "neuronpool-linux-x64" },
  "linux-arm64": { bunTarget: "bun-linux-arm64", asset: "neuronpool-linux-arm64" },
  "darwin-arm64": { bunTarget: "bun-darwin-arm64", asset: "neuronpool-darwin-arm64" },
  "windows-x64": { bunTarget: "bun-windows-x64", asset: "neuronpool-windows-x64.exe" },
};

function sha256File(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

export function releaseKey(env = process.env) {
  const key = (env.NEURONPOOL_RELEASE_PUBKEY ?? "").trim();
  if (key && (!/^[A-Za-z0-9+/]+=*$/.test(key) || Buffer.from(key, "base64").length !== 32)) {
    throw new Error("NEURONPOOL_RELEASE_PUBKEY must be the base64 Ed25519 public key that signs release manifests (32 bytes)");
  }
  return key;
}

function build(targetKey, key) {
  const target = TARGETS[targetKey];
  if (!target) throw new Error(`unknown target: ${targetKey} (choices: ${Object.keys(TARGETS).join(", ")})`);
  mkdirSync(outDir, { recursive: true });
  const outfile = path.join(outDir, target.asset);
  const trainerFiles = readdirSync(path.join(here, "trainer")).filter((name) => name.endsWith(".py")).sort();
  const trainer = JSON.stringify(Object.fromEntries(trainerFiles.map((name) => [name, readFileSync(path.join(here, "trainer", name), "utf8")])));
  const args = ["build", "--compile", `--target=${target.bunTarget}`, "--define", `NEURONPOOL_TRAINER=${trainer}`, "--define", `NEURONPOOL_RELEASE_PUBKEY=${JSON.stringify(key)}`, entry, "--outfile", outfile];
  console.log(`bun build --compile --target=${target.bunTarget} ${entry} --outfile ${outfile}`);
  const res = spawnSync("bun", args, { stdio: "inherit", cwd: repoRoot });
  if (res.error) throw res.error;
  if (res.status !== 0) throw new Error(`bun build failed for ${targetKey} (status ${res.status})`);
  const sha256 = sha256File(outfile);
  writeFileSync(`${outfile}.sha256`, `${sha256}  ${target.asset}\n`);
  console.log(`built ${target.asset} sha256=${sha256}`);
  let shim = null;
  if (targetKey.startsWith("darwin")) {
    shim = buildShim(target.asset);
  }
  return { target: targetKey, asset: target.asset, outfile, sha256, shim };
}

function buildShim(agentAsset) {
  if (process.platform === "win32") {
    console.log("skip macos shim: not compiling C on win32");
    return null;
  }
  const shimSrc = path.join(here, "macos", "shim.c");
  const shimAsset = `${agentAsset}-shim`;
  const shimOut = path.join(outDir, shimAsset);
  const args = ["-O2", "-Wall", `-DAGENT_REL="${agentAsset}"`, "-o", shimOut, shimSrc];
  console.log(`cc ${args.join(" ")}`);
  const res = spawnSync("cc", args, { stdio: "inherit", cwd: here });
  if (res.error) {
    console.warn(`macos shim: cc unavailable (${res.error.message})`);
    return null;
  }
  if (res.status !== 0) {
    if (process.platform === "darwin") {
      throw new Error(`macos shim compile failed (status ${res.status})`);
    }
    console.warn(`macos shim compile failed on ${process.platform} (status ${res.status}); skipping`);
    return null;
  }
  console.log(`built ${shimAsset}`);
  return { asset: shimAsset, outfile: shimOut };
}

function main() {
  const asked = process.argv.slice(2);
  const release = asked.includes("--release");
  const requested = asked.filter((word) => word !== "--release");
  const key = releaseKey();
  if (release && !key) throw new Error("A release build needs NEURONPOOL_RELEASE_PUBKEY. Without it the app can never install an update.");
  const keys = requested.length ? requested : Object.keys(TARGETS);
  const results = keys.map((target) => build(target, key));
  console.log(JSON.stringify(results, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
