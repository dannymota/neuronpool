import { ASK_POOL_HEADER } from "@neuronpool/shared";
import type { ChatTransport, UIMessage, UIMessageChunk } from "ai";

import { accountHeader, SWITCHED_ACCOUNTS } from "@/lib/page-account";

export type AskMessage = UIMessage<{ by?: string }>;
export type Place = { id: string; name: string; kind: "pool" | "mine" | "anyone" | "key"; models: string[]; online?: number; paused?: number; why?: string; coming?: string; sees?: string[]; prices?: Record<string, string> };

const STORE = "np.ask.keys";

export const SIGNED_OUT = "Signed out. Sign in again.";

const ERRORS: Record<string, string> = {
  invalid_api_key: "Invalid key. Check it.",
  signed_out: SIGNED_OUT,
  account_changed: SWITCHED_ACCOUNTS,
  not_pool_member: "No longer in this pool. Pick another.",
  forbidden_origin: "Asking not allowed from this address.",
  rate_limit_exceeded: "Too many requests. Retry shortly.",
  too_many_messages: "Chat too long. Start a new one.",
  payload_too_large: "Too long. Shorten it.",
  insufficient_credits: "Out of credits. Add some under Usage, or ask a pool for free.",
  invoice_cap: "Monthly limit reached.",
  model_not_found: "Model no longer available. Pick another.",
  messages_required: "Enter a question.",
  overloaded: "All computers busy. Retry shortly.",
  model_loading: "Model still downloading. Retry in a few minutes.",
  pool_paused: "Computers with that model are paused. Resume one, or retry later.",
  strict_pool_required: "Key limited to your pool’s computers.",
  no_pool_hosts: "No pool computers online.",
  no_hosts: "No computer online has that model. Pick another.",
  no_checked_hosts: "No computer online passes that check. Retry later.",
  no_country_hosts: "No computer online in the countries your organization allows.",
  self_paused: "Your computer with that model is paused.",
  no_self_hosts: "None of your online computers has that model.",
  model_not_allowed: "Model blocked by your organization.",
  policy_denied: "Question blocked by your organization’s rules.",
  pool_quota_exceeded: "Pool’s daily limit reached. Resets at midnight UTC.",
  pool_member_quota: "Your daily limit reached. Resets at midnight UTC.",
  pool_busy: "Pool busy. Retry shortly.",
  ttft_timeout: "Computer too slow to start. Try again.",
  host_failed: "Computer stopped mid-answer. Try again.",
  host_lost: "Computer went offline mid-answer. Try again.",
  no_failover_host: "Computer stopped mid-answer. None free to take over. Retry shortly.",
  host_barred: "Computer left before answering. Ask again to use another.",
  host_paused: "Computer with that model is paused. Resume it.",
  seal_open_failed: "Answer unreadable. Try again.",
  job_failed: "Answer unfinished. Try again.",
  out_of_memory: "Computer ran out of memory. Use a smaller model.",
  context_length_exceeded: "Chat too long for this model. Start a new one.",
  unsupported_input: "Model can’t read that kind of file.",
  no_sight: "Model can’t see pictures. Pick one that can, or start a new chat.",
  invalid_request: "Model couldn’t accept that question. Try another model.",
  job_timeout: "Answer timed out. Try again.",
  upstream_error: "Computer couldn’t answer. Try again.",
  invalid_json: "Question not sent. Try again.",
};

function errorCopy(code: unknown, sentence?: string): string {
  const known = typeof code === "string" ? ERRORS[code] : undefined;
  return known ?? (sentence?.includes(" ") ? sentence : "Failed. Try again.");
}

type SavedKey = { id: string };

export async function forgetAskKeys(): Promise<void> {
  try {
    const keys = JSON.parse(localStorage.getItem(STORE) ?? "null") as Record<string, SavedKey> | null;
    if (!keys) return;
    const gone = await Promise.all(Object.values(keys).map((saved) => fetch(`/v1/api-keys/${encodeURIComponent(saved.id)}`, { method: "DELETE" })));
    if (gone.every((res) => res.ok || res.status === 404)) localStorage.removeItem(STORE);
  } catch {
    return;
  }
}

const CHAT = "np.ask.chat";
const PICK = "np.ask.pick";

export type SavedChat = { owner: string; place: string; model: string; messages: AskMessage[]; answering: boolean };

let signingOut = false;

export function saveChat(chat: SavedChat): void {
  if (signingOut) return;
  try {
    if (chat.messages.length === 0) sessionStorage.removeItem(CHAT);
    else storeChat(chat);
  } catch {
    return;
  }
}

function storeChat(chat: SavedChat): void {
  try {
    sessionStorage.setItem(CHAT, JSON.stringify(chat));
  } catch {
    sessionStorage.setItem(CHAT, JSON.stringify({ ...chat, messages: chat.messages.map((message) => ({ ...message, parts: message.parts.filter((part) => part.type !== "file") })) }));
  }
}

export function savedChat(owner: string): SavedChat | null {
  try {
    const chat = JSON.parse(sessionStorage.getItem(CHAT) ?? "null") as SavedChat | null;
    if (chat?.owner === owner && Array.isArray(chat.messages)) return chat;
    sessionStorage.removeItem(CHAT);
  } catch {
    return null;
  }
  return null;
}

export type PlacesView = { places: Place[]; names: Record<string, string>; modelNames: Record<string, string> };

export async function fetchPlaces(owner: string): Promise<PlacesView> {
  const res = await fetch("/v1/ask/places", { headers: accountHeader(owner) });
  if (!res.ok) throw new Error(`places ${res.status}`);
  return (await res.json()) as PlacesView;
}

export type LastPick = { owner: string; place: string; model: string };

export function savePick(pick: LastPick): void {
  if (signingOut) return;
  try {
    localStorage.setItem(PICK, JSON.stringify(pick));
  } catch {
    return;
  }
}

export function savedPick(owner: string): LastPick | null {
  try {
    const pick = JSON.parse(localStorage.getItem(PICK) ?? "null") as LastPick | null;
    return pick?.owner === owner ? pick : null;
  } catch {
    return null;
  }
}

export function forgetChat(): void {
  signingOut = true;
  try {
    localStorage.removeItem(PICK);
    sessionStorage.removeItem(CHAT);
  } catch {
    return;
  }
}

const ROUTE: Record<Place["kind"], string | null> = { pool: "pool", mine: "self", anyone: "public", key: null };

export type AskTarget = { place: Place; model: string; owner: string; key?: string; names: Record<string, string> };

function textOf(message: AskMessage): string {
  return message.parts.map((part) => (part.type === "text" ? part.text : "")).join("");
}

const PICTURE_ROOM = 900_000;

type Said = { type: "text"; text: string } | { type: "image_url"; image_url: { url: string } };

export function questionOf(messages: AskMessage[]): { role: string; content: string | Said[] }[] {
  let room = PICTURE_ROOM;
  return messages
    .map((message) => {
      const text = textOf(message);
      const pictures = message.role !== "user" ? [] : message.parts.flatMap((part) => (part.type === "file" && part.mediaType.startsWith("image/") ? [part.url] : []));
      return { role: message.role, text, pictures };
    })
    .reverse()
    .map(({ role, text, pictures }) => {
      const kept = pictures.filter((url) => (room -= url.length) >= 0);
      const parts: Said[] = kept.map((url) => ({ type: "image_url", image_url: { url } }));
      return { role, content: parts.length > 0 ? [...(text ? [{ type: "text" as const, text }] : []), ...parts] : text };
    })
    .reverse()
    .filter((message) => message.content.length > 0);
}

function asker(target: AskTarget): Record<string, string> {
  const { place, owner } = target;
  if (place.kind !== "key") return { ...accountHeader(owner), ...(place.kind === "pool" ? { [ASK_POOL_HEADER]: place.id } : {}) };
  const key = (target.key ?? "").trim();
  if (!key) throw new Error("Paste a key.");
  return { authorization: `Bearer ${key}` };
}

function ask(target: AskTarget, messages: AskMessage[], signal: AbortSignal | undefined): Promise<Response> {
  const route = ROUTE[target.place.kind];
  return fetch("/v1/chat/completions", {
    method: "POST",
    signal,
    credentials: target.place.kind === "key" ? "omit" : "same-origin",
    headers: { ...asker(target), "content-type": "application/json", ...(route ? { "X-NeuronPool-Route": route } : {}) },
    body: JSON.stringify({
      model: target.model,
      stream: true,
      messages: questionOf(messages),
    }),
  });
}

const THINKING = "thinking";
const BUSY = new Set(["overloaded", "pool_busy"]);
const BUSY_WAIT_MS = 2_500;
const BUSY_TRIES = 24;

function pause(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", stop);
      resolve();
    }, ms);
    signal?.addEventListener("abort", stop, { once: true });
  });
}

async function askWhenFree(target: AskTarget, messages: AskMessage[], signal: AbortSignal | undefined): Promise<Response> {
  for (let tries = 1; ; tries += 1) {
    const res = await ask(target, messages, signal);
    if (res.ok && res.body) return res;
    const { error } = (await res.json().catch(() => ({}))) as { error?: string | { message?: string; code?: string } };
    const said = typeof error === "string" ? error : (error?.code ?? error?.message ?? "");
    const code = said === "invalid_api_key" && target.place.kind !== "key" ? "signed_out" : said;
    if (!BUSY.has(code) || tries >= BUSY_TRIES) throw new Error(errorCopy(code, typeof error === "object" ? error.message : undefined));
    await pause(BUSY_WAIT_MS, signal);
  }
}

export function poolTransport(target: () => AskTarget): ChatTransport<AskMessage> {
  return {
    async sendMessages({ messages, abortSignal }) {
      const now = target();
      const res = await askWhenFree(now, messages, abortSignal);
      const by = now.names[res.headers.get("X-NeuronPool-Host") ?? ""] ?? (now.place.kind === "pool" ? now.place.name : undefined);
      const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
      return new ReadableStream<UIMessageChunk>({
        async start(controller) {
          const id = "answer";
          controller.enqueue({ type: "start", messageMetadata: { by } });
          controller.enqueue({ type: "text-start", id });
          let pending = "";
          let thinking = false;
          try {
            reading: for (;;) {
              const { done, value } = await reader.read();
              if (done) break;
              const lines = (pending + value).split("\n");
              pending = lines.pop() ?? "";
              for (const line of lines) {
                if (!line.startsWith("data:")) continue;
                const raw = line.slice(5).trim();
                if (raw === "[DONE]") break reading;
                const json = JSON.parse(raw) as { error?: { message?: string; code?: string }; choices?: { delta?: { content?: string; reasoning_content?: string } }[] };
                if (json.error) {
                  controller.enqueue({ type: "error", errorText: errorCopy(json.error.code ?? json.error.message, json.error.message) });
                  controller.close();
                  return;
                }
                const delta = json.choices?.[0]?.delta?.content;
                const thought = json.choices?.[0]?.delta?.reasoning_content;
                if (thought) {
                  if (!thinking) controller.enqueue({ type: "reasoning-start", id: THINKING });
                  thinking = true;
                  controller.enqueue({ type: "reasoning-delta", id: THINKING, delta: thought });
                }
                if (delta) controller.enqueue({ type: "text-delta", id, delta });
              }
            }
            if (thinking) controller.enqueue({ type: "reasoning-end", id: THINKING });
            controller.enqueue({ type: "text-end", id });
            controller.enqueue({ type: "finish" });
          } catch {
            if (!abortSignal?.aborted) controller.enqueue({ type: "error", errorText: "Connection dropped. Try again." });
          }
          controller.close();
        },
        cancel() {
          void reader.cancel();
        },
      });
    },
    reconnectToStream: () => Promise.resolve(null),
  };
}

export const ASK_NOW = "np.ask.now";
