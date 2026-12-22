import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { AnswerStoppedError, JobGoneError } from "./abort";
import { makeImages, makeVideo, percentMade } from "./media";
import { makeSpeech, speechParts } from "./speech";
import { executeJob, type JobClient } from "./serve";
import type { InferenceRunner } from "./runner";

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Asked = { path: string; body: Record<string, unknown> };
const servers: http.Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

async function engine(answer: (asked: Asked) => { status?: number; body: unknown }): Promise<{ url: string; asked: Asked[] }> {
  const asked: Asked[] = [];
  const server = http.createServer((req, res) => {
    let text = "";
    req.on("data", (chunk) => (text += chunk));
    req.on("end", () => {
      const one = { path: `${req.method} ${req.url}`, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
      asked.push(one);
      const { status = 200, body } = answer(one);
      res.writeHead(status, { "content-type": "application/json" }).end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, asked };
}

const once = Buffer.from("made").toString("base64");

function pictureEngine(steps: number) {
  let looks = 0;
  return engine(({ path }) => {
    if (path.startsWith("POST /sdcpp/v1/jobs/")) return { body: {} };
    if (path.startsWith("POST")) return { body: { id: "7" } };
    looks += 1;
    if (looks > steps) return { body: { status: "completed", result: { images: [{ b64_json: once }], b64_json: once, mime_type: "video/webm" } } };
    return { body: { status: "generating", progress: { stage: "sampling", completed: looks, total: steps } } };
  });
}

function client(over: Partial<JobClient>): { client: JobClient; calls: string[] } {
  const calls: string[] = [];
  const say = (name: string) => async (...given: unknown[]) => void calls.push([name, ...given.slice(1).filter((one) => typeof one === "string" || typeof one === "number")].join(" "));
  return { calls, client: { start: say("start"), push: say("push"), complete: say("complete"), fail: say("fail"), sendFile: say("file"), working: say("working"), ...over } as unknown as JobClient };
}

const video = { id: "job", model: "maker/motion", kind: "video", request: { model: "maker/motion", prompt: "a fox", messages: [], seconds: 2 } } as unknown as Parameters<typeof executeJob>[2];
const runner = (url: string) => ({ makeMedia: (req: { prompt?: string }, watch: Parameters<typeof makeVideo>[2]) => makeVideo(url, { prompt: req.prompt! }, watch) }) as unknown as InferenceRunner;

describe("pictures, videos and speech being made", () => {
  it("only ever says more of it is done", () => {
    const random = seeded(12_001);
    const stages = ["loading", "sampling", "vae_decode", "encoding"];
    for (let round = 0; round < 200; round += 1) {
      const total = 1 + Math.floor(random() * 50);
      let last = 0;
      for (const stage of stages) {
        for (let completed = 0; completed <= total; completed += 1) {
          const percent = percentMade({ stage, completed, total });
          expect(percent).toBeGreaterThanOrEqual(last);
          expect(percent).toBeLessThan(100);
          last = percent;
        }
      }
      expect(percentMade({ stage: "sampling", completed: random() < 0.5 ? null : 99_999, total: random() < 0.5 ? null : 1 })).toBeLessThanOrEqual(90);
    }
    expect([percentMade(null), percentMade(undefined), percentMade({})]).toEqual([0, 0, 0]);
  });

  it("tells the site how far a video is, then sends it", async () => {
    const { url } = await pictureEngine(3);
    const { client: site, calls } = client({});
    expect(await executeJob(site, runner(url), video)).toBe("completed");
    expect(calls.find((call) => call.startsWith("working "))).toMatch(/^working \d+$/);
    expect(calls.some((call) => call.startsWith("file"))).toBe(true);
    expect(calls.at(-1)).toBe("complete");
  });

  it.each([
    ["nobody waits for it", new AnswerStoppedError("job"), ["start", "fail reader_left"]],
    ["it was deleted", new JobGoneError("job", 409), ["start"]],
  ])("stops the engine when %s", async (_, gone, told) => {
    const { url, asked } = await pictureEngine(1_000);
    const { client: site, calls } = client({
      working: async () => {
        throw gone;
      },
    } as Partial<JobClient>);
    expect(await executeJob(site, runner(url), video, { keepaliveMs: 20 })).toBe("failed");
    expect(asked.at(-1)!.path).toBe("POST /sdcpp/v1/jobs/7/cancel");
    expect(calls).toEqual(told);
  });

  it("asks the engine for the format and the things to leave out, and names what came back", async () => {
    for (const format of ["png", "jpeg", "webp", undefined]) {
      const { url, asked } = await pictureEngine(0);
      const [file] = await makeImages(url, { prompt: "a fox", output_format: format, ...(format === "webp" ? { negative_prompt: "rain" } : {}) });
      expect(file!.mime).toBe(`image/${format ?? "png"}`);
      expect(asked[0]!.body).toMatchObject({ output_format: format ?? "png" });
      expect(asked[0]!.body.negative_prompt).toBe(format === "webp" ? "rain" : undefined);
    }
  });

  it("uses the voice that was named, the usual one for OpenAI's names, and refuses any other", async () => {
    const speaks = () => engine(({ path, body }) => (path === "GET /props" ? { body: { voices: ["af_heart", { id: "bm_george" }, "ef_dora", "jf_alpha"] } } : body.speed ? { status: 400, body: { error: { message: "speed is not supported" } } } : { body: "RIFF" }));
    const named = await speaks();
    for (const voice of ["af_heart", "bm_george"]) {
      await makeSpeech(named.url, { input: "hello", voice });
      expect(named.asked.at(-1)!.body.voice).toBe(voice);
    }
    await makeSpeech(named.url, { input: "hello", voice: "alloy" });
    expect(named.asked.at(-1)!.body).not.toHaveProperty("voice");
    await makeSpeech(named.url, { input: "hello", speed: 1 });
    await expect(makeSpeech(named.url, { input: "hello", voice: "nobody" })).rejects.toThrow(/unknown_voice/);
    await expect(makeSpeech(named.url, { input: "hello", speed: 1.5 })).rejects.toThrow(/one_speed/);
    for (const voice of ["ef_dora", "jf_alpha"]) await expect(makeSpeech(named.url, { input: "hello", voice })).rejects.toThrow(/english_only/);
    for (const input of ["Смотритель маяка", "灯塔看守人", "灯台守は毎晩"]) await expect(makeSpeech(named.url, { input })).rejects.toThrow(/english_only/);
    await makeSpeech(named.url, { input: "The word маяк means lighthouse." });
  });

  const wav = (seconds: number, tone: number) => {
    const data = Buffer.alloc(Math.round(seconds * 24_000) * 2, tone);
    const head = Buffer.alloc(44);
    head.write("RIFF", 0);
    head.writeUInt32LE(36 + data.length, 4);
    head.write("WAVEfmt ", 8);
    head.writeUInt32LE(16, 16);
    head.writeUInt16LE(1, 20);
    head.writeUInt16LE(1, 22);
    head.writeUInt32LE(24_000, 24);
    head.writeUInt32LE(48_000, 28);
    head.writeUInt16LE(2, 32);
    head.writeUInt16LE(16, 34);
    head.write("data", 36);
    head.writeUInt32LE(data.length, 40);
    return Buffer.concat([head, data]);
  };

  it.each(Array.from({ length: 24 }, (_, index) => 1 + index))("speaks a whole text in one voice, part by part, and repeats a part that runs on (seed %i)", async (seed) => {
    const random = seeded(seed);
    const pick = <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)]!;
    const words = pick([["lamp", "harbor", "keeper", "sea"], ["灯塔", "看守人", "船只"], ["маяк", "лампа", "море"]] as const);
    const wide = words[0] === "灯塔";
    const gap = wide ? "" : " ";
    const each = wide ? 0.16 : 0.06;
    const input = Array.from({ length: 1 + Math.floor(random() * 30) }, () => Array.from({ length: 1 + Math.floor(random() * (random() < 0.1 ? 150 : 20)) }, () => pick<string>(words)).join(gap) + (wide ? "。" : ". ")).join("").trim();
    const named = random() < 0.3;
    const cloned = random() < 0.7;
    let runaways = Math.floor(random() * 3);
    const spoken: string[] = [];
    const { url, asked } = await engine(({ path, body }) => {
      if (path === "GET /props") return { body: named ? { voices: ["anna"] } : {} };
      if (body.speaker_ref_b64 && !cloned) return { status: 400, body: { error: { message: "no voice encoder" } } };
      const usual = String(body.input).length * each;
      if (runaways > 0 && random() < 0.5) {
        runaways -= 1;
        return { body: wav(usual * 6 + 30, 0) };
      }
      spoken.push(String(body.input));
      return { body: wav(usual, spoken.length) };
    });
    const [file] = await makeSpeech(url, { input, ...(named ? { voice: "anna" } : {}) });
    expect(spoken).toEqual(speechParts(input));
    expect(spoken.join("").replaceAll(" ", "")).toBe(input.replaceAll(" ", ""));
    const sound = Buffer.from(file!.bytes);
    expect(sound.readUInt32LE(4)).toBe(sound.length - 8);
    expect(sound.readUInt32LE(40)).toBe(sound.length - 44);
    expect(sound.subarray(44).equals(Buffer.concat(spoken.map((part, index) => wav(part.length * each, index + 1).subarray(44))))).toBe(true);
    const asks = asked.filter((one) => one.path === "POST /v1/audio/speech").map((one) => one.body);
    for (const body of asks) {
      expect(body.n_predict).toBeGreaterThan(String(body.input).length * (wide ? 2.6 : 1.2));
      expect(body.n_predict).toBeLessThan(2_500);
      expect(body.voice).toBe(named ? "anna" : undefined);
    }
    const samples = asks.filter((body) => body.speaker_ref_b64);
    if (named || spoken.length === 1) expect(samples).toEqual([]);
    else if (!cloned) expect(samples).toHaveLength(1);
    else {
      expect(samples.length).toBeGreaterThanOrEqual(spoken.length - 1);
      expect(new Set(samples.map((body) => body.speaker_ref_b64))).toEqual(new Set([wav(spoken[0]!.length * each, 1).toString("base64")]));
    }
  });

  it("gives up on a part that never ends, and names text a model can't say", async () => {
    const endless = await engine(() => ({ body: wav(90, 1) }));
    await expect(makeSpeech(endless.url, { input: "hello" })).rejects.toThrow("speech engine never finished");
    expect(endless.asked).toHaveLength(3);
    const lost = await engine(() => ({ status: 500, body: { error: { message: "failed to process TTS prompt" } } }));
    await expect(makeSpeech(lost.url, { input: "hello" })).rejects.toThrow(/unsupported_input/);
  });
});
