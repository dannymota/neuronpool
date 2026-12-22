import { HOST_ID_HEADER, OFFLINE_AFTER_MS } from "@neuronpool/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app";
import { randomToken, sha256Hex } from "../crypto";
import { memoryFiles } from "../files";
import { MemoryJobHub } from "../jobs/job-hub";
import { MOST_VIDEO_TURNS, moveStrandedVideos } from "../jobs/videos";
import { soundLength } from "../sound-length";
import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { NeuronpoolStore } from "../storage/store";
import { startSqlite } from "../test-d1";
import { json, seeded, signup, testEnv } from "../test-helpers";

const START = Date.UTC(2026, 11, 22, 9);
const VIDEO = "maker/motion";
const SOUND = "whisper-small";
const PICTURE = "flux-schnell";
const SEEDS = Array.from({ length: Number(process.env.SIM_SEEDS ?? 8) }, (_, at) => 11_001 + at);

let d1: D1Database;
let close: () => void;
beforeAll(async () => {
  ({ d1, close } = await startSqlite());
});
afterAll(() => close());
beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});

const STORES = [["memory", () => new MemoryNeuronpoolStore()], ["d1", () => new D1Store(d1)]] as const;
const RUNS = STORES.flatMap(([kind, make]) => SEEDS.map((seed) => [kind, seed, make] as const));

type Computer = { id: string; auth: Record<string, string> };

async function world(name: string, store: NeuronpoolStore, computers: number, models: string[]) {
  const clock = { now: START };
  const files = memoryFiles(() => clock.now);
  const rung: string[] = [];
  const ring = async (id: string) => (rung.push(id), "heard" as const);
  const env = testEnv();
  const app = createApp({ store, jobs: new MemoryJobHub(), now: () => clock.now, files, ring });
  const { cookie, body } = await signup(app, env, `${name}@example.com`);
  const person = { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json", Origin: env.APP_URL! };
  const { id: keyId, key } = await json<{ id: string; key: string }>(await app.request("/v1/api-keys", { method: "POST", headers: person, body: "{}" }, env));
  const hosts: Computer[] = [];
  for (let at = 0; at < computers; at += 1) {
    const id = `${name}-${at}`;
    const token = randomToken("ht-neuronpool-");
    await store.createHostToken({ id: `t-${id}`, account_id: body.account.id, prefix: token.slice(0, 16), token_hash: await sha256Hex(token), created_at: clock.now });
    await store.upsertHost({ id, account_id: body.account.id, os: "linux", hostname: id, runner: "llamacpp", models_json: JSON.stringify(models), resident_models_json: JSON.stringify(models), last_heartbeat_at: clock.now, created_at: clock.now, updated_at: clock.now });
    if (models.includes(VIDEO)) await store.putHostModel({ host_id: id, model_id: VIDEO, alias: null, name: "Motion", repo: "maker/motion", quant: null, kind: "video", size_bytes: 1, files_json: "[]", state: "ready", done_bytes: 1, error: null, attempt: 1, created_at: clock.now, updated_at: clock.now });
    hosts.push({ id, auth: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", [HOST_ID_HEADER]: id } });
  }
  const ask = (method: string, path: string, sent?: unknown) =>
    app.request(path, { method, headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "X-NeuronPool-Route": "self" }, ...(sent === undefined ? {} : { body: JSON.stringify(sent) }) }, env);
  const tell = (host: Computer, path: string, sent: unknown = {}) => app.request(path, { method: "POST", headers: host.auth, body: JSON.stringify(sent) }, env);
  const lease = async (host: Computer) => (await json<{ job: { id: string; attempt: number; request: Record<string, unknown> } | null }>(await tell(host, "/v1/host/lease", { host_id: host.id }))).job;
  return { app, env, store, files, clock, rung, ring, person, keyId, hosts, ask, tell, lease, account: body.account.id as string };
}

describe("asking for what no model does", () => {
  const CASES: Array<[string, object, string | null]> = [
    ["/v1/images/generations", { model: PICTURE, prompt: "a fox", steps: 101 }, "steps"],
    ["/v1/images/generations", { model: PICTURE, prompt: "a fox", steps: 4.5 }, "steps"],
    ["/v1/images/generations", { model: PICTURE, prompt: "a fox", guidance: 31 }, "guidance"],
    ["/v1/images/generations", { model: PICTURE, prompt: "a fox", guidance: "7" }, "guidance"],
    ["/v1/images/generations", { model: PICTURE, prompt: "a fox", seed: 1.5 }, "seed"],
    ["/v1/images/generations", { model: PICTURE, prompt: "a fox", negative_prompt: 5 }, "negative_prompt"],
    ["/v1/images/generations", { model: PICTURE, prompt: "a fox", output_format: "gif" }, "output_format"],
    ["/v1/images/generations", { model: PICTURE, prompt: "a fox", response_format: "file" }, "response_format"],
    ["/v1/images/generations", { model: PICTURE, prompt: "a fox", background: "transparent" }, "background"],
    ["/v1/images/generations", { model: PICTURE, prompt: "a fox", stream: true }, "stream"],
    ["/v1/audio/speech", { model: "any", input: "hello", speed: 5 }, "speed"],
    ["/v1/audio/speech", { model: "any", input: "hello", response_format: "mp3" }, "response_format"],
    ["/v1/audio/speech", { model: "any", input: "hello", stream_format: "sse" }, "stream_format"],
    ["/v1/audio/speech", { model: "any", input: "hello", instructions: "whisper" }, "instructions"],
    ["/v1/audio/speech", { model: "any", input: "hello", voice: 7 }, "voice"],
    ["/v1/audio/speech", { model: "any", input: ["hello"] }, "input"],
    ["/v1/audio/transcriptions", { model: SOUND, audio_b64: "AAAA", response_format: "srt" }, "response_format"],
    ["/v1/audio/transcriptions", { model: SOUND, audio_b64: "AAAA", response_format: "verbose_json" }, "response_format"],
    ["/v1/audio/transcriptions", { model: SOUND, audio_b64: "AAAA", stream: true }, "stream"],
    ["/v1/audio/transcriptions", { model: SOUND, audio_b64: "AAAA", timestamp_granularities: ["word"] }, "timestamp_granularities"],
    ["/v1/videos", { model: VIDEO, prompt: "a fox", seconds: 11 }, "seconds"],
    ["/v1/videos", { model: VIDEO, prompt: "a fox", seconds: "soon" }, "seconds"],
    ["/v1/videos", { model: VIDEO, prompt: "a fox", steps: 0 }, "steps"],
    ["/v1/embeddings", { model: "any", input: [[1, 2, 3]] }, "input"],
    ["/v1/embeddings", { model: "any", input: [1, 2, 3] }, "input"],
    ["/v1/embeddings", { model: "any", input: ["one", " ", "three"] }, "input"],
  ];

  it("is refused by the name of the field, in a sentence", async () => {
    const { ask } = await world("wishes", new MemoryNeuronpoolStore(), 0, []);
    for (const [path, body, param] of CASES) {
      const res = await ask("POST", path, body);
      const { error } = await json<{ error: { message: string; param: string; type: string } }>(res);
      const said = `${path} ${JSON.stringify(body)}`;
      expect(res.status, said).toBe(400);
      expect(error.param, said).toBe(param);
      expect(error.type, said).toBe("invalid_request_error");
      expect(error.message, said).toMatch(/^\S+ .*\.$/);
    }
  });
});

function wav(seconds: number, rate: number, channels: number): Uint8Array {
  const size = Math.round(seconds * rate) * channels * 2;
  const bytes = Buffer.alloc(44 + size);
  bytes.write("RIFF", 0);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(channels, 22);
  bytes.writeUInt32LE(rate, 24);
  bytes.writeUInt32LE(999_999_999, 28);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(size, 40);
  return new Uint8Array(bytes);
}

function mp3(seconds: number, kbps: 48 | 128, tagged: boolean): Uint8Array {
  const index = kbps === 48 ? 3 : 9;
  const size = Math.floor((144 * kbps * 1_000) / 44_100);
  const frames = Math.round((seconds * 44_100) / 1_152);
  const tag = tagged ? Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 2, 0, ...new Array(256).fill(0xff)]) : Buffer.alloc(0);
  const frame = Buffer.alloc(size);
  frame.set([0xff, 0xfb, index << 4, 0]);
  return new Uint8Array(Buffer.concat([tag, ...new Array(frames).fill(frame)]));
}

describe("the length of a recording", () => {
  it("is counted from the sound itself, whatever the sender says and however tightly it is packed", () => {
    const random = seeded(11_100);
    for (let round = 0; round < 60; round += 1) {
      const seconds = 1 + Math.floor(random() * 90);
      const plain = soundLength(wav(seconds, [8_000, 16_000, 44_100][round % 3]!, 1 + (round % 2)));
      expect(plain).toEqual({ seconds, most: seconds });
      const packed = soundLength(mp3(seconds, round % 2 ? 48 : 128, round % 3 === 0));
      expect(Math.abs(packed.seconds - seconds)).toBeLessThanOrEqual(1);
      expect(packed.most).toBe(packed.seconds);
      const cut = wav(seconds, 16_000, 1).subarray(0, 44 + 32_000);
      expect(soundLength(cut).seconds).toBe(1);
      const art = mp3(5, 48, false);
      const size = art.byteLength;
      const head = [0x49, 0x44, 0x33, 4, 0, 0, (size >> 21) & 127, (size >> 14) & 127, (size >> 7) & 127, size & 127];
      expect(soundLength(new Uint8Array([...head, ...art, ...mp3(seconds, 48, false)])).seconds).toBe(soundLength(mp3(seconds, 48, false)).seconds);
    }
  });

  it("is read from the header of other formats, and never above what so many bytes can hold", () => {
    const flac = Buffer.alloc(200_000);
    flac.write("fLaC", 0);
    flac.writeBigUInt64BE((44_100n << 44n) | (44_100n * 30n), 18);
    expect(soundLength(new Uint8Array(flac)).seconds).toBe(30);
    const ogg = Buffer.alloc(100_000);
    ogg.write("OggS", 0);
    ogg[26] = 1;
    ogg.write("OpusHead", 28);
    ogg.write("OggS", 90_000);
    ogg.writeBigInt64LE(48_000n * 25n, 90_006);
    expect(soundLength(new Uint8Array(ogg)).seconds).toBe(25);
    const m4a = Buffer.alloc(400_000);
    m4a.writeUInt32BE(24, 0);
    m4a.write("ftypM4A ", 4);
    m4a.writeUInt32BE(200, 24);
    m4a.write("moov", 28);
    m4a.writeUInt32BE(108, 32);
    m4a.write("mvhd", 36);
    m4a.writeUInt32BE(1_000, 52);
    m4a.writeUInt32BE(42_000, 56);
    expect(soundLength(new Uint8Array(m4a)).seconds).toBe(42);
    ogg.writeBigInt64LE(48_000n * 1_000_000n, 90_006);
    expect(soundLength(new Uint8Array(ogg)).seconds).toBe(Math.ceil(100_000 / 750));
  });

  it("never breaks on nonsense", () => {
    const random = seeded(11_200);
    const heads = ["RIFF....WAVEfmt ", "RIFF....WAVEdata", "ID3", "fLaC", "OggS", "....ftypmoov", "\xff\xfb\x90"];
    for (let round = 0; round < 3_000; round += 1) {
      const bytes = Uint8Array.from({ length: Math.floor(random() * 400) }, () => Math.floor(random() * 256));
      const head = Buffer.from(heads[round % heads.length]!, "latin1");
      bytes.set(head.subarray(0, bytes.length));
      const { seconds, most } = soundLength(bytes);
      expect(Number.isInteger(seconds) && seconds >= 1 && seconds <= most).toBe(true);
    }
  });

  it.each(RUNS)("decides what is recorded, whatever the computer reports (%s, seed %i)", async (kind, seed, make) => {
    const random = seeded(seed);
    const { ask, tell, lease, hosts, store } = await world(`heard-${kind}-${seed}`, make(), 1, [SOUND]);
    const seconds = 2 + Math.floor(random() * 30);
    const told = Math.floor(random() * 90);
    const reply = ask("POST", "/v1/audio/transcriptions", { model: SOUND, audio_b64: Buffer.from(wav(seconds, 16_000, 1)).toString("base64"), duration_seconds: 1 });
    let job = await lease(hosts[0]!);
    while (!job) job = await lease(hosts[0]!);
    const held = await store.getJob(job.id);
    expect(held!.media_units).toBe(seconds);
    await tell(hosts[0]!, `/v1/host/jobs/${job.id}/complete`, { result: { text: "hello" }, usage: { prompt_tokens: told, completion_tokens: 0 } });
    expect(await json(await reply)).toEqual({ text: "hello" });
    const done = await store.getJob(job.id);
    expect(done).toMatchObject({ media_units: Math.min(told, seconds), prompt_tokens: 0, completion_tokens: 0 });
  });
});

describe("a video", () => {
  it.each(RUNS)("rings its computer, moves when that one drops or fails, shows progress and ends when it is deleted (%s, seed %i)", async (kind, seed, make) => {
    const random = seeded(seed);
    const w = await world(`video-${kind}-${seed}`, make(), 4, [VIDEO]);
    const { ask, tell, lease, hosts, store, files, clock, rung, ring } = w;
    const res = await ask("POST", "/v1/videos", { model: VIDEO, prompt: "a fox runs", seconds: "3", negative_prompt: "rain" });
    const made = await json<{ id: string; status: string; seconds: string; size: string }>(res);
    expect(res.status, JSON.stringify(made)).toBe(200);
    expect(made).toMatchObject({ status: "queued", seconds: "3", size: "832x480" });
    expect(rung).toHaveLength(1);
    const id = made.id.replace("video_", "");
    const look = async () => json<{ status: string; progress: number; url?: string; error?: { message: string } }>(await ask("GET", `/v1/videos/${made.id}`));
    const gone = new Set<string>();
    const beat = async () => {
      for (const host of hosts) if (!gone.has(host.id)) await store.heartbeat(host.id, clock.now);
    };
    let finished = false;
    for (let turn = 1; !finished; turn += 1) {
      await beat();
      const holder = hosts.find((host) => host.id === rung.at(-1))!;
      const job = await lease(holder);
      expect(job, `turn ${turn}`).not.toBeNull();
      await tell(holder, `/v1/host/jobs/${id}/start`);
      expect((await look()).progress).toBe(0);
      const percent = 5 + Math.floor(random() * 80);
      clock.now += 25 * 60_000;
      await beat();
      expect(await json(await tell(holder, `/v1/host/jobs/${id}/push`, { content: "", progress: percent }))).not.toHaveProperty("stop");
      await tell(holder, `/v1/host/jobs/${id}/push`, { content: "", progress: percent - 4 });
      expect(await look()).toMatchObject({ status: "in_progress", progress: percent });
      const end = turn >= MOST_VIDEO_TURNS ? "finishes" : (["drops", "fails", "finishes", "deleted"] as const)[Math.floor(random() * 4)]!;
      const before = rung.length;
      if (end === "drops") {
        gone.add(holder.id);
        clock.now += OFFLINE_AFTER_MS + 1_000;
        await beat();
        expect(await moveStrandedVideos({ store, files, ring, now: clock.now })).toBe(1);
      } else if (end === "fails") {
        gone.add(holder.id);
        await tell(holder, `/v1/host/jobs/${id}/fail`, { error: "engine stopped" });
      } else if (end === "deleted") {
        expect(await json(await ask("DELETE", `/v1/videos/${made.id}`))).toEqual({ id: made.id, object: "video.deleted", deleted: true });
        expect((await tell(holder, `/v1/host/jobs/${id}/push`, { content: "" })).status).toBe(409);
        expect((await ask("GET", `/v1/videos/${made.id}`)).status).toBe(404);
        expect(await json(await ask("GET", "/v1/videos"))).toMatchObject({ data: [], has_more: false });
        finished = true;
      } else {
        await tell(holder, `/v1/host/jobs/${id}/complete`, { result: { files: [{ type: "video/webm", size: 3 }] }, usage: { prompt_tokens: 0, completion_tokens: 1 } });
        expect(await look()).toMatchObject({ status: "completed", progress: 100, seconds: "3" });
        expect((await store.getJob(id))!.media_units).toBe(3);
        finished = true;
      }
      if (!finished) {
        expect(rung.length).toBe(before + 1);
        expect(rung.at(-1)).not.toBe(holder.id);
        expect(await look()).toMatchObject({ status: "queued", progress: 0 });
      }
    }
    expect(files.keys().filter((key) => key.startsWith("media/ask/"))).toEqual([]);
  });

  it.each(STORES)("leaves a computer that goes away or pauses before it starts (%s)", async (kind, make) => {
    const { ask, store, files, clock, rung, ring, hosts } = await world(`early-${kind}`, make(), 3, [VIDEO]);
    await ask("POST", "/v1/videos", { model: VIDEO, prompt: "a fox" });
    const sweep = () => moveStrandedVideos({ store, files, ring, now: clock.now });
    expect(await sweep()).toBe(0);
    await store.heartbeat(rung[0]!, clock.now, undefined, undefined, { reason: "manual", until: null });
    expect(await sweep()).toBe(1);
    clock.now += OFFLINE_AFTER_MS + 1_000;
    for (const host of hosts) if (host.id !== rung[1] && host.id !== rung[0]) await store.heartbeat(host.id, clock.now);
    expect(await sweep()).toBe(1);
    expect(new Set(rung).size).toBe(3);
  });

  it.each(STORES)("ends with a reason after its last turn, or at once when no model could make it (%s)", async (kind, make) => {
    const { ask, tell, lease, hosts, rung } = await world(`turns-${kind}`, make(), MOST_VIDEO_TURNS + 1, [VIDEO]);
    const made = await json<{ id: string }>(await ask("POST", "/v1/videos", { model: VIDEO, prompt: "a fox" }));
    const path = `/v1/host/jobs/${made.id.replace("video_", "")}`;
    for (let turn = 0; turn < MOST_VIDEO_TURNS; turn += 1) {
      const holder = hosts.find((host) => host.id === rung.at(-1))!;
      expect(await lease(holder)).not.toBeNull();
      await tell(holder, `${path}/fail`, { error: turn === MOST_VIDEO_TURNS - 1 ? "out_of_memory" : "engine stopped" });
    }
    expect(await json(await ask("GET", `/v1/videos/${made.id}`))).toMatchObject({ status: "failed", error: { code: "video_failed", message: expect.stringMatching(/ran out of memory/) } });
    const second = await json<{ id: string }>(await ask("POST", "/v1/videos", { model: VIDEO, prompt: "a fox" }));
    const holder = hosts.find((host) => host.id === rung.at(-1))!;
    await lease(holder);
    await tell(holder, `/v1/host/jobs/${second.id.replace("video_", "")}/fail`, { error: "request_refused:invalid_request" });
    expect(await json(await ask("GET", `/v1/videos/${second.id}`))).toMatchObject({ status: "failed", error: { code: "invalid_request" } });
  });

  it.each(STORES)("is listed newest first, a page at a time, to its owner only (%s)", async (kind, make) => {
    const w = await world(`list-${kind}`, make(), 1, [VIDEO]);
    const ids: string[] = [];
    for (let at = 0; at < 5; at += 1) {
      if (at % 2) w.clock.now += 1_000;
      ids.push((await json<{ id: string }>(await w.ask("POST", "/v1/videos", { model: VIDEO, prompt: `fox ${at}` }))).id);
    }
    const seen: string[] = [];
    let after = "";
    for (;;) {
      const page = await json<{ data: { id: string; created_at: number }[]; has_more: boolean; last_id: string }>(await w.ask("GET", `/v1/videos?limit=2${after}`));
      seen.push(...page.data.map((video) => video.id));
      if (!page.has_more) break;
      after = `&after=${page.last_id}`;
    }
    expect([...seen].sort()).toEqual([...ids].sort());
    expect(new Set(seen.slice(0, 2)).has(ids[4]!) || new Set(seen.slice(0, 2)).has(ids[3]!)).toBe(true);
    expect((await w.ask("GET", "/v1/videos?after=video_unknown")).status).toBe(404);
  });
});

describe("a deleted key", () => {
  it.each(STORES)("ends the questions it has waiting and leaves other keys alone (%s)", async (kind, make) => {
    const { app, env, person, ask, store, keyId, account } = await world(`key-${kind}`, make(), 1, [VIDEO]);
    const mine = await json<{ id: string }>(await ask("POST", "/v1/videos", { model: VIDEO, prompt: "a fox" }));
    const id = mine.id.replace("video_", "");
    const row = (await store.getJob(id))!;
    expect(row.key_id).toBe(keyId);
    const other = `other-${kind}`;
    await store.createJob({ ...row, id: other, key_id: "another-key", buyer_account_id: account });
    expect((await app.request(`/v1/api-keys/${keyId}`, { method: "DELETE", headers: person }, env)).status).toBe(200);
    expect(await store.getJob(id)).toMatchObject({ status: "failed", error: "key_deleted" });
    expect(await store.getJob(other)).toMatchObject({ status: "queued" });
  });

  it("refuses a managing key it cannot make", async () => {
    const { app, env, person } = await world("manage", new MemoryNeuronpoolStore(), 0, []);
    const make = async (body: object) => app.request("/v1/api-keys", { method: "POST", headers: person, body: JSON.stringify(body) }, env);
    for (const manage of ["true", 1, {}]) expect(await json(await make({ manage }))).toMatchObject({ error: "invalid_manage", message: expect.any(String) });
    const { pool } = await json<{ pool: { id: string } }>(await app.request("/v1/pools", { method: "POST", headers: person, body: JSON.stringify({ name: "Den" }) }, env));
    expect(await json(await make({ manage: true, pool_id: pool.id }))).toMatchObject({ error: "manage_needs_own_key" });
    expect(await json(await make({ manage: true }))).toMatchObject({ manage: true });
    expect(await json(await make({ manage: false, pool_id: pool.id }))).toMatchObject({ manage: false });
  });
});
