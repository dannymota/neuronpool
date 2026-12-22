import { describe, expect, it } from "vitest";
import { incomingFile, memoryFiles, sha256Bytes } from "./files";
import { createApp } from "./app";
import { randomToken, sha256Hex } from "./crypto";
import { MemoryJobHub } from "./jobs/job-hub";
import { MemoryNeuronpoolStore } from "./storage/memory-store";
import { json, seeded, signup, testEnv } from "./test-helpers";
import { trainingFile } from "./training/keeper";

const MOST = 95 * 1024 * 1024;
const PIECE = 64 * 1024;

function sending(size: number, random: () => number) {
  const held = { made: 0, read: 0, most: 0 };
  let left = size;
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (left === 0) return controller.close();
        const chunk = new Uint8Array(Math.min(left, 1 + Math.floor(random() * PIECE))).fill(7);
        left -= chunk.byteLength;
        held.made += chunk.byteLength;
        held.most = Math.max(held.most, held.made - held.read);
        controller.enqueue(chunk);
      },
    },
    { highWaterMark: 1 },
  );
  return { body, held };
}

const upload = (body: ReadableStream<Uint8Array>, size?: number | string) =>
  new Request("https://pool.test/file", { method: "PUT", body, duplex: "half", ...(size === undefined ? {} : { headers: { "Content-Length": String(size) } }) } as RequestInit);

describe("a file on its way to storage", () => {
  it.each([9_501, 9_502, 9_503, 9_504])("passes through without being held whole (seed %i)", async (seed) => {
    const random = seeded(seed);
    const size = 40 * 1024 * 1024 + Math.floor(random() * 40 * 1024 * 1024);
    const { body, held } = sending(size, random);
    const file = await incomingFile(upload(body, size), MOST);
    expect(held.made).toBeLessThanOrEqual(2 * PIECE);
    for await (const chunk of file as unknown as AsyncIterable<Uint8Array>) held.read += chunk.byteLength;
    expect(held.read).toBe(size);
    expect(held.most).toBeLessThanOrEqual(4 * PIECE);
  });

  it("is refused before it is read when it is empty, too big or its size is nonsense", async () => {
    for (const size of [0, MOST + 1, "-5", "1e3", "lots"]) {
      const { body, held } = sending(1_000, seeded(1));
      expect(await incomingFile(upload(body, size), MOST), String(size)).toBeNull();
      expect(held.read).toBe(0);
    }
    expect(await incomingFile(new Request("https://pool.test/file", { method: "PUT" }), MOST)).toBeNull();
  });

  it("may leave its size out only when it is small", async () => {
    const small = sending(300_000, seeded(2));
    expect(((await incomingFile(upload(small.body), MOST)) as Uint8Array).byteLength).toBe(300_000);
    const big = sending(60 * 1024 * 1024, seeded(3));
    expect((await incomingFile(upload(big.body), MOST)) === null).toBe(true);
    expect(big.held.made).toBeLessThan(9 * 1024 * 1024);
  });

  it("is kept only when it is the file it says it is", async () => {
    const files = memoryFiles();
    const bytes = new Uint8Array(100_000).fill(7);
    const send = async () => (await incomingFile(upload(sending(bytes.byteLength, seeded(4)).body, bytes.byteLength), MOST))!;
    expect(await files.put("a", await send(), { type: "x", sha256: await sha256Bytes(bytes) })).toBe(true);
    expect(await files.put("b", await send(), { type: "x", sha256: "0".repeat(64) })).toBe(false);
    expect(files.keys()).toEqual(["a"]);
    const id = await files.begin("c", "x");
    expect(await files.finish("c", id, [await files.part("c", id, 1, await send()), await files.part("c", id, 2, await send())])).toBe(200_000);
  });
});

describe("a training file sent in pieces", () => {
  const NOW = Date.UTC(2026, 11, 22);
  async function world(env = testEnv()) {
    const files = memoryFiles();
    const store = new MemoryNeuronpoolStore();
    const asked: string[] = [];
    const hubFetch = async (url: string) => {
      asked.push(url);
      return Response.json([]);
    };
    const app = createApp({ store, jobs: new MemoryJobHub(), files, now: () => NOW, hubFetch: hubFetch as never });
    const { body, cookie } = await signup(app, env);
    const account = body.account.id;
    const host = crypto.randomUUID();
    const token = randomToken("ht-neuronpool-");
    await store.createHostToken({ id: "t", account_id: account, prefix: token.slice(0, 16), token_hash: await sha256Hex(token), created_at: NOW });
    await store.upsertHost({ id: host, account_id: account, os: "linux", hostname: "h", runner: "llamacpp", models_json: "[]", last_heartbeat_at: NOW, created_at: NOW, updated_at: NOW } as never);
    const training = crypto.randomUUID();
    await store.createTraining({ id: training, account_id: account, pool_id: null, name: "Mine", method: "sft", base_name: "b", plan_json: "{}", goal_json: "{}", status: "running", progress: 0, error: null, result_json: null, model_id: null, created_at: NOW, updated_at: NOW, finished_at: null });
    await store.addTrainingComputer({ training_id: training, host_id: host, account_id: account, added_at: NOW });
    const file = `${host}.${"a".repeat(20)}`;
    const base = `/v1/host/trainings/${training}/files/${file}`;
    const call = async (method: string, path: string, body?: BodyInit, query = "", headers: Record<string, string> = {}) => {
      const sent: Record<string, string> = body instanceof Uint8Array ? { "Content-Length": String(body.byteLength) } : { "Content-Type": "application/json" };
      const res = await app.request(`${base}${path}?computer=${host}${query}`, { method, headers: { Authorization: `Bearer ${token}`, ...sent, ...headers }, ...(body === undefined ? {} : { body }) }, env);
      return { status: res.status, body: await json<Record<string, unknown>>(res) };
    };
    const site = (method: string, path: string, body?: BodyInit, type = "application/json") => app.request(path, { method, headers: { Cookie: `neuronpool_session=${cookie}`, Origin: env.APP_URL, ...(type ? { "Content-Type": type } : {}) }, ...(body === undefined ? {} : { body }) }, env);
    return { files, store, training, call, site, asked, key: `trainings/${training}/${file}` };
  }

  it.each([801, 802, 803, 804, 805, 806])("is kept whole or not at all, whatever is repeated, lost or cut off (seed %i)", async (seed) => {
    const random = seeded(seed);
    const { files, store, training, call } = await world();
    const parts = Array.from({ length: 2 + Math.floor(random() * 4) }, (_, at) => new Uint8Array(1_000 + Math.floor(random() * 1_000)).fill(at + 1));
    const size = parts.reduce((sum, part) => sum + part.byteLength, 0);
    const { upload } = (await call("POST", "/begin", "{}")).body as { upload: string };
    const pieces: unknown[] = [];
    for (const [at, part] of parts.entries()) {
      for (let again = random() < 0.3 ? 1 : 0; again >= 0; again -= 1) pieces[at] = (await call("PUT", `/pieces/${at + 1}`, part as never, `&upload=${upload}`)).body.piece;
    }
    expect((await call("PUT", "/pieces/1", parts[0] as never, "&upload=nonsense")).status).toBe(409);
    for (const wrong of [pieces.slice(1), [...pieces].reverse(), [null], [{}], "pieces", [{ partNumber: 1, etag: 5 }]]) expect((await call("POST", "/end", JSON.stringify({ upload, pieces: wrong, size }))).status).toBe(400);
    expect((await call("POST", "/end", JSON.stringify({ upload: "nonsense", pieces, size }))).status).toBe(409);
    expect(files.keys()).toEqual([]);
    const how = (["repeated", "missing", "stopped"] as const)[seed % 3]!;
    if (how === "stopped") await store.updateTraining(training, { status: "stopped", updated_at: NOW, finished_at: NOW });
    const ended = await call("POST", "/end", JSON.stringify({ upload, pieces: how === "missing" ? pieces.slice(0, -1) : pieces, size }));
    expect(ended.status, how).toBe({ repeated: 200, missing: 422, stopped: 410 }[how]);
    expect(files.keys().length, how).toBe(how === "repeated" ? 1 : 0);
    if (how !== "repeated") return;
    expect(await call("POST", "/end", JSON.stringify({ upload, pieces, size }))).toEqual({ status: 200, body: { size } });
  });

  it("is refused once the training holds far more than its model could need", async () => {
    const { files, store, training, call } = await world();
    const weights = 1_000_000;
    await store.updateTraining(training, { plan_json: JSON.stringify({ model: [{ size: weights }], params: 100 }) });
    const bytes = new Uint8Array(500).fill(3);
    const hash = { "X-File-Hash": await sha256Bytes(bytes) };
    const most = 5_000_000_000 + 20 * weights;
    for (const [held, status] of [[most - 1, 200], [most, 413]] as const) {
      files.used = async (prefix) => (expect(prefix).toBe(trainingFile(training, "")), held);
      expect((await call("PUT", "", bytes as never, "", hash)).status).toBe(status);
      expect((await call("POST", "/begin", "{}")).status).toBe(status);
    }
    expect(await memoryFiles().used("training/")).toBe(0);
  });

  it("is not kept when the training ends while it is on its way", async () => {
    const { files, store, training, call } = await world();
    const bytes = new Uint8Array(500).fill(3);
    const put = files.put;
    files.put = async (...given) => {
      await store.updateTraining(training, { status: "stopped", updated_at: NOW, finished_at: NOW });
      return put(...given);
    };
    expect((await call("PUT", "", bytes as never, "", { "X-File-Hash": await sha256Bytes(bytes) })).status).toBe(410);
    expect(files.keys()).toEqual([]);
  });

  it("may be sent from a form, and is refused with the reason in words", async () => {
    const { site } = await world();
    const form = new FormData();
    form.set("name", "mine");
    form.set("file", new File([Array.from({ length: 12 }, (_, at) => JSON.stringify({ prompt: `q${at}`, answer: "a" })).join("\n")], "data.jsonl"));
    const read = await site("POST", "/v1/trainings/examples", form, "");
    expect(await json(read)).toMatchObject({ count: 12, shape: "answers", skipped: 0 });
    const long = await site("POST", "/v1/trainings/examples", new TextEncoder().encode("word ".repeat(400_000)) as never, "text/plain");
    const shown = (await long.json()) as { count: number; first: { text: string } };
    expect([long.status, shown.first.text.length]).toEqual([200, 501]);
    expect(shown.count).toBeGreaterThan(900);
    const zip = await site("POST", "/v1/trainings/examples", Uint8Array.from([0x50, 0x4b, 3, 4, 9, 9]) as never, "application/octet-stream");
    expect([zip.status, await json(zip)]).toMatchObject([422, { error: "not_text", reason: "zip", message: expect.stringMatching(/^This is a ZIP or Excel file\. Upload /) }]);
  });

  it("never looks outside when the server has no internet", async () => {
    const { site, asked } = await world(testEnv({ AIR_GAPPED: "1" }));
    const res = await site("GET", "/v1/training/models?q=qwen");
    expect([res.status, await json(res)]).toMatchObject([409, { error: "offline" }]);
    expect(asked).toEqual([]);
    const open = await world();
    await open.site("GET", "/v1/training/models?q=qwen");
    expect(open.asked).toHaveLength(1);
  });
});
