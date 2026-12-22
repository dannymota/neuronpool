import { COORDINATOR_ID } from "@neuronpool/shared";
import { askPrice, getModel, priceForModel } from "../../catalog";
import { randomId } from "../../crypto";
import { abandonJob, effectiveMaxTokens, releaseReserve, reserveJob, settleJob } from "../../billing/metering";
import { usualTokens } from "../../billing/token-count";
import { estPromptTokens } from "../../http";
import { log } from "../../log";
import type { NeuronpoolStore } from "../../storage/store";
import type { Account, Bindings, ChatRequest, FederationPeer } from "../../types";
import { outsideFetch } from "../../outside";
import { loadPeerSummary, peerIsWhoItWas } from "./peers";
import { summaryAdvertisesModel } from "./summary";

export const FEDERATION_HEADER = "X-NeuronPool-Federation";

export type FederationFetch = (input: string, init?: RequestInit) => Promise<Response>;

function federationBearer(env: Pick<Bindings, "FEDERATION_KEY">, peer: FederationPeer): string | null {
  return peer.federation_key || env.FEDERATION_KEY || null;
}

export async function findPeerForModel(store: NeuronpoolStore, modelId: string): Promise<FederationPeer | null> {
  const peers = await store.listFederationPeers();
  for (const peer of peers) {
    if (!peerIsWhoItWas(peer)) continue;
    const summary = await loadPeerSummary(store, peer.id);
    if (summary && summaryAdvertisesModel(summary, modelId)) return peer;
  }
  return null;
}

function usageFromBody(value: unknown): { prompt_tokens: number; completion_tokens: number } {
  const rec = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  const usage = rec.usage && typeof rec.usage === "object" ? (rec.usage as Record<string, unknown>) : {};
  const prompt = Number(usage.prompt_tokens ?? 0);
  const completion = Number(usage.completion_tokens ?? 0);
  return {
    prompt_tokens: Number.isFinite(prompt) ? Math.max(0, Math.floor(prompt)) : 0,
    completion_tokens: Number.isFinite(completion) ? Math.max(0, Math.floor(completion)) : 0,
  };
}

type Usage = ReturnType<typeof usageFromBody>;

function readAnswer(collected: string): { usage: Usage | null; words: string } {
  let usage: Usage | null = null;
  const words: string[] = [];
  for (const line of collected.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed.slice(5));
    } catch {
      continue;
    }
    const told = usageFromBody(parsed);
    if (told.prompt_tokens || told.completion_tokens) usage = told;
    const choices = (parsed as { choices?: unknown } | null)?.choices;
    for (const choice of Array.isArray(choices) ? choices : []) {
      const delta = (choice as { delta?: { content?: unknown; reasoning_content?: unknown; tool_calls?: { function?: { name?: unknown; arguments?: unknown } }[] } } | null)?.delta;
      const calls = Array.isArray(delta?.tool_calls) ? delta.tool_calls : [];
      for (const said of [delta?.content, delta?.reasoning_content, ...calls.flatMap((call) => [call?.function?.name, call?.function?.arguments])]) if (typeof said === "string") words.push(said);
    }
  }
  return { usage, words: words.join("") };
}

const PEER_ANSWER_MS = 30 * 60_000;
const PEER_FIRST_REPLY_MS = 60_000;

type PeerAnswer = { store: NeuronpoolStore; peer: FederationPeer; jobId: string; modelId: string; limit: number; now: number };

export async function settleFederationJob(opts: PeerAnswer & { promptTokens: number; completionTokens: number }): Promise<{ jobId: string; gross: number; peerShare: number }> {
  const completionTokens = Math.min(opts.completionTokens, opts.limit);
  const done = await opts.store.updateJob(opts.jobId, { status: "completed", prompt_tokens: opts.promptTokens, completion_tokens: completionTokens, completed_at: opts.now }, opts.now, { unfinished: true });
  if (!done) return { jobId: opts.jobId, gross: 0, peerShare: 0 };
  const { gross } = await settleJob(opts.store, done, opts.now);
  const shareBps = Math.max(0, Math.min(10_000, opts.peer.share_bps ?? 8000));
  const peerShare = Math.floor((gross * shareBps) / 10_000);
  await opts.store.insertFederationSettlement({
    id: randomId(),
    peer_id: opts.peer.id,
    job_id: opts.jobId,
    model: opts.modelId,
    prompt_tokens: opts.promptTokens,
    completion_tokens: completionTokens,
    gross_microusd: gross,
    peer_share_microusd: peerShare,
    created_at: opts.now,
  });
  return { jobId: opts.jobId, gross, peerShare };
}

export async function proxyChatToPeer(opts: {
  store: NeuronpoolStore;
  env: Bindings;
  account: Account;
  request: ChatRequest;
  modelId: string;
  now: number;
  fetchImpl?: FederationFetch;
  reader?: AbortSignal;
  keep?: (work: Promise<unknown>) => void;
}): Promise<Response | null> {
  const { store, account, now } = opts;
  const peer = await findPeerForModel(store, opts.modelId);
  if (!peer) return null;
  const model = await getModel(store, opts.modelId);
  if (!model) return null;
  const limit = effectiveMaxTokens(opts.request.max_tokens);
  const jobId = randomId();
  if (!(await reserveJob(store, account, jobId, priceForModel(model, estPromptTokens(opts.request), limit), now))) return null;
  const giveBack = async (): Promise<null> => {
    await releaseReserve(store, account.id, jobId, now);
    return null;
  };

  const key = federationBearer(opts.env, peer);
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    [FEDERATION_HEADER]: COORDINATOR_ID,
    "X-NeuronPool-Coordinator": COORDINATOR_ID,
  };
  if (key) headers.Authorization = `Bearer ${key}`;

  const stop = new AbortController();
  let timer = setTimeout(() => stop.abort(), PEER_FIRST_REPLY_MS);
  let peerRes: Response;
  try {
    peerRes = await (opts.fetchImpl ?? outsideFetch(opts.env))(`${peer.url}/v1/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ ...opts.request, max_tokens: limit }),
      signal: stop.signal,
    });
  } catch {
    clearTimeout(timer);
    return giveBack();
  }
  clearTimeout(timer);
  if (!peerRes.ok) return giveBack();
  timer = setTimeout(() => stop.abort(), PEER_ANSWER_MS);

  const contentType = peerRes.headers.get("content-type") ?? "";
  const stream = Boolean(opts.request.stream) || contentType.includes("text/event-stream");
  const source = peerRes.body;
  if (stream && !source) return giveBack();

  try {
    await store.createJob({
      id: jobId,
      buyer_account_id: account.id,
      host_id: null,
      status: "running",
      model: opts.modelId,
      stream: stream ? 1 : 0,
      request_json: JSON.stringify({ model: opts.modelId, federated: true }),
      result_json: null,
      error: null,
      prompt_tokens: null,
      completion_tokens: null,
      gross_microusd: null,
      lease_expires_at: null,
      created_at: now,
      updated_at: now,
      completed_at: null,
      pool_id: null,
      billable: 1,
      ask_price: askPrice(model),
    });
  } catch {
    return giveBack();
  }
  const answer: PeerAnswer = { store, peer, jobId, modelId: opts.modelId, limit, now };
  const headersOut = new Headers(peerRes.headers);
  headersOut.set("Inference-Id", jobId);
  headersOut.set("X-NeuronPool-Coordinator", COORDINATOR_ID);
  headersOut.set("X-NeuronPool-Federation-Peer", peer.id);

  if (!stream || !source) {
    const body = await peerRes.json().then(
      (value) => (value && typeof value === "object" ? (value as Record<string, unknown>) : null),
      () => null,
    );
    clearTimeout(timer);
    if (!body) {
      await abandonJob(store, jobId, "peer_bad_reply", now);
      return null;
    }
    const usage = usageFromBody(body);
    await settleFederationJob({ ...answer, promptTokens: usage.prompt_tokens, completionTokens: usage.completion_tokens });
    return new Response(JSON.stringify(body), { status: peerRes.status, headers: headersOut });
  }

  let collected = "";
  let ended = false;
  const decoder = new TextDecoder();
  const reader = source.getReader();
  const end = async (how: "finished" | "left" | "broken"): Promise<void> => {
    if (ended) return;
    ended = true;
    clearTimeout(timer);
    collected += decoder.decode();
    if (how === "left") {
      stop.abort();
      void reader.cancel().catch(() => undefined);
    }
    try {
      const { usage, words } = readAnswer(collected);
      if (how === "broken" || (!usage && !words)) await abandonJob(store, jobId, how === "left" ? "reader_left" : "peer_bad_reply", now);
      else await settleFederationJob({ ...answer, promptTokens: usage?.prompt_tokens ?? estPromptTokens(opts.request), completionTokens: usage?.completion_tokens ?? usualTokens(words) });
    } catch (error) {
      log("error", "federation.settle_failed", { job_id: jobId, error: String(error) });
    }
  };
  const leave = () => {
    const work = end("left");
    opts.keep?.(work);
    return work;
  };
  const passed = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (!done) {
          collected += decoder.decode(value, { stream: true });
          controller.enqueue(value);
          return;
        }
        await end("finished");
        controller.close();
      } catch (error) {
        await end("broken");
        controller.error(error);
      }
    },
    cancel: leave,
  });
  if (opts.reader?.aborted) void leave();
  else opts.reader?.addEventListener("abort", () => void leave(), { once: true });
  return new Response(passed, { status: peerRes.status, headers: headersOut });
}
