import http from "node:http";
import type { AddressInfo } from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { DownloadError, fetchFile } from "./download";
import { plainWav, soundParts, transcribeSound, wavSeconds } from "./media";
import { wholeEmbeddings } from "./runner";

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const RATE = 16_000;

function talk(random: () => number, seconds: number): { samples: Uint8Array; pauses: Array<[number, number]> } {
  const sound = new Int16Array(seconds * RATE);
  const pauses: Array<[number, number]> = [];
  for (let at = 0; at < sound.length; ) {
    const words = Math.floor((1 + random() * 8) * RATE);
    for (let i = at; i < Math.min(sound.length, at + words); i += 1) sound[i] = (i % 2 ? 1 : -1) * 4_000;
    const rest = Math.floor((0.4 + random() * 0.6) * RATE);
    pauses.push([at + words, at + words + rest]);
    at += words + rest;
  }
  return { samples: new Uint8Array(sound.buffer), pauses };
}

describe("long recordings", () => {
  it.each([1, 2, 3, 4])("are cut in the pauses, with nothing lost (seed %i)", async (seed) => {
    const random = seeded(9_800 + seed);
    const seconds = 200 + Math.floor(random() * 700);
    const { samples, pauses } = talk(random, seconds);
    const parts = soundParts(samples);
    expect(Buffer.concat(parts).equals(Buffer.from(samples))).toBe(true);
    let at = 0;
    for (const part of parts) {
      expect(part.byteLength / 2 / RATE).toBeLessThanOrEqual(240);
      at += part.byteLength / 2;
      if (at < samples.byteLength / 2) expect(pauses.some(([from, to]) => at >= from && at <= to), `cut at ${at / RATE}`).toBe(true);
    }
    const heard: number[] = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        heard.push(Buffer.concat(chunks).byteLength);
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ text: ` part ${heard.length} ` }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const said = await transcribeSound(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, { audio: plainWav(samples) });
      expect(said.text).toBe(parts.map((_, index) => `part ${index + 1}`).join(" "));
      expect(said.seconds).toBeCloseTo(seconds, 1);
      expect(wavSeconds(plainWav(samples))).toBeCloseTo(seconds, 1);
      for (const size of heard) expect(size).toBeLessThan(240 * RATE * 2 + 2_000);
    } finally {
      server.close();
    }
  });
});

describe("what an engine or a model site sends back", () => {
  it("is used only when it is whole", () => {
    const random = seeded(9_850);
    for (let round = 0; round < 500; round += 1) {
      const wanted = 1 + Math.floor(random() * 4);
      const rows = Array.from({ length: wanted }, (_, index) => ({ index, embedding: Array.from({ length: 5 }, () => random()) }));
      expect(wholeEmbeddings(rows, wanted)).toBe(true);
      const at = Math.floor(random() * wanted);
      const broken = [
        rows.filter((_, index) => index !== at),
        rows.map((row, index) => (index === at ? { ...row, embedding: [] } : row)),
        rows.map((row, index) => (index === at ? { ...row, embedding: [...row.embedding.slice(1), null as unknown as number] } : row)),
        rows.map((row, index) => (index === at ? { ...row, index: row.index + 1 } : row)),
      ][Math.floor(random() * 4)]!;
      expect(wholeEmbeddings(broken, wanted)).toBe(false);
    }
    expect(wholeEmbeddings([], 0)).toBe(false);
  });

  it("names a file that is gone apart from a lost connection", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "np-gone-"));
    const file = { part: "model" as const, name: "m.gguf", size: 4, sha256: "0".repeat(64), urls: ["https://huggingface.co/a/b/resolve/main/m.gguf", "https://modelscope.cn/a/b/m.gguf"] };
    const reason = async (answer: (url: string) => Response) => {
      const asked: string[] = [];
      const pause = async () => {};
      return fetchFile(file, { dir, apiUrl: "https://site.test", signal: new AbortController().signal, onProgress: () => {}, pause, fetch: (async (url: string) => (asked.push(url), answer(url))) as unknown as typeof fetch }).then(
        () => "done",
        (error: unknown) => (error as DownloadError).reason,
      );
    };
    try {
      for (const status of [401, 403, 404, 410]) expect(await reason(() => new Response(null, { status }))).toBe("file_gone");
      expect(await reason((url) => new Response(null, { status: url.includes("huggingface") ? 404 : 500 }))).toBe("download_failed");
      expect(await reason(() => new Response("too long"))).toBe("damaged");
      expect(await reason(() => { throw Object.assign(new Error("too large"), { code: "EFBIG" }); })).toBe("file_too_big");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
