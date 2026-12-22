import { tokensPerSecond } from "../hosts/reputation";
import type { Job } from "../types";

export type JobPointExtras = {
  trust?: string | null;
  channel?: string | null;
  ttft_ms?: number | null;
  tps?: number | null;
};

export type JobPoint = {
  indexes: string[];
  blobs: string[];
  doubles: number[];
};

const TERMINAL = new Set(["completed", "failed"]);

export type AnalyticsEngineWriter = {
  writeDataPoint(event: { indexes?: string[]; blobs?: (string | null)[]; doubles?: number[] }): void;
};

function finiteOrZero(value: number | null | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function jobPoint(job: Job, extras: JobPointExtras = {}): JobPoint | null {
  if (!TERMINAL.has(job.status)) return null;
  const tokens = (job.prompt_tokens ?? 0) + (job.completion_tokens ?? 0);
  return {
    indexes: [job.id],
    blobs: [
      job.model,
      job.host_id ?? "",
      extras.trust ?? "none",
      extras.channel ?? "direct",
      job.status,
    ],
    doubles: [
      finiteOrZero(extras.ttft_ms),
      finiteOrZero(extras.tps),
      Number.isFinite(tokens) ? tokens : 0,
      finiteOrZero(job.gross_microusd),
    ],
  };
}

export function jobLatency(job: Pick<Job, "created_at" | "started_at" | "completed_at" | "completion_tokens">, now: number): {
  ttft_ms: number | null;
  tps: number | null;
} {
  const start = job.started_at ?? job.created_at;
  const end = job.completed_at ?? now;
  const elapsedMs = Math.max(0, end - start);
  const ttft_ms = elapsedMs > 0 ? elapsedMs : null;
  const tps = tokensPerSecond(job.completion_tokens ?? 0, elapsedMs);
  return { ttft_ms, tps };
}

export function writeJobPoint(
  ae: AnalyticsEngineWriter | null | undefined,
  job: Job,
  extras: JobPointExtras = {},
): JobPoint | null {
  const point = jobPoint(job, extras);
  if (!point || !ae) return point;
  ae.writeDataPoint({
    indexes: point.indexes,
    blobs: point.blobs,
    doubles: point.doubles,
  });
  return point;
}
