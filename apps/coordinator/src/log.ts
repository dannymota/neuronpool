export type LogLevel = "debug" | "info" | "warn" | "error";

export const LOG_FIELD_ALLOWLIST = [
  "request_id",
  "account_id",
  "host_id",
  "job_id",
  "model",
  "latency_ms",
  "status",
  "method",
  "path",
  "status_code",
  "count",
  "tokens",
  "microusd",
  "ttft_ms",
  "tps",
  "channel",
  "trust",
  "online_hosts",
  "success_rate",
  "condition",
  "settled_jobs",
  "step",
  "item",
  "failed",
  "queries",
  "error",
] as const;

const ALLOWED = new Set<string>(LOG_FIELD_ALLOWLIST);

export const BLOCKED_LOG_FIELDS = new Set([
  "prompt",
  "response",
  "messages",
  "content",
  "request_json",
  "result_json",
  "choices",
  "delta",
  "input",
  "output",
  "password",
  "secret",
  "token",
  "authorization",
  "cookie",
  "plaintext",
]);

function isPrimitive(value: unknown): value is string | number | boolean | null {
  return value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean";
}

export function log(level: LogLevel, event: string, fields: Record<string, unknown> = {}): void {
  const line: Record<string, unknown> = { ts: Date.now(), level, event };
  for (const [key, value] of Object.entries(fields)) {
    const name = key.toLowerCase();
    if (BLOCKED_LOG_FIELDS.has(name)) continue;
    if (!ALLOWED.has(key)) continue;
    if (value === undefined) continue;
    if (!isPrimitive(value)) continue;
    if (typeof value === "number" && !Number.isFinite(value)) continue;
    line[key] = value;
  }
  console.log(JSON.stringify(line));
}

export function jobIdFromPath(path: string): string | undefined {
  const match = path.match(/^\/v1\/host\/jobs\/([^/]+)/);
  const id = match?.[1];
  return id && id.length > 0 ? id : undefined;
}
