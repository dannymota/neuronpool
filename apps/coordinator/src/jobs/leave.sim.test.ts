import { HOST_ID_HEADER, PHASE0_MODEL_ID } from "@neuronpool/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../app";
import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { NeuronpoolStore } from "../storage/store";
import { startSqlite } from "../test-d1";
import { json, seeded, signup, testEnv } from "../test-helpers";
import { MemoryJobHub } from "./job-hub";

const SEEDS = Array.from({ length: Number(process.env.SIM_SEEDS ?? 6) }, (_, at) => 9_301 + at);
const ANSWER = "one two three";

async function site(store: NeuronpoolStore, seed: number) {
  const app = createApp({ store, jobs: new MemoryJobHub() });
  const env = testEnv();
  const { cookie } = await signup(app, env, `owner${seed}@example.com`);
  const session = { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" };
  const post = async <T>(path: string, headers: Record<string, string>, body: unknown) => json<T>(await app.request(path, { method: "POST", headers, body: JSON.stringify(body) }, env));
  const { key } = await post<{ key: string }>("/v1/api-keys", session, {});
  const { token } = await post<{ token: string }>("/v1/host-tokens", session, {});
  const auth: Record<string, string> = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  const { host } = await post<{ host: { id: string } }>("/v1/host/register", auth, { os: "linux", hostname: "box", runner: "llamacpp", models: [PHASE0_MODEL_ID], slots: 1 });
  auth[HOST_ID_HEADER] = host.id;
  const ask = async (question: number, stream: boolean, signal?: AbortSignal): Promise<Response> =>
    app.request("/v1/chat/completions", { method: "POST", signal, headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "X-NeuronPool-Route": "self" }, body: JSON.stringify({ model: PHASE0_MODEL_ID, stream, messages: [{ role: "user", content: `question-${question}.` }] }) }, env);
  const lease = async () => (await post<{ job: { id: string; request: { messages: Array<{ content: string }> } } | null }>("/v1/host/lease", auth, { host_id: host.id })).job;
  const complete = (id: string) => app.request(`/v1/host/jobs/${id}/complete`, { method: "POST", headers: auth, body: JSON.stringify({ result: { model: PHASE0_MODEL_ID, choices: [{ index: 0, message: { role: "assistant", content: ANSWER }, finish_reason: "stop" }] }, usage: { prompt_tokens: 3, completion_tokens: 3 } }) }, env);
  return { host: host.id, ask, lease, complete };
}

const until = async (ready: () => Promise<boolean>) => {
  for (let look = 0; look < 400; look += 1) {
    if (await ready()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("never happened");
};

describe("a reader who leaves the line", () => {
  it.each(SEEDS)("gives up the place, and no computer answers it (seed %i)", async (seed) => {
    const { d1, close } = await startSqlite();
    try {
      for (const store of [new D1Store(d1), new MemoryNeuronpoolStore()]) {
        const random = seeded(seed);
        const { host, ask, lease, complete } = await site(store, seed);
        const waiting = async () => (await store.hostRoutingLoad([host]))[0]?.in_flight ?? 0;
        const readers = Array.from({ length: 9 }, (_, question) => ({ question, stream: random() < 0.5, leaves: random() < 0.5, left: new AbortController() }));
        readers[0]!.leaves = true;
        readers[1]!.leaves = false;
        const replies = readers.map((reader) => ask(reader.question, reader.stream, reader.left.signal).then((res) => res.text()).catch(() => "left"));
        await until(async () => (await waiting()) === readers.length);
        const refused = await ask(99, false);
        expect(refused.status, `seed ${seed}`).toBe(429);
        const wait = Number(refused.headers.get("Retry-After"));
        expect(await json(refused)).toEqual({ error: { message: `Every computer is busy. Try again in ${wait} seconds.`, type: "server_error", param: null, code: "overloaded" } });
        const leavers = readers.filter((reader) => reader.leaves);
        const stayers = readers.filter((reader) => !reader.leaves);
        for (const reader of leavers) reader.left.abort();
        await until(async () => (await waiting()) === stayers.length);
        const late = ask(50, false).then((res) => res.text());
        await until(async () => (await waiting()) === stayers.length + 1);
        const answered: string[] = [];
        for (let job = await lease(); job; job = await lease()) {
          answered.push(job.request.messages[0]!.content);
          expect((await complete(job.id)).status, `seed ${seed}`).toBe(200);
        }
        expect(answered.sort(), `seed ${seed}`).toEqual([...stayers.map((reader) => `question-${reader.question}.`), "question-50."].sort());
        for (const reader of stayers) expect(await replies[reader.question], `seed ${seed}`).toContain(ANSWER);
        expect(await late).toContain(ANSWER);
      }
    } finally {
      close();
    }
  });

  it.each([
    { tps: 200, taken: 40 },
    { tps: 1, taken: 9 },
  ])("lets a line grow while the wait is short ($tps words a second)", async ({ tps, taken }) => {
    const store = new MemoryNeuronpoolStore();
    store.hostSpeeds = async (_audience, only) => (only?.hostIds ?? []).map((host_id) => ({ host_id, model: PHASE0_MODEL_ID, tps, first_ms: 100 }));
    const { host, ask } = await site(store, tps);
    const gone = new AbortController();
    const statuses: number[] = [];
    for (let question = 0; question < taken; question += 1) void ask(question, true, gone.signal).then((res) => statuses.push(res.status));
    await until(async () => ((await store.hostRoutingLoad([host]))[0]?.in_flight ?? 0) === taken);
    const next = await ask(99, true, gone.signal);
    expect(next.status).toBe(tps === 1 ? 429 : 200);
    if (tps === 1) expect(next.headers.get("Retry-After")).toBe("10");
    gone.abort();
    await until(async () => ((await store.hostRoutingLoad([host]))[0]?.in_flight ?? 0) === 0);
    expect(statuses.every((status) => status === 200)).toBe(true);
  });
});
