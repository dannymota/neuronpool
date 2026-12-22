import type { Context } from "hono";
import { ANSWER_TROUBLES, REFUSALS, refusalOf } from "@neuronpool/shared";
import { abandonJob } from "../billing/metering";
import { getModel, hasModality, priceForAudioSeconds, priceForImages, type CatalogModality, type CatalogModel } from "../catalog";
import { randomId } from "../crypto";
import { incomingFile, filesFor, readFile, sendFile, type FileStore } from "../files";
import { MAX_SOUND_BYTES } from "../hardening";
import { usualSize } from "../models/bundles";
import { SOUND_UNREAD, waitWithFailover } from "../jobs/failover";
import { patiently } from "../jobs/patience";
import { dropVideoAsk, keepVideoAsk } from "../jobs/videos";
import { askerByKey, formBody, jsonBody, following, authorizeHostJob, type App, type AppDeps, type Vars } from "../http";
import { originOf } from "../pages/view";
import { questionRateLimit } from "../rate-limit";
import { soundLength } from "../sound-length";
import type { Account, ApiKey, Bindings, ChatRequest, Job } from "../types";
import { prepareRoutedLegacyJob, withLegacyHeaders } from "./legacy";

type Ctx = Context<{ Bindings: Bindings; Variables: Vars }>;

export const MEDIA_WAIT_MS = 10 * 60_000;
export const MEDIA_KEPT_MS = 60 * 60_000;
const MAX_FILES = 4;
const MAX_FILE_BYTES = 60 * 1024 * 1024;
const MAX_SPEECH_TEXT = 4096;
const MAX_PICTURE_TEXT = 4000;
const MAX_VOICE_NAME = 64;
const USUAL_VIDEO = { size: "832x480", seconds: 2 };
const MEDIA_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "audio/wav", "audio/mpeg", "video/webm", "video/mp4"]);
const JOB_ID = /^[0-9a-f-]{36}$/;

const mediaKey = (jobId: string, number: number) => `media/${jobId}/${number}`;
const soundKey = (id: string) => `media/sound/${id}`;

export type ImageGenerationsRequest = {
  model?: string;
  prompt?: string;
  n?: number;
  size?: string;
  response_format?: "url" | "b64_json";
  steps?: number;
  guidance?: number;
  seed?: number;
  negative_prompt?: string;
  output_format?: string;
};

const numberOf = (value: unknown): number | undefined => (typeof value === "number" ? value : undefined);

type Span = { from: number; to: number; whole?: boolean };

function outside(param: string, value: unknown, { from, to, whole = false }: Span): Trouble | null {
  if (value == null) return null;
  if (typeof value === "number" && value >= from && value <= to && (!whole || Number.isInteger(value))) return null;
  return { param, message: `${param} must be a ${whole ? "whole " : ""}number from ${from} to ${to.toLocaleString("en-US")}.` };
}

const STEPS: Span = { from: 1, to: 100, whole: true };
const GUIDANCE: Span = { from: 0, to: 30 };
const SEED: Span = { from: -1, to: 2 ** 31 - 1, whole: true };
const VIDEO_SECONDS: Span = { from: 0.5, to: 10 };
const SPEECH_SPEED: Span = { from: 0.25, to: 4 };
const PICTURE_FORMATS = ["png", "jpeg", "webp"];

function notOneOf(param: string, value: unknown, allowed: readonly string[], message: string): Trouble | null {
  return value == null || (typeof value === "string" && allowed.includes(value)) ? null : { param, message };
}

const SIDE_LEAST = 64;
const SIDE_MOST = 2048;
const SIDE_STEP = 16;

type Trouble = { param: string; message: string };

function sizeTrouble(size: unknown): Trouble | null {
  if (size == null || size === "auto") return null;
  const sides = typeof size === "string" ? /^(\d{2,4})x(\d{2,4})$/.exec(size)?.slice(1).map(Number) : undefined;
  const fits = sides?.every((side) => side >= SIDE_LEAST && side <= SIDE_MOST && side % SIDE_STEP === 0);
  return fits ? null : { param: "size", message: `size must be width x height, like 1024x1024, with each side from ${SIDE_LEAST} to ${SIDE_MOST} in steps of ${SIDE_STEP}.` };
}

function textTrouble(param: string, value: unknown): Trouble | null {
  if (value == null) return null;
  if (typeof value !== "string") return { param, message: `${param} must be text.` };
  return value.trim().length > MAX_PICTURE_TEXT ? { param, message: `The ${param} can be up to ${MAX_PICTURE_TEXT.toLocaleString("en-US")} characters.` } : null;
}

function drawingTrouble(body: Record<string, unknown>): Trouble | null {
  return (
    textTrouble("prompt", body.prompt) ??
    textTrouble("negative_prompt", body.negative_prompt) ??
    sizeTrouble(body.size) ??
    outside("steps", body.steps, STEPS) ??
    outside("guidance", body.guidance, GUIDANCE) ??
    outside("seed", body.seed, SEED)
  );
}

export function pictureTrouble(given: object): Trouble | null {
  const body = given as Record<string, unknown>;
  if (body.stream === true) return { param: "stream", message: "Pictures arrive whole. Leave stream out." };
  if (body.background === "transparent") return { param: "background", message: "Pictures have a solid background. Leave background out." };
  return (
    drawingTrouble(body) ??
    outside("n", body.n, { from: 1, to: MAX_FILES, whole: true }) ??
    notOneOf("response_format", body.response_format, ["url", "b64_json"], "response_format must be url or b64_json.") ??
    notOneOf("output_format", body.output_format, PICTURE_FORMATS, "output_format must be png, jpeg or webp.")
  );
}

const START_PICTURES = ["input_reference", "image", "image_url", "start_image"] as const;

export function videoTrouble(body: object): Trouble | null {
  const given = START_PICTURES.find((name) => (body as Record<string, unknown>)[name] != null);
  if (given) return { param: given, message: "Videos are made from a description. Remove the picture and describe it in the prompt." };
  const asked = body as Record<string, unknown>;
  return drawingTrouble(asked) ?? outside("seconds", asked.seconds, VIDEO_SECONDS);
}

const OTHER_SOUNDS = "Speech comes as wav or pcm. Set response_format to one of them.";

const voiceOf = (voice: unknown): unknown => (voice !== null && typeof voice === "object" ? (voice as { id?: unknown }).id : voice);

export function speechTrouble(given: object): Trouble | null {
  const body = given as Record<string, unknown>;
  if (body.input != null && typeof body.input !== "string") return { param: "input", message: "input must be text." };
  if (typeof body.input === "string" && body.input.trim().length > MAX_SPEECH_TEXT) return { param: "input", message: `The text can be up to ${MAX_SPEECH_TEXT.toLocaleString("en-US")} characters. Send longer text in parts.` };
  const voice = voiceOf(body.voice);
  if (voice != null && (typeof voice !== "string" || voice.length > MAX_VOICE_NAME)) return { param: "voice", message: "voice must be the name of a voice." };
  if (typeof body.instructions === "string" && body.instructions.trim()) return { param: "instructions", message: "Speech follows the text alone. Leave instructions out." };
  return (
    outside("speed", body.speed, SPEECH_SPEED) ??
    notOneOf("response_format", body.response_format, ["wav", "pcm"], OTHER_SOUNDS) ??
    notOneOf("stream_format", body.stream_format, ["audio"], "Speech arrives as a file. Leave stream_format out.")
  );
}

export function transcriptionTrouble(asked: { format: unknown; stream: unknown; timestamps: boolean }): Trouble | null {
  if (asked.timestamps) return { param: "timestamp_granularities", message: "Transcripts carry no timestamps. Leave timestamp_granularities out." };
  if (asked.stream === true || asked.stream === "true") return { param: "stream", message: "Transcripts arrive whole. Leave stream out." };
  return notOneOf("response_format", asked.format, ["json", "text"], "Transcripts come as json or text, without timestamps. Set response_format to one of them.");
}

const sizeOf = (size: unknown) => (typeof size === "string" && size !== "auto" ? size : undefined);

function pictureFields(body: ImageGenerationsRequest): Partial<ChatRequest> {
  const { steps, guidance } = { steps: numberOf(body.steps), guidance: numberOf(body.guidance) };
  const seed = numberOf(body.seed);
  const without = typeof body.negative_prompt === "string" ? body.negative_prompt.trim() : "";
  return {
    ...(steps === undefined ? {} : { steps }),
    ...(seed === undefined || seed < 0 ? {} : { seed }),
    ...(guidance === undefined ? {} : { guidance }),
    ...(without ? { negative_prompt: without } : {}),
  };
}

export function imageJobRequest(body: ImageGenerationsRequest): ChatRequest | null {
  const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  if (!prompt) return null;
  return {
    kind: "image",
    model: body.model,
    prompt,
    n: numberOf(body.n) ?? 1,
    size: sizeOf(body.size),
    ...pictureFields(body),
    ...(body.output_format ? { output_format: body.output_format } : {}),
    messages: [{ role: "user", content: prompt }],
    stream: false,
    max_tokens: 1,
  };
}

export type TranscriptionRequest = {
  model?: string;
  audio_b64?: string;
  audio_id?: string;
  filename?: string;
  duration_seconds?: number;
  language?: string;
};

export type SpeechBody = { model?: string; input?: string; voice?: string | { id?: string }; speed?: number; response_format?: string };

export function speechJobRequest(body: SpeechBody): ChatRequest | null {
  const input = typeof body.input === "string" ? body.input.trim() : "";
  if (!input) return null;
  const voice = voiceOf(body.voice);
  return {
    kind: "speech",
    model: body.model,
    prompt: input,
    voice: typeof voice === "string" && voice ? voice : undefined,
    speed: numberOf(body.speed),
    messages: [{ role: "user", content: input }],
    stream: false,
    max_tokens: 1,
  };
}

export type VideoBody = ImageGenerationsRequest & { seconds?: number };

export function videoJobRequest(body: VideoBody): ChatRequest | null {
  const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
  if (!prompt) return null;
  return {
    kind: "video",
    model: body.model,
    prompt,
    size: sizeOf(body.size) ?? USUAL_VIDEO.size,
    seconds: numberOf(body.seconds) ?? USUAL_VIDEO.seconds,
    ...pictureFields(body),
    messages: [{ role: "user", content: prompt }],
    stream: false,
    max_tokens: 1,
  };
}

export function transcriptionJobRequest(body: TranscriptionRequest): ChatRequest | null {
  const audio = typeof body.audio_b64 === "string" ? body.audio_b64.trim() : "";
  if (!audio && !body.audio_id) return null;
  return {
    kind: "stt",
    model: body.model,
    ...(body.audio_id ? { audio_id: body.audio_id } : { audio_b64: audio }),
    filename: typeof body.filename === "string" ? body.filename : undefined,
    language: typeof body.language === "string" ? body.language : undefined,
    duration_seconds: body.duration_seconds,
    messages: [{ role: "user", content: "audio" }],
    stream: false,
    max_tokens: 1,
  };
}

function asImageData(raw: unknown): Array<{ b64_json?: string; url?: string }> {
  if (!raw || typeof raw !== "object") return [];
  const rec = raw as Record<string, unknown>;
  if (Array.isArray(rec.data)) {
    const out: Array<{ b64_json?: string; url?: string }> = [];
    for (const item of rec.data) {
      if (!item || typeof item !== "object") continue;
      const row = item as { b64_json?: unknown; url?: unknown };
      if (typeof row.b64_json === "string") out.push({ b64_json: row.b64_json });
      else if (typeof row.url === "string") out.push({ url: row.url });
    }
    return out;
  }
  if (typeof rec.choices === "object") {
    const choices = rec.choices as Array<{ message?: { content?: string | null } }>;
    const content = choices?.[0]?.message?.content;
    if (typeof content === "string" && content.length > 0) {
      try {
        return asImageData(JSON.parse(content));
      } catch {
        return [];
      }
    }
  }
  return [];
}

type MadePicture = { b64_json?: string; url?: string };

export function toImagesResponse(body: unknown, created: number): { created: number; data: MadePicture[] } {
  const data = asImageData(body);
  const rec = body && typeof body === "object" ? (body as { created?: number }) : {};
  return { created: typeof rec.created === "number" ? rec.created : created, data };
}

export function toTranscriptionResponse(body: unknown): Record<string, unknown> {
  if (body && typeof body === "object") {
    const rec = body as { text?: unknown; choices?: Array<{ message?: { content?: string | null } }> };
    if (typeof rec.text === "string") return { text: rec.text };
    const content = rec.choices?.[0]?.message?.content;
    if (typeof content === "string" && content.length > 0) {
      try {
        const parsed = JSON.parse(content) as { text?: unknown };
        if (typeof parsed.text === "string") return { text: parsed.text };
      } catch {
        return { text: content };
      }
    }
  }
  return { text: "" };
}

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let at = 0; at < bytes.length; at += 0x8000) binary += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  return btoa(binary);
}

function fromBase64(value: string): Uint8Array | null {
  try {
    return Uint8Array.from(atob(value), (letter) => letter.charCodeAt(0));
  } catch {
    return null;
  }
}

export function wavRate(wav: Uint8Array): number {
  return wav.byteLength >= 28 ? new DataView(wav.buffer, wav.byteOffset, wav.byteLength).getUint32(24, true) : 0;
}

export function wavSamples(wav: Uint8Array): Uint8Array {
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  for (let at = 12; at + 8 <= wav.byteLength; at += 8 + view.getUint32(at + 4, true) + (view.getUint32(at + 4, true) % 2)) {
    if (view.getUint32(at, false) === 0x64617461) return wav.subarray(at + 8, Math.min(wav.byteLength, at + 8 + view.getUint32(at + 4, true)));
  }
  return wav;
}

type Caller = { account: Account; key: ApiKey; now: number };

const trouble = (c: Ctx, { param, message }: Trouble) => c.json({ error: { message, type: "invalid_request_error", param } }, 400);

const refuse = (c: Ctx, message: string, status: 400 | 401 | 404 | 413 | 429) =>
  c.json({ error: { message, type: status === 429 ? "rate_limit_exceeded" : "invalid_request_error" } }, status);

const VIDEO_DELETED = "deleted";
const USUALLY_LISTED = 20;
const MOST_LISTED = 100;
const VIDEO_STATES: Partial<Record<Job["status"], "queued" | "in_progress" | "completed">> = { queued: "queued", leased: "in_progress", running: "in_progress", completed: "completed" };

function videoOf(c: Ctx, job: Job): Record<string, unknown> {
  const status = VIDEO_STATES[job.status] ?? "failed";
  const refusal = refusalOf(job.error);
  const said = refusal ? REFUSALS[refusal] : (ANSWER_TROUBLES[job.error ?? ""] ?? "The video could not be made. Try again.");
  const done = job.completed_at ?? 0;
  return {
    id: `video_${job.id}`,
    object: "video",
    model: job.model,
    status,
    progress: status === "completed" ? 100 : status === "in_progress" ? (job.progress ?? 0) : 0,
    created_at: Math.floor(job.created_at / 1000),
    ...(job.media_units == null ? {} : { seconds: String(job.media_units) }),
    ...(status === "completed" ? { completed_at: Math.floor(done / 1000), expires_at: Math.floor((done + MEDIA_KEPT_MS) / 1000), url: `${originOf(c)}/v1/files/${job.id}/0` } : {}),
    ...(status === "failed" ? { error: { code: refusal ?? "video_failed", message: said } } : {}),
  };
}

const FORM_NUMBERS = ["steps", "guidance", "seed", "seconds"];

function withNumbers(body: object): Record<string, unknown> {
  const read = (name: string, value: unknown) => (FORM_NUMBERS.includes(name) && typeof value === "string" && value.trim() !== "" ? Number(value) : value);
  return Object.fromEntries(Object.entries(body).map(([name, value]) => [name, read(name, value)]));
}

export function registerMediaRoutes(app: App, deps: AppDeps) {
  const clock = () => deps.now?.() ?? Date.now();

  const caller = async (c: Ctx): Promise<Caller | Response> => {
    const store = c.get("store");
    const asker = await askerByKey(store, c.req.header("Authorization"));
    if (!asker) return refuse(c, "invalid_api_key", 401);
    const { key, account } = asker;
    const allowed = await questionRateLimit(deps, c.env, key);
    if (allowed.allowed) return { account, key, now: clock() };
    c.header("Retry-After", String(allowed.retryAfterSec));
    return refuse(c, "rate_limit_exceeded", 429);
  };

  const modelFor = async (c: Ctx, who: Caller, id: string | undefined, modality: CatalogModality): Promise<CatalogModel | Response> => {
    const model = await getModel(c.get("store"), id ?? "", who.key.org_id, who.key.account_id);
    if (!model) return refuse(c, "model_not_found", 404);
    return hasModality(model, modality) ? model : refuse(c, `model_not_${modality}`, 400);
  };

  const begin = (c: Ctx, who: Caller, model: CatalogModel, chatRequest: ChatRequest, mediaUnits: number, estimateMicrousd?: number) =>
    prepareRoutedLegacyJob(c, { store: c.get("store"), account: who.account, keyRow: who.key, chatRequest, model, now: who.now, deps, mediaUnits, estimateMicrousd });

  const answer = async (
    c: Ctx,
    who: Caller,
    model: CatalogModel,
    chatRequest: ChatRequest,
    mediaUnits: number,
    estimateMicrousd: number | undefined,
    make: (raw: Record<string, unknown>, jobId: string) => Promise<Response>,
  ): Promise<Response> => {
    const prepared = await begin(c, who, model, chatRequest, mediaUnits, estimateMicrousd);
    if (!prepared.ok) return prepared.response;
    const upstream = await waitWithFailover({
      ...following(c),
      store: c.get("store"),
      jobs: c.get("jobs"),
      jobId: prepared.jobId,
      stream: false,
      timeoutMs: MEDIA_WAIT_MS,
      ttftMs: deps.firstTokenDeadlineMs,
      locationHint: prepared.locationHint,
      now: clock,
    });
    const raw = (await upstream.json().catch(() => ({}))) as Record<string, unknown>;
    const unread = !upstream.ok && (raw.error as { code?: unknown } | undefined)?.code === SOUND_UNREAD;
    const res = upstream.ok
      ? await make(raw, prepared.jobId)
      : unread
        ? Response.json({ error: { message: ANSWER_TROUBLES[SOUND_UNREAD], type: "invalid_request_error", code: SOUND_UNREAD } }, { status: 415 })
        : Response.json({ error: raw.error ?? { message: "upstream_error", type: "server_error" } }, { status: upstream.status });
    return withLegacyHeaders(res, prepared.poolId, prepared.poolQuota);
  };

  const linked = (c: Ctx, files: FileStore, jobId: string, pictures: MadePicture[]): Promise<MadePicture[]> =>
    Promise.all(
      pictures.slice(0, MAX_FILES).map(async (picture, number) => {
        const bytes = picture.b64_json ? fromBase64(picture.b64_json) : null;
        if (!bytes) return picture;
        await files.put(mediaKey(jobId, number), bytes, { type: "image/png" });
        return { url: `${originOf(c)}/v1/files/${jobId}/${number}` };
      }),
    );

  const missing = () => Response.json({ error: { message: "upstream_error", type: "server_error" } }, { status: 502 });

  app.post("/v1/images/generations", async (c) => {
    const who = await caller(c);
    if (who instanceof Response) return who;
    const body = (await jsonBody(c).catch(() => ({}))) as ImageGenerationsRequest;
    const wrong = pictureTrouble(body);
    if (wrong) return trouble(c, wrong);
    const request = imageJobRequest(body);
    if (!request) return refuse(c, "prompt_required", 400);
    const model = await modelFor(c, who, body.model, "image");
    if (model instanceof Response) return model;
    request.size ??= usualSize(model.id);
    const files = filesFor(deps, c.env);
    const pictures = answer(c, who, model, request, request.n ?? 1, priceForImages(model, request.n ?? 1), async (raw, jobId) => {
      if (!Array.isArray(raw.files)) {
        const made = toImagesResponse(raw, Math.floor(who.now / 1000));
        return Response.json(body.response_format === "url" ? { ...made, data: await linked(c, files, jobId, made.data) } : made);
      }
      const numbers = raw.files.slice(0, MAX_FILES).map((_, number) => number);
      const data =
        body.response_format === "url"
          ? numbers.map((number) => ({ url: `${originOf(c)}/v1/files/${jobId}/${number}` }))
          : (await Promise.all(numbers.map((number) => readFile(files, mediaKey(jobId, number))))).flatMap((bytes) => (bytes ? [{ b64_json: toBase64(bytes) }] : []));
      const made = String((raw.files[0] as { type?: unknown } | undefined)?.type ?? "").replace("image/", "");
      return data.length > 0 ? Response.json({ created: Math.floor(who.now / 1000), data, ...(PICTURE_FORMATS.includes(made) ? { output_format: made } : {}) }) : missing();
    });
    return patiently(pictures, deps.patience);
  });

  app.post("/v1/audio/speech", async (c) => {
    const who = await caller(c);
    if (who instanceof Response) return who;
    const body = (await jsonBody(c).catch(() => ({}))) as SpeechBody;
    const wrong = speechTrouble(body);
    if (wrong) return trouble(c, wrong);
    const request = speechJobRequest(body);
    if (!request) return refuse(c, "input_required", 400);
    const model = await modelFor(c, who, body.model, "speech");
    if (model instanceof Response) return model;
    const files = filesFor(deps, c.env);
    return answer(c, who, model, request, request.prompt!.length, undefined, async (_raw, jobId) => {
      const bytes = await readFile(files, mediaKey(jobId, 0));
      if (!bytes) return missing();
      const plain = body.response_format === "pcm";
      return new Response(new Uint8Array(plain ? wavSamples(bytes) : bytes), { headers: { "Content-Type": plain ? `audio/pcm;rate=${wavRate(bytes)}` : "audio/wav" } });
    });
  });

  app.post("/v1/audio/transcriptions", async (c) => {
    const who = await caller(c);
    if (who instanceof Response) return who;
    const { parsed, sound, format, stream, timestamps } = await readSound(c);
    const wrong = transcriptionTrouble({ format, stream, timestamps });
    if (wrong) return trouble(c, wrong);
    if (sound && sound.byteLength > MAX_SOUND_BYTES) return refuse(c, "file_too_large", 413);
    const model = sound || parsed.audio_b64 ? await modelFor(c, who, parsed.model, "stt") : refuse(c, "file_required", 400);
    if (model instanceof Response) return model;
    const files = filesFor(deps, c.env);
    const bytes = sound ?? (parsed.audio_b64 ? fromBase64(parsed.audio_b64) : null);
    if (!bytes && parsed.audio_b64) return refuse(c, "file_unreadable", 400);
    if (bytes && bytes.byteLength > MAX_SOUND_BYTES) return refuse(c, "file_too_large", 413);
    if (!bytes) return refuse(c, "file_required", 400);
    const length = soundLength(bytes);
    const stored = await keepSound(files, bytes);
    try {
      const request = transcriptionJobRequest({ ...parsed, audio_id: stored, duration_seconds: length.seconds })!;
      return await answer(c, who, model, request, length.most, priceForAudioSeconds(model, length.seconds), async (raw) => {
        const heard = toTranscriptionResponse(raw);
        return format === "text" ? new Response(`${heard.text}\n`, { headers: { "Content-Type": "text/plain; charset=utf-8" } }) : Response.json(heard);
      });
    } finally {
      await files.remove([soundKey(stored)]);
    }
  });

  app.post("/v1/videos", async (c) => {
    const who = await caller(c);
    if (who instanceof Response) return who;
    const form = (c.req.header("Content-Type") ?? "").includes("multipart/form-data") ? Object.fromEntries((await formBody(c.req.formData())).entries()) : null;
    const body = withNumbers(form ?? (await jsonBody(c).catch(() => ({})))) as VideoBody;
    const wrong = videoTrouble(body);
    if (wrong) return trouble(c, wrong);
    const request = videoJobRequest(body);
    if (!request) return refuse(c, "prompt_required", 400);
    const model = await modelFor(c, who, body.model, "video");
    if (model instanceof Response) return model;
    const prepared = await begin(c, who, model, request, request.seconds!);
    if (!prepared.ok) return prepared.response;
    const store = c.get("store");
    const [job] = await Promise.all([store.getJob(prepared.jobId), keepVideoAsk(filesFor(deps, c.env), prepared.jobId)]);
    if (job?.assigned_host_id) await c.get("ring")(job.assigned_host_id);
    return withLegacyHeaders(Response.json({ ...videoOf(c, job!), size: request.size }), prepared.poolId, prepared.poolQuota);
  });

  app.get("/v1/videos", async (c) => {
    const who = await caller(c);
    if (who instanceof Response) return who;
    const store = c.get("store");
    const limit = Math.min(MOST_LISTED, Math.max(1, Math.floor(Number(c.req.query("limit") ?? USUALLY_LISTED)) || USUALLY_LISTED));
    const after = c.req.query("after")?.replace(/^video_/, "");
    const last = after ? await store.getJob(after) : null;
    if (after && last?.buyer_account_id !== who.account.id) return refuse(c, "video_not_found", 404);
    const found = await store.listVideos(who.account.id, limit + 1, last ? { at: last.created_at, id: last.id } : undefined);
    const data = found.slice(0, limit).map((job) => videoOf(c, job));
    return c.json({ object: "list", data, first_id: data[0]?.id ?? null, last_id: data.at(-1)?.id ?? null, has_more: found.length > limit });
  });

  const ownVideo = async (c: Ctx) => {
    const who = await caller(c);
    if (who instanceof Response) return who;
    const id = (c.req.param("id") ?? "").replace(/^video_/, "");
    const job = JOB_ID.test(id) ? await c.get("store").getJob(id) : null;
    return job && job.kind === "video" && job.buyer_account_id === who.account.id && job.error !== VIDEO_DELETED ? job : refuse(c, "video_not_found", 404);
  };

  app.get("/v1/videos/:id", async (c) => {
    const job = await ownVideo(c);
    return job instanceof Response ? job : c.json(videoOf(c, job));
  });

  app.delete("/v1/videos/:id", async (c) => {
    const job = await ownVideo(c);
    if (job instanceof Response) return job;
    const store = c.get("store");
    const files = filesFor(deps, c.env);
    if (await abandonJob(store, job.id, VIDEO_DELETED, clock())) await c.get("jobs").fail(job.id, VIDEO_DELETED, true);
    else await store.updateJob(job.id, { error: VIDEO_DELETED }, clock());
    await dropVideoAsk(files, job.id);
    await files.remove([mediaKey(job.id, 0)]);
    return c.json({ id: `video_${job.id}`, object: "video.deleted", deleted: true });
  });

  app.get("/v1/videos/:id/content", async (c) => {
    const job = await ownVideo(c);
    if (job instanceof Response) return job;
    return (await sendFile(filesFor(deps, c.env), mediaKey(job.id, 0), c.req.header("Range"))) ?? refuse(c, "video_not_found", 404);
  });

  app.get("/v1/files/:job/:number", async (c) => {
    const { job, number } = c.req.param();
    if (!JOB_ID.test(job) || !/^[0-3]$/.test(number)) return refuse(c, "file_not_found", 404);
    const sent = await sendFile(filesFor(deps, c.env), mediaKey(job, Number(number)), c.req.header("Range"), { "Cache-Control": "private, max-age=1800" });
    return sent ?? refuse(c, "file_not_found", 404);
  });

  app.put("/v1/host/jobs/:id/files/:number", async (c) => {
    const authz = await authorizeHostJob(c, clock());
    if ("error" in authz) return c.json({ error: authz.error }, authz.status);
    const number = c.req.param("number");
    const type = (c.req.header("Content-Type") ?? "").split(";")[0]!.trim();
    if (!/^[0-3]$/.test(number) || !MEDIA_TYPES.has(type) || authz.job.kind === "chat" || authz.job.kind === "stt") return c.json({ error: "bad_file" }, 400);
    const bytes = await incomingFile(c.req.raw, MAX_FILE_BYTES);
    if (!bytes) return c.json({ error: "bad_file" }, 400);
    await filesFor(deps, c.env).put(mediaKey(authz.job.id, Number(number)), bytes, { type });
    return c.json({ ok: true });
  });

  app.get("/v1/host/jobs/:id/sound/:sound", async (c) => {
    const authz = await authorizeHostJob(c, clock());
    if ("error" in authz) return c.json({ error: authz.error }, authz.status);
    const sound = c.req.param("sound");
    if (authz.job.kind !== "stt" || !JOB_ID.test(sound)) return c.json({ error: "file_not_found" }, 404);
    return (await sendFile(filesFor(deps, c.env), soundKey(sound), undefined)) ?? c.json({ error: "file_not_found" }, 404);
  });
}

async function keepSound(files: FileStore, bytes: Uint8Array): Promise<string> {
  const id = randomId();
  await files.put(soundKey(id), bytes, { type: "application/octet-stream" });
  return id;
}

type ReadSound = { parsed: TranscriptionRequest; sound: Uint8Array | null; format: unknown; stream: unknown; timestamps: boolean };

async function readSound(c: Ctx): Promise<ReadSound> {
  if ((c.req.header("Content-Type") ?? "").includes("multipart/form-data")) {
    const form = await formBody(c.req.formData());
    const words = (name: string) => {
      const value = form.get(name);
      return typeof value === "string" && value ? value : undefined;
    };
    const file = form.get("file") as unknown;
    const sound = file instanceof Blob ? new Uint8Array(await file.arrayBuffer()) : null;
    return {
      parsed: {
        model: words("model"),
        language: words("language"),
        filename: file instanceof File ? file.name : undefined,
      },
      sound: sound && sound.byteLength > 0 ? sound : null,
      format: words("response_format") ?? null,
      stream: words("stream"),
      timestamps: form.has("timestamp_granularities[]") || form.has("timestamp_granularities"),
    };
  }
  const body = (await jsonBody(c).catch(() => ({}))) as TranscriptionRequest & { file?: string; response_format?: unknown; stream?: unknown; timestamp_granularities?: unknown };
  return { parsed: { ...body, audio_id: undefined, audio_b64: body.audio_b64 ?? (typeof body.file === "string" ? body.file : undefined) }, sound: null, format: body.response_format ?? null, stream: body.stream, timestamps: body.timestamp_granularities != null };
}
