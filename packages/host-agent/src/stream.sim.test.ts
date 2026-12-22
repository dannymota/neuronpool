import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { ANSWER_TROUBLES, OUT_OF_MEMORY, REFUSALS, refusalOf, thoughtIn, openString, sealString } from "@neuronpool/shared";
import { generateHostKeys } from "./keys";
import { ComputerLink } from "./link";
import { makeImages } from "./media";
import { LlamaCppRunner } from "./runner";
import { executeJob } from "./serve";
import type { ChatRequest } from "./runner";

const SEEDS = Array.from({ length: Number(process.env.SIM_SEEDS ?? 12) }, (_, at) => 3_101 + at);
const BITS = ["a", " word", "\uFEFF", "😀", "👩‍👩‍👧", "é", "\n", "\r\n", "data: x", "日本", "\uFEFFstart", "}"];
const NAMES = ["get_weather", "generate_image", "transcribe_audio", "read_context"];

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

function cuts(length: number, most: number, random: () => number): [number, number][] {
  const parts: [number, number][] = [];
  for (let at = 0; at < length; ) {
    const next = Math.min(length, at + 1 + Math.floor(random() * most));
    parts.push([at, next]);
    at = next;
  }
  return parts;
}

const cut = (whole: string, most: number, random: () => number) => cuts(whole.length, most, random).map(([from, to]) => whole.slice(from, to));
const cutBytes = (whole: Buffer, most: number, random: () => number) => cuts(whole.length, most, random).map(([from, to]) => whole.subarray(from, to));
const LONE_HALF = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

async function withEngine<T>(reply: (path: string, asked: string) => { status: number; pieces: (string | Buffer)[]; type?: string }, use: (url: string) => Promise<T>): Promise<T> {
  const server = createServer(async (req, res) => {
    let asked = "";
    for await (const part of req) asked += part;
    if (req.url === "/v1/models") return void res.end(JSON.stringify({ data: [{ id: "m" }] }));
    const { status, pieces, type } = reply(req.url ?? "", asked);
    res.writeHead(status, { "content-type": type ?? "application/json" });
    for (const piece of pieces) {
      res.write(piece);
      await new Promise((resolve) => setImmediate(resolve));
    }
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    return await use(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

async function answerOf(url: string, request: Partial<ChatRequest>, thoughts = false) {
  const keys = generateHostKeys();
  const pushed: string[] = [];
  const seen: { result?: { choices: { message: { content: string; reasoning_content?: string; tool_calls?: { function: { name: string; arguments: string } }[] } }[] }; error?: string } = {};
  await executeJob(
    {
      start: async () => {},
      push: async (_job, text) => {
        expect(LONE_HALF.test(text)).toBe(false);
        pushed.push(openString(keys.sealPriv, sealString(keys.sealPub, text)));
      },
      complete: async (_job, result) => void (seen.result = result as typeof seen.result),
      fail: async (_job, error) => void (seen.error = error),
    },
    new LlamaCppRunner(url),
    { id: "j", model: "m", thoughts, request: { model: "m", stream: true, messages: [{ role: "user", content: "hi" }], ...request } },
  );
  return { ...seen, pushed: pushed.join(""), pieces: pushed };
}

describe("reading an engine's stream, simulated", () => {
  it.each(SEEDS)("passes on every character and the whole tool name, however the engine cuts and ends its events (seed %i)", async (seed) => {
    const random = seeded(seed);
    const pick = <T>(from: readonly T[]): T => from[Math.floor(random() * from.length)]!;
    const answer = Array.from({ length: 20 + Math.floor(random() * 40) }, () => pick(BITS)).join("");
    const name = pick(NAMES);
    const args = JSON.stringify({ city: "Oslo" });
    const end = pick(["\n\n", "\r\n\r\n", "\r\r"]);
    const whole = random() < 0.4;
    const nameParts = whole ? [name, name] : cut(name, 5, random);
    const events = [
      ...cut(answer, 4, random).map((content) => ({ choices: [{ delta: { content } }] })),
      ...nameParts.map((part) => ({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: part } }] } }] })),
      ...cut(args, 6, random).map((part) => ({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: part } }] } }] })),
      { choices: [{ delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 3, completion_tokens: 9 } },
    ];
    const text = events.map((event) => `data: ${JSON.stringify(event)}`).join(end) + (random() < 0.5 ? end : "");
    const seen = await withEngine(
      () => ({ status: 200, type: "text/event-stream", pieces: cutBytes(Buffer.from(text), 60, random) }),
      (url) => answerOf(url, { tools: [{ type: "function", function: { name } }] }),
    );
    const message = seen.result?.choices[0]?.message;
    expect(seen.error).toBeUndefined();
    expect(seen.pushed).toBe(answer);
    expect(message?.content).toBe(answer);
    expect(message?.tool_calls?.[0]?.function).toEqual({ name, arguments: args });
  });

  it.each(SEEDS)("sends thinking as it is written, apart from the words and in order, only to a site that reads it (seed %i)", async (seed) => {
    const random = seeded(seed);
    const some = (count: number) => Array.from({ length: count }, () => BITS[Math.floor(random() * BITS.length)]!).join("");
    const turns = Array.from({ length: 1 + Math.floor(random() * 3) }, () => ({ thought: some(10 + Math.floor(random() * 20)), words: some(5 + Math.floor(random() * 20)) }));
    const field = random() < 0.5 ? "reasoning_content" : "reasoning";
    const events = [
      ...turns.flatMap(({ thought, words }) => [...cut(thought, 5, random).map((part) => ({ choices: [{ delta: { [field]: part } }] })), ...cut(words, 5, random).map((content) => ({ choices: [{ delta: { content } }] }))]),
      { choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 9 } },
    ];
    const text = events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
    for (const reads of [true, false]) {
      const seen = await withEngine(() => ({ status: 200, type: "text/event-stream", pieces: cutBytes(Buffer.from(text), 60, random) }), (url) => answerOf(url, {}, reads));
      const thought = turns.map((turn) => turn.thought).join("");
      const words = turns.map((turn) => turn.words).join("");
      expect(seen.result?.choices[0]?.message).toMatchObject({ content: words, reasoning_content: thought });
      expect(seen.pieces.filter((piece) => thoughtIn(piece) === null).join("")).toBe(words);
      expect(seen.pieces.map((piece) => thoughtIn(piece) ?? "").join("")).toBe(reads ? thought : "");
      if (reads) expect(seen.pieces.map((piece) => thoughtIn(piece) ?? piece).join("")).toBe(turns.map((turn) => turn.thought + turn.words).join(""));
    }
  });

  it.each(SEEDS)("goes on from an opening without repeating it, streamed or not, and passes on how much to think (seed %i)", async (seed) => {
    const random = seeded(seed);
    const some = (count: number) => Array.from({ length: count }, () => BITS[Math.floor(random() * BITS.length)]!).join("");
    const opening = random() < 0.5 ? some(1 + Math.floor(random() * 6)) : null;
    const rest = some(1 + Math.floor(random() * 8));
    const effort = ["low", "none", "high", undefined][seed % 4];
    const messages = [{ role: "user", content: "hi" }, ...(opening === null ? [] : [{ role: "assistant", content: opening }])];
    const wishes: unknown[] = [];
    for (const stream of [true, false]) {
      const seen = await withEngine(
        (_, asked) => {
          wishes.push((JSON.parse(asked) as { chat_template_kwargs?: unknown }).chat_template_kwargs);
          const usage = { prompt_tokens: 3, completion_tokens: 9 };
          if (stream) return { status: 200, type: "text/event-stream", pieces: [`data: ${JSON.stringify({ choices: [{ delta: { content: rest }, finish_reason: "stop" }], usage })}\n\ndata: [DONE]\n\n`] };
          return { status: 200, pieces: [JSON.stringify({ choices: [{ message: { content: (opening ?? "") + rest }, finish_reason: "stop" }], usage })] };
        },
        (url) => answerOf(url, { stream, messages, reasoning_effort: effort }),
      );
      expect(seen.result?.choices[0]?.message.content).toBe(rest);
    }
    const wanted = opening !== null || effort === "none" ? { enable_thinking: false } : effort ? { reasoning_effort: effort } : undefined;
    expect(wishes).toEqual([wanted, wanted]);
  });

  it("asks again without a length when an engine refuses a length over its context, and stops at the length asked for", async () => {
    for (const room of [true, false]) {
      const lengths: unknown[] = [];
      const seen = await withEngine(
        (_, asked) => {
          const { max_tokens: length } = JSON.parse(asked) as { max_tokens?: number };
          lengths.push(length);
          if (length !== undefined || !room) return { status: 400, pieces: [JSON.stringify({ error: { message: "'max_tokens' is too large: 32000. This model's maximum context length is 8192 tokens" } })] };
          const words = Array.from({ length: 60 }, () => `data: ${JSON.stringify({ choices: [{ delta: { content: "a" } }] })}\n\n`);
          return { status: 200, type: "text/event-stream", pieces: [...words, "data: [DONE]\n\n"] };
        },
        (url) => answerOf(url, { max_tokens: 40 }),
      );
      expect(lengths).toEqual([40, undefined]);
      if (room) expect(seen.result?.choices[0]?.message.content.length).toBeLessThan(50);
      else expect(refusalOf(seen.error)).toBe("context_length_exceeded");
    }
  });

  it("never lets an engine open an address from a question", async () => {
    let asked = 0;
    const ask = (part: unknown) => withEngine(() => ((asked += 1), { status: 200, pieces: ["{}"] }), (url) => answerOf(url, { messages: [{ role: "user", content: [part] as unknown as string }] }));
    const far = ["http://192.168.1.1/admin", "https://example.com/a.png", "file:///etc/passwd", "//router/", " data:x"];
    for (const url of far) for (const type of ["image_url", "video_url", "audio_url"]) for (const held of [url, { url }]) expect(refusalOf((await ask({ type, [type]: held })).error)).toBe("unsupported_input");
    expect(asked).toBe(0);
    await ask({ type: "image_url", image_url: { url: "data:image/png;base64,AA==" } });
    expect(asked).toBeGreaterThan(0);
  });

  it.each([
    [400, "tool_choice function name must match exactly one supplied tool: read_context", "invalid_tools"],
    [400, "tool_choice function name must match exactly one supplied tool: generate_image", "invalid_tools"],
    [400, "registry.ollama.ai/library/gemma:2b does not support tools", "tools_unsupported"],
    [500, "image input is not supported - hint: if this is unexpected, you may need to provide the mmproj", "unsupported_input"],
    [400, "the request exceeds the available context size. try increasing the context size", "context_length_exceeded"],
    [400, "This model's maximum context length is 4096 tokens", "context_length_exceeded"],
    [400, "temperature must be a number", "invalid_request"],
  ] as const)("names the reason an engine refuses a question: %i %s", async (status, message, reason) => {
    const seen = await withEngine(() => ({ status, pieces: [JSON.stringify({ error: { message } })] }), (url) => answerOf(url, {}));
    expect(refusalOf(seen.error)).toBe(reason);
    expect(REFUSALS[reason]).toBeTruthy();
  });

  it.each([
    ["required", "stop", "tools_unsupported"],
    [{ type: "function", function: { name: "look" } }, "stop", "tools_unsupported"],
    ["required", "length", null],
    ["auto", "stop", null],
  ] as const)("says so when tools were required (%j, ends by %s) and the model only talked", async (tool_choice, finish_reason, reason) => {
    const events = [{ choices: [{ delta: { content: "It is sunny." } }] }, { choices: [{ delta: {}, finish_reason }], usage: { prompt_tokens: 3, completion_tokens: 4 } }];
    const seen = await withEngine(
      () => ({ status: 200, type: "text/event-stream", pieces: events.map((event) => `data: ${JSON.stringify(event)}\n\n`) }),
      (url) => answerOf(url, { tools: [{ type: "function", function: { name: "look" } }], tool_choice }),
    );
    expect(refusalOf(seen.error)).toBe(reason);
  });

  it("keeps an engine's own failure apart from a refused picture", async () => {
    const made = (status: number, message: string) =>
      withEngine(() => ({ status, pieces: [JSON.stringify({ error: message })] }), (url) => makeImages(url, { prompt: "a cat" }).then(() => "made", (error: Error) => error.message));
    expect(refusalOf(await made(400, "bad width"))).toBe("invalid_request");
    expect(await made(500, "CUDA error: out of memory")).toBe(OUT_OF_MEMORY);
    expect(ANSWER_TROUBLES[OUT_OF_MEMORY]).toBeTruthy();
    expect(refusalOf(await made(500, "crashed"))).toBeNull();
  });
});

describe("a server in front that drops live connections", () => {
  it("is named once, only while the site itself answers", async () => {
    let tries = 0;
    const server = createServer((_req, res) => res.writeHead(426).end());
    server.on("upgrade", (_req, socket) => {
      tries += 1;
      socket.end("HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\n\r\n");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const answers = [false, true];
    const heard: number[] = [];
    const link = new ComputerLink({
      apiUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      token: "t",
      host: "h",
      onRing: () => {},
      onChange: () => {},
      onBlocked: () => {
        heard.push(tries);
        return answers[heard.length - 1]!;
      },
      nap: async () => void (await new Promise((resolve) => setImmediate(resolve))),
    });
    void link.run();
    while (tries < 9) await new Promise((resolve) => setTimeout(resolve, 5));
    link.stop();
    server.close();
    expect(heard).toEqual([3, 4]);
  });
});
