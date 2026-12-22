import { REFUSED, refusalFor } from "@neuronpool/shared";

export const RUNNER_UNAVAILABLE = "runner_unavailable";
export const MODEL_NOT_FOUND = "model_not_found";

export class EngineRefusedError extends Error {}

export function engineError(runnerId: string, status: number, text: string): Error {
  const refusal = refusalFor(status, text);
  return refusal ? new EngineRefusedError(`${REFUSED}${refusal}`) : new Error(`${runnerId} ${status}`);
}

export async function probeOpenAiModels(baseUrl: string, timeoutMs = 1500): Promise<boolean> {
  try {
    const res = await fetch(`${baseUrl.replace(/\/$/, "")}/v1/models`, { signal: AbortSignal.timeout(timeoutMs) });
    return res.ok;
  } catch {
    return false;
  }
}

const ANSWER_LIMIT_MS = 5_000;

export async function fetchOpenAiModelIds(baseUrl: string): Promise<string[]> {
  try {
    const res = await fetch(`${baseUrl.replace(/\/$/, "")}/v1/models`, { signal: AbortSignal.timeout(ANSWER_LIMIT_MS) });
    if (!res.ok) return [];
    const body = (await res.json()) as { data?: Array<{ id?: unknown }> };
    return (body.data ?? []).flatMap((m) => (typeof m.id === "string" && m.id ? [m.id] : []));
  } catch {
    return [];
  }
}
