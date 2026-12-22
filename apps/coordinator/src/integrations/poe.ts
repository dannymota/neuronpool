import { USD_MICRO } from "@neuronpool/shared";
import { priceForModel, type CatalogModel } from "../catalog";
import type { ChatMessage, ChatRequest, PoeQueryRequest, PoeSettingsResponse } from "../types";

export const POE_POINTS_PER_USD = 50_000;

export const POE_MESSAGE_PROMPT_TOKENS = 1_000;
export const POE_MESSAGE_COMPLETION_TOKENS = 1_000;

export function poePointsPerMessage(model: CatalogModel): number {
  const microusd = priceForModel(model, POE_MESSAGE_PROMPT_TOKENS, POE_MESSAGE_COMPLETION_TOKENS);
  const usd = microusd / USD_MICRO;
  return Math.max(1, Math.ceil(usd * POE_POINTS_PER_USD));
}

export function poeCostLabel(model: CatalogModel): string {
  return `${poePointsPerMessage(model)}+ points/message`;
}

export function poeSettingsResponse(model: CatalogModel): PoeSettingsResponse {
  return {
    allow_attachments: false,
    introduction_message: `Powered by NeuronPool's ${model.id} on the public tier.`,
    server_bot_dependencies: {},
    cost_label: poeCostLabel(model),
    enforce_author_role_alternation: false,
    enable_multi_bot_chat_prompting: false,
  };
}

const POE_ROLE_TO_CHAT: Record<string, ChatMessage["role"]> = {
  system: "system",
  user: "user",
  bot: "assistant",
};

export function poeQueryToChat(model: string, req: PoeQueryRequest): ChatRequest {
  const messages: ChatMessage[] = [];
  for (const m of req.query ?? []) {
    if (typeof m?.content !== "string") continue;
    messages.push({ role: POE_ROLE_TO_CHAT[m.role] ?? "user", content: m.content });
  }
  const chat: ChatRequest = { model, messages, stream: true };
  if (typeof req.temperature === "number") chat.temperature = req.temperature;
  return chat;
}

const encoder = new TextEncoder();

export function poeEventFrame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function poeStreamHeaders(): Record<string, string> {
  return { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "X-Accel-Buffering": "no" };
}

export function poeErrorStream(message: string, allowRetry = false): Response {
  const body = poeEventFrame("error", { text: message, allow_retry: allowRetry }) + poeEventFrame("done", {});
  return new Response(body, { headers: poeStreamHeaders() });
}

export function translatePoeStream(upstream: Response): Response {
  const decoder = new TextDecoder();
  let left = false;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const emit = (event: string, data: unknown) => {
        if (!left) controller.enqueue(encoder.encode(poeEventFrame(event, data)));
      };
      emit("meta", { content_type: "text/markdown", suggested_replies: false });

      if (!upstream.ok) {
        emit("error", { text: "upstream_error", allow_retry: true });
        emit("done", {});
        controller.close();
        return;
      }

      reader = upstream.body?.getReader();
      if (reader) {
        let buffer = "";
        let done = false;
        while (!done) {
          const { value, done: readerDone } = await reader.read();
          if (readerDone) break;
          buffer += decoder.decode(value, { stream: true });
          let sep: number;
          while ((sep = buffer.indexOf("\n\n")) !== -1) {
            const frame = buffer.slice(0, sep);
            buffer = buffer.slice(sep + 2);
            for (const line of frame.split("\n")) {
              if (!line.startsWith("data:")) continue;
              const payload = line.slice(5).trim();
              if (payload === "[DONE]") {
                done = true;
                continue;
              }
              try {
                const chunk = JSON.parse(payload) as {
                  error?: { message?: string };
                  choices?: Array<{ delta?: { content?: string } }>;
                };
                if (chunk.error) {
                  emit("error", { text: chunk.error.message ?? "error", allow_retry: true });
                  continue;
                }
                const delta = chunk.choices?.[0]?.delta?.content;
                if (typeof delta === "string" && delta.length > 0) emit("text", { text: delta });
              } catch {
              }
            }
          }
        }
      }

      emit("done", {});
      if (!left) controller.close();
    },
    async cancel(reason) {
      left = true;
      await reader?.cancel(reason);
    },
  });
  return new Response(body, { headers: poeStreamHeaders() });
}
