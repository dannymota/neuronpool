import { describe, expect, it } from "vitest";
import { JobGoneError } from "./abort";
import type { MediaFile } from "./media";
import type { ChatRequest, InferenceRunner, OnToken, RunnerResult } from "./runner";
import { executeJob, type JobClient, type LeasedJob } from "./serve";

const SEEDS = Array.from({ length: Number(process.env.SIM_SEEDS ?? 40) }, (_, at) => 5_501 + at);

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const nap = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

class Site implements JobClient {
  log: string[] = [];
  words = "";
  open = false;
  constructor(
    readonly delay: number,
    readonly gone: boolean,
  ) {}
  private note(what: string) {
    if (!this.open && what !== "fail") throw new Error(`${what} before the line opened`);
    this.log.push(what);
  }
  async start(id: string) {
    await nap(this.delay);
    if (this.gone) throw new JobGoneError(id, 409);
    this.open = true;
    this.log.push("start");
  }
  async push(_id: string, text: string) {
    this.note("push");
    this.words += text;
  }
  async working() {
    this.note("working");
  }
  async complete() {
    this.note("complete");
  }
  async fail() {
    this.note("fail");
  }
  async sendFile(_id: string, _number: number, _file: MediaFile) {
    this.note("file");
  }
}

class Engine {
  beganAt = 0;
  stopped = false;
  running = false;
  constructor(
    readonly reading: number,
    readonly tokens: string[],
    readonly breaks: boolean,
  ) {}
  async complete(_request: ChatRequest, onToken?: OnToken, stop?: AbortSignal): Promise<RunnerResult> {
    this.beganAt = performance.now();
    this.running = true;
    const halted = new Promise<never>((_, reject) => stop?.addEventListener("abort", () => reject(stop.reason), { once: true }));
    halted.catch(() => {
      this.stopped = true;
    });
    try {
      await Promise.race([nap(this.reading), halted]);
      if (this.breaks) throw new Error("engine broke");
      for (const token of this.tokens) {
        stop?.throwIfAborted();
        await onToken?.(token);
      }
      return { content: this.tokens.join(""), prompt_tokens: 1, completion_tokens: this.tokens.length };
    } finally {
      this.running = false;
    }
  }
  async makeMedia() {
    return [{ mime: "image/png", bytes: new Uint8Array([1]) }];
  }
}

describe("a question answered far from the site", () => {
  it.each(SEEDS)("is read while the line opens, says nothing early, and stops when it went elsewhere (seed %i)", async (seed) => {
    const random = seeded(seed);
    const site = new Site(Math.floor(random() * 60), random() < 0.4);
    const engine = new Engine(Math.floor(random() * 150), Array.from({ length: Math.floor(random() * 12) }, (_, at) => `w${at} `), random() < 0.2);
    const stream = random() < 0.5;
    const keepaliveMs = random() < 0.5 ? 10 : 10_000;
    const picture = random() < 0.2;
    const job: LeasedJob = { id: "job", model: "m", kind: picture ? "image" : "chat", request: { model: "m", stream, messages: [{ role: "user", content: "hi" }], prompt: "hi" } as ChatRequest };
    const askedAt = performance.now();
    const troubles: unknown[] = [];
    const end = await executeJob(site, engine as unknown as InferenceRunner, job, { onTrouble: (error) => troubles.push(error), keepaliveMs });
    const said = `seed ${seed} ${JSON.stringify({ delay: site.delay, gone: site.gone, reading: engine.reading, breaks: engine.breaks, stream, picture })}`;
    if (!picture) expect(engine.beganAt - askedAt, said).toBeLessThan(Math.max(15, site.delay / 2));
    expect(engine.running, said).toBe(false);
    if (site.gone) {
      expect(end, said).toBe("failed");
      expect(site.log, said).toEqual([]);
      expect(troubles[0], said).toBeInstanceOf(JobGoneError);
      if (!picture && !engine.breaks && engine.reading > site.delay + 15) expect(engine.stopped, said).toBe(true);
      return;
    }
    expect(site.log[0], said).toBe("start");
    if (engine.breaks && !picture) {
      expect([end, site.log.at(-1)], said).toEqual(["failed", "fail"]);
      return;
    }
    expect([end, site.log.at(-1)], said).toEqual(["completed", "complete"]);
    if (picture) expect(site.log, said).toContain("file");
    else if (stream) expect(site.words, said).toBe(engine.tokens.join(""));
  });
});
