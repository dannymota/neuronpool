import { openString, sealString, type SealedEnvelope } from "@neuronpool/shared";
import { x25519 } from "@noble/curves/ed25519.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { embedToRunnerResult } from "../../../../packages/host-agent/src/runner";
import { createApp } from "../app";
import { memoryFiles } from "../files";
import { MAX_ANSWER_BYTES } from "../hardening";
import { MemoryJobHub } from "../jobs/job-hub";
import { D1Store } from "../storage/d1-store";
import { startSqlite } from "../test-d1";
import { seeded, signup, testEnv } from "../test-helpers";
import type { ChatRequest } from "../types";
import { STORED_ANSWER_MOST } from "./jobs";

const VALUE_MOST = 2_000_000;
const EMBED = "nomic-embed-text";
const HEAR = "whisper-small";

let d1: D1Database;
let close: () => void;

beforeAll(async () => {
  ({ d1, close } = await startSqlite());
});

afterAll(() => close());

function strict(db: D1Database, seen: { largest: number }): D1Database {
  const watch = (statement: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(statement, {
      get(target, name) {
        const real = Reflect.get(target, name, target) as unknown;
        if (name !== "bind") return typeof real === "function" ? (real as (...a: unknown[]) => unknown).bind(target) : real;
        return (...args: unknown[]) => {
          for (const value of args) {
            const size = typeof value === "string" ? new TextEncoder().encode(value).byteLength : value instanceof Uint8Array ? value.byteLength : 0;
            seen.largest = Math.max(seen.largest, size);
            if (size > VALUE_MOST) throw new Error("D1_ERROR: string or blob too big: SQLITE_TOOBIG");
          }
          return watch(target.bind(...args));
        };
      },
    });
  return new Proxy(db, {
    get(target, name) {
      const real = Reflect.get(target, name, target) as unknown;
      if (name === "prepare") return (sql: string) => watch(target.prepare(sql));
      return typeof real === "function" ? (real as (...a: unknown[]) => unknown).bind(target) : real;
    },
  });
}

let worlds = 0;

async function world(seed: number) {
  const random = seeded(seed);
  const seen = { largest: 0 };
  let now = Date.UTC(2026, 11, 20, 12) + seed * 60_000;
  const store = new D1Store(strict(d1, seen));
  const files = memoryFiles(() => now);
  const env = testEnv({});
  const app = createApp({ store, jobs: new MemoryJobHub(), now: () => now, files });
  const tag = `big${seed}_${++worlds}`;
  const asker = await signup(app, env, `asker-${tag}@example.com`);
  const cookie = { "Content-Type": "application/json", Cookie: `neuronpool_session=${asker.cookie}` };
  const { key } = (await (await app.request("/v1/api-keys", { method: "POST", headers: cookie, body: "{}" }, env)).json()) as { key: string };
  const { token } = (await (await app.request("/v1/host-tokens", { method: "POST", headers: cookie, body: "{}" }, env)).json()) as { token: string };
  const secret = new Uint8Array(32).map(() => Math.floor(random() * 256));
  const sealedLink = random() < 0.7;
  const registered = await app.request(
    "/v1/host/register",
    { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify({ os: "linux", hostname: "desk", models: [EMBED, HEAR], ...(sealedLink ? { seal_pubkey: Buffer.from(x25519.getPublicKey(secret)).toString("base64") } : {}) }) },
    env,
  );
  const { host } = (await registered.json()) as { host: { id: string } };
  const computer = (path: string, init: RequestInit = {}, more: Record<string, string> = {}) => app.request(path, { ...init, headers: { Authorization: `Bearer ${token}`, ...(init.body ? { "Content-Type": "application/json" } : {}), ...more } }, env);

  async function take(): Promise<{ id: string; attempt: number; request: ChatRequest & { audio_id?: string; audio_b64?: string }; reply: string | null }> {
    for (let wait = 0; wait < 400; wait += 1) {
      now += 50;
      const leased = (await (await computer("/v1/host/lease", { method: "POST", body: JSON.stringify({ host_id: host.id }) })).json()) as { job: { id: string; attempt: number; request: ChatRequest | { sealed: SealedEnvelope; coordinator_epk: string } } | null };
      if (leased.job) {
        const raw = leased.job.request;
        const request = "sealed" in raw ? (JSON.parse(openString(secret, raw.sealed)) as ChatRequest) : raw;
        return { id: leased.job.id, attempt: leased.job.attempt, request, reply: "sealed" in raw ? raw.coordinator_epk : null };
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error("no question reached the computer");
  }

  async function finish(job: { id: string; attempt: number; reply: string | null }, result: unknown, usage: Record<string, number>): Promise<{ status: number; sent: number }> {
    const body = JSON.stringify({ ...(job.reply ? { sealed: sealString(job.reply, JSON.stringify(result)) } : { result }), usage });
    const done = await computer(`/v1/host/jobs/${job.id}/complete`, { method: "POST", body }, { "X-NeuronPool-Host-Id": host.id, "X-NeuronPool-Attempt": String(job.attempt), "Content-Length": String(new TextEncoder().encode(body).byteLength) });
    return { status: done.status, sent: body.length };
  }

  const stored = async (jobId: string) => (await d1.prepare("SELECT length(request_json) AS asked, length(result_json) AS answered, status FROM jobs WHERE id = ?").bind(jobId).first<{ asked: number; answered: number; status: string }>())!;
  return { app, env, key, random, seen, sealedLink, take, finish, stored, computer, files };
}

describe("answers and uploads larger than a database value", () => {
  const SHAPES: Array<[count: number, dimensions: number]> = [
    [1, 768],
    [5, 768],
    [6, 768],
    [26, 768],
    [100, 768],
    [8, 3_072],
    [2_048, 8],
    [500, 1_024],
    [2_048, 768],
  ];

  it.each(SHAPES.map(([count, dimensions], at) => [1_601 + at, count, dimensions] as const))("returns every embedding (seed %i: %i inputs of %i numbers)", async (seed, count, dimensions) => {
    const w = await world(seed);
    const texts = Array.from({ length: count }, (_, at) => `text ${at}`);
    const asking = w.app.request("/v1/embeddings", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${w.key}`, "X-NeuronPool-Route": "self" }, body: JSON.stringify({ model: EMBED, input: count === 1 ? texts[0] : texts }) }, w.env);
    const job = await w.take();
    expect(job.request.embedding).toBe(true);
    const vectors = texts.map(() => Array.from({ length: dimensions }, () => Math.fround(w.random() * 2 - 1)));
    const made = embedToRunnerResult({ data: vectors.map((embedding, index) => ({ embedding, index })).reverse(), prompt_tokens: count * 3 });
    const result = { id: job.id, object: "chat.completion", model: EMBED, choices: [{ index: 0, message: { role: "assistant", content: made.content }, finish_reason: "stop" }], usage: { prompt_tokens: made.prompt_tokens, completion_tokens: 0, total_tokens: made.prompt_tokens } };
    const done = await w.finish(job, result, { prompt_tokens: made.prompt_tokens, completion_tokens: 0 });
    const story = JSON.stringify({ seed, count, dimensions, sealed: w.sealedLink, sent: done.sent, largest: w.seen.largest });
    expect(done.status, story).toBe(200);
    expect(done.sent, story).toBeLessThan(MAX_ANSWER_BYTES);
    const res = await asking;
    expect(res.status, story).toBe(200);
    const body = (await res.json()) as { data: Array<{ index: number; embedding: number[] }>; usage: { prompt_tokens: number } };
    expect(body.data.length, story).toBe(count);
    expect(body.usage.prompt_tokens, story).toBe(count * 3);
    let worst = 0;
    for (const [at, row] of body.data.entries()) {
      expect(row.index, story).toBe(at);
      expect(row.embedding.length, story).toBe(dimensions);
      for (let n = 0; n < dimensions; n++) worst = Math.max(worst, Math.abs(row.embedding[n]! - vectors[at]![n]!));
    }
    expect(worst, story).toBeLessThan(1e-7);
    const row = await w.stored(job.id);
    expect(row.status, story).toBe("completed");
    expect(row.answered, story).toBeLessThanOrEqual(STORED_ANSWER_MOST);
    expect(w.seen.largest, story).toBeLessThanOrEqual(VALUE_MOST);
  }, 120_000);

  it.each([
    [1_651, 100_000],
    [1_652, 1_900_000],
    [1_653, 3_000_000],
    [1_654, 8_000_000],
    [1_655, 20_000_000],
  ])("hears a recording of any size through file storage (seed %i: %i bytes)", async (seed, size) => {
    const w = await world(seed);
    const sound = new Uint8Array(size);
    for (let at = 0; at < size; at += 997) sound[at] = Math.floor(w.random() * 256);
    const form = new FormData();
    form.set("model", HEAR);
    form.set("file", new Blob([sound], { type: "audio/wav" }), "talk.wav");
    const asking = w.app.request("/v1/audio/transcriptions", { method: "POST", headers: { Authorization: `Bearer ${w.key}`, "X-NeuronPool-Route": "self" }, body: form }, w.env);
    const job = await w.take();
    const story = JSON.stringify({ seed, size, sealed: w.sealedLink, largest: w.seen.largest });
    expect(job.request.audio_b64, story).toBeUndefined();
    expect(typeof job.request.audio_id, story).toBe("string");
    const fetched = await w.computer(`/v1/host/jobs/${job.id}/sound/${job.request.audio_id}`, {}, { "X-NeuronPool-Attempt": String(job.attempt) });
    expect(fetched.status, story).toBe(200);
    const got = new Uint8Array(await fetched.arrayBuffer());
    expect(got.byteLength, story).toBe(size);
    expect(Buffer.compare(Buffer.from(got), Buffer.from(sound)), story).toBe(0);
    const done = await w.finish(job, { text: `heard ${size}`, seconds: 12 }, { prompt_tokens: 12, completion_tokens: 0 });
    expect(done.status, story).toBe(200);
    const res = await asking;
    expect(res.status, story).toBe(200);
    expect(((await res.json()) as { text: string }).text, story).toBe(`heard ${size}`);
    expect((await w.stored(job.id)).asked, story).toBeLessThan(20_000);
    expect(w.seen.largest, story).toBeLessThanOrEqual(VALUE_MOST);
    expect(w.files.keys().filter((name) => name.startsWith("media/sound/")), story).toEqual([]);
  }, 120_000);
});
