import type { JobLatency, JobLatencySample } from "../types";

export function rankedAt(sortedAsc: readonly number[], percent: number): number | null {
  const count = sortedAsc.length;
  if (count === 0) return null;
  const rank = Math.ceil((Math.min(100, Math.max(0, percent)) / 100) * count);
  return sortedAsc[Math.min(count - 1, Math.max(0, rank - 1))]!;
}

export function summarizeLatency(samples: readonly JobLatencySample[]): JobLatency[] {
  const groups = new Map<string | null, number[]>();
  for (const { model, latency_ms } of samples) for (const key of [null, model]) {
    const group = groups.get(key);
    if (group) group.push(latency_ms);
    else groups.set(key, [latency_ms]);
  }
  return [...groups.entries()]
    .map(([model, found]) => {
      const sorted = found.sort((a, b) => a - b);
      return { model, samples: sorted.length, p50_ms: rankedAt(sorted, 50), p95_ms: rankedAt(sorted, 95) };
    })
    .sort((a, b) => ((a.model ?? "") < (b.model ?? "") ? -1 : 1));
}
