import { spawnSync } from "node:child_process";
import fs from "node:fs";
import type { ExecFn, ExecResult } from "../hardware";

export type MacosAttestation = {
  pubkey: string;
  attestation: string;
  nonce: string;
  device_id?: string;
};

export type MacosSeKey = {
  ok: true;
  pubkey: string;
  token_id: string;
};

export type MacosAttestOptions = {
  nonce: string;
  helperPath?: string;
  exec?: ExecFn;
  platform?: string;
};

const defaultExec: ExecFn = (cmd, args) =>
  spawnSync(cmd, args, { encoding: "utf8", timeout: 4000 }) as ExecResult;

function exists(file: string): boolean {
  try {
    return fs.existsSync(file);
  } catch {
    return false;
  }
}

export function resolveSeAttestHelper(opts: { helperPath?: string; platform?: string } = {}): string | null {
  const explicit = opts.helperPath ?? process.env.NEURONPOOL_SE_ATTEST;
  if (explicit) return exists(explicit) ? explicit : null;
  return "se-attest";
}

function spawnHelper(helper: string, args: string[], exec: ExecFn): ExecResult | null {
  try {
    if (helper.endsWith(".mjs") || helper.endsWith(".js")) {
      return exec(process.execPath, [helper, ...args]);
    }
    return exec(helper, args);
  } catch {
    return null;
  }
}

function parseJson(stdout: string | undefined): Record<string, unknown> | null {
  if (!stdout || !stdout.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(stdout);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export function createMacosSeKey(opts: Omit<MacosAttestOptions, "nonce"> = {}): MacosSeKey | null {
  if ((opts.platform ?? process.platform) !== "darwin" && !opts.helperPath && !process.env.NEURONPOOL_SE_ATTEST) {
    const helper = opts.helperPath ?? process.env.NEURONPOOL_SE_ATTEST;
    if (!helper) return null;
  }
  const helper = resolveSeAttestHelper(opts);
  if (!helper) return null;
  const res = spawnHelper(helper, ["create-key"], opts.exec ?? defaultExec);
  if (!res || res.error || res.status !== 0) return null;
  const obj = parseJson(res.stdout);
  if (!obj || obj.ok !== true || typeof obj.pubkey !== "string" || typeof obj.token_id !== "string") return null;
  return { ok: true, pubkey: obj.pubkey, token_id: obj.token_id };
}

export function collectMacosAttestation(opts: MacosAttestOptions): MacosAttestation | null {
  const helper = resolveSeAttestHelper(opts);
  if (!helper) return null;
  const res = spawnHelper(helper, ["attest", opts.nonce], opts.exec ?? defaultExec);
  if (!res || res.error || res.status !== 0) return null;
  return parseMacosAttestation(res.stdout, opts.nonce);
}

export function parseMacosAttestation(stdout: string, expectedNonce?: string): MacosAttestation | null {
  const obj = parseJson(stdout);
  if (!obj) return null;
  const pubkey = typeof obj.pubkey === "string" ? obj.pubkey : null;
  const attestation = typeof obj.attestation === "string" ? obj.attestation : null;
  const nonce = typeof obj.nonce === "string" ? obj.nonce : expectedNonce ?? null;
  if (!pubkey || !attestation || !nonce) return null;
  if (expectedNonce && nonce !== expectedNonce) return null;
  const out: MacosAttestation = { pubkey, attestation, nonce };
  if (typeof obj.device_id === "string") out.device_id = obj.device_id;
  return out;
}
