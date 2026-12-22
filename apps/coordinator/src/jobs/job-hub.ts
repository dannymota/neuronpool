import { ANSWER_TROUBLES, COORDINATOR_ID, LINE_RETURN_MS, PHASE0_MODEL_ID, REFUSALS, refusalOf, SSE_KEEPALIVE_MS, thoughtIn, type LineNews, type LinePiece, isSealedEnvelope, placeOf, type PlacesTaken, type SealedEnvelope, takePlace } from "@neuronpool/shared";
import { messageOf, withCounts, type Counts } from "../billing/token-count";
import { dropCoordinatorChannel, hasCoordinatorChannel, openWithCoordinatorChannel, proofString } from "./seal";

export type JobWaitOptions = { includeUsage?: boolean; model?: string; locationHint?: DurableObjectLocationHint; reader?: AbortSignal; unreadable?: () => Promise<unknown>; counting?: Counting };

export type Counting = { check(result: unknown, said: string | null, told: Counts): Counts; done(): Promise<unknown>; left(heard: string): void };

export type FirstEvent = "chunk" | "completed" | "failed" | "timeout";

const GAVE_UP = new Set(["host_failed", "no_failover_host", "host_lost"]);

export type EndEvent = "done" | "expired" | "failed" | "lost" | "going" | "open" | "quiet";

export type LineAbout = { job: string; host: string; attempt: number; counts: boolean; stopAt: number };

export type AnswerLine = { tell(news: LineNews): void; close(): void };

export type LineEar = { hear(piece: LinePiece): Promise<Heard>; lost(): void };

export type JobHub = {
  wait(jobId: string, stream: boolean, timeoutMs: number, opts?: JobWaitOptions): Promise<Response>;
  push(jobId: string, content: string, sealed?: SealedEnvelope, attempt?: number, piece?: number): Promise<Heard>;
  complete(jobId: string, result: unknown, sealed?: SealedEnvelope, pieces?: number, attempt?: number, counts?: Counts): Promise<void>;
  fail(jobId: string, error: string, terminal?: boolean): Promise<void>;
  watchFirst(jobId: string, timeoutMs: number): Promise<FirstEvent>;
  watchEnd(jobId: string, timeoutMs: number): Promise<EndEvent>;
  said(jobId: string): Promise<string | null>;
  letGo(jobId: string, attempt: number, unlessSpoken?: boolean): Promise<boolean>;
  connect?(jobId: string, request: Request, about: LineAbout): Promise<Response>;
};

export type MemoryJobHubOptions = { relay?: boolean };

export type PushedItem = { frame: string; words: string } | { sealed: SealedEnvelope };

type Room = {
  items: PushedItem[];
  status: "open" | "completed" | "failed";
  result?: unknown;
  sealedResult?: SealedEnvelope;
  signature?: string;
  error?: string;
  refused?: string;
  includeUsage: boolean;
  model?: string;
  waiters: Array<(res: Response) => void>;
  streamControllers: ReadableStreamDefaultController<Uint8Array>[];
  firstWaiters: Array<(event: FirstEvent) => void>;
  holders: Array<() => void>;
  heard?: boolean;
  signs: number;
  sent: number;
  clocks: Map<ReadableStreamDefaultController<Uint8Array>, { arm: () => void; cancel: () => void }>;
  stickyFirst?: FirstEvent;
  unread?: boolean;
  spoke?: boolean;
  begun?: boolean;
  line: AnswerLine | null;
  speaker: { host: string; attempt: number; pieces: number } | null;
  past: number;
  turn: number;
  turnFrom: number;
  places: PlacesTaken;
  returning?: ReturnType<typeof setTimeout>;
  endWaiters: Array<(event: EndEvent) => void>;
  ended?: "done" | "expired" | "failed" | "lost";
  lastWords?: { pieces: number; heard: () => void };
  followed?: boolean;
  attestation?: string | null;
  counts?: Counts;
  counting?: Counting;
};

export type Heard = { unread: boolean; first: boolean };

const encoder = new TextEncoder();

export const INFERENCE_ID_HEADER = "Inference-Id";

export const TRUST_HOST_HEADER = "X-NeuronPool-Host";
export const TRUST_LEVEL_HEADER = "X-NeuronPool-Trust";
export const TRUST_POOL_HEADER = "X-NeuronPool-Pool";
export const TRUST_COORDINATOR_HEADER = "X-NeuronPool-Coordinator";
export const TRUST_ATTESTATION_HEADER = "X-NeuronPool-Attestation";

export function withInferenceId(res: Response, jobId: string): Response {
  const headers = new Headers(res.headers);
  headers.set(INFERENCE_ID_HEADER, jobId);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

export type TrustResponseHeaders = {
  hostPseudonym?: string | null;
  trust?: string | null;
  poolId?: string | null;
  attestation?: string | null;
};

export async function hostPseudonym(hostId: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(hostId));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 12);
}

export function withTrustHeaders(res: Response, fields: TrustResponseHeaders = {}): Response {
  const headers = new Headers(res.headers);
  headers.set(TRUST_COORDINATOR_HEADER, COORDINATOR_ID);
  if (fields.hostPseudonym) headers.set(TRUST_HOST_HEADER, fields.hostPseudonym);
  if (fields.trust) headers.set(TRUST_LEVEL_HEADER, fields.trust);
  if (fields.poolId) headers.set(TRUST_POOL_HEADER, fields.poolId);
  const proof = proofString(fields.attestation);
  if (proof) headers.set(TRUST_ATTESTATION_HEADER, proof);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}

function withJobWaitHeaders(res: Response, jobId: string, fields?: TrustResponseHeaders): Response {
  return withTrustHeaders(withInferenceId(res, jobId), fields);
}

export function stripAttestation(result: unknown): { body: unknown; attestation: string | null } {
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    return { body: result, attestation: null };
  }
  const rec = result as Record<string, unknown>;
  if (rec.commitment === undefined && rec.attestation === undefined) return { body: result, attestation: null };
  const { commitment, attestation, ...rest } = rec;
  return { body: rest, attestation: proofString(attestation) ?? proofString(commitment) };
}

function sseData(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function tokenFrame(jobId: string, content: string, model?: string): string {
  return sseData({
    id: jobId,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: model && model.length > 0 ? model : PHASE0_MODEL_ID,
    choices: [{ index: 0, delta: { content }, finish_reason: null }],
  });
}

function pieceFrame(jobId: string, piece: string, model?: string): string {
  const thought = thoughtIn(piece);
  return thought === null ? tokenFrame(jobId, piece, model) : thinkingFrame(jobId, thought, model);
}

function thinkingFrame(jobId: string, thought: string, model?: string): string {
  return sseData({
    id: jobId,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: model && model.length > 0 ? model : PHASE0_MODEL_ID,
    choices: [{ index: 0, delta: { reasoning_content: thought }, finish_reason: null }],
  });
}

const wordsAmong = (pieces: readonly string[]) => pieces.filter((piece) => thoughtIn(piece) === null).join("");
const thoughtsAmong = (pieces: readonly string[]) => pieces.map((piece) => thoughtIn(piece) ?? "").join("");

function roleFrame(jobId: string, model?: string): string {
  return sseData({
    id: jobId,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: model && model.length > 0 ? model : PHASE0_MODEL_ID,
    choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
  });
}

function finishFrame(jobId: string, result: unknown, signed: boolean): string {
  const proof = signed ? proofString((result as { attestation?: unknown } | null)?.attestation) : null;
  const rec = result as { model?: unknown; choices?: Array<{ finish_reason?: string | null }> } | undefined;
  const reason = rec?.choices?.[0]?.finish_reason;
  return sseData({
    id: jobId,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: typeof rec?.model === "string" ? rec.model : PHASE0_MODEL_ID,
    choices: [{ index: 0, delta: {}, finish_reason: typeof reason === "string" && reason.length > 0 ? reason : "stop" }],
    ...(proof ? { attestation: proof } : {}),
  });
}

function restOfThought(result: unknown, heard: string): string {
  const thought = messageOf(result)?.reasoning_content;
  if (typeof thought !== "string") return "";
  if (thought.startsWith(heard)) return thought.slice(heard.length);
  return heard ? "" : thought;
}

function toolCallsFrame(jobId: string, result: unknown): string | null {
  const rec = result as {
    model?: unknown;
    choices?: Array<{ message?: { tool_calls?: Array<Record<string, unknown>> } }>;
  } | undefined;
  const toolCalls = rec?.choices?.[0]?.message?.tool_calls;
  if (!Array.isArray(toolCalls) || toolCalls.length === 0) return null;
  return sseData({
    id: jobId,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: typeof rec?.model === "string" ? rec.model : PHASE0_MODEL_ID,
    choices: [
      {
        index: 0,
        delta: { tool_calls: toolCalls.map((tc, index) => ({ ...tc, index })) },
        finish_reason: null,
      },
    ],
  });
}

function resultStreamFrames(jobId: string, result: unknown, includeUsage: boolean, heard: string | null): string[] {
  const frames: string[] = [];
  const tools = toolCallsFrame(jobId, result);
  if (tools) frames.push(tools);
  frames.push(finishFrame(jobId, result, heard !== null && heard === answerText(result)));
  if (includeUsage) {
    const usage = usageFrameFor(jobId, result);
    if (usage) frames.push(usage);
  }
  return frames;
}

function usageFrameFor(jobId: string, result: unknown): string | null {
  const r = result as { model?: unknown; usage?: unknown } | undefined;
  const usage = r?.usage;
  if (!usage || typeof usage !== "object") return null;
  return sseData({
    id: jobId,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: typeof r?.model === "string" ? r.model : PHASE0_MODEL_ID,
    choices: [],
    usage,
  });
}

function relayChunkFrame(sealed: SealedEnvelope): string {
  return sseData({ np_seal: { kind: "chunk", sealed } });
}
function relayResultFrame(sealed: SealedEnvelope, spoken: number, counts?: Counts): string {
  return sseData({ np_seal: { kind: "result", sealed, spoken, counts } });
}

function counted(result: unknown, said: string | null, told: unknown, counting?: Counting): unknown {
  const { prompt, completion } = (told ?? {}) as Partial<Counts>;
  if (!counting || typeof prompt !== "number" || typeof completion !== "number") return result;
  return withCounts(result, counting.check(result, said, { prompt, completion }));
}

export function asRead(result: unknown): unknown {
  const answer = result as { choices?: Array<{ message?: { content?: unknown; tool_calls?: unknown } }> } | null | undefined;
  const calls = answer?.choices?.[0]?.message;
  if (calls?.content !== "" || !Array.isArray(calls.tool_calls) || calls.tool_calls.length === 0) return result;
  return { ...answer, choices: answer!.choices!.map((choice, at) => (at === 0 ? { ...choice, message: { ...choice.message, content: null } } : choice)) };
}

function answerText(result: unknown): unknown {
  return (result as { choices?: Array<{ message?: { content?: unknown } }> } | null)?.choices?.[0]?.message?.content;
}

function startTurn(room: Room, attempt: number): void {
  if (attempt <= room.turn) return;
  room.turn = attempt;
  room.begun = false;
  room.sent = 0;
  room.turnFrom = room.items.length;
  room.past = Math.max(room.past, attempt - 1);
}

export function missingTail(result: unknown, own: string | null): string {
  const content = answerText(result);
  if (typeof content !== "string" || own === null || !content.startsWith(own)) return "";
  return content.slice(own.length);
}

export class MemoryJobHub implements JobHub {
  private rooms = new Map<string, Room>();

  constructor(private opts: MemoryJobHubOptions = {}) {}

  private room(id: string): Room {
    let r = this.rooms.get(id);
    if (!r) {
      r = {
        items: [],
        signs: 0,
        sent: 0,
        status: "open",
        includeUsage: false,
        waiters: [],
        streamControllers: [],
        firstWaiters: [],
        holders: [],
        clocks: new Map(),
        line: null,
        speaker: null,
        past: -1,
        turn: -1,
        turnFrom: 0,
        places: new Map(),
        endWaiters: [],
      };
      this.rooms.set(id, r);
    }
    return r;
  }

  private frameFor(jobId: string, item: PushedItem): string | null {
    if ("frame" in item) return item.frame;
    if (this.opts.relay) return relayChunkFrame(item.sealed);
    const token = openWithCoordinatorChannel(jobId, item.sealed);
    return token == null ? null : pieceFrame(jobId, token, this.room(jobId).model);
  }

  private takes(jobId: string, room: Room, sealed: SealedEnvelope): boolean {
    if (placeOf(sealed) !== null && !this.opts.relay && openWithCoordinatorChannel(jobId, sealed) === null) return false;
    return takePlace(room.places, sealed);
  }

  private decryptResult(jobId: string, sealed: SealedEnvelope): unknown {
    const plaintext = openWithCoordinatorChannel(jobId, sealed);
    if (plaintext == null) return CLOSED_ANSWER;
    try {
      return JSON.parse(plaintext);
    } catch {
      return CLOSED_ANSWER;
    }
  }

  private completedBody(jobId: string, room: Room): unknown {
    let body: unknown;
    if (room.sealedResult) {
      body = this.opts.relay ? { np_seal: { kind: "result", sealed: room.sealedResult, counts: room.counts } } : counted(this.decryptResult(jobId, room.sealedResult), null, room.counts, room.counting);
    } else {
      body = room.result;
    }
    const stripped = stripAttestation(body);
    if (stripped.attestation) room.attestation = stripped.attestation;
    return stripped.body;
  }

  private notifyFirst(room: Room, event: FirstEvent): void {
    room.stickyFirst = event;
    const waiters = room.firstWaiters;
    room.firstWaiters = [];
    for (const w of waiters) w(event);
  }

  private release(room: Room): void {
    const holders = room.holders;
    room.holders = [];
    for (const go of holders) go();
  }

  private held(room: Room, reader?: AbortSignal): Promise<void> {
    if (room.status !== "open" || room.heard) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, FIRST_HOLD_MS);
      const go = () => {
        clearTimeout(timer);
        resolve();
      };
      room.holders.push(go);
      reader?.addEventListener("abort", go, { once: true });
    });
  }

  private clearKeepAlives(room: Room): void {
    for (const clock of room.clocks.values()) clock.cancel();
    room.clocks.clear();
  }

  private dropReader(room: Room, controller: ReadableStreamDefaultController<Uint8Array>): void {
    room.clocks.get(controller)?.cancel();
    room.clocks.delete(controller);
    room.streamControllers = room.streamControllers.filter((c) => c !== controller);
  }

  private terminalFrames(jobId: string, room: Room): string[] {
    if (this.opts.relay && room.sealedResult) {
      return [relayResultFrame(room.sealedResult, room.items.length - room.turnFrom, room.counts), "data: [DONE]\n\n"];
    }
    const opened = room.sealedResult ? this.decryptResult(jobId, room.sealedResult) : room.signature ? { ...(room.result as object), attestation: room.signature } : room.result;
    const pieces = piecesOf(jobId, room.items.slice(room.turnFrom));
    const own = pieces && wordsAmong(pieces);
    const tail = missingTail(opened, own);
    const result = room.sealedResult ? counted(opened, own === null ? null : own + tail, room.counts, room.counting) : opened;
    const thought = restOfThought(result, thoughtsAmong(pieces ?? []));
    const frames = [...(thought ? [thinkingFrame(jobId, thought, room.model)] : []), ...(tail ? [tokenFrame(jobId, tail, room.model)] : [])];
    frames.push(...resultStreamFrames(jobId, result, room.includeUsage, own === null || room.turnFrom > 0 ? null : own + tail));
    frames.push("data: [DONE]\n\n");
    return frames;
  }

  async wait(jobId: string, stream: boolean, timeoutMs: number, opts?: JobWaitOptions): Promise<Response> {
    const room = this.room(jobId);
    if (opts?.includeUsage) room.includeUsage = true;
    if (opts?.model) room.model = opts.model;
    if (opts?.counting) room.counting = opts.counting;
    if (!stream) {
      return await new Promise<Response>((resolve) => {
        const finish = (res: Response) => resolve(withJobWaitHeaders(res, jobId, { attestation: room.attestation }));
        const settleNow = (): boolean => {
          if (room.status === "completed") {
            finish(Response.json(asRead(this.completedBody(jobId, room))));
            return true;
          }
          if (room.status === "failed") {
            finish(jsonError(room.error ?? "job_failed"));
            return true;
          }
          return false;
        };
        if (settleNow()) return;
        const began = Date.now();
        let timer: ReturnType<typeof setTimeout>;
        let signs = room.signs;
        const check = () => {
          const working = room.line !== null || room.signs > signs;
          signs = room.signs;
          if (working && Date.now() - began < LONGEST_ANSWER_MS) timer = setTimeout(check, timeoutMs);
          else {
            this.end(room, "expired");
            finish(jsonError("job_timeout", 504));
          }
        };
        timer = setTimeout(check, timeoutMs);
        const waiter = (res: Response) => {
          clearTimeout(timer);
          opts?.reader?.removeEventListener("abort", left);
          finish(res);
        };
        const left = () => {
          clearTimeout(timer);
          room.waiters = room.waiters.filter((one) => one !== waiter);
          if (room.waiters.length === 0 && room.streamControllers.length === 0 && room.status === "open") {
            room.unread = true;
            room.line?.tell({ stop: true });
            this.end(room, "done");
          }
          finish(jsonError(READER_LEFT, 499));
        };
        room.waiters.push(waiter);
        if (settleNow()) return clearTimeout(timer);
        opts?.reader?.addEventListener("abort", left, { once: true });
        if (opts?.reader?.aborted) left();
      });
    }

    await this.held(room, opts?.reader);
    if (room.status === "failed" && !room.heard) return withJobWaitHeaders(jsonError(room.error ?? "job_failed", GAVE_UP_STATUS[room.error ?? ""] ?? 502), jobId, { attestation: room.attestation });
    room.unread = false;
    let leave = () => {};
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        leave = () => {
          this.dropReader(room, controller);
          if (room.streamControllers.length > 0 || room.status !== "open") return;
          room.unread = true;
          room.line?.tell({ stop: true });
          this.end(room, "done");
        };
        if (!this.opts.relay) controller.enqueue(encoder.encode(roleFrame(jobId, room.model)));
        for (const item of room.items) {
          const frame = this.frameFor(jobId, item);
          if (frame) controller.enqueue(encoder.encode(frame));
        }
        if (room.status === "completed") {
          for (const frame of this.terminalFrames(jobId, room)) controller.enqueue(encoder.encode(frame));
          controller.close();
          return;
        }
        if (room.status === "failed") {
          controller.enqueue(encoder.encode(sseData(errorBody(room.error ?? "job_failed"))));
          controller.close();
          return;
        }
        room.streamControllers.push(controller);
        const ping = setInterval(() => {
          try {
            controller.enqueue(encoder.encode(": ping\n\n"));
          } catch {
            clearInterval(ping);
          }
        }, SSE_KEEPALIVE_MS);
        let timer: ReturnType<typeof setTimeout> | undefined;
        const began = Date.now();
        const clock = {
          cancel: () => {
            clearInterval(ping);
            clearTimeout(timer);
          },
          arm: () => {
            clearTimeout(timer);
            timer = setTimeout(() => {
              if (room.line && Date.now() - began < LONGEST_ANSWER_MS) return clock.arm();
              this.dropReader(room, controller);
              if (room.streamControllers.length === 0) this.end(room, "expired");
              try {
                controller.enqueue(encoder.encode(sseData(errorBody("job_timeout"))));
                controller.close();
              } catch {
              }
            }, Math.max(0, Math.min(timeoutMs, began + LONGEST_ANSWER_MS - Date.now())));
          },
        };
        room.clocks.set(controller, clock);
        clock.arm();
        opts?.reader?.addEventListener("abort", leave, { once: true });
        if (opts?.reader?.aborted) leave();
      },
      cancel: () => leave(),
    });
    return withJobWaitHeaders(
      new Response(body, {
        headers: {
          "Content-Type": "text/event-stream",
          "X-Accel-Buffering": "no",
          "Cache-Control": "no-cache",
        },
      }),
      jobId,
    );
  }

  async push(jobId: string, content: string, sealed?: SealedEnvelope, attempt?: number, piece?: number): Promise<Heard> {
    const room = this.room(jobId);
    if (attempt !== undefined && attempt <= room.past) return { unread: false, first: false };
    if (attempt !== undefined) startTurn(room, attempt);
    if (piece !== undefined && piece < room.sent) return { unread: room.unread === true, first: false };
    if (piece !== undefined) room.sent = piece + 1;
    room.begun = true;
    room.heard = true;
    room.signs += 1;
    this.release(room);
    for (const clock of room.clocks.values()) clock.arm();
    if (!sealed && content === "") {
      if (room.status === "open") this.notifyFirst(room, "chunk");
      return { unread: room.unread === true, first: false };
    }
    if (sealed && !this.takes(jobId, room, sealed)) return { unread: room.unread === true, first: false };
    const item: PushedItem = sealed ? { sealed } : { frame: pieceFrame(jobId, content, room.model), words: content };
    room.items.push(item);
    this.notifyFirst(room, "chunk");
    const frame = this.frameFor(jobId, item);
    for (const c of frame ? room.streamControllers : []) {
      try {
        c.enqueue(encoder.encode(frame!));
      } catch {
      }
    }
    const first = !room.spoke && (sealed !== undefined || content !== "");
    if (first) room.spoke = true;
    return { unread: room.unread === true, first };
  }

  private allHeard(room: Room, pieces: number): Promise<void> {
    if (!room.speaker || room.speaker.pieces >= pieces) return Promise.resolve();
    return new Promise((resolve) => {
      const limit = setTimeout(resolve, LAST_WORDS_MS);
      room.lastWords = { pieces, heard: () => (clearTimeout(limit), resolve()) };
    });
  }

  async complete(jobId: string, result: unknown, sealed?: SealedEnvelope, pieces = 0, attempt?: number, counts?: Counts): Promise<void> {
    const room = this.room(jobId);
    if (attempt !== undefined) startTurn(room, attempt);
    if (room.speaker && room.speaker.pieces < pieces) await this.allHeard(room, pieces);
    room.status = "completed";
    this.release(room);
    this.end(room, "done");
    room.counts = counts;
    if (sealed) room.sealedResult = sealed;
    else {
      const stripped = stripAttestation(result);
      room.result = stripped.body;
      if (stripped.attestation) room.attestation = stripped.attestation;
      room.signature = proofString((result as { attestation?: unknown } | null)?.attestation) ?? undefined;
    }
    this.notifyFirst(room, "completed");
    this.clearKeepAlives(room);
    for (const c of room.streamControllers) {
      try {
        for (const frame of this.terminalFrames(jobId, room)) c.enqueue(encoder.encode(frame));
        c.close();
      } catch {
      }
    }
    room.streamControllers = [];
    const res = Response.json(asRead(this.completedBody(jobId, room)));
    for (const w of room.waiters) w(res);
    room.waiters = [];
    if (!this.opts.relay) dropCoordinatorChannel(jobId);
  }

  async fail(jobId: string, error: string, terminal = false): Promise<void> {
    const room = this.room(jobId);
    const preToken = room.items.length === 0 && room.status === "open";
    if (refusalOf(error)) room.refused = error;
    if (!terminal && !room.refused && (preToken || room.followed)) {
      clearTimeout(room.returning);
      const spoke = room.line !== null || room.begun === true;
      room.line = null;
      this.notifyFirst(room, "failed");
      if (!preToken || spoke) this.end(room, "failed");
      return;
    }
    room.status = "failed";
    room.error = room.refused && GAVE_UP.has(error) ? room.refused : error;
    this.release(room);
    this.end(room, "done");
    this.notifyFirst(room, "failed");
    this.clearKeepAlives(room);
    for (const c of room.streamControllers) {
      try {
        c.enqueue(encoder.encode(sseData(errorBody(room.error))));
        c.close();
      } catch {
      }
    }
    room.streamControllers = [];
    const res = jsonError(room.error);
    for (const w of room.waiters) w(res);
    room.waiters = [];
    if (!this.opts.relay) dropCoordinatorChannel(jobId);
  }

  async watchFirst(jobId: string, timeoutMs: number): Promise<FirstEvent> {
    const room = this.room(jobId);
    room.followed = true;
    if (room.items.length > 0) return "chunk";
    if (room.status === "completed") return "completed";
    if (room.status === "failed") return "failed";
    if (room.stickyFirst) {
      const ev = room.stickyFirst;
      room.stickyFirst = undefined;
      return ev;
    }
    return await new Promise<FirstEvent>((resolve) => {
      let settled = false;
      const finish = (event: FirstEvent) => {
        if (settled) return;
        settled = true;
        resolve(event);
      };
      const waiter = (event: FirstEvent) => {
        room.stickyFirst = undefined;
        clearTimeout(timer);
        finish(event);
      };
      const timer = setTimeout(() => {
        room.firstWaiters = room.firstWaiters.filter((w) => w !== waiter);
        finish("timeout");
      }, timeoutMs);
      room.firstWaiters.push(waiter);
    });
  }

  private end(room: Room, event: "done" | "expired" | "failed" | "lost"): void {
    if (room.ended === "done" || room.ended === "expired") return;
    room.ended = event;
    const waiters = room.endWaiters;
    room.endWaiters = [];
    for (const tell of waiters) tell(event);
  }

  async watchEnd(jobId: string, timeoutMs: number): Promise<EndEvent> {
    const room = this.room(jobId);
    room.followed = true;
    if (room.ended) {
      const event = room.ended;
      if (event !== "done" && event !== "expired") room.ended = undefined;
      return event;
    }
    return new Promise<EndEvent>((resolve) => {
      const tell = (event: EndEvent) => {
        clearTimeout(timer);
        if (event !== "done" && event !== "expired") room.ended = undefined;
        resolve(event);
      };
      const signs = room.signs;
      const timer = setTimeout(() => {
        room.endWaiters = room.endWaiters.filter((waiter) => waiter !== tell);
        resolve(room.signs > signs ? "going" : room.line ? "open" : "quiet");
      }, timeoutMs);
      room.endWaiters.push(tell);
    });
  }

  pushed(jobId: string): PushedItem[] {
    return this.room(jobId).items;
  }

  async said(jobId: string): Promise<string | null> {
    return wordsOf(jobId, this.pushed(jobId));
  }

  async letGo(jobId: string, attempt: number, unlessSpoken = false): Promise<boolean> {
    const room = this.room(jobId);
    if (unlessSpoken && room.spoke) return false;
    room.past = Math.max(room.past, attempt);
    clearTimeout(room.returning);
    const line = room.line;
    room.line = null;
    line?.close();
    return true;
  }

  connectLine(jobId: string, line: AnswerLine, about: LineAbout): LineEar {
    const room = this.room(jobId);
    if (about.attempt <= room.past) {
      line.close();
      return { hear: async () => ({ unread: false, first: false }), lost: () => {} };
    }
    startTurn(room, about.attempt);
    const before = room.line;
    room.line = line;
    before?.close();
    clearTimeout(room.returning);
    if (room.ended !== "done" && room.ended !== "expired") room.ended = undefined;
    if (room.speaker?.host !== about.host || room.speaker.attempt !== about.attempt) room.speaker = { host: about.host, attempt: about.attempt, pieces: 0 };
    const speaker = room.speaker;
    line.tell({ from: speaker.pieces });
    if (about.counts) {
      room.begun = true;
      this.notifyFirst(room, "chunk");
    }
    return {
      hear: async (piece) => {
        if (room.line !== line || room.status !== "open") return { unread: false, first: false };
        speaker.pieces += 1;
        const heard = "sealed" in piece ? await this.push(jobId, "", piece.sealed) : await this.push(jobId, piece.words);
        if (room.lastWords && speaker.pieces >= room.lastWords.pieces) room.lastWords.heard();
        if (heard.unread || (about.stopAt > 0 && Date.now() >= about.stopAt)) line.tell({ stop: true });
        return heard;
      },
      lost: () => {
        if (room.line !== line) return;
        room.line = null;
        if (room.status !== "open") return;
        room.returning = setTimeout(() => this.end(room, "lost"), LINE_RETURN_MS);
      },
    };
  }
}

function openInPlace(jobId: string, sealed: SealedEnvelope, places: PlacesTaken): string | null {
  const piece = openWithCoordinatorChannel(jobId, sealed);
  return piece === null || takePlace(places, sealed) ? piece : "";
}

function piecesOf(jobId: string, items: PushedItem[]): string[] | null {
  const places: PlacesTaken = new Map();
  const pieces = items.map((item) => ("sealed" in item ? openInPlace(jobId, item.sealed, places) : item.words));
  return pieces.some((piece) => piece === null) ? null : (pieces as string[]);
}

export function wordsOf(jobId: string, items: PushedItem[]): string | null {
  const pieces = piecesOf(jobId, items);
  return pieces && wordsAmong(pieces);
}

const LONGEST_ANSWER_MS = 30 * 60_000;
export const ANSWER_STOP_MS = LONGEST_ANSWER_MS - 2 * 60_000;
const FIRST_HOLD_MS = 2_000;
const GAVE_UP_STATUS: Record<string, number> = { job_timeout: 504, ttft_timeout: 504, host_paused: 503, host_barred: 503 };
const LAST_WORDS_MS = 2_000;

function errorBody(message: string): { error: { message: string; type: string; code?: string } } {
  const refusal = refusalOf(message);
  if (refusal) return { error: { message: REFUSALS[refusal], type: "invalid_request_error", code: refusal } };
  return { error: { message: ANSWER_TROUBLES[message] ?? ANSWER_TROUBLES.job_failed!, type: "server_error", code: /^[a-z_]{1,40}$/.test(message) ? message : "job_failed" } };
}

export const READER_LEFT = "reader_left";

function jsonError(message: string, status = 502): Response {
  return Response.json(errorBody(message), { status: refusalOf(message) ? 400 : status });
}

type Closed = { seen: boolean; places: PlacesTaken; starts: Map<string, number> };

function ownPieces(result: SealedEnvelope, spoken: unknown, told?: Array<string | null>, closed?: Closed): Array<string | null> | null {
  if (!told) return null;
  if (closed && placeOf(result) !== null) return told.slice(closed.starts.get(result.epk) ?? told.length);
  return typeof spoken === "number" && spoken <= told.length ? told.slice(told.length - spoken) : null;
}

export function decodeRelayFrames(jobId: string, frameText: string, includeUsage: boolean, model?: string, told?: Array<string | null>, closed?: Closed, counting?: Counting): string[] {
  const trimmed = frameText.trim();
  if (trimmed.startsWith(":")) {
    return [frameText.endsWith("\n\n") ? frameText : `${trimmed}\n\n`];
  }
  if (!trimmed.startsWith("data:")) return trimmed ? [`${trimmed}\n\n`] : [];
  const data = trimmed.slice(5).trim();
  if (data === "[DONE]") return ["data: [DONE]\n\n"];
  if (!data.includes('"np_seal"')) return [`data: ${data}\n\n`];
  let json: { np_seal?: { kind?: string; sealed?: unknown; spoken?: unknown; counts?: unknown } };
  try {
    json = JSON.parse(data);
  } catch {
    return [`data: ${data}\n\n`];
  }
  const np = json.np_seal;
  if (np && np.kind === "chunk" && isSealedEnvelope(np.sealed)) {
    const token = openInPlace(jobId, np.sealed, closed?.places ?? new Map());
    if (closed && told && !closed.starts.has(np.sealed.epk)) closed.starts.set(np.sealed.epk, told.length);
    told?.push(token);
    if (token == null && closed) closed.seen = true;
    return token ? [pieceFrame(jobId, token, model)] : [];
  }
  if (np && np.kind === "result" && isSealedEnvelope(np.sealed)) {
    const plaintext = openWithCoordinatorChannel(jobId, np.sealed);
    try {
      if (plaintext == null) throw new Error("closed");
      const result = JSON.parse(plaintext);
      const own = ownPieces(np.sealed, np.spoken, told, closed);
      const heard = own && !own.includes(null) ? (own as string[]) : null;
      const said = heard && wordsAmong(heard);
      const thought = restOfThought(result, thoughtsAmong(heard ?? []));
      const tail = missingTail(result, said);
      return [...(thought ? [thinkingFrame(jobId, thought, model)] : []), ...(tail ? [tokenFrame(jobId, tail, model)] : []), ...resultStreamFrames(jobId, counted(result, said === null ? null : said + tail, np.counts, counting), includeUsage, said === null || own!.length !== told!.length ? null : said + tail)];
    } catch {
      if (closed) closed.seen = true;
      return [];
    }
  }
  return [`data: ${data}\n\n`];
}

const CLOSED_ANSWER = errorBody("seal_open_failed");

export function decodeRelayResultJson(jobId: string, body: unknown, counting?: Counting): unknown {
  const np = (body as { np_seal?: { kind?: string; sealed?: unknown; counts?: unknown } } | null)?.np_seal;
  if (np && np.kind === "result" && isSealedEnvelope(np.sealed)) {
    const plaintext = openWithCoordinatorChannel(jobId, np.sealed);
    if (plaintext == null) return CLOSED_ANSWER;
    try {
      return counted(JSON.parse(plaintext), null, np.counts, counting);
    } catch {
      return CLOSED_ANSWER;
    }
  }
  return body;
}

function relayStream(source: ReadableStream<Uint8Array>, stop: () => void, jobId: string, includeUsage: boolean, model?: string, unreadable?: () => Promise<unknown>, counting?: Counting): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  const decoder = new TextDecoder();
  const enc = new TextEncoder();
  const told: Array<string | null> = [];
  const closed: Closed = { seen: false, places: new Map(), starts: new Map() };
  let buffer = "";
  const giveUp = async (controller: ReadableStreamDefaultController<Uint8Array>) => {
    await unreadable?.().catch(() => undefined);
    dropCoordinatorChannel(jobId);
    controller.enqueue(enc.encode(sseData(CLOSED_ANSWER)));
    controller.close();
    stop();
    await reader.cancel().catch(() => {});
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(enc.encode(roleFrame(jobId, model)));
    },
    async pull(controller) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          if (buffer.trim()) for (const out of decodeRelayFrames(jobId, buffer, includeUsage, model, told, closed, counting)) controller.enqueue(enc.encode(out));
          if (closed.seen) return giveUp(controller);
          await counting?.done();
          dropCoordinatorChannel(jobId);
          controller.close();
          return;
        }
        buffer += decoder.decode(value, { stream: true });
        let wrote = false;
        let idx: number;
        while ((idx = buffer.indexOf("\n\n")) !== -1) {
          const frame = buffer.slice(0, idx + 2);
          buffer = buffer.slice(idx + 2);
          for (const out of decodeRelayFrames(jobId, frame, includeUsage, model, told, closed, counting)) {
            controller.enqueue(enc.encode(out));
            wrote = true;
          }
          if (closed.seen) return giveUp(controller);
        }
        if (wrote) return;
      }
    },
    async cancel(reason) {
      counting?.left(told.map((piece) => (piece === null ? "" : (thoughtIn(piece) ?? piece))).join(""));
      dropCoordinatorChannel(jobId);
      stop();
      await reader.cancel(reason).catch(() => {});
    },
  });
}

export async function readRelayed(res: Response, jobId: string, stream: boolean, stop: () => void, includeUsage: boolean, model?: string, unreadable?: () => Promise<unknown>, counting?: Counting): Promise<Response> {
  if (!stream && !hasCoordinatorChannel(jobId)) return withJobWaitHeaders(res, jobId);
  if (!stream) {
    const body = await res.json();
    const decoded = decodeRelayResultJson(jobId, body, counting);
    if (decoded === CLOSED_ANSWER) {
      await unreadable?.().catch(() => undefined);
      dropCoordinatorChannel(jobId);
      return withJobWaitHeaders(Response.json(CLOSED_ANSWER, { status: 502 }), jobId);
    }
    await counting?.done();
    const stripped = stripAttestation(decoded);
    if (res.status !== 504) dropCoordinatorChannel(jobId);
    return withJobWaitHeaders(Response.json(asRead(stripped.body), { status: res.status }), jobId, {
      attestation: stripped.attestation,
    });
  }
  if (!res.ok) {
    dropCoordinatorChannel(jobId);
    return withJobWaitHeaders(res, jobId);
  }
  const transformed = res.body ? relayStream(res.body, stop, jobId, includeUsage, model, unreadable, counting) : null;
  return withJobWaitHeaders(new Response(transformed, { status: res.status, headers: res.headers }), jobId);
}

const at = (jobId: string, action: string) => `https://job-bridge/${action}?job=${encodeURIComponent(jobId)}`;

export class DurableJobHub implements JobHub {
  constructor(private ns: DurableObjectNamespace) {}

  private stub(jobId: string, locationHint?: DurableObjectLocationHint) {
    const id = this.ns.idFromName(jobId);
    return locationHint ? this.ns.get(id, { locationHint }) : this.ns.get(id);
  }

  async wait(jobId: string, stream: boolean, timeoutMs: number, opts?: JobWaitOptions): Promise<Response> {
    const includeUsage = opts?.includeUsage ?? false;
    const model = opts?.model ? `&model=${encodeURIComponent(opts.model)}` : "";
    const leaving = new AbortController();
    opts?.reader?.addEventListener("abort", () => leaving.abort(), { once: true });
    if (opts?.reader?.aborted) leaving.abort();
    const res = await this.stub(jobId, opts?.locationHint)
      .fetch(`https://job-bridge/wait?job=${encodeURIComponent(jobId)}&stream=${stream ? "1" : "0"}&timeout=${timeoutMs}&include_usage=${includeUsage ? "1" : "0"}${model}`, { signal: leaving.signal })
      .catch((error) => {
        if (leaving.signal.aborted) return jsonError(READER_LEFT, 499);
        throw error;
      });
    if (res.status === 499) return withJobWaitHeaders(res, jobId);
    return readRelayed(res, jobId, stream, () => leaving.abort(), includeUsage, opts?.model, opts?.unreadable, opts?.counting);
  }

  async push(jobId: string, content: string, sealed?: SealedEnvelope, attempt?: number, piece?: number): Promise<Heard> {
    const res = await this.stub(jobId).fetch(at(jobId, "push"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...(sealed ? { sealed } : { content }), attempt, piece }),
    });
    const body = (await res.json()) as Partial<Heard>;
    return { unread: body.unread === true, first: body.first === true };
  }

  async complete(jobId: string, result: unknown, sealed?: SealedEnvelope, pieces = 0, attempt?: number, counts?: Counts): Promise<void> {
    await this.stub(jobId).fetch(at(jobId, "complete"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...(sealed ? { sealed } : { result }), pieces, attempt, counts }),
    });
  }

  async fail(jobId: string, error: string, terminal = false): Promise<void> {
    await this.stub(jobId).fetch(at(jobId, "fail"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ error, terminal }),
    });
  }

  async watchEnd(jobId: string, timeoutMs: number): Promise<EndEvent> {
    const res = await this.stub(jobId).fetch(`${at(jobId, "end")}&timeout=${timeoutMs}`);
    return ((await res.json()) as { event?: EndEvent }).event ?? "quiet";
  }

  async said(jobId: string): Promise<string | null> {
    const res = await this.stub(jobId).fetch(at(jobId, "said"));
    return wordsOf(jobId, ((await res.json()) as { items: PushedItem[] }).items);
  }

  async letGo(jobId: string, attempt: number, unlessSpoken = false): Promise<boolean> {
    const res = await this.stub(jobId).fetch(`${at(jobId, "let-go")}&attempt=${attempt}&unless_spoken=${unlessSpoken ? "1" : "0"}`, { method: "POST" });
    return ((await res.json()) as { released?: boolean }).released === true;
  }

  connect(jobId: string, request: Request, about: LineAbout): Promise<Response> {
    const query = new URLSearchParams({ job: about.job, host: about.host, counts: about.counts ? "1" : "0", stop_at: String(about.stopAt), attempt: String(about.attempt) });
    return this.stub(jobId).fetch(new Request(`https://job-bridge/line?${query}`, { headers: request.headers }));
  }

  async watchFirst(jobId: string, timeoutMs: number): Promise<FirstEvent> {
    const res = await this.stub(jobId).fetch(`${at(jobId, "watch")}&timeout=${timeoutMs}`);
    const body = (await res.json()) as { event?: FirstEvent };
    return body.event ?? "timeout";
  }
}

