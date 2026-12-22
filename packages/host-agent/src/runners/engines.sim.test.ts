import { EventEmitter } from "node:events";
import { createServer, type Server } from "node:http";
import type { ChildProcess } from "node:child_process";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { JobGoneError } from "../abort";
import { engineAnswerCheck } from "../doctor";
import type { HostConfig } from "../config";
import { pull } from "../models";
import { MlxRunner, MODEL_NOT_FOUND, OllamaRunner, VllmRunner, type ChatRequest } from "../runner";
import { engineNamesText, untilReady } from "./names";
import { VLLM_NEEDS_MODEL } from "./vllm";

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

const pick = <T>(random: () => number, items: readonly T[]): T => items[Math.floor(random() * items.length)]!;

type Engine = {
  url: string;
  port: number;
  names: string[];
  asked: Array<Record<string, unknown>>;
  written: number;
  tokens: number;
  listen(): Promise<void>;
  close(): Promise<void>;
};

async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

async function engine(names: string[], opts: { tokens?: number; gapMs?: number; forgiving?: boolean; scores?: boolean; thoughts?: { as: "reasoning_content" | "reasoning"; pieces: string[] } } = {}): Promise<Engine> {
  const port = await freePort();
  const tokens = opts.tokens ?? 6;
  const state: Engine = {
    url: `http://127.0.0.1:${port}`,
    port,
    names,
    asked: [],
    written: 0,
    tokens,
    listen: () => new Promise<void>((resolve) => server.listen(port, "127.0.0.1", resolve)),
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
  const scored = (token: string) => ({ content: [{ token, logprob: -0.25, top_logprobs: [{ token, logprob: -0.25 }, { token: "other", logprob: -2 }] }] });
  const server: Server = createServer((req, res) => {
    if (req.url === "/api/tags") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ models: state.names.map((name) => ({ name, model: name })) }));
      return;
    }
    if (req.url?.startsWith("/v1/models")) {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ data: state.names.map((id) => ({ id })) }));
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk as Buffer));
    req.on("end", async () => {
      const body = JSON.parse(Buffer.concat(chunks).toString() || "{}") as Record<string, unknown>;
      state.asked.push(body);
      const model = String(body.model ?? "");
      const known = state.names.includes(model) || (opts.forgiving === true && state.names.includes(`${model}:latest`));
      if (!known) {
        res.statusCode = 404;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ error: { message: `The model \`${model}\` does not exist.`, code: "model_not_found" } }));
        return;
      }
      if (body.stream !== true) {
        const words = Array.from({ length: tokens }, (_, index) => `w${index} `);
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            choices: [{ message: { content: words.join(""), ...(opts.thoughts ? { [opts.thoughts.as]: opts.thoughts.pieces.join("") } : {}) }, finish_reason: "stop", logprobs: body.logprobs === true && opts.scores !== false ? { content: words.flatMap((word) => scored(word).content) } : null }],
            usage: { prompt_tokens: 3, completion_tokens: tokens },
          }),
        );
        return;
      }
      let open = true;
      res.on("close", () => {
        open = false;
      });
      res.setHeader("content-type", "text/event-stream");
      for (const piece of opts.thoughts?.pieces ?? []) res.write(`data: ${JSON.stringify({ choices: [{ delta: { [opts.thoughts!.as]: piece } }] })}\n\n`);
      for (let index = 0; index < tokens && open; index += 1) {
        const word = `w${index} `;
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: word }, logprobs: body.logprobs === true && opts.scores !== false ? scored(word) : null }] })}\n\n`);
        state.written += 1;
        await new Promise((resolve) => setTimeout(resolve, opts.gapMs ?? 1));
      }
      if (open) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: tokens } })}\n\n`);
        res.end("data: [DONE]\n\n");
      }
    });
  });
  return state;
}

const SETTINGS = { temperature: 0.3, top_p: 0.8, stop: ["END"], seed: 7, presence_penalty: 0.4, frequency_penalty: 0.2 };
const question = (model: string): ChatRequest => ({ model, messages: [{ role: "user", content: "hello" }], max_tokens: 64, ...SETTINGS }) as ChatRequest;

const saved = { ...process.env };
const opened: Engine[] = [];
const keep = (made: Engine): Engine => {
  opened.push(made);
  return made;
};

afterEach(async () => {
  vi.useRealTimers();
  for (const key of ["NEURONPOOL_MODELS", "NEURONPOOL_MODEL_NAMES", "NEURONPOOL_VLLM_MODEL", "NEURONPOOL_MLX_MODEL", "NEURONPOOL_MODEL_PATH", "NEURONPOOL_RUNNER", "NEURONPOOL_OLLAMA_URL"]) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
  for (const made of opened.splice(0)) await made.close();
});

const REPOS = ["Qwen/Qwen3-4B-Instruct-2507", "meta-llama/Llama-3.3-70B-Instruct", "mistralai/Mistral-Small-3.2-24B-Instruct-2506", "google/gemma-3-12b-it"];

describe("outside engines answer to the model ids a computer lists", () => {
  it.each(Array.from({ length: 12 }, (_, index) => 901 + index))("vLLM started by the app (seed %i)", async (seed) => {
    const random = seeded(seed);
    const repo = pick(random, REPOS);
    const plain = random() < 0.25;
    const id = plain ? "neuronpool-tiny-chat" : repo.toLowerCase();
    const fixed = plain ? random() < 0.6 : random() < 0.3;
    if (fixed) process.env.NEURONPOOL_VLLM_MODEL = repo;
    else delete process.env.NEURONPOOL_VLLM_MODEL;
    delete process.env.NEURONPOOL_MODEL_PATH;
    delete process.env.NEURONPOOL_MODEL_NAMES;
    const cards = 1 + Math.floor(random() * 8);
    const made = keep(await engine([], { tokens: 4 + Math.floor(random() * 6) }));
    const spawned: string[][] = [];
    const runner = new VllmRunner(made.url, {
      models: [id],
      resolveBin: () => "/usr/bin/vllm",
      gpus: async () => [...Array.from({ length: cards }, () => ({ vendor: "nvidia" })), { vendor: "amd" }],
      spawn: (_cmd, args) => {
        spawned.push(args);
        const answersTo = args.includes("--served-model-name") ? args.slice(args.indexOf("--served-model-name") + 1) : [args[1]!];
        made.names = answersTo;
        setTimeout(() => void made.listen(), 30 + Math.floor(random() * 200));
        return new EventEmitter() as unknown as ChildProcess;
      },
    });
    if (plain && !fixed) {
      await expect(runner.start()).rejects.toThrow(VLLM_NEEDS_MODEL);
      expect(spawned).toEqual([]);
      return;
    }
    await runner.start();
    expect(spawned).toHaveLength(1);
    expect(spawned[0]!.slice(0, 2)).toEqual(["serve", fixed ? repo : id]);
    expect(spawned[0]![spawned[0]!.indexOf("--tensor-parallel-size") + 1]).toBe(String(cards));
    expect(await runner.models()).toEqual([id]);
    const streamed = random() < 0.5;
    const heard: string[] = [];
    const answer = await runner.complete(question(id), streamed ? async (token) => void heard.push(token) : undefined);
    expect(answer.content).toBe(Array.from({ length: made.tokens }, (_, index) => `w${index} `).join(""));
    expect(answer.logprobs).toHaveLength(made.tokens);
    if (streamed) expect(heard.join("")).toBe(answer.content);
    const sent = made.asked.at(-1)!;
    expect(made.names).toContain(sent.model);
    expect(sent).toMatchObject({ ...SETTINGS, max_tokens: 64, logprobs: true, top_logprobs: 5, stream: streamed });
    expect(sent).not.toHaveProperty("n_probs");
  });

  it.each(Array.from({ length: 8 }, (_, index) => 921 + index))("vLLM somebody else started (seed %i)", async (seed) => {
    const random = seeded(seed);
    const repo = pick(random, REPOS);
    const served = random() < 0.5 ? repo : `team-${Math.floor(random() * 90) + 10}`;
    const made = keep(await engine([served]));
    await made.listen();
    const id = repo.toLowerCase();
    const other = pick(random, REPOS.filter((name) => name !== repo)).toLowerCase();
    if (served === repo) delete process.env.NEURONPOOL_MODEL_NAMES;
    else process.env.NEURONPOOL_MODEL_NAMES = engineNamesText({ [id]: served });
    const runner = new VllmRunner(made.url, { models: [id, other], resolveBin: () => null });
    await runner.start();
    expect(await runner.models()).toEqual([id]);
    const answer = await runner.complete(question(id));
    expect(answer.completion_tokens).toBe(made.tokens);
    expect(made.asked.at(-1)!.model).toBe(served);
    const before = made.asked.length;
    await expect(runner.complete(question(other))).rejects.toThrow(MODEL_NOT_FOUND);
    expect(made.asked).toHaveLength(before);
  });

  it.each(Array.from({ length: 12 }, (_, index) => 941 + index))("Ollama pulls a name that exists and answers with it (seed %i)", async (seed) => {
    const random = seeded(seed);
    const repo = pick(random, REPOS);
    const id = repo.toLowerCase();
    const source = `unsloth/${repo.split("/")[1]}-GGUF`;
    const quant = pick(random, ["Q4_K_M", "Q5_K_M", "Q8_0", "Q3_K_M"]);
    const already = ["llama3.2:latest", "nomic-embed-text:latest", "phi4:14b"].filter(() => random() < 0.5);
    const ollama = keep(await engine([...already], { forgiving: true }));
    await ollama.listen();
    const known = random() < 0.7;
    const from = !known && random() < 0.5 ? pick(random, ["qwen3:4b", "gemma3"]) : undefined;
    const siteAsked: string[] = [];
    const site: Server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://site");
      siteAsked.push(`${url.pathname}?${url.searchParams}`);
      res.setHeader("content-type", "application/json");
      if (req.headers.authorization !== "Bearer nph_scenario") {
        res.statusCode = 401;
        res.end(JSON.stringify({ error: "unauthorized" }));
      } else if (url.pathname === "/v1/library/search") {
        res.end(JSON.stringify({ models: known ? [{ id: "someone/else", repo: "someone/else-GGUF" }, { id, repo: source }] : [{ id: "someone/else", repo: "someone/else-GGUF" }] }));
      } else if (url.pathname === "/v1/library/model") {
        res.end(JSON.stringify({ fits: url.searchParams.get("repo") === source && Number(url.searchParams.get("room")) > 0 ? quant : null, model: { id } }));
      } else {
        res.statusCode = 404;
        res.end("{}");
      }
    });
    const sitePort = await freePort();
    await new Promise<void>((resolve) => site.listen(sitePort, "127.0.0.1", resolve));
    try {
      process.env.NEURONPOOL_RUNNER = "ollama";
      delete process.env.NEURONPOOL_MODEL_NAMES;
      const cfg: HostConfig = { apiUrl: `http://127.0.0.1:${sitePort}`, hostToken: "nph_scenario" };
      const pulls: string[] = [];
      const exec = (_cmd: string, args: string[]) => {
        pulls.push(args.join(" "));
        const name = args[1]!;
        const real = name.startsWith("hf.co/") || name === from;
        if (real) ollama.names.push(name.includes(":") ? name : `${name}:latest`);
        return { status: real ? 0 : 1, stdout: "", stderr: real ? "" : "pull model manifest: file does not exist" };
      };
      const work = pull(cfg, id, { ollamaExec: exec, ollamaBaseUrl: ollama.url, ollamaTag: from, room: 24 * 1024 ** 3 });
      if (!known && !from) {
        await expect(work).rejects.toThrow(`neuronpool models pull ${id} --from <ollama name>`);
        expect(cfg.models ?? []).toEqual([]);
        expect(await new OllamaRunner(ollama.url, { models: [id] }).models()).toEqual([]);
        return;
      }
      const pulled = await work;
      const name = from ?? `hf.co/${source}:${quant}`;
      expect(pulled.path).toBe(`ollama:${name}`);
      expect(pulls).toEqual([`pull ${name}`]);
      if (from) expect(siteAsked).toEqual([]);
      expect(cfg.models).toEqual([id]);
      expect(cfg.engineNames).toEqual({ [id]: name });
      await pull(cfg, id, { ollamaExec: exec, ollamaBaseUrl: ollama.url, ollamaTag: from, room: 24 * 1024 ** 3 });
      expect(pulls).toHaveLength(1);

      process.env.NEURONPOOL_MODEL_NAMES = engineNamesText(cfg.engineNames!);
      const absent = "deepseek-ai/deepseek-r1-distill-qwen-14b";
      const runner = new OllamaRunner(ollama.url, { models: [id, absent] });
      await runner.start();
      expect(await runner.models()).toEqual([id]);
      const answer = await runner.complete(question(id));
      expect(answer.logprobs).toHaveLength(ollama.tokens);
      expect(ollama.names).toContain(ollama.asked.at(-1)!.model);
      expect(ollama.asked.at(-1)).toMatchObject(SETTINGS);
      await expect(runner.complete(question(absent))).rejects.toThrow(MODEL_NOT_FOUND);
      expect(await engineAnswerCheck(runner)).toEqual([`ok: ollama answers for ${id}`]);
      const silent = keep(await engine([...ollama.names], { forgiving: true, scores: false }));
      await silent.listen();
      expect(await engineAnswerCheck(new OllamaRunner(silent.url, { models: [id, absent] }))).toEqual([`warn: ollama answers for ${id} without word scores, so answers can't be checked and this computer gets pool questions only`]);
      expect(await engineAnswerCheck(new OllamaRunner(silent.url, { models: [absent] }))).toEqual(["warn: ollama has no model to share, so this computer gets no questions"]);
      for (const name of already) {
        await runner.complete(question(name.replace(/:latest$/, "")));
        expect(ollama.asked.at(-1)!.model).toBe(name);
      }
    } finally {
      await new Promise<void>((resolve) => site.close(() => resolve()));
    }
  });

  it.each(Array.from({ length: 16 }, (_, index) => 981 + index))("shares every chat model an engine holds when none is chosen, and answers by the shared name (seed %i)", async (seed) => {
    const random = seeded(seed);
    const kind = seed % 2 === 0 ? "vllm" : "ollama";
    const chat = [
      ["llama3.2:3b", "llama3.2:3b"],
      ["deepseek-r1:latest", "deepseek-r1"],
      ["Qwen/Qwen3-4B-Instruct-2507", "qwen/qwen3-4b-instruct-2507"],
      ["/srv/models/Tuned-One", "tuned-one"],
      ["/srv/models/One-Q8_0.gguf", "one-q8_0"],
    ] as const;
    const others = ["nomic-embed-text:latest", "bge-m3:latest", "all-minilm:l6-v2", "gpt-oss:120b-cloud", "kimi-k2:cloud"];
    const held = chat.filter(() => random() < 0.6);
    const made = keep(await engine([...held.map(([served]) => served), ...others.filter(() => random() < 0.5)].sort(() => random() - 0.5)));
    await made.listen();
    delete process.env.NEURONPOOL_MODELS;
    const renamed = held.length > 0 && random() < 0.5 ? held[0]! : null;
    if (renamed) process.env.NEURONPOOL_MODEL_NAMES = engineNamesText({ "llama-3.2-1b-instruct": renamed[0] });
    else delete process.env.NEURONPOOL_MODEL_NAMES;
    const shared = held.map(([served, id]) => [served, renamed?.[0] === served ? "llama-3.2-1b-instruct" : id] as const);
    const runner = kind === "vllm" ? new VllmRunner(made.url, { resolveBin: () => null }) : new OllamaRunner(made.url);
    expect([...(await runner.models())].sort()).toEqual(shared.map(([, id]) => id).sort());
    for (const [served, id] of shared) {
      await runner.complete(question(id));
      expect(made.asked.at(-1)!.model).toBe(served);
    }
    await expect(runner.complete(question("nobody/has-this"))).rejects.toThrow(MODEL_NOT_FOUND);
    made.names.push("Later-Model:latest");
    expect(await runner.models()).toContain("later-model");
  });

  it.each(Array.from({ length: 8 }, (_, index) => 961 + index))("MLX sends the model it was started with, whatever else is cached (seed %i)", async (seed) => {
    const random = seeded(seed);
    const cached = ["mlx-community/Qwen3-4B-Instruct-2507-4bit", "mlx-community/Llama-3.2-3B-Instruct-4bit", "mlx-community/gemma-3-12b-it-qat-4bit", "mlx-community/Mistral-Small-3.2-24B-4bit"].filter(() => random() < 0.7);
    const started = random() < 0.3 ? "/Users/someone/models/tuned-mlx" : (cached[Math.floor(random() * cached.length)] ?? "mlx-community/Phi-4-mini-4bit");
    const listed = [...new Set([...cached, ...(random() < 0.5 ? [started] : [])])];
    const made = keep(await engine(listed));
    await made.listen();
    const answersFor = [...made.names];
    if (!answersFor.includes(started)) made.names = [...made.names, started];
    const id = pick(random, REPOS).toLowerCase();
    const named = random() < 0.5;
    if (named) {
      delete process.env.NEURONPOOL_MLX_MODEL;
      process.env.NEURONPOOL_MODEL_NAMES = engineNamesText({ [id]: started });
    } else {
      process.env.NEURONPOOL_MLX_MODEL = started;
      delete process.env.NEURONPOOL_MODEL_NAMES;
    }
    delete process.env.NEURONPOOL_MODEL_PATH;
    const runner = new MlxRunner(made.url);
    await runner.start();
    const answer = await runner.complete(question(id));
    expect(answer.completion_tokens).toBe(made.tokens);
    expect(made.asked.map((body) => body.model)).toEqual([started]);
  });

  it.each(Array.from({ length: 8 }, (_, index) => 971 + index))("the engine stops writing when the reader leaves (seed %i)", async (seed) => {
    const random = seeded(seed);
    const kind = seed % 2 === 0 ? "vllm" : "ollama";
    const id = pick(random, REPOS).toLowerCase();
    const made = keep(await engine([id], { tokens: 60, gapMs: 5 }));
    await made.listen();
    delete process.env.NEURONPOOL_MODEL_NAMES;
    const runner = kind === "vllm" ? new VllmRunner(made.url, { models: [id], resolveBin: () => null }) : new OllamaRunner(made.url, { models: [id] });
    const leaveAt = 1 + Math.floor(random() * 5);
    let heard = 0;
    await expect(
      runner.complete(question(id), async () => {
        heard += 1;
        if (heard === leaveAt) throw new JobGoneError("job", 410);
      }),
    ).rejects.toBeInstanceOf(JobGoneError);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(heard).toBe(leaveAt);
    expect(made.written).toBeLessThan(leaveAt + 20);
  });

  it.each(Array.from({ length: 6 }, (_, index) => 981 + index))("a starting engine gets time while it is alive, and none once it has quit (seed %i)", async (seed) => {
    const random = seeded(seed);
    vi.useFakeTimers();
    const began = Date.now();
    const loadMs = 45_000 + Math.floor(random() * 400_000);
    const loading = new EventEmitter() as unknown as ChildProcess;
    const up = untilReady(loading, async () => Date.now() - began >= loadMs);
    await vi.advanceTimersByTimeAsync(loadMs + 1_000);
    expect(await up).toBe(true);

    const quitMs = 500 + Math.floor(random() * 20_000);
    const quitting = new EventEmitter();
    const restart = Date.now();
    let checks = 0;
    const down = untilReady(quitting as unknown as ChildProcess, async () => {
      checks += 1;
      return false;
    });
    setTimeout(() => quitting.emit("exit", 1), quitMs);
    await vi.advanceTimersByTimeAsync(quitMs + 500);
    expect(await down).toBe(false);
    expect(Date.now() - restart).toBeLessThan(quitMs + 1_000);
    expect(checks).toBeGreaterThan(0);
    expect(quitting.listenerCount("exit")).toBe(0);

    const stuck = untilReady(new EventEmitter() as unknown as ChildProcess, async () => false);
    await vi.advanceTimersByTimeAsync(10 * 60_000 + 1_000);
    expect(await stuck).toBe(false);
  });

  it.each(Array.from({ length: 8 }, (_, index) => 991 + index))("an answer the engine did not finish is a failure, not an answer (seed %i)", async (seed) => {
    const random = seeded(seed);
    const how = pick(random, ["closes", "breaks", "freezes", "finishes", "finishes_without_reason"] as const);
    const wrote = 1 + Math.floor(random() * 20);
    const { ENGINE_STOPPED, ENGINE_STUCK } = await import("../runner");
    const server = createServer((req, res) => {
      if (req.method === "GET") return void res.end(JSON.stringify({ data: [{ id: "m" }], models: [{ name: "m", model: "m" }] }));
      req.resume().on("end", () => {
        res.setHeader("content-type", "text/event-stream");
        for (let index = 0; index < wrote; index += 1) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `w${index} ` } }] })}\n\n`);
        if (how === "closes") res.end();
        if (how === "breaks") setTimeout(() => res.destroy(), 20);
        if (how === "finishes") res.end(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "length" }] })}\n\n`);
        if (how === "finishes_without_reason") res.end("data: [DONE]\n\n");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const runner = new OllamaRunner(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, { models: ["m"] });
    if (how === "freezes") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let heard = 0;
    const work = runner.complete(question("m"), async () => {
      heard += 1;
    }).then(
      (result) => result.finish_reason ?? "none",
      (error: Error) => error.message,
    );
    if (how === "freezes") {
      while (heard < wrote) await new Promise((resolve) => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(3 * 60_000);
    }
    const ended = await work;
    vi.useRealTimers();
    server.closeAllConnections();
    server.close();
    expect({ how, ended }).toEqual({ how, ended: { closes: ENGINE_STOPPED, breaks: ENGINE_STOPPED, freezes: ENGINE_STUCK, finishes: "length", finishes_without_reason: "none" }[how] });
    expect(heard).toBe(wrote);
  });
});

describe("how much an engine writes, simulated", () => {
  it.each([1, 2, 3, 4, 5, 6, 7, 8])("stops at the length asked for and passes the thinking on (seed %i)", async (seed) => {
    const random = seeded(seed);
    const most = 10 + Math.floor(random() * 40);
    const thinks = random() < 0.5 ? { as: pick(random, ["reasoning_content", "reasoning"] as const), pieces: Array.from({ length: 1 + Math.floor(random() * 9) }, (_, index) => `t${index} `) } : undefined;
    const thought = thinks?.pieces.length ?? 0;
    const over = random() < 0.5;
    const tokens = over ? most + 200 : Math.max(1, most - thought);
    const writer = keep(await engine(["maker/words"], { tokens, thoughts: thinks }));
    await writer.listen();
    const runner = new VllmRunner(writer.url);
    const heard: string[] = [];
    const answer = await runner.complete({ ...question("maker/words"), max_tokens: most, stream: true }, async (token) => {
      if (token) heard.push(token);
    });
    const told = `seed ${seed}: ${tokens} words, ${thought} thoughts, at most ${most}`;
    expect(answer.content, told).toBe(heard.join(""));
    expect(answer.reasoning_content, told).toBe(thinks?.pieces.join("").slice(0, answer.reasoning_content?.length));
    expect(answer.finish_reason, told).toBe(over ? "length" : "stop");
    expect(answer.completion_tokens, told).toBe(over ? most : tokens);
    expect(heard.length + thought, told).toBeLessThanOrEqual(Math.max(most, thought) + 4);
    if (!over) expect([heard.length, answer.reasoning_content], told).toEqual([tokens, thinks?.pieces.join("")]);

    const whole = await runner.complete({ ...question("maker/words"), max_tokens: most });
    expect(whole.reasoning_content, told).toBe(thinks?.pieces.join(""));
  });
});
