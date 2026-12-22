import type { Fetcher } from "./types";

export type LeasedJob = {
  id: string;
  model: string;
  stream: boolean;
  request: Record<string, unknown>;
  lease_expires_at: number;
};

export const LLAMA_CPP_NATIVE_KEYS = [
  "n_predict",
  "n_probs",
  "id_slot",
  "slot_id",
  "cache_prompt",
  "lora",
  "mirostat",
  "grammar",
  "image_data",
  "samplers",
] as const;

const OPENAI_CHAT_KEYS = [
  "model",
  "messages",
  "stream",
  "max_tokens",
  "temperature",
  "tools",
  "tool_choice",
  "response_format",
  "stream_options",
] as const;

function hostHeaders(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
}

async function readJson(res: Response): Promise<Record<string, unknown>> {
  const text = await res.text();
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error(`non-JSON body (status ${res.status}): ${text.slice(0, 120)}`);
  }
}

export function llamaCppPayload(request: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of OPENAI_CHAT_KEYS) {
    if (key in request) out[key] = request[key];
  }
  return out;
}

export function nativeLlamaKeys(request: Record<string, unknown>): string[] {
  return LLAMA_CPP_NATIVE_KEYS.filter((k) => k in request);
}

export class MockHost {
  constructor(
    private readonly fetch: Fetcher,
    readonly token: string,
    readonly hostId: string,
  ) {}

  async lease(): Promise<LeasedJob | null> {
    const res = await this.fetch("/v1/host/lease", {
      method: "POST",
      headers: hostHeaders(this.token),
      body: JSON.stringify({ host_id: this.hostId }),
    });
    if (res.status !== 200) return null;
    const body = await readJson(res);
    if (!body.job || typeof body.job !== "object") return null;
    return body.job as LeasedJob;
  }

  async start(jobId: string): Promise<boolean> {
    const res = await this.fetch(`/v1/host/jobs/${jobId}/start`, {
      method: "POST",
      headers: hostHeaders(this.token),
      body: "{}",
    });
    return res.status === 200;
  }

  async push(jobId: string, content: string): Promise<boolean> {
    const res = await this.fetch(`/v1/host/jobs/${jobId}/push`, {
      method: "POST",
      headers: hostHeaders(this.token),
      body: JSON.stringify({ content }),
    });
    return res.status === 200;
  }

  async complete(
    jobId: string,
    result: Record<string, unknown>,
    usage: { prompt_tokens: number; completion_tokens: number },
  ): Promise<boolean> {
    const res = await this.fetch(`/v1/host/jobs/${jobId}/complete`, {
      method: "POST",
      headers: hostHeaders(this.token),
      body: JSON.stringify({ result, usage }),
    });
    return res.status === 200;
  }

  async serveOnce(reply = "mock-ok"): Promise<LeasedJob | null> {
    const job = await this.lease();
    if (!job) return null;
    await this.start(job.id);
    await this.push(job.id, reply);
    const payload = llamaCppPayload(job.request);
    const maxTokens = typeof payload.max_tokens === "number" ? payload.max_tokens : 1;
    await this.complete(
      job.id,
      {
        id: job.id,
        object: "chat.completion",
        model: job.model,
        choices: [{ index: 0, message: { role: "assistant", content: reply }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: Math.min(4, Math.max(1, maxTokens)), total_tokens: 2 },
      },
      { prompt_tokens: 1, completion_tokens: Math.min(4, Math.max(1, maxTokens)) },
    );
    return job;
  }
}
