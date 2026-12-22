import { HOST_ID_HEADER } from "@neuronpool/shared";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createApp } from "../app";
import { memoryFiles } from "../files";
import { MemoryJobHub } from "../jobs/job-hub";
import { usualSize } from "../models/bundles";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import { json, seeded, signup, testEnv } from "../test-helpers";
import { imageJobRequest, pictureTrouble, videoTrouble } from "./media";

const NOW = 1_800_000_000_000;
const SEEDS = Array.from({ length: Number(process.env.SIM_SEEDS ?? 40) }, (_, at) => 9_701 + at);
const pick = <T>(random: () => number, from: readonly T[]): T => from[Math.floor(random() * from.length)]!;

describe("asking for pictures", () => {
  it("passes on exactly what was asked, or says what cannot be done", () => {
    const random = seeded(9_700);
    let kept = 0;
    for (let round = 0; round < 3_000; round += 1) {
      const side = () => pick(random, [0, 16, 64, 100, 512, 768, 1000, 1024, 1536, 2048, 2064, 9999]);
      const size = pick(random, [undefined, null, "auto", `${side()}x${side()}`, `${side()}`, "large", 1024]);
      const n = pick(random, [undefined, null, 1, 2, 4, 5, 0, -1, 1.5, "2"]);
      const seed = pick(random, [undefined, -1, 0, 7]);
      const guidance = pick(random, [undefined, 0, 4]);
      const prompt = pick(random, ["a fox", "x".repeat(4_000), "x".repeat(4_001)]);
      const body = { prompt, size, n, seed, guidance } as Parameters<typeof imageJobRequest>[0];
      const wrong = pictureTrouble(body);
      if (wrong) {
        expect(wrong.message).toContain(wrong.param === "prompt" ? "prompt" : wrong.param);
        continue;
      }
      kept += 1;
      const request = imageJobRequest(body)!;
      expect(request.prompt).toBe(prompt);
      expect(request.n).toBe(n ?? 1);
      expect(request.size).toBe(size == null || size === "auto" ? undefined : size);
      expect(request.seed).toBe(seed === undefined || seed < 0 ? undefined : seed);
      expect(request.guidance).toBe(guidance);
      if (request.size) for (const part of request.size.split("x").map(Number)) expect(part % 16 === 0 && part >= 64 && part <= 2048).toBe(true);
    }
    expect(kept).toBeGreaterThan(100);
    expect(usualSize("stable-diffusion-v1-5/stable-diffusion-v1-5")).toBe("512x512");
    expect(videoTrouble({ prompt: "a fox", input_reference: new Blob(["x"]) })?.param).toBe("input_reference");
    expect(videoTrouble({ prompt: "a fox", size: "832x480" })).toBeNull();
  });

  it("gives a working link when a link is asked for, whichever way the computer sends pictures", async () => {
    const files = memoryFiles(() => NOW);
    const store = new MemoryNeuronpoolStore();
    const app = createApp({ store, jobs: new MemoryJobHub(), now: () => NOW, files });
    const env = testEnv();
    const { cookie } = await signup(app, env, "ana@example.com");
    const person = { Cookie: `neuronpool_session=${cookie}` };
    const send = async (method: string, at: string, headers: Record<string, string>, body?: unknown) => app.request(at, { method, headers: { "Content-Type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, env);
    const { token } = await json<{ token: string }>(await send("POST", "/v1/host-tokens", person, {}));
    const { key } = await json<{ key: string }>(await send("POST", "/v1/api-keys", person, {}));
    const auth = { Authorization: `Bearer ${token}` };
    const { host } = await json<{ host: { id: string } }>(await send("POST", "/v1/host/register", auth, { os: "linux", hostname: "box", runner: "llamacpp", models: ["flux-schnell"], slots: 1 }));
    for (const format of ["url", "b64_json"] as const) {
      const reply = send("POST", "/v1/images/generations", { Authorization: `Bearer ${key}`, "X-NeuronPool-Route": "self" }, { model: "flux-schnell", prompt: "a fox", response_format: format });
      let job: { id: string } | null = null;
      while (!job) job = (await json<{ job: { id: string } | null }>(await send("POST", "/v1/host/lease", auth, { host_id: host.id }))).job;
      const picture = Buffer.from("a picture").toString("base64");
      const done = await send("POST", `/v1/host/jobs/${job.id}/complete`, { ...auth, [HOST_ID_HEADER]: host.id }, { result: { created: 1, data: [{ b64_json: picture }] }, usage: { prompt_tokens: 1, completion_tokens: 1 } });
      expect(done.status).toBe(200);
      const res = await reply;
      expect(res.status).toBe(200);
      const { data } = await json<{ data: Array<{ url?: string; b64_json?: string }> }>(res);
      if (format === "b64_json") expect(data).toEqual([{ b64_json: picture }]);
      else expect(await (await app.request(new URL(data[0]!.url!).pathname, {}, env)).text()).toBe("a picture");
    }
  });
});

describe("files kept for a person or an answer", () => {
  it.each(SEEDS)("keeps the newest drafts of each person (seed %i)", async (seed) => {
    const random = seeded(seed);
    let now = NOW;
    const files = memoryFiles(() => now);
    const sent: Record<string, string[]> = { a: [], b: [] };
    for (let at = 0; at < 60; at += 1) {
      now += Math.floor(random() * 3);
      const who = random() < 0.7 ? "a" : "b";
      const key = `drafts/${who}/${Math.floor(random() * 1e9)}`;
      await files.put(key, new Uint8Array([1]), { type: "x" });
      sent[who]!.push(key);
      await files.keepNewest(`drafts/${who}/`, 20);
    }
    for (const who of ["a", "b"]) expect(files.keys().filter((key) => key.startsWith(`drafts/${who}/`)).sort()).toEqual(sent[who]!.slice(-20).sort());
  });

  it("removes finished answers from a copy's data folder and nothing else", async () => {
    const { tidyAnswers, ANSWER_KEPT_MS } = (await import(/* @vite-ignore */ path.resolve(__dirname, "../../../../deploy/tidy.mjs"))) as { tidyAnswers: (folder: string, now: number) => number; ANSWER_KEPT_MS: number };
    const random = seeded(9_799);
    for (const layout of ["do", "v3/do"]) {
      const folder = fs.mkdtempSync(path.join(os.tmpdir(), "np-tidy-"));
      try {
        const now = Date.now();
        const keep: string[] = [];
        let old = 0;
        const write = (at: string, age: number) => {
          fs.mkdirSync(path.dirname(at), { recursive: true });
          fs.writeFileSync(at, "x");
          fs.utimesSync(at, (now - age) / 1000, (now - age) / 1000);
        };
        for (let at = 0; at < 80; at += 1) {
          const name = Array.from({ length: 64 }, () => Math.floor(random() * 16).toString(16)).join("");
          const answer = random() < 0.7;
          const base = path.join(folder, layout, answer ? "neuronpool-JobBridge" : "neuronpool-AccountLock", `${name}.sqlite`);
          const ages = ["", "-shm", "-wal"].map(() => Math.floor(random() * 2 * ANSWER_KEPT_MS));
          ["", "-shm", "-wal"].forEach((end, part) => write(`${base}${end}`, ages[part]!));
          if (answer && Math.min(...ages) >= ANSWER_KEPT_MS + 2_000) old += 1;
          else if (!answer || Math.min(...ages) < ANSWER_KEPT_MS - 2_000) keep.push(...["", "-shm", "-wal"].map((end) => `${base}${end}`));
        }
        const index = path.join(folder, layout, "neuronpool-JobBridge", "metadata.sqlite");
        write(index, 9 * ANSWER_KEPT_MS);
        expect(tidyAnswers(folder, now)).toBeGreaterThanOrEqual(old);
        for (const file of [...keep, index]) expect(fs.existsSync(file), file).toBe(true);
        expect(tidyAnswers(folder, now)).toBe(0);
        expect(old).toBeGreaterThan(0);
      } finally {
        fs.rmSync(folder, { recursive: true, force: true });
      }
    }
    expect(tidyAnswers(path.join(os.tmpdir(), "np-tidy-none"), Date.now())).toBe(0);
  });
});
