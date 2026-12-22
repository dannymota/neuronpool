import { messageOf, usualTokens, wordsRead } from "../billing/token-count";
import type { NeuronpoolStore } from "../storage/store";

export const SPEED_MEMORY = 0.9;
export const FIRST_WORDS_WEIGHT = 0.3;
export const FIRST_WORDS_MOST_MS = 60_000;
const FEWEST_TOKENS = 16;

export type SpeedAudience = "public" | "private";
export type HostSpeed = { host_id: string; model: string; tps: number | null; first_ms: number | null };

export async function measureAnswer(store: Pick<NeuronpoolStore, "recordSpeed">, jobId: string, result: unknown, said: string | null, now: number): Promise<void> {
  const message = messageOf(result);
  const tokens = message || said ? usualTokens(wordsRead(message, said)) : 0;
  if (tokens >= FEWEST_TOKENS) await store.recordSpeed(jobId, tokens, now);
}
