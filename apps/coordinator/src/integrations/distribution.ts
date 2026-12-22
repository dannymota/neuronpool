import { eachAlone } from "../cron";
import type { CanaryKV } from "../jobs/canaries";
import { testHost } from "../jobs/shadow";
import type { NeuronpoolStore } from "../storage/store";
import type { FinishedAnswer, HostStatsDaily } from "../types";

export const DAY_MS = 24 * 60 * 60 * 1000;
export const STATS_SETTLE_MS = 40 * 60 * 1000;
export const EXTRA_TESTS_A_DAY = 3;
const STATS_MARK = "answer_stats";
const ANSWERS_A_PAGE = 200;
const LONGEST_RUN_MS = 20_000;
export const DISTRIBUTION_MIN_JOBS = 5;
export const DISTRIBUTION_MIN_FLEET_HOSTS = 3;
export const DISTRIBUTION_Z_ALERT = 2.5;
export const DISTRIBUTION_RATE_SPIKE_ABS = 0.5;
export const DISTRIBUTION_LENGTH_COLLAPSE_RATIO = 0.4;
export const DISTRIBUTION_LOGPROB_COLLAPSE_ABS = 2;

export type JobObservation = {
  host_id: string;
  model: string;
  completed_at: number;
  length: number;
  refused: boolean;
  json_checked: boolean;
  json_failed: boolean;
  mean_logprob: number | null;
};

export type DistributionMetrics = {
  n_jobs: number;
  length_mean: number;
  length_variance: number;
  refusal_rate: number;
  json_fail_rate: number;
  json_checked_n: number;
  canary_disagreement_rate: number;
  canary_n: number;
  mean_logprob: number | null;
};

export type DistributionAnomalyKind =
  | "length_collapse"
  | "refusal_spike"
  | "json_fail_spike"
  | "canary_disagreement"
  | "logprob_collapse";

export type DistributionAnomaly = {
  host_id: string;
  model: string;
  day: number;
  kind: DistributionAnomalyKind;
  z: number | null;
  host_value: number;
  fleet_mean: number;
};

export type DistributionMonitorDeps = {
  store: NeuronpoolStore;
  now: number;
  kv?: CanaryKV | null;
  rng?: () => number;
  longestMs?: number;
};

export type DistributionMonitorResult = {
  rows: HostStatsDaily[];
  anomalies: DistributionAnomaly[];
  tested: string[];
};

export function utcDay(ts: number): number {
  if (!Number.isFinite(ts)) return 0;
  return Math.floor(ts / DAY_MS) * DAY_MS;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseJsonObject(raw: string | null | undefined): Record<string, unknown> | null {
  if (raw == null || raw === "") return null;
  try {
    return asRecord(JSON.parse(raw));
  } catch {
    return null;
  }
}

function isSealedResult(result: Record<string, unknown> | null): boolean {
  return result != null && asRecord(result.sealed) != null;
}

function firstChoice(result: Record<string, unknown> | null): Record<string, unknown> | null {
  const choices = result?.choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  return asRecord(choices[0]);
}

function wantsJson(request: Record<string, unknown> | null): boolean {
  const rf = asRecord(request?.response_format);
  const type = rf?.type;
  return type === "json_object" || type === "json_schema";
}

function isRefusal(choice: Record<string, unknown> | null): boolean {
  if (!choice) return false;
  if (choice.finish_reason === "content_filter") return true;
  const message = asRecord(choice.message);
  if (!message) return false;
  if (typeof message.refusal === "string" && message.refusal.trim() !== "") return true;
  return false;
}

function jsonFailed(choice: Record<string, unknown> | null): boolean {
  const message = asRecord(choice?.message);
  const content = message?.content;
  if (typeof content !== "string") return true;
  try {
    JSON.parse(content);
    return false;
  } catch {
    return true;
  }
}

function meanLogprob(choice: Record<string, unknown> | null): number | null {
  const lp = asRecord(choice?.logprobs);
  if (!lp) return null;
  const content = lp.content;
  if (Array.isArray(content) && content.length > 0) {
    let sum = 0;
    let n = 0;
    for (const item of content) {
      const rec = asRecord(item);
      const p = rec?.logprob;
      if (typeof p === "number" && Number.isFinite(p)) {
        sum += p;
        n++;
      }
    }
    return n > 0 ? sum / n : null;
  }
  const tokenLogprobs = lp.token_logprobs;
  if (Array.isArray(tokenLogprobs) && tokenLogprobs.length > 0) {
    let sum = 0;
    let n = 0;
    for (const p of tokenLogprobs) {
      if (typeof p === "number" && Number.isFinite(p)) {
        sum += p;
        n++;
      }
    }
    return n > 0 ? sum / n : null;
  }
  return null;
}

export function observeJob(job: FinishedAnswer): JobObservation | null {
  if (job.status !== "completed" || job.host_id == null) return null;
  const length = Number.isFinite(job.completion_tokens) ? Math.max(0, Number(job.completion_tokens ?? 0)) : 0;
  const completedAt = job.completed_at ?? job.created_at;
  const request = parseJsonObject(job.request_json);
  const result = parseJsonObject(job.result_json);
  const sealed = isSealedResult(result);
  const choice = sealed ? null : firstChoice(result);
  const jsonMode = !sealed && result !== null && wantsJson(request);
  return {
    host_id: job.host_id,
    model: job.model,
    completed_at: completedAt,
    length,
    refused: sealed ? false : isRefusal(choice),
    json_checked: jsonMode,
    json_failed: jsonMode ? jsonFailed(choice) : false,
    mean_logprob: sealed ? null : meanLogprob(choice),
  };
}

function emptyRow(hostId: string, model: string, day: number, now: number): HostStatsDaily {
  return {
    host_id: hostId,
    model,
    day,
    n_jobs: 0,
    length_sum: 0,
    length_sum_sq: 0,
    refusal_n: 0,
    json_fail_n: 0,
    json_checked_n: 0,
    logprob_sum: 0,
    logprob_n: 0,
    canary_n: 0,
    canary_mismatch_n: 0,
    penalized: 0,
    updated_at: now,
  };
}

function addObservation(row: HostStatsDaily, obs: JobObservation): void {
  row.n_jobs += 1;
  row.length_sum += obs.length;
  row.length_sum_sq += obs.length * obs.length;
  if (obs.refused) row.refusal_n += 1;
  if (obs.json_checked) {
    row.json_checked_n += 1;
    if (obs.json_failed) row.json_fail_n += 1;
  }
  if (obs.mean_logprob != null && Number.isFinite(obs.mean_logprob)) {
    row.logprob_sum += obs.mean_logprob;
    row.logprob_n += 1;
  }
}

export function rowsFromObservations(obs: JobObservation[], now: number): HostStatsDaily[] {
  const byKey = new Map<string, HostStatsDaily>();
  for (const o of obs) {
    const day = utcDay(o.completed_at);
    const key = `${o.host_id}\0${o.model}\0${day}`;
    let row = byKey.get(key);
    if (!row) {
      row = emptyRow(o.host_id, o.model, day, now);
      byKey.set(key, row);
    }
    addObservation(row, o);
    row.updated_at = now;
  }
  return [...byKey.values()];
}

export function metricsFromRow(row: HostStatsDaily): DistributionMetrics {
  const n = row.n_jobs;
  const lengthMean = n > 0 ? row.length_sum / n : 0;
  const lengthVar =
    n > 1 ? Math.max(0, (row.length_sum_sq - (row.length_sum * row.length_sum) / n) / (n - 1)) : 0;
  return {
    n_jobs: n,
    length_mean: lengthMean,
    length_variance: lengthVar,
    refusal_rate: n > 0 ? row.refusal_n / n : 0,
    json_fail_rate: row.json_checked_n > 0 ? row.json_fail_n / row.json_checked_n : 0,
    json_checked_n: row.json_checked_n,
    canary_disagreement_rate: row.canary_n > 0 ? row.canary_mismatch_n / row.canary_n : 0,
    canary_n: row.canary_n,
    mean_logprob: row.logprob_n > 0 ? row.logprob_sum / row.logprob_n : null,
  };
}

export function zScore(value: number, mean: number, stddev: number): number | null {
  if (!Number.isFinite(value) || !Number.isFinite(mean) || !Number.isFinite(stddev) || stddev <= 0) {
    return null;
  }
  return (value - mean) / stddev;
}

function meanStd(values: number[]): { mean: number; std: number } | null {
  if (values.length === 0) return null;
  const mean = values.reduce((s, v) => s + v, 0) / values.length;
  if (values.length === 1) return { mean, std: 0 };
  const variance = values.reduce((s, v) => s + (v - mean) * (v - mean), 0) / (values.length - 1);
  return { mean, std: Math.sqrt(Math.max(0, variance)) };
}

function highAnomaly(
  hostValue: number,
  fleet: number[],
  kind: DistributionAnomalyKind,
): { kind: DistributionAnomalyKind; z: number | null; fleet_mean: number } | null {
  const ms = meanStd(fleet);
  if (!ms) return null;
  const z = zScore(hostValue, ms.mean, ms.std);
  if (z != null && z >= DISTRIBUTION_Z_ALERT) return { kind, z, fleet_mean: ms.mean };
  if ((z == null || ms.std === 0) && hostValue - ms.mean >= DISTRIBUTION_RATE_SPIKE_ABS) {
    return { kind, z, fleet_mean: ms.mean };
  }
  return null;
}

function lowAnomaly(
  hostValue: number,
  fleet: number[],
  kind: DistributionAnomalyKind,
  absGap: number,
  ratio?: number,
): { kind: DistributionAnomalyKind; z: number | null; fleet_mean: number } | null {
  const ms = meanStd(fleet);
  if (!ms) return null;
  const z = zScore(hostValue, ms.mean, ms.std);
  if (z != null && z <= -DISTRIBUTION_Z_ALERT) return { kind, z, fleet_mean: ms.mean };
  if (absGap > 0 && (z == null || ms.std === 0) && ms.mean - hostValue >= absGap) {
    return { kind, z, fleet_mean: ms.mean };
  }
  if (ratio != null && ms.mean > 0 && hostValue / ms.mean <= ratio && hostValue < ms.mean) {
    return { kind, z, fleet_mean: ms.mean };
  }
  return null;
}

export function detectAnomalies(rows: HostStatsDaily[]): DistributionAnomaly[] {
  const alerts: DistributionAnomaly[] = [];
  const byModelDay = new Map<string, HostStatsDaily[]>();
  for (const row of rows) {
    const key = `${row.model}\0${row.day}`;
    const list = byModelDay.get(key) ?? [];
    list.push(row);
    byModelDay.set(key, list);
  }

  for (const group of byModelDay.values()) {
    const eligible = group.filter((r) => r.n_jobs >= DISTRIBUTION_MIN_JOBS || r.canary_n >= DISTRIBUTION_MIN_JOBS);
    if (eligible.length < DISTRIBUTION_MIN_FLEET_HOSTS) continue;

    for (const row of eligible) {
      if (row.n_jobs < DISTRIBUTION_MIN_JOBS && row.canary_n < DISTRIBUTION_MIN_JOBS) continue;
      const peers = eligible.filter((r) => r.host_id !== row.host_id);
      if (peers.length < DISTRIBUTION_MIN_FLEET_HOSTS - 1) continue;

      const hostM = metricsFromRow(row);
      const peerM = peers.map(metricsFromRow);
      const push = (
        hit: { kind: DistributionAnomalyKind; z: number | null; fleet_mean: number } | null,
        hostValue: number,
      ) => {
        if (!hit) return;
        alerts.push({
          host_id: row.host_id,
          model: row.model,
          day: row.day,
          kind: hit.kind,
          z: hit.z,
          host_value: hostValue,
          fleet_mean: hit.fleet_mean,
        });
      };

      if (row.n_jobs >= DISTRIBUTION_MIN_JOBS) {
        push(
          lowAnomaly(
            hostM.length_mean,
            peerM.map((m) => m.length_mean),
            "length_collapse",
            0,
            DISTRIBUTION_LENGTH_COLLAPSE_RATIO,
          ),
          hostM.length_mean,
        );
        push(highAnomaly(hostM.refusal_rate, peerM.map((m) => m.refusal_rate), "refusal_spike"), hostM.refusal_rate);
      }
      const jsonPeers = peerM.filter((m) => m.json_checked_n >= DISTRIBUTION_MIN_JOBS);
      if (hostM.json_checked_n >= DISTRIBUTION_MIN_JOBS && jsonPeers.length >= DISTRIBUTION_MIN_FLEET_HOSTS - 1) {
        push(
          highAnomaly(hostM.json_fail_rate, jsonPeers.map((m) => m.json_fail_rate), "json_fail_spike"),
          hostM.json_fail_rate,
        );
      }
      const canaryPeers = peerM.filter((m) => m.canary_n >= DISTRIBUTION_MIN_JOBS);
      if (hostM.canary_n >= DISTRIBUTION_MIN_JOBS && canaryPeers.length >= DISTRIBUTION_MIN_FLEET_HOSTS - 1) {
        push(
          highAnomaly(
            hostM.canary_disagreement_rate,
            canaryPeers.map((m) => m.canary_disagreement_rate),
            "canary_disagreement",
          ),
          hostM.canary_disagreement_rate,
        );
      }
      const lpPeers = peerM.filter((m) => m.mean_logprob != null);
      if (hostM.mean_logprob != null && lpPeers.length >= DISTRIBUTION_MIN_FLEET_HOSTS - 1) {
        push(
          lowAnomaly(
            hostM.mean_logprob,
            lpPeers.map((m) => m.mean_logprob!),
            "logprob_collapse",
            DISTRIBUTION_LOGPROB_COLLAPSE_ABS,
          ),
          hostM.mean_logprob,
        );
      }
    }
  }
  return alerts;
}

async function countAnswers({ store, now, longestMs }: DistributionMonitorDeps): Promise<void> {
  const before = now - STATS_SETTLE_MS;
  const until = Date.now() + (longestMs ?? LONGEST_RUN_MS);
  let mark = await store.upkeepMark(STATS_MARK);
  while (mark.at < before) {
    const answers = await store.listFinishedAnswers(mark, before, ANSWERS_A_PAGE);
    const last = answers.length < ANSWERS_A_PAGE ? null : answers.at(-1)!;
    const next = last ? { at: last.created_at, id: last.id } : { at: before, id: "" };
    const rows = rowsFromObservations(answers.flatMap((answer) => observeJob(answer) ?? []), now);
    if (!(await store.addHostStats(rows, STATS_MARK, mark, next)) || !last || Date.now() >= until) return;
    mark = next;
  }
}

export async function runDistributionMonitor(deps: DistributionMonitorDeps): Promise<DistributionMonitorResult> {
  const { store, now, kv, rng } = deps;
  await countAnswers(deps);
  const day = utcDay(now - STATS_SETTLE_MS);
  await store.countHostTests(day, day + DAY_MS, now);
  const rows = await store.listHostStatsForDay(day);
  const anomalies = detectAnomalies(rows);
  const odd = new Map(anomalies.map(({ host_id, model }) => [host_id, model]));
  const tested: string[] = [];
  await eachAlone("distribution", [...odd].map(([id, model]) => ({ id, model })), async ({ id, model }) => {
    const host = await store.getHost(id);
    if (!host || !(await store.claimExtraTest(id, day, EXTRA_TESTS_A_DAY, now))) return;
    if (await testHost({ store, kv, host, model, now, rng })) tested.push(id);
  });
  return { rows, anomalies, tested };
}

export function rollMetrics(rows: HostStatsDaily[]): DistributionMetrics {
  if (rows.length === 0) {
    return {
      n_jobs: 0,
      length_mean: 0,
      length_variance: 0,
      refusal_rate: 0,
      json_fail_rate: 0,
      json_checked_n: 0,
      canary_disagreement_rate: 0,
      canary_n: 0,
      mean_logprob: null,
    };
  }
  const merged: HostStatsDaily = {
    ...rows[0]!,
    n_jobs: 0,
    length_sum: 0,
    length_sum_sq: 0,
    refusal_n: 0,
    json_fail_n: 0,
    json_checked_n: 0,
    logprob_sum: 0,
    logprob_n: 0,
    canary_n: 0,
    canary_mismatch_n: 0,
  };
  for (const r of rows) {
    merged.n_jobs += r.n_jobs;
    merged.length_sum += r.length_sum;
    merged.length_sum_sq += r.length_sum_sq;
    merged.refusal_n += r.refusal_n;
    merged.json_fail_n += r.json_fail_n;
    merged.json_checked_n += r.json_checked_n;
    merged.logprob_sum += r.logprob_sum;
    merged.logprob_n += r.logprob_n;
    merged.canary_n += r.canary_n;
    merged.canary_mismatch_n += r.canary_mismatch_n;
  }
  return metricsFromRow(merged);
}
