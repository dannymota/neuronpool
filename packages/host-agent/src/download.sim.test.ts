import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { copiesElsewhere, DownloadError, fetchFile, findFile, partPath, spareFor, storedPath } from "./download";

const HF = "https://huggingface.co/someone/some-model-GGUF/resolve/0123456789abcdef/model-Q4_K_M.gguf";
const MS = "https://modelscope.cn/models/someone/some-model-GGUF/resolve/master/model-Q4_K_M.gguf";
const OWN = "/v1/files/trained/model.gguf";
const PIECE = 16 * 1024;
const SEEDS = Array.from({ length: 160 }, (_, at) => 2_001 + at);
const WORK = fs.mkdtempSync(path.join(os.tmpdir(), "np-download-"));

afterAll(() => fs.rmSync(WORK, { recursive: true, force: true }));

function seeded(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state / 0x1_0000_0000;
  };
}

function bytes(random: () => number, size: number): Buffer {
  const out = Buffer.alloc(size);
  for (let at = 0; at + 4 <= size; at += 4) out.writeUInt32LE(Math.floor(random() * 0x1_0000_0000) >>> 0, at);
  return out;
}

const sha = (data: Buffer) => createHash("sha256").update(data).digest("hex");

const HOLDS = ["right", "longer", "shorter", "changed", "missing", "locked", "down"] as const;
type Holds = (typeof HOLDS)[number];
type Host = { holds: Holds; body: Buffer | null; drops: number; stalls: number; flips: number; ranges: boolean; calls: number; sent: number };

function host(random: () => number, holds: Holds, right: Buffer): Host {
  const middle = Math.floor(right.length / 2);
  const body =
    holds === "right"
      ? right
      : holds === "longer"
        ? Buffer.concat([right.subarray(0, middle), bytes(random, 128), right.subarray(middle)])
        : holds === "shorter"
          ? Buffer.concat([right.subarray(0, middle), right.subarray(middle + 256)])
          : holds === "changed"
            ? Buffer.concat([right.subarray(0, middle), bytes(random, 64), right.subarray(middle + 64)])
            : null;
  return {
    holds,
    body,
    drops: random() < 0.6 ? Math.floor(random() * 14) : 0,
    stalls: random() < 0.3 ? 1 + Math.floor(random() * 4) : 0,
    flips: holds === "right" && random() < 0.15 ? 1 : 0,
    ranges: random() < 0.9,
    calls: 0,
    sent: 0,
  };
}

function network(hosts: Record<string, Host>, random: () => number): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const served = hosts[new URL(String(input)).hostname]!;
    served.calls += 1;
    if (served.holds === "down") throw new Error("connect ECONNREFUSED");
    if (served.holds === "missing") return new Response("not found", { status: 404 });
    if (served.holds === "locked") return new Response("ask for access", { status: 403 });
    const whole = served.body!;
    const range = new Headers(init?.headers).get("range");
    const from = range && served.ranges ? Number(/bytes=(\d+)-/.exec(range)![1]) : 0;
    if (from >= whole.length) return new Response(null, { status: 416 });
    if (served.stalls > 0 && random() < 0.5) {
      served.stalls -= 1;
      throw new Error("socket hang up");
    }
    const sent = Buffer.from(whole.subarray(from));
    if (served.flips > 0) {
      served.flips -= 1;
      sent[Math.floor(random() * sent.length)]! ^= 0xff;
    }
    let cut: number | null = null;
    if (served.drops > 0) {
      served.drops -= 1;
      cut = Math.max(PIECE, Math.floor(sent.length * (0.05 + random() * 0.5)));
    }
    let at = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (cut !== null && at >= cut) return controller.error(new Error("connection reset"));
        if (at >= sent.length) return controller.close();
        const end = Math.min(sent.length, at + PIECE, cut ?? Infinity);
        served.sent += end - at;
        controller.enqueue(new Uint8Array(sent.subarray(at, end)));
        at = end;
      },
    });
    return new Response(stream, { status: range && served.ranges ? 206 : 200 });
  }) as typeof fetch;
}

async function press(file: Parameters<typeof fetchFile>[0], dir: string, fetcher: typeof fetch) {
  let pauses = 0;
  try {
    const at = await fetchFile(file, {
      dir,
      apiUrl: "https://neuronpool.example.test",
      signal: new AbortController().signal,
      fetch: fetcher,
      onProgress: () => {},
      pause: async () => {
        pauses += 1;
      },
    });
    return { ok: true as const, at, pauses };
  } catch (error) {
    return { ok: false as const, reason: error instanceof DownloadError ? error.reason : `threw ${(error as Error).message}`, pauses };
  }
}

describe("downloading a model file over links that drop, lie and differ", () => {
  it.each(SEEDS)("ends with the right bytes whenever one address has them (seed %i)", async (seed) => {
    const random = seeded(seed);
    const size = (64 + Math.floor(random() * 448)) * 1024;
    const right = bytes(random, size);
    const dir = path.join(WORK, String(seed));
    fs.mkdirSync(dir, { recursive: true });
    const one = random() < 0.2;
    const first = host(random, random() < 0.7 ? "right" : HOLDS[Math.floor(random() * HOLDS.length)]!, right);
    const second = host(random, HOLDS[Math.floor(random() * HOLDS.length)]!, right);
    const hosts: Record<string, Host> = one ? { "neuronpool.example.test": first } : { "huggingface.co": first, "modelscope.cn": second };
    const file = { part: "model" as const, name: "model-Q4_K_M.gguf", size, sha256: sha(right), urls: one ? [OWN] : [HF, MS] };
    const target = storedPath(dir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const left = random();
    if (left < 0.25) fs.writeFileSync(`${target}.part`, one ? right.subarray(0, Math.floor(size * random())) : bytes(random, Math.floor(size * random() * 1.2)));
    else if (left < 0.4 && !one) fs.writeFileSync(partPath(target, random() < 0.5 ? HF : MS, false), bytes(random, Math.floor(size * random() * 1.2)));

    const story = () => JSON.stringify({ seed, size, one, hosts: Object.values(hosts).map(({ body: _, ...rest }) => rest) });
    const sure = Object.values(hosts).some((served) => served.holds === "right" && (served.ranges || served.drops === 0));
    const never = Object.values(hosts).every((served) => served.holds !== "right");
    const fetcher = network(hosts, random);
    const result = await press(file, dir, fetcher);

    if (sure) expect(result.ok, story()).toBe(true);
    if (never) expect(result.ok, story()).toBe(false);
    for (const served of Object.values(hosts)) {
      if (served.holds === "missing" || served.holds === "locked") expect(served.calls, story()).toBeLessThanOrEqual(1);
      expect(served.sent, story()).toBeLessThanOrEqual(size * 4);
    }
    if (result.ok) {
      expect(sha(fs.readFileSync(result.at)), story()).toBe(file.sha256);
      expect(fs.readdirSync(path.dirname(target)), story()).toEqual([path.basename(target), `${path.basename(target)}.checked`]);
      return;
    }
    expect(["damaged", "download_failed", "file_gone"], story()).toContain(result.reason);
    expect(result.pauses, story()).toBeLessThanOrEqual(64);
    const gone = Object.values(hosts).filter((served) => served.holds === "missing" || served.holds === "locked").length;
    if (gone === Object.values(hosts).length) expect(result.reason, story()).toBe("file_gone");
    else if (Object.values(hosts).every((served) => served.holds === "missing" || served.holds === "locked" || served.holds === "down")) expect(result.reason, story()).toBe("download_failed");
    if (Object.values(hosts).every((served) => served.holds === "longer" || served.holds === "shorter" || served.holds === "changed")) expect(result.reason, story()).toBe("damaged");

    const mended: Record<string, Host> = Object.fromEntries(Object.entries(hosts).map(([name, served], at) => [name, at === 0 ? { ...host(() => 0.99, "right", right), ranges: true } : { ...served, calls: 0, sent: 0 }]));
    const again = await press(file, dir, network(mended, random));
    expect(again.ok, `after the first address is mended: ${story()}`).toBe(true);
    if (again.ok) expect(sha(fs.readFileSync(again.at))).toBe(file.sha256);
  });

  it("finishes from the pinned address when the second one holds a newer copy", async () => {
    for (const seed of [11, 12, 13]) {
      const random = seeded(seed);
      const size = 4 * 1024 * 1024;
      const right = bytes(random, size);
      const dir = path.join(WORK, `newer-${seed}`);
      const hosts = { "huggingface.co": { ...host(() => 0.99, "right", right), drops: 1, ranges: true }, "modelscope.cn": host(() => 0.99, "longer", right) };
      const file = { part: "model" as const, name: "model-Q4_K_M.gguf", size, sha256: sha(right), urls: [HF, MS] };
      const result = await press(file, dir, network(hosts, random));
      expect(result.ok).toBe(true);
      expect(hosts["modelscope.cn"].calls).toBe(0);
      expect(hosts["huggingface.co"].sent).toBe(size);
    }
  });

  it("keeps going while every try adds bytes, and skips an address that lacks the file", async () => {
    for (const seed of [21, 22]) {
      const random = seeded(seed);
      const size = 4 * 1024 * 1024;
      const right = bytes(random, size);
      const dir = path.join(WORK, `lacks-${seed}`);
      const hosts = { "huggingface.co": { ...host(() => 0.99, "right", right), drops: 40, ranges: true }, "modelscope.cn": host(() => 0.99, "missing", right) };
      const file = { part: "model" as const, name: "model-Q4_K_M.gguf", size, sha256: sha(right), urls: [HF, MS] };
      const result = await press(file, dir, network(hosts, random));
      expect(result.ok).toBe(true);
      expect(hosts["modelscope.cn"].calls).toBe(0);
      expect(hosts["huggingface.co"].sent).toBe(size);
      expect(hosts["huggingface.co"].calls).toBeGreaterThan(6);
    }
  });

  it.each([31, 32, 33, 34, 35, 36, 37, 38])("starts again from where it was when bytes stop arriving (seed %i)", async (seed) => {
    const random = seeded(seed);
    const right = bytes(random, 256 * 1024);
    const file = { part: "model" as const, name: "model.gguf", size: right.length, sha256: sha(right), urls: [HF] };
    const hangs = 1 + Math.floor(random() * 5);
    const starts: number[] = [];
    const fetcher = (async (_url: string, init: RequestInit) => {
      const from = Number(/bytes=(\d+)-/.exec(new Headers(init.headers).get("range") ?? "")?.[1] ?? 0);
      starts.push(from);
      const silent = starts.length <= hangs && random() < 0.4;
      if (silent) return new Promise<Response>((_, reject) => init.signal!.addEventListener("abort", () => reject(init.signal!.reason), { once: true }));
      const upTo = starts.length <= hangs ? Math.min(right.length, from + 8 * 1024) : right.length;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(right.subarray(from, upTo)));
          if (upTo === right.length) controller.close();
        },
      });
      return new Response(body, { status: from > 0 ? 206 : 200 });
    }) as unknown as typeof fetch;
    const dir = path.join(WORK, `still-${seed}`);
    const at = await fetchFile(file, { dir, apiUrl: "https://site.test", signal: new AbortController().signal, fetch: fetcher, stallMs: 30, pause: async () => {}, onProgress: () => {} });
    expect(sha(fs.readFileSync(at))).toBe(file.sha256);
    expect(starts.length).toBe(hangs + 1);
    expect([...starts].sort((a, b) => a - b)).toEqual(starts);
  });

  it("a small model needs little spare room, a large one a gigabyte", () => {
    const MB = 1024 ** 2;
    expect(spareFor(138 * MB)).toBe(394 * MB);
    for (const size of [1, 700 * MB, 768 * MB, 900 * MB, 40_000 * MB]) expect(spareFor(size)).toBe(Math.min(1024 * MB, 256 * MB + size));
  });

  it("a copy another app holds is read once, and again only when it changes", async () => {
    const home = path.join(WORK, "studio-home");
    const kept = { HOME: process.env.HOME, HF_HOME: process.env.HF_HOME, HF_HUB_CACHE: process.env.HF_HUB_CACHE };
    const own = path.join(WORK, "studio-models");
    const right = bytes(seeded(41), 4096);
    const file = { part: "model" as const, name: "model-Q4_K_M.gguf", size: right.length, sha256: sha(right), urls: [HF] };
    try {
      process.env.HOME = home;
      process.env.HF_HUB_CACHE = path.join(WORK, "hub");
      delete process.env.HF_HOME;
      fs.mkdirSync(path.join(home, ".lmstudio"), { recursive: true });
      fs.writeFileSync(path.join(home, ".lmstudio", "settings.json"), JSON.stringify({ downloadsFolder: path.join(WORK, "drive") }));
      const spots = copiesElsewhere(file, home);
      expect(spots).toContain(path.join(WORK, "hub", "models--someone--some-model-GGUF", "blobs", file.sha256));
      const spot = path.join(WORK, "drive", "someone", "some-model-GGUF", "model-Q4_K_M.gguf");
      expect(spots[0]).toBe(spot);
      fs.mkdirSync(path.dirname(spot), { recursive: true });
      fs.writeFileSync(spot, right);
      fs.utimesSync(spot, 1_790_000_000, 1_790_000_000);
      const find = () => findFile(file, own, new AbortController().signal);
      expect(await find()).toBe(spot);
      const { atime, mtime } = fs.statSync(spot);
      const other = bytes(seeded(42), 4096);
      fs.writeFileSync(spot, other);
      fs.utimesSync(spot, atime, mtime);
      expect(await find()).toBe(spot);
      fs.utimesSync(spot, atime, new Date(mtime.getTime() + 5_000));
      expect(await find()).toBeNull();
    } finally {
      for (const [name, value] of Object.entries(kept)) if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
});
