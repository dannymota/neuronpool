import { spawnSync } from "node:child_process";
import type { ExecFn, ExecResult } from "../hardware";

export type TpmQuote = {
  ek_cert: string;
  ak_pub: string;
  quote: string;
  pcrs: Record<string, string>;
  sig: string;
};

export type TpmStatus = {
  present: boolean;
  enabled: boolean;
};

export type TpmCollectOptions = {
  nonce?: string;
  platform?: string;
  exec?: ExecFn;
};

const defaultExec: ExecFn = (cmd, args) =>
  spawnSync(cmd, args, { encoding: "utf8", timeout: 4000 }) as ExecResult;

function run(exec: ExecFn, cmd: string, args: string[]): ExecResult | null {
  try {
    return exec(cmd, args);
  } catch {
    return null;
  }
}

function ok(res: ExecResult | null): res is ExecResult {
  return Boolean(res) && !res!.error && res!.status === 0 && typeof res!.stdout === "string";
}

export function parseTpmQuote(stdout: string | null | undefined): TpmQuote | null {
  if (!stdout || !stdout.trim()) return null;
  const trimmed = stdout.trim();
  if (trimmed.startsWith("{")) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      return coerceQuote(obj);
    } catch {
      return null;
    }
  }
  return parseTpmQuoteText(trimmed);
}

function coerceQuote(obj: Record<string, unknown>): TpmQuote | null {
  const ek = asString(obj.ek_cert);
  const ak = asString(obj.ak_pub);
  const quote = asString(obj.quote);
  const sig = asString(obj.sig);
  const pcrs = coercePcrs(obj.pcrs);
  if (!ek || !ak || !quote || !sig || !pcrs) return null;
  return { ek_cert: ek, ak_pub: ak, quote, pcrs, sig };
}

function asString(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v.trim() : null;
}

function coercePcrs(raw: unknown): Record<string, string> | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === "string" && v.trim()) out[String(k)] = v.trim().replace(/^0x/i, "").toLowerCase();
  }
  return Object.keys(out).length ? out : null;
}

function parseTpmQuoteText(text: string): TpmQuote | null {
  const fields: Record<string, string> = {};
  const pcrs: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const pcr = trimmed.match(/^pcr:\s*(\d+)\s*=\s*(0x)?([0-9a-fA-F]+)$/);
    if (pcr) {
      pcrs[pcr[1]!] = pcr[3]!.toLowerCase();
      continue;
    }
    const kv = trimmed.match(/^(ek_cert|ak_pub|quote|sig):\s*(.+)$/);
    if (kv) fields[kv[1]!] = kv[2]!.trim();
  }
  if (!fields.ek_cert || !fields.ak_pub || !fields.quote || !fields.sig || !Object.keys(pcrs).length) {
    return null;
  }
  return {
    ek_cert: fields.ek_cert,
    ak_pub: fields.ak_pub,
    quote: fields.quote,
    pcrs,
    sig: fields.sig,
  };
}

export function collectTpmQuote(opts: TpmCollectOptions = {}): TpmQuote | null {
  const platform = opts.platform ?? process.platform;
  const exec = opts.exec ?? defaultExec;
  const nonce = opts.nonce ?? "";
  if (platform === "win32") return collectWindowsQuote(exec, nonce);
  if (platform === "linux") return collectLinuxQuote(exec, nonce);
  return null;
}

function collectLinuxQuote(exec: ExecFn, nonce: string): TpmQuote | null {
  const quoted = run(exec, "tpm2_quote", ["--pcr-list", "sha256:0,2,4,7", "--qualification", nonce]);
  if (ok(quoted)) {
    const parsed = parseTpmQuote(quoted.stdout);
    if (parsed) return parsed;
  }
  return null;
}

function collectWindowsQuote(exec: ExecFn, nonce: string): TpmQuote | null {
  const res = run(exec, "powershell", [
    "-NoProfile",
    "-Command",
    `Get-TpmEndorsementKeyInfo | ConvertTo-Json; Write-Output ('nonce=' + '${nonce}')`,
  ]);
  if (ok(res)) {
    const parsed = parseTpmQuote(res.stdout);
    if (parsed) return parsed;
  }
  return null;
}

export function probeTpm(opts: TpmCollectOptions = {}): TpmStatus {
  const platform = opts.platform ?? process.platform;
  const exec = opts.exec ?? defaultExec;
  try {
    if (platform === "win32") return probeWindows(exec);
    if (platform === "linux") return probeLinux(exec);
    return { present: false, enabled: false };
  } catch {
    return { present: false, enabled: false };
  }
}

function probeLinux(exec: ExecFn): TpmStatus {
  const cap = run(exec, "tpm2_getcap", ["properties-fixed"]);
  if (ok(cap) && cap.stdout.trim()) {
    const enabled = !/disabled/i.test(cap.stdout);
    return { present: true, enabled };
  }
  const sys = run(exec, "cat", ["/sys/class/tpm/tpm0/tpm_version_major"]);
  if (ok(sys) && sys.stdout.trim()) return { present: true, enabled: true };
  return { present: false, enabled: false };
}

function probeWindows(exec: ExecFn): TpmStatus {
  const res = run(exec, "powershell", ["-NoProfile", "-Command", "Get-Tpm | Format-List TpmPresent,TpmEnabled,TpmReady"]);
  if (!ok(res)) return { present: false, enabled: false };
  const present = /TpmPresent\s*:\s*True/i.test(res.stdout);
  const enabled = /TpmEnabled\s*:\s*True/i.test(res.stdout) || /TpmReady\s*:\s*True/i.test(res.stdout);
  return { present, enabled: present && enabled };
}
