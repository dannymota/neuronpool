import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { answerOpener, answerSealer, asThought, openString, PHASE0_MODEL_ID, placeOf, type SealedEnvelope, sealString } from "@neuronpool/shared";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { evaluateReadiness, MIN_JUDGED_ANSWERS } from "../network/readiness";
import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { NeuronpoolStore } from "../storage/store";
import { startSqlite } from "../test-d1";
import { json, seeded } from "../test-helpers";
import type { Job } from "../types";
import { MemoryJobHub, readRelayed } from "./job-hub";
import { patiently } from "./patience";
import { createCoordinatorChannel } from "./seal";

const SEEDS = Array.from({ length: Number(process.env.SIM_SEEDS ?? 40) }, (_, at) => 9_501 + at);
const ROOT = path.resolve(__dirname, "../../../..");

afterEach(() => vi.useRealTimers());

const settled = (fields: Partial<Job>): Job => ({
  id: "job",
  buyer_account_id: "reader",
  host_id: null,
  status: "completed",
  model: PHASE0_MODEL_ID,
  stream: 0,
  request_json: "{}",
  result_json: null,
  error: null,
  prompt_tokens: 1,
  completion_tokens: 1,
  gross_microusd: 0,
  lease_expires_at: null,
  created_at: 0,
  updated_at: 0,
  started_at: 0,
  completed_at: 0,
  ...fields,
});

function reading(res: Response): { text: () => string; closed: () => boolean } {
  let text = "";
  let closed = false;
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  void (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    closed = true;
  })();
  return { text: () => text, closed: () => closed };
}

describe("several readers of one answer", () => {
  it.each(SEEDS)("each keeps its own clock (seed %i)", async (seed) => {
    vi.useFakeTimers();
    const random = seeded(seed);
    const hub = new MemoryJobHub();
    const limit = 60_000;
    await hub.push("answer", "Hello ");
    const first = reading(await hub.wait("answer", true, limit));
    const gap = 1_000 + Math.floor(random() * 50_000);
    await vi.advanceTimersByTimeAsync(gap);
    const second = reading(await hub.wait("answer", true, limit));
    await vi.advanceTimersByTimeAsync(limit - gap + 10);
    expect([first.closed(), second.closed()]).toEqual([true, false]);
    expect(first.text()).toContain("job_timeout");
    const before = second.text().split(": ping").length;
    if (random() < 0.5) {
      await vi.advanceTimersByTimeAsync(gap - 20);
      if (gap > 31_000) expect(second.text().split(": ping").length).toBeGreaterThan(before);
      await hub.complete("answer", { choices: [{ message: { content: "Hello there" }, finish_reason: "stop" }] });
      await vi.advanceTimersByTimeAsync(5);
      expect(second.text()).toContain('"content":"there"');
      expect(second.text()).toContain("[DONE]");
    } else {
      await vi.advanceTimersByTimeAsync(gap + 10);
      expect(second.text()).toContain("job_timeout");
    }
    expect(second.closed()).toBe(true);
  });
});

function sample(): (inferenceId: string, content: string, attestation: string, signPubkey: string) => boolean {
  const page = fs.readFileSync(path.join(ROOT, "apps/web/src/pages/security.tsx"), "utf8");
  const code = /const VERIFY = `([\s\S]*?)`;/.exec(page)![1]!;
  const lines = code.split("\n").filter((line) => !line.startsWith("import "));
  const last = lines.pop()!;
  const run = new Function("ed25519", "sha256", "inferenceId", "content", "attestation", "signPubkey", `${lines.join("\n")}\nreturn ${last}`);
  return (...given) => run(ed25519, sha256, ...given) as boolean;
}

describe("the signature a reader gets", () => {
  it.each(SEEDS)("passes the check the site shows, for these words and no others (seed %i)", async (seed) => {
    const random = seeded(seed);
    const passes = sample();
    const priv = new Uint8Array(32).map(() => Math.floor(random() * 256));
    const pub = Buffer.from(ed25519.getPublicKey(priv)).toString("base64");
    const pieces = Array.from({ length: 1 + Math.floor(random() * 6) }, (_, at) => ["naïve ", "😀 ", "a", "\n", "b "][Math.floor(random() * 5)]! + at);
    const content = pieces.join("");
    const id = `answer-${seed}`;
    const text = new TextEncoder();
    const signed = (words: string, extra = "") => Buffer.from(ed25519.sign(new Uint8Array([...text.encode(id), ...sha256(text.encode(words)), ...text.encode(extra)]), priv)).toString("base64");
    const result = (words: string) => ({ choices: [{ message: { role: "assistant", content: words }, finish_reason: "stop" }], attestation: signed(words), commitment: signed(words, "numbers") });

    const whole = new MemoryJobHub();
    const answered = whole.wait(id, false, 10_000);
    await whole.complete(id, result(content));
    const res = await answered;
    const body = await json<{ choices: Array<{ message: { content: string } }>; attestation?: string; commitment?: string }>(res);
    expect([body.attestation, body.commitment]).toEqual([undefined, undefined]);
    expect(passes(res.headers.get("Inference-Id")!, body.choices[0]!.message.content, res.headers.get("X-NeuronPool-Attestation")!, pub)).toBe(true);
    expect(passes(id, `${content}x`, res.headers.get("X-NeuronPool-Attestation")!, pub)).toBe(false);

    const closed = random() < 0.5;
    const reply = closed ? createCoordinatorChannel(id) : null;
    const live = new MemoryJobHub(closed ? { relay: true } : {});
    const sealers = new Map<number, (words: string) => SealedEnvelope>();
    const lock = (words: string, attempt: number) => {
      if (seed % 3 === 0) return sealString(reply!, words);
      const seal = sealers.get(attempt) ?? answerSealer(reply!);
      sealers.set(attempt, seal);
      return seal(words);
    };
    const push = (words: string, attempt: number) => live.push(id, reply ? "" : words, reply ? lock(words, attempt) : undefined, attempt);
    const moved = random() < 0.4;
    const heard = Math.floor(random() * (pieces.length + 1));
    await push(moved ? "Earlier words. " : pieces[0]!, 1);
    const waiting = await live.wait(id, true, 10_000);
    const stream = closed ? await readRelayed(waiting, id, true, () => {}, false) : waiting;
    if (moved) await push(pieces[0]!, 2);
    for (const piece of pieces.slice(1, heard)) await push(piece, moved ? 2 : 1);
    await live.complete(id, reply ? undefined : result(content), reply ? lock(JSON.stringify(result(content)), moved ? 2 : 1) : undefined, 0, moved ? 2 : 1);
    const chunks = (await stream.text()).split("\n\n").flatMap((frame) => (frame.startsWith("data: {") ? [JSON.parse(frame.slice(6)) as { id: string; attestation?: string; choices: Array<{ delta: { content?: string }; finish_reason: string | null }> }] : []));
    const said = chunks.map((chunk) => chunk.choices[0]?.delta.content ?? "").join("");
    const end = chunks.find((chunk) => chunk.choices[0]?.finish_reason)!;
    expect(chunks.filter((chunk) => chunk.attestation).length).toBe(moved ? 0 : 1);
    if (!moved) expect(passes(end.id, said, end.attestation!, pub)).toBe(true);
    else expect(said).toBe(`Earlier words. ${content}`);
  });
});

describe("a whole answer that takes long", () => {
  it.each(SEEDS)("sends something before a connection goes quiet, and stays readable (seed %i)", async (seed) => {
    vi.useFakeTimers();
    const random = seeded(seed);
    const takes = Math.floor(random() * 200_000);
    const fails = random() < 0.2;
    const status = random() < 0.3 ? 502 : 200;
    const answer = new Promise<Response>((resolve, reject) => {
      setTimeout(() => (fails ? reject(new Error("lost")) : resolve(Response.json({ words: `${seed} 😀` }, { status, headers: { "X-Mark": "kept" } }))), takes);
    });
    answer.catch(() => {});
    let res: Response | null = null;
    let threw = false;
    const reply = patiently(answer).then((given) => (res = given), () => (threw = true));
    await vi.advanceTimersByTimeAsync(Math.min(takes, 50_000) + 1);
    await reply;
    if (takes <= 50_000 && fails) return expect(threw).toBe(true);
    if (takes <= 50_000) return expect([res!.status, res!.headers.get("X-Mark")]).toEqual([status, "kept"]);
    const heard = reading(res!);
    let quiet = 0;
    let size = 0;
    for (let at = 50_001; at <= takes + 1; at += 1_000) {
      await vi.advanceTimersByTimeAsync(1_000);
      quiet = heard.text().length > size ? 0 : quiet + 1_000;
      size = heard.text().length;
      expect(quiet).toBeLessThanOrEqual(16_000);
    }
    await vi.advanceTimersByTimeAsync(10);
    expect(heard.closed()).toBe(true);
    const body = JSON.parse(heard.text()) as { words?: string; error?: { code: string } };
    if (fails) expect(body.error?.code).toBe("internal_error");
    else expect(body.words).toBe(`${seed} 😀`);
  });
});

describe("which models are offered to partners", () => {
  it("counts only what a computer did wrong, on the network, over enough answers", async () => {
    const { d1, close } = await startSqlite();
    try {
      for (const store of [new D1Store(d1), new MemoryNeuronpoolStore()] as NeuronpoolStore[]) {
        const random = seeded(9_601);
        const now = 1_800_000_000_000;
        const account = await store.createAccount("reader@example.com", "x", now);
        const want = { completed: 0, failed: 0 };
        for (let at = 0; at < 160; at += 1) {
          const billable = random() < 0.7 ? 1 : 0;
          const error = [null, null, null, "request_refused:context_length_exceeded", "audio_format_unsupported", "host_failed"][Math.floor(random() * 6)]!;
          await store.createJob(settled({ id: `job-${at}`, buyer_account_id: account.id, created_at: now, billable, status: error ? "failed" : "completed", error }));
          if (billable && !error) want.completed += 1;
          if (billable && error === "host_failed") want.failed += 1;
        }
        expect(await store.reliabilityByModel(now - 1)).toEqual([{ model: PHASE0_MODEL_ID, ...want }]);
      }
    } finally {
      close();
    }
    const host = (id: string, account: string) => ({ id, account_id: account, last_heartbeat_at: 1_000, trust_level: "software", models_json: JSON.stringify(["m"]), resident_models_json: JSON.stringify(["m"]) });
    const hosts = [host("1", "a"), host("2", "a"), host("3", "b")] as unknown as Parameters<typeof evaluateReadiness>[0]["hosts"];
    const ready = (completed: number, failed: number, given = hosts) => evaluateReadiness({ catalog: [{ id: "m" }], hosts: given, reliability: completed + failed > 0 ? [{ model: "m", completed, failed }] : [], now: 1_000 }).models[0]!.is_ready;
    expect(ready(0, 0)).toBe(true);
    expect(ready(0, 0, hosts.slice(0, 2))).toBe(false);
    expect(ready(1, MIN_JUDGED_ANSWERS - 2)).toBe(true);
    expect(ready(94, 6)).toBe(false);
    expect(ready(95, 5)).toBe(true);
  });
});

describe("the thinking of a model that thinks first", () => {
  it.each(SEEDS)("reaches the reader while it is written, once, and never as the answer (seed %i)", async (seed) => {
    const random = seeded(seed);
    const id = `thinking-${seed}`;
    const sealing = random() < 0.6;
    const hub = new MemoryJobHub({ relay: sealing });
    const channel = sealing ? createCoordinatorChannel(id) : null;
    const split = (text: string) => text.match(/[\s\S]{1,4}/gu) ?? [];
    const thought = "Let me think 😀 about it. ".repeat(1 + Math.floor(random() * 4));
    const words = "The answer is four. ".repeat(1 + Math.floor(random() * 4));
    const pieces = [...split(thought).map(asThought), ...split(words)];
    const heardPieces = random() < 0.4 ? Math.floor(random() * (pieces.length + 1)) : pieces.length;
    const leaves = random() < 0.25;
    const left: string[] = [];
    const lock = channel && seed % 3 > 0 ? answerSealer(channel) : (piece: string) => sealString(channel!, piece);
    const say = (piece: string) => (channel ? hub.push(id, "", lock(piece)) : hub.push(id, piece));
    await say(pieces[0]!);
    const response = await hub.wait(id, true, 60_000);
    const answer = sealing ? await readRelayed(response, id, true, () => {}, false, undefined, undefined, { check: (_result, _said, told) => told, done: async () => {}, left: (heard) => void left.push(heard) }) : response;
    const reader = answer.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    const until = async (done: () => boolean) => {
      while (!done()) {
        const next = await reader.read();
        if (next.done) return;
        text += decoder.decode(next.value, { stream: true });
      }
    };
    const read = () => {
      const deltas = text.split("\n\n").filter((frame) => frame.startsWith("data: {")).map((frame) => (JSON.parse(frame.slice(6)) as { choices?: { delta: { content?: string; reasoning_content?: string } }[] }).choices?.[0]?.delta);
      return { thought: deltas.map((delta) => delta?.reasoning_content ?? "").join(""), words: deltas.map((delta) => delta?.content ?? "").join("") };
    };
    for (const piece of pieces.slice(1, heardPieces)) await say(piece);
    const soFar = pieces.slice(0, Math.max(1, heardPieces));
    const thoughtSoFar = soFar.length >= split(thought).length ? thought : split(thought).slice(0, soFar.length).join("");
    await until(() => read().thought === thoughtSoFar);
    expect(read().thought).toBe(thoughtSoFar);
    expect(await hub.said(id)).toBe(split(words).slice(0, Math.max(0, soFar.length - split(thought).length)).join(""));
    if (leaves && sealing) {
      await until(() => read().words === split(words).slice(0, Math.max(0, soFar.length - split(thought).length)).join(""));
      await reader.cancel();
      expect(left).toEqual([read().thought + read().words]);
      return;
    }
    const result = { choices: [{ message: { role: "assistant", content: words, reasoning_content: thought }, finish_reason: "stop" }] };
    if (channel) await hub.complete(id, undefined, lock(JSON.stringify(result)));
    else await hub.complete(id, result);
    await until(() => false);
    expect(read()).toEqual({ thought, words });
    expect(text).toContain("[DONE]");
    expect(text).not.toContain("\\u0001");
  });
});

type Trouble = "none" | "altered" | "renumbered" | "swapped" | "repeated" | "lost";
const TROUBLES: Trouble[] = ["none", "altered", "renumbered", "swapped", "repeated", "lost"];

function flipped(text: string, at: number): string {
  const bytes = Buffer.from(text, "base64");
  bytes[at % bytes.length]! ^= 1;
  return bytes.toString("base64");
}

function troubled<T>(items: T[], trouble: Trouble, at: number, change: (item: T, trouble: Trouble) => T): T[] {
  if (trouble === "swapped") return items.map((item, spot) => (spot === at ? items[at + 1]! : spot === at + 1 ? items[at]! : item));
  if (trouble === "repeated") return [...items.slice(0, at + 1), ...items.slice(at)];
  if (trouble === "lost") return items.filter((_, spot) => spot !== at);
  return items.map((item, spot) => (spot === at ? change(item, trouble) : item));
}

const hurt = (sealed: SealedEnvelope, trouble: Trouble): SealedEnvelope =>
  trouble === "altered" ? { ...sealed, ct: flipped(sealed.ct, 0) } : trouble === "renumbered" ? { ...sealed, nonce: flipped(sealed.nonce, 23) } : sealed;

function relayedBadly(source: Response, trouble: Trouble, at: number): Response {
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const frames = (await source.text()).split("\n\n").filter(Boolean);
      const isPiece = (frame: string) => frame.includes('"kind":"chunk"');
      const pieces = troubled(frames.filter(isPiece), trouble, at, (frame, how) => {
        const said = JSON.parse(frame.slice(6)) as { np_seal: { sealed: SealedEnvelope } };
        return `data: ${JSON.stringify({ np_seal: { ...said.np_seal, sealed: hurt(said.np_seal.sealed, how) } })}`;
      });
      for (const frame of [...pieces, ...frames.filter((one) => !isPiece(one))]) controller.enqueue(new TextEncoder().encode(`${frame}\n\n`));
      controller.close();
    },
  });
  return new Response(body, { status: source.status, headers: source.headers });
}

describe("an answer locked piece by piece with one key", () => {
  it.each(Array.from({ length: 180 }, (_, seed) => seed))("reaches the reader word for word, or not at all (seed %i)", async (seed) => {
    const random = seeded(seed + 9_000);
    const trouble = TROUBLES[seed % TROUBLES.length]!;
    const where = (["computer", "relay", "own server"] as const)[Math.floor(seed / TROUBLES.length) % 3]!;
    const id = `one-key-${seed}`;
    const words = Array.from({ length: 4 + Math.floor(random() * 12) }, (_, at) => ["naïve ", "😀 ", "a", "\n", "same "][Math.floor(random() * 5)]! + (random() < 0.5 ? at : ""));
    const thoughts = random() < 0.4 ? ["Let me ", "see. "] : [];
    const pieces = [...thoughts.map(asThought), ...words];
    const channel = createCoordinatorChannel(id);
    const seal = answerSealer(channel);
    const sealed = pieces.map((piece) => seal(piece));
    expect(new Set(sealed.map((one) => one.epk)).size).toBe(1);
    expect(sealed.map(placeOf)).toEqual(pieces.map((_, at) => at));
    const content = words.join("");
    const result = seal(JSON.stringify({ choices: [{ message: { role: "assistant", content, ...(thoughts.length ? { reasoning_content: thoughts.join("") } : {}) }, finish_reason: "stop" }] }));

    const at = Math.floor(random() * (pieces.length - 1));
    const sent = where === "relay" ? sealed : troubled(sealed, trouble, at, hurt);
    const hub = new MemoryJobHub({ relay: where !== "own server" });
    const early = Math.floor(random() * sent.length);
    for (const piece of sent.slice(0, early + 1)) await hub.push(id, "", piece);
    const response = await hub.wait(id, true, 60_000);
    const relayed = where === "relay" ? relayedBadly(response, trouble, at) : response;
    const reading = where === "own server" ? response : readRelayed(relayed, id, true, () => {}, false);
    const text = Promise.resolve(reading).then((answer) => answer.text());
    for (const piece of sent.slice(early + 1)) await hub.push(id, "", piece);
    await hub.complete(id, undefined, result);
    const frames = (await text).split("\n\n").filter((frame) => frame.startsWith("data: {")).map((frame) => JSON.parse(frame.slice(6)) as { error?: { code: string }; choices?: { delta: { content?: string; reasoning_content?: string } }[] });
    const read = (field: "content" | "reasoning_content") => frames.map((frame) => frame.choices?.[0]?.delta[field] ?? "").join("");
    if (frames.some((frame) => frame.error)) {
      expect([where, trouble]).toEqual(where === "relay" ? ["relay", trouble === "altered" ? "altered" : "renumbered"] : ["computer", "altered"]);
      expect(content.startsWith(read("content"))).toBe(true);
      expect(thoughts.join("").startsWith(read("reasoning_content"))).toBe(true);
      return;
    }
    expect({ words: read("content"), thought: read("reasoning_content") }).toEqual({ words: content, thought: thoughts.join("") });
  });

  it.each(SEEDS)("opens between older and newer programs and servers (seed %i)", (seed) => {
    const random = seeded(seed + 40_000);
    const priv = new Uint8Array(32).map(() => Math.floor(random() * 256));
    const pub = Buffer.from(x25519.getPublicKey(priv)).toString("base64");
    const pieces = Array.from({ length: 1 + Math.floor(random() * 9) }, (_, at) => `${at} 😀 é ${random()}`);
    const seal = answerSealer(pub);
    const open = answerOpener(priv);
    const newer = pieces.map((piece) => seal(piece));
    const older = pieces.map((piece) => sealString(pub, piece));
    expect(newer.map((one) => openString(priv, one))).toEqual(pieces);
    expect([...newer, ...older, ...newer].map((one) => open(one))).toEqual([...pieces, ...pieces, ...pieces]);
    expect(older.map(placeOf)).toEqual(older.map(() => null));
    expect(new Set(newer.map((one) => one.nonce)).size).toBe(pieces.length);
    expect(answerSealer(pub)("again").epk).not.toBe(newer[0]!.epk);
  });
});
