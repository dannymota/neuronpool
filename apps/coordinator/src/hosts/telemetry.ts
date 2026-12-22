import type { AnalyticsEngineWriter } from "../network/metrics";

export const TELEMETRY_KINDS = ["crash", "runner_stats"] as const;
export type TelemetryKind = (typeof TELEMETRY_KINDS)[number];

export type TelemetryPoint = {
  indexes: string[];
  blobs: string[];
  doubles: number[];
};

export type AcceptedTelemetry = {
  kind: TelemetryKind;
  version: string;
  os: string;
  runner: string;
  model_family: string;
  ttft_ms: number;
  tps: number;
  crash_name: string;
};

const KINDS = new Set<string>(TELEMETRY_KINDS);
const OS = new Set(["linux", "macos", "windows", "unknown"]);
const RUNNER = new Set(["llamacpp", "mlx", "mock", "image", "stt", "vllm", "ollama", "unknown"]);

const PATH_RE = /(?:[A-Za-z]:\\|\/)(?:[\w.$@~+-]+[\\/])+\S+/g;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const TOKEN_RE = /(?:ht|sk)-(?:neuronpool|sharepool)-[A-Za-z0-9_-]+/g;

function clip(value: string, max: number): string {
  const t = value.trim();
  return t.length > max ? t.slice(0, max) : t;
}

function token(value: unknown, allowed: Set<string>, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const v = value.trim().toLowerCase();
  return allowed.has(v) ? v : fallback;
}

function family(value: unknown): string {
  if (typeof value !== "string") return "unknown";
  const m = value.toLowerCase().replace(/[^a-z0-9]+/g, "-").match(/^([a-z]{1,32})/);
  return m?.[1] ?? "unknown";
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function sanitizeText(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  return clip(
    value.replace(EMAIL_RE, "<email>").replace(TOKEN_RE, "<token>").replace(PATH_RE, "<path>"),
    max,
  );
}

export function acceptTelemetry(body: unknown): AcceptedTelemetry | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const rec = body as Record<string, unknown>;
  const kind = typeof rec.kind === "string" ? rec.kind.trim() : "";
  if (!KINDS.has(kind)) return null;
  const crash =
    rec.crash && typeof rec.crash === "object" && !Array.isArray(rec.crash)
      ? (rec.crash as Record<string, unknown>)
      : {};
  return {
    kind: kind as TelemetryKind,
    version: clip(typeof rec.version === "string" ? rec.version : "", 32),
    os: token(rec.os, OS, "unknown"),
    runner: token(rec.runner, RUNNER, "unknown"),
    model_family: family(rec.model_family),
    ttft_ms: num(rec.ttft_ms),
    tps: num(rec.tps),
    crash_name: sanitizeText(crash.name, 64),
  };
}

export function telemetryPoint(accepted: AcceptedTelemetry): TelemetryPoint {
  return {
    indexes: [accepted.kind],
    blobs: [
      accepted.kind,
      accepted.os,
      accepted.runner,
      accepted.model_family,
      accepted.version,
      accepted.crash_name,
    ],
    doubles: [accepted.ttft_ms, accepted.tps],
  };
}

export function writeTelemetryPoint(
  ae: AnalyticsEngineWriter | null | undefined,
  accepted: AcceptedTelemetry,
): TelemetryPoint {
  const point = telemetryPoint(accepted);
  if (ae) {
    ae.writeDataPoint({
      indexes: point.indexes,
      blobs: point.blobs,
      doubles: point.doubles,
    });
  }
  return point;
}
