import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { lacksMemory, OUT_OF_MEMORY, REFUSED } from "@neuronpool/shared";
import { EngineRefusedError } from "./runners/openai";

export type MediaFile = { mime: string; bytes: Uint8Array<ArrayBuffer> };

export type PictureRequest = {
  prompt: string;
  n?: number;
  size?: string;
  steps?: number;
  guidance?: number;
  seconds?: number;
  seed?: number;
  negative_prompt?: string;
  output_format?: string;
};

export type MediaWatch = { stop?: AbortSignal; progress?: (percent: number) => void };

export type SoundRequest = { audio: Uint8Array<ArrayBuffer>; language?: string };

export const JOB_LIMIT_MS = 60 * 60_000;
const VIDEO_FPS = 16;

function fromBase64(value: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(Buffer.from(value, "base64"));
}

function pictureSize(size: string | undefined, fallback: [number, number]): [number, number] {
  const match = size?.match(/^(\d{2,4})x(\d{2,4})$/);
  if (!match) return fallback;
  const fit = (value: string) => Math.max(64, Math.min(2048, Math.round(Number(value) / 16) * 16));
  return [fit(match[1]!), fit(match[2]!)];
}

export function mediaError(engine: string, status: number, text: string): Error {
  if (lacksMemory(text)) return new Error(OUT_OF_MEMORY);
  return [400, 413, 415, 422].includes(status) ? new EngineRefusedError(`${REFUSED}invalid_request`) : new Error(`${engine} engine ${status}`);
}

type PictureJob = {
  status: string;
  result?: { images?: Array<{ b64_json?: string }>; b64_json?: string; mime_type?: string } | null;
  error?: { message?: string } | null;
  progress?: { stage?: string; completed?: number | null; total?: number | null } | null;
};

const PERCENT = { sampling: 5, decoding: 90, encoding: 95 } as const;

export function percentMade(progress: PictureJob["progress"]): number {
  const { stage, completed, total } = progress ?? {};
  if (stage === "encoding") return PERCENT.encoding;
  if (stage === "vae_decode" || stage === "audio_decode") return PERCENT.decoding;
  if (stage !== "sampling" || !total || typeof completed !== "number") return 0;
  return Math.floor(PERCENT.sampling + (PERCENT.decoding - PERCENT.sampling) * Math.max(0, Math.min(1, completed / total)));
}

async function runPictureJob(url: string, route: "img_gen" | "vid_gen", body: Record<string, unknown>, watch: MediaWatch = {}): Promise<NonNullable<PictureJob["result"]>> {
  const sent = await fetch(`${url}/sdcpp/v1/${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!sent.ok) throw mediaError("picture", sent.status, await sent.text());
  const { id } = (await sent.json()) as { id: string };
  const deadline = Date.now() + JOB_LIMIT_MS;
  let made = 0;
  while (Date.now() < deadline) {
    if (watch.stop?.aborted) {
      await fetch(`${url}/sdcpp/v1/jobs/${id}/cancel`, { method: "POST" }).catch(() => null);
      watch.stop.throwIfAborted();
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    const res = await fetch(`${url}/sdcpp/v1/jobs/${id}`);
    if (!res.ok) throw new Error(`picture engine ${res.status}`);
    const job = (await res.json()) as PictureJob;
    const percent = percentMade(job.progress);
    if (percent > made) watch.progress?.((made = percent));
    if (job.status === "completed" && job.result) return job.result;
    if (job.status === "failed" || job.status === "cancelled") throw new Error(job.error?.message ?? "picture engine failed");
  }
  throw new Error("picture engine took too long");
}

function sampling(req: PictureRequest): Record<string, unknown> {
  return {
    seed: req.seed ?? -1,
    ...(req.negative_prompt ? { negative_prompt: req.negative_prompt } : {}),
    sample_params: {
      ...(req.steps ? { sample_steps: req.steps } : {}),
      ...(req.guidance !== undefined ? { guidance: { txt_cfg: req.guidance } } : {}),
    },
  };
}

const PICTURE_FORMATS = ["png", "jpeg", "webp"];

export async function makeImages(url: string, req: PictureRequest, watch?: MediaWatch): Promise<MediaFile[]> {
  const format = PICTURE_FORMATS.find((name) => name === req.output_format) ?? "png";
  const [width, height] = pictureSize(req.size, [1024, 1024]);
  const result = await runPictureJob(url, "img_gen", {
    prompt: req.prompt,
    width,
    height,
    batch_count: Math.max(1, Math.min(req.n ?? 1, 4)),
    embed_image_metadata: false,
    output_format: format,
    ...sampling(req),
  }, watch);
  const images = (result.images ?? []).flatMap((image) => (image.b64_json ? [{ mime: `image/${format}`, bytes: fromBase64(image.b64_json) }] : []));
  if (images.length === 0) throw new Error("picture engine returned nothing");
  return images;
}

export async function makeVideo(url: string, req: PictureRequest, watch?: MediaWatch): Promise<MediaFile[]> {
  const [width, height] = pictureSize(req.size, [832, 480]);
  const result = await runPictureJob(url, "vid_gen", {
    prompt: req.prompt,
    width,
    height,
    fps: VIDEO_FPS,
    video_frames: Math.max(1, Math.round(Math.max(0.5, Math.min(req.seconds ?? 2, 10)) * VIDEO_FPS)) + 1,
    output_format: "webm",
    ...sampling(req),
  }, watch);
  if (!result.b64_json) throw new Error("picture engine returned nothing");
  return [{ mime: result.mime_type ?? "video/webm", bytes: fromBase64(result.b64_json) }];
}

function readable(audio: Uint8Array): boolean {
  const head = Buffer.from(audio.subarray(0, 12));
  const word = head.toString("latin1");
  return word.startsWith("RIFF") || word.startsWith("fLaC") || word.startsWith("ID3") || (head[0] === 0xff && (head[1]! & 0xe0) === 0xe0);
}

const CONVERT_LIMIT_MS = 120_000;

function converted(tool: string, args: string[]): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(tool, args, { timeout: CONVERT_LIMIT_MS, windowsHide: true }, (error) => resolve(!error));
  });
}

async function toWav(audio: Uint8Array): Promise<Uint8Array<ArrayBuffer>> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), `neuronpool-${randomUUID().slice(0, 8)}`));
  const from = path.join(dir, "in");
  const to = path.join(dir, "out.wav");
  try {
    await fs.promises.writeFile(from, audio, { mode: 0o600 });
    const tries: Array<[string, string[]]> = [
      ["ffmpeg", ["-v", "error", "-i", from, "-ac", "1", "-ar", "16000", to]],
      ["afconvert", ["-f", "WAVE", "-d", "LEI16@16000", "-c", "1", from, to]],
    ];
    for (const [tool, args] of tries) if (await converted(tool, args)) return new Uint8Array(await fs.promises.readFile(to));
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
  throw new Error("audio_format_unsupported");
}

export function wavSeconds(wav: Uint8Array): number | null {
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  if (wav.byteLength < 44 || Buffer.from(wav.subarray(0, 4)).toString("latin1") !== "RIFF") return null;
  const perSecond = view.getUint32(28, true);
  return perSecond > 0 ? (wav.byteLength - 44) / perSecond : null;
}

const RATE = 16_000;
const SAMPLE_BYTES = 2;
const HEAD_BYTES = 44;
const PART_SECONDS = 240;
const LOOK_SECONDS = 20;
const LONG_BYTES = 1_000_000;

export function plainWav(samples: Uint8Array): Uint8Array<ArrayBuffer> {
  const wav = new Uint8Array(HEAD_BYTES + samples.byteLength);
  const view = new DataView(wav.buffer);
  const word = (at: number, text: string) => wav.set(new TextEncoder().encode(text), at);
  word(0, "RIFF");
  view.setUint32(4, wav.byteLength - 8, true);
  word(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, RATE, true);
  view.setUint32(28, RATE * SAMPLE_BYTES, true);
  view.setUint16(32, SAMPLE_BYTES, true);
  view.setUint16(34, SAMPLE_BYTES * 8, true);
  word(36, "data");
  view.setUint32(40, samples.byteLength, true);
  wav.set(samples, HEAD_BYTES);
  return wav;
}

function plainSamples(wav: Uint8Array): Uint8Array | null {
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const word = (at: number) => Buffer.from(wav.subarray(at, at + 4)).toString("latin1");
  if (wav.byteLength < HEAD_BYTES || word(0) !== "RIFF") return null;
  let plain = false;
  for (let at = 12; at + 8 <= wav.byteLength; ) {
    const size = view.getUint32(at + 4, true);
    if (word(at) === "fmt " && at + 24 <= wav.byteLength) plain = view.getUint16(at + 8, true) === 1 && view.getUint16(at + 10, true) === 1 && view.getUint32(at + 12, true) === RATE && view.getUint16(at + 22, true) === SAMPLE_BYTES * 8;
    if (word(at) === "data") return plain ? wav.subarray(at + 8, Math.min(wav.byteLength, at + 8 + size)) : null;
    at += 8 + size + (size % 2);
  }
  return null;
}

function quietest(view: DataView, from: number, to: number): number {
  const step = RATE / 10;
  let best = to;
  let least = Infinity;
  for (let at = from; at + step <= to; at += step) {
    let loud = 0;
    for (let sample = at; sample < at + step; sample += 1) loud += Math.abs(view.getInt16(sample * SAMPLE_BYTES, true));
    if (loud < least) {
      least = loud;
      best = at + step / 2;
    }
  }
  return best;
}

export function soundParts(samples: Uint8Array): Uint8Array[] {
  const view = new DataView(samples.buffer, samples.byteOffset, samples.byteLength);
  const count = Math.floor(samples.byteLength / SAMPLE_BYTES);
  const parts: Uint8Array[] = [];
  let from = 0;
  while (count - from > PART_SECONDS * RATE) {
    const cut = quietest(view, from + (PART_SECONDS - LOOK_SECONDS) * RATE, from + PART_SECONDS * RATE);
    parts.push(samples.subarray(from * SAMPLE_BYTES, cut * SAMPLE_BYTES));
    from = cut;
  }
  parts.push(samples.subarray(from * SAMPLE_BYTES, count * SAMPLE_BYTES));
  return parts;
}

async function samplesOf(audio: Uint8Array): Promise<Uint8Array | null> {
  const already = plainSamples(audio);
  if (already) return already;
  try {
    return plainSamples(await toWav(audio));
  } catch {
    return null;
  }
}

export async function transcribeSound(url: string, req: SoundRequest): Promise<{ text: string; seconds: number | null }> {
  const samples = req.audio.byteLength > LONG_BYTES ? await samplesOf(req.audio) : null;
  if (!samples || samples.byteLength <= PART_SECONDS * RATE * SAMPLE_BYTES) return transcribePart(url, req);
  const heard: string[] = [];
  for (const part of soundParts(samples)) heard.push((await transcribePart(url, { ...req, audio: plainWav(part) })).text);
  return { text: heard.filter(Boolean).join(" "), seconds: samples.byteLength / (RATE * SAMPLE_BYTES) };
}

async function transcribePart(url: string, req: SoundRequest): Promise<{ text: string; seconds: number | null }> {
  const audio = readable(req.audio) ? req.audio : await toWav(req.audio);
  const form = new FormData();
  form.set("file", new Blob([audio]), "audio");
  form.set("response_format", "json");
  if (req.language) form.set("language", req.language);
  const res = await fetch(`${url}/v1/audio/transcriptions`, { method: "POST", body: form, signal: AbortSignal.timeout(JOB_LIMIT_MS) });
  if (!res.ok) throw mediaError("speech", res.status, await res.text());
  const body = (await res.json()) as { text?: string };
  return { text: (body.text ?? "").trim(), seconds: wavSeconds(audio) };
}
