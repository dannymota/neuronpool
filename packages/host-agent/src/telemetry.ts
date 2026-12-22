import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { AGENT_VERSION } from "./build";
import { configDir, type HostConfig } from "./config";
import { hostOsFor } from "./runner";

export const TELEMETRY_CONSENT = `Telemetry is OFF by default.

When ON, NeuronPool may send crash reports and anonymous runner stats
(OS, runner, model family, time-to-first-token, tokens/sec) to your
configured coordinator (POST /v1/telemetry). We never send prompts,
responses, emails, hostnames, or host tokens.

Air-gapped hosts (NEURONPOOL_AIR_GAPPED=1) never send.

Preview the exact payload with: neuronpool telemetry show
Turn off any time with:        neuronpool telemetry off`;

const TRUTHY = new Set(["1", "true", "yes", "on"]);

export type TelemetryKind = "crash" | "runner_stats";

export type TelemetryCrash = {
  name: string;
  message: string;
  stack: string;
};

export type TelemetryPayload = {
  kind: TelemetryKind;
  version: string;
  os: "linux" | "macos" | "windows" | "unknown";
  runner: string;
  model_family: string;
  ttft_ms: number | null;
  tps: number | null;
  crash?: TelemetryCrash;
};

export type TelemetrySendResult =
  | { sent: true }
  | { sent: false; reason: "off" | "air_gapped" | "error" };

export type TelemetrySendOpts = {
  fetchImpl?: typeof fetch;
  env?: Record<string, string | undefined>;
  now?: () => number;
};

const PATH_RE = /(?:[A-Za-z]:\\|\/)(?:[\w.$@~+-]+[\\/])+\S+/g;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const TOKEN_RE = /(?:ht|sk)-(?:neuronpool|sharepool)-[A-Za-z0-9_-]+/g;
const BEARER_RE = /Bearer\s+\S+/gi;
const HEX_SECRET_RE = /\b[a-f0-9]{32,}\b/gi;

const FORBIDDEN_PAYLOAD_KEYS = [
  "prompt",
  "content",
  "messages",
  "email",
  "hostname",
  "host_token",
  "hostToken",
  "token",
  "authorization",
  "password",
];

export function isTelemetryEnabled(cfg: HostConfig): boolean {
  return cfg.telemetry === true;
}

export function isHostAirGapped(env: Record<string, string | undefined> = process.env): boolean {
  const raw = env.NEURONPOOL_AIR_GAPPED;
  if (typeof raw !== "string") return false;
  return TRUTHY.has(raw.trim().toLowerCase());
}

export function modelFamily(modelId: string): string {
  const base = (modelId.split("/").pop() ?? modelId).toLowerCase();
  const cleaned = base.replace(/[^a-z0-9]+/g, "-");
  const m = cleaned.match(/^([a-z]+)/);
  return m?.[1] ?? "unknown";
}

export function telemetryOs(platform: string = process.platform): TelemetryPayload["os"] {
  return hostOsFor(platform);
}

export function sanitizeCrashText(raw: string, max = 1500): string {
  const cleaned = raw
    .replace(EMAIL_RE, "<email>")
    .replace(TOKEN_RE, "<token>")
    .replace(BEARER_RE, "Bearer <token>")
    .replace(PATH_RE, "<path>")
    .replace(HEX_SECRET_RE, "<hex>");
  return cleaned.length > max ? `${cleaned.slice(0, max)}…` : cleaned;
}

export function buildCrashPayload(
  err: unknown,
  extras: { runner?: string; platform?: string } = {},
): TelemetryPayload {
  const error = err instanceof Error ? err : new Error(String(err));
  return {
    kind: "crash",
    version: AGENT_VERSION,
    os: telemetryOs(extras.platform),
    runner: extras.runner ?? "unknown",
    model_family: "unknown",
    ttft_ms: null,
    tps: null,
    crash: {
      name: sanitizeCrashText(error.name || "Error", 64),
      message: sanitizeCrashText(error.message || "", 240),
      stack: sanitizeCrashText(error.stack || "", 1500),
    },
  };
}

export function buildRunnerStatsPayload(input: {
  runner: string;
  model?: string;
  ttft_ms?: number | null;
  tps?: number | null;
  platform?: string;
}): TelemetryPayload {
  return {
    kind: "runner_stats",
    version: AGENT_VERSION,
    os: telemetryOs(input.platform),
    runner: input.runner,
    model_family: modelFamily(input.model ?? ""),
    ttft_ms: finiteOrNull(input.ttft_ms),
    tps: finiteOrNull(input.tps),
  };
}

function finiteOrNull(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function previewPayloads(cfg: HostConfig, platform: string = process.platform): TelemetryPayload[] {
  const runner = process.env.NEURONPOOL_RUNNER?.trim() || "llamacpp";
  const model = cfg.models?.[0] ?? "neuronpool-tiny-chat";
  return [
    buildRunnerStatsPayload({ runner, model, ttft_ms: 0, tps: 0, platform }),
    buildCrashPayload(new Error("example crash (preview only)"), { runner, platform }),
  ];
}

export function assertNoSecrets(payload: unknown): void {
  const raw = JSON.stringify(payload);
  for (const key of FORBIDDEN_PAYLOAD_KEYS) {
    if (new RegExp(`"${key}"\\s*:`, "i").test(raw)) {
      throw new Error(`telemetry payload must not include ${key}`);
    }
  }
  if (/(?:ht|sk)-(?:neuronpool|sharepool)-[A-Za-z0-9_-]+/.test(raw)) {
    throw new Error("telemetry payload must not include host or API tokens");
  }
  if (/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(raw)) {
    throw new Error("telemetry payload must not include emails");
  }
  if (/Bearer\s+\S+/i.test(raw)) {
    throw new Error("telemetry payload must not include bearer secrets");
  }
}

export async function sendTelemetry(
  cfg: HostConfig,
  payload: TelemetryPayload,
  opts: TelemetrySendOpts = {},
): Promise<TelemetrySendResult> {
  if (!isTelemetryEnabled(cfg)) return { sent: false, reason: "off" };
  if (isHostAirGapped(opts.env ?? process.env)) return { sent: false, reason: "air_gapped" };
  try {
    assertNoSecrets(payload);
    const fetchImpl = opts.fetchImpl ?? fetch;
    const res = await fetchImpl(`${cfg.apiUrl.replace(/\/$/, "")}/v1/telemetry`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) return { sent: false, reason: "error" };
    return { sent: true };
  } catch {
    return { sent: false, reason: "error" };
  }
}

export function reportRunnerStats(
  cfg: HostConfig,
  input: { runner: string; model?: string; ttft_ms?: number | null; tps?: number | null; platform?: string },
  opts: TelemetrySendOpts = {},
): void {
  void sendTelemetry(cfg, buildRunnerStatsPayload(input), opts);
}

const CRASH_SEND_MS = 2_000;
const TOLD_FOR_MS = 60 * 60_000;

export function newlyTold(payload: TelemetryPayload, file: string, now: number): boolean {
  const mark = createHash("sha256").update(JSON.stringify(payload.crash ?? null)).digest("hex");
  let told: Record<string, number> = {};
  try {
    const saved: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (saved && typeof saved === "object") told = Object.fromEntries(Object.entries(saved).filter(([, at]) => typeof at === "number" && now - at < TOLD_FOR_MS));
  } catch {}
  if (told[mark] !== undefined) return false;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ ...told, [mark]: now }), { mode: 0o600 });
  } catch {}
  return true;
}

export function installCrashReporter(
  cfg: HostConfig,
  opts: TelemetrySendOpts & { runner?: string; exit?: (code: number) => void; now?: () => number; toldFile?: string } = {},
): () => void {
  if (!isTelemetryEnabled(cfg) || isHostAirGapped(opts.env ?? process.env)) {
    return () => {};
  }
  const exit = opts.exit ?? ((code: number) => process.exit(code));
  let ending = false;
  const onError = (err: unknown) => {
    console.error(err);
    if (ending) return;
    ending = true;
    const payload = buildCrashPayload(err, { runner: opts.runner });
    const sent = newlyTold(payload, opts.toldFile ?? path.join(configDir(), "last-crash.json"), (opts.now ?? Date.now)()) ? sendTelemetry(cfg, payload, opts) : Promise.resolve();
    void Promise.race([sent, new Promise((resolve) => setTimeout(resolve, CRASH_SEND_MS))]).finally(() => exit(1));
  };
  process.on("uncaughtException", onError);
  process.on("unhandledRejection", onError);
  return () => {
    process.off("uncaughtException", onError);
    process.off("unhandledRejection", onError);
  };
}

export function telemetryCommand(
  args: string[],
  cfg: HostConfig,
  save: (cfg: HostConfig) => void,
): void {
  const [sub] = args;
  switch (sub) {
    case "on": {
      cfg.telemetry = true;
      save(cfg);
      console.log("Telemetry is on.");
      console.log("");
      console.log(TELEMETRY_CONSENT);
      return;
    }
    case "off": {
      cfg.telemetry = false;
      save(cfg);
      console.log("Telemetry is off. Nothing is sent.");
      return;
    }
    case "show": {
      const enabled = isTelemetryEnabled(cfg);
      const airGapped = isHostAirGapped();
      console.log(`Telemetry is ${enabled ? "on" : "off"}.`);
      if (airGapped) console.log("air-gapped: send is disabled even if on");
      console.log("");
      console.log(TELEMETRY_CONSENT);
      console.log("");
      console.log("payload that would be sent:");
      console.log(JSON.stringify(previewPayloads(cfg), null, 2));
      return;
    }
    default:
      console.log("usage: neuronpool telemetry <on | off | show>");
      console.log("");
      console.log(TELEMETRY_CONSENT);
  }
}
