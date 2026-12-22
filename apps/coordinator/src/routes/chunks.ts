import type { ChatToolCall } from "../types";

export type AnswerChunk = {
  id?: string;
  created?: number;
  model?: string;
  choices?: Array<{
    delta?: { content?: string | null; reasoning_content?: string | null; tool_calls?: Array<ChatToolCall & { index?: number }> };
    finish_reason?: string | null;
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } | null;
  error?: { message?: string; type?: string; code?: string } | string;
};

export type Heard = { kind: "chunk"; chunk: AnswerChunk } | { kind: "waiting" } | { kind: "done" };

function heardIn(frame: string): Heard | null {
  const data = frame
    .split("\n")
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .join("\n");
  if (data === "") return frame.startsWith(":") ? { kind: "waiting" } : null;
  if (data === "[DONE]") return { kind: "done" };
  try {
    return { kind: "chunk", chunk: JSON.parse(data) as AnswerChunk };
  } catch {
    return null;
  }
}

async function* heardFrom(reader: ReadableStreamDefaultReader<Uint8Array>): AsyncGenerator<Heard, void, undefined> {
  const decoder = new TextDecoder();
  let held = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    held += decoder.decode(value, { stream: true });
    for (let end = held.indexOf("\n\n"); end !== -1; end = held.indexOf("\n\n")) {
      const heard = heardIn(held.slice(0, end));
      held = held.slice(end + 2);
      if (heard?.kind === "done") return;
      if (heard) yield heard;
    }
  }
}

export type Listening = AsyncGenerator<Heard, void, undefined>;

export function retell(upstream: Response, tell: (heard: Listening) => AsyncGenerator<string, void, undefined>): Response {
  const encoder = new TextEncoder();
  const reader = (upstream.body ?? new Response("").body!).getReader();
  const events = tell(heardFrom(reader));
  let left = false;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await events.next();
      if (left) return;
      if (done) controller.close();
      else controller.enqueue(encoder.encode(value));
    },
    async cancel() {
      left = true;
      await reader.cancel().catch(() => undefined);
    },
  });
  return new Response(body, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "X-Accel-Buffering": "no" } });
}

export const namedEvent = (type: string, data: Record<string, unknown>): string => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
