import { REFUSED } from "@neuronpool/shared";
import { JOB_LIMIT_MS, mediaError, type MediaFile, type MediaWatch } from "./media";
import { EngineRefusedError } from "./runners/openai";

type SpeechRequest = { input: string; voice?: string; speed?: number };

const OPENAI_VOICES = new Set(["alloy", "ash", "ballad", "cedar", "coral", "echo", "fable", "marin", "nova", "onyx", "sage", "shimmer", "verse"]);
const ENGLISH_VOICES = /^[ab][fm]_/;
const PART_WEIGHT = 400;
const TRIES = 3;
const WIDE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

function weightOf(text: string): number {
  let weight = 0;
  for (const letter of text) weight += WIDE.test(letter) ? 3 : 1;
  return weight;
}

function mostlyLatin(text: string): boolean {
  const letters = text.match(/\p{L}/gu) ?? [];
  return letters.filter((letter) => /\p{Script=Latin}/u.test(letter)).length * 2 >= letters.length;
}

const cutBy = (text: string, granularity: "sentence" | "word" | "grapheme") => [...new Intl.Segmenter(undefined, { granularity }).segment(text)].map(({ segment }) => segment);

function smallPieces(text: string): string[] {
  const within = (piece: string) => weightOf(piece) <= PART_WEIGHT;
  return cutBy(text, "sentence").flatMap((sentence) => (within(sentence) ? [sentence] : cutBy(sentence, "word").flatMap((word) => (within(word) ? [word] : cutBy(word, "grapheme")))));
}

export function speechParts(text: string): string[] {
  const parts: string[] = [];
  let weight = 0;
  for (const piece of smallPieces(text)) {
    const added = weightOf(piece);
    if (parts.length > 0 && weight + added <= PART_WEIGHT) {
      parts[parts.length - 1] += piece;
      weight += added;
    } else {
      parts.push(piece);
      weight = added;
    }
  }
  return parts.map((part) => part.trim()).filter(Boolean);
}

type Sound = { format: Buffer; data: Buffer; seconds: number };

function readSound(bytes: Uint8Array<ArrayBuffer>): Sound | null {
  const file = Buffer.from(bytes);
  if (file.length < 12 || file.toString("latin1", 0, 4) !== "RIFF" || file.toString("latin1", 8, 12) !== "WAVE") return null;
  let format: Buffer | null = null;
  for (let at = 12; at + 8 <= file.length; ) {
    const name = file.toString("latin1", at, at + 4);
    const body = file.subarray(at + 8, at + 8 + file.readUInt32LE(at + 4));
    if (name === "fmt " && body.length >= 16) format = body;
    if (name === "data") return format && format.readUInt32LE(8) > 0 ? { format, data: body, seconds: body.length / format.readUInt32LE(8) } : null;
    at += 8 + body.length + (body.length % 2);
  }
  return null;
}

function joined(sounds: Sound[]): Uint8Array<ArrayBuffer> {
  const { format } = sounds[0]!;
  if (sounds.some((sound) => !sound.format.equals(format))) throw new Error("speech engine changed its sound format");
  const size = sounds.reduce((sum, sound) => sum + sound.data.length, 0);
  const head = Buffer.alloc(12);
  head.write("RIFF", 0, "latin1");
  head.writeUInt32LE(20 + format.length + size, 4);
  head.write("WAVE", 8, "latin1");
  const chunk = (name: string, length: number) => {
    const title = Buffer.alloc(8);
    title.write(name, 0, "latin1");
    title.writeUInt32LE(length, 4);
    return title;
  };
  return new Uint8Array(Buffer.concat([head, chunk("fmt ", format.length), format, chunk("data", size), ...sounds.map((sound) => sound.data)]));
}

async function voicesOf(url: string): Promise<string[]> {
  const res = await fetch(`${url}/props`).catch(() => null);
  if (!res?.ok) return [];
  const props = (await res.json().catch(() => ({}))) as { voices?: Array<string | { id?: string; name?: string }> };
  return (props.voices ?? []).flatMap((voice) => (typeof voice === "string" ? [voice] : [voice.id ?? voice.name ?? ""])).filter(Boolean);
}

export async function makeSpeech(url: string, req: SpeechRequest, watch: MediaWatch = {}): Promise<MediaFile[]> {
  const parts = speechParts(req.input);
  const foreign = !mostlyLatin(req.input);
  const known = req.voice || foreign || parts.length > 1 ? await voicesOf(url) : [];
  const voice = req.voice && known.includes(req.voice) ? req.voice : undefined;
  if (known.includes("af_heart") && (foreign || (voice && !ENGLISH_VOICES.test(voice)))) throw new EngineRefusedError(`${REFUSED}english_only`);
  if (req.voice && !voice && !OPENAI_VOICES.has(req.voice)) throw new EngineRefusedError(`${REFUSED}unknown_voice`);
  const signal = AbortSignal.any([AbortSignal.timeout(JOB_LIMIT_MS), ...(watch.stop ? [watch.stop] : [])]);
  const speed = req.speed && req.speed !== 1 ? req.speed : undefined;

  const ask = (input: string, sample?: string) =>
    fetch(`${url}/v1/audio/speech`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        input,
        response_format: "wav",
        n_predict: 256 + weightOf(input) * 5,
        ...(voice ? { voice } : {}),
        ...(speed ? { speed } : {}),
        ...(sample ? { speaker_ref_b64: sample } : {}),
      }),
      signal,
    });

  let sample: string | undefined;
  const say = async (input: string): Promise<{ bytes: Uint8Array<ArrayBuffer>; sound: Sound | null }> => {
    const longest = (5 + weightOf(input) * 0.2) / Math.min(speed ?? 1, 1);
    for (let turn = 0; turn < TRIES; turn += 1) {
      let res = await ask(input, sample);
      if (sample && res.status === 400) {
        sample = undefined;
        res = await ask(input);
      }
      if (!res.ok) {
        const text = await res.text();
        if (res.status === 400 && speed && /speed/i.test(text)) throw new EngineRefusedError(`${REFUSED}one_speed`);
        if (/failed to process TTS prompt/i.test(text)) throw new EngineRefusedError(`${REFUSED}unsupported_input`);
        throw mediaError("speech", res.status, text);
      }
      const bytes = new Uint8Array(await res.arrayBuffer());
      const sound = readSound(bytes);
      if (!sound || sound.seconds <= longest) return { bytes, sound };
    }
    throw new Error("speech engine never finished");
  };

  if (parts.length < 2) return [{ mime: "audio/wav", bytes: (await say(parts[0] ?? req.input)).bytes }];
  const sounds: Sound[] = [];
  for (const [index, part] of parts.entries()) {
    const { bytes, sound } = await say(part);
    if (!sound) throw new Error("speech engine sent no sound");
    sounds.push(sound);
    watch.progress?.(Math.floor(((index + 1) / parts.length) * 100));
    if (index === 0 && known.length === 0) sample = Buffer.from(bytes).toString("base64");
  }
  return [{ mime: "audio/wav", bytes: joined(sounds) }];
}
