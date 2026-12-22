import { REFUSALS, type Refusal } from "@neuronpool/shared";
import { describe, expect, it } from "vitest";
import { json, makeApp, seeded, signup } from "../test-helpers";

const MODEL = "neuronpool-tiny-chat";
const ROUTES = ["chat", "completions", "messages", "responses"] as const;
type RouteName = (typeof ROUTES)[number];

const ASK: Record<RouteName, { path: string; body: (text: string, stream: boolean) => unknown }> = {
  chat: { path: "/v1/chat/completions", body: (text, stream) => ({ model: MODEL, stream, messages: [{ role: "user", content: text }] }) },
  completions: { path: "/v1/completions", body: (text, stream) => ({ model: MODEL, stream, prompt: text }) },
  messages: { path: "/v1/messages", body: (text, stream) => ({ model: MODEL, stream, max_tokens: 64, messages: [{ role: "user", content: text }] }) },
  responses: { path: "/v1/responses", body: (text, stream) => ({ model: MODEL, stream, input: text }) },
};

describe("a question the model refuses", () => {
  it.each(Array.from({ length: 24 }, (_, index) => 601 + index))("ends at once with the reason, in the shape of the route it came by (seed %i)", async (seed) => {
    const random = seeded(seed);
    const { app, env } = makeApp();
    const { cookie } = await signup(app, env, `refused${seed}@example.com`);
    const session = { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" };
    const computers = 1 + (seed % 3);
    const hosts: { id: string; auth: Record<string, string> }[] = [];
    for (let index = 0; index < computers; index += 1) {
      const token = (await json<{ token: string }>(await app.request("/v1/host-tokens", { method: "POST", headers: session, body: "{}" }, env))).token;
      const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
      const made = await json<{ host: { id: string } }>(await app.request("/v1/host/register", { method: "POST", headers: auth, body: JSON.stringify({ os: "linux", hostname: `box-${index}`, runner: "llamacpp", models: [MODEL] }) }, env));
      hosts.push({ id: made.host.id, auth });
    }
    const key = (await json<{ key: string }>(await app.request("/v1/api-keys", { method: "POST", headers: session, body: "{}" }, env))).key;
    const route = ROUTES[seed % ROUTES.length]!;
    const stream = random() < 0.5;
    const refusal = (["context_length_exceeded", "unsupported_input", "invalid_request"] as Refusal[])[Math.floor(random() * 3)]!;

    const started = Date.now();
    const pending = Promise.resolve(app.request(ASK[route].path, { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "X-NeuronPool-Route": "self", "anthropic-version": "2023-06-01" }, body: JSON.stringify(ASK[route].body("word ".repeat(40), stream)) }, env));
    let handed = 0;
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    for (let turn = 0; turn < 400 && !settled; turn += 1) {
      for (const host of hosts) {
        const leased = await json<{ job: { id: string } | null }>(await app.request("/v1/host/lease", { method: "POST", headers: host.auth, body: JSON.stringify({ host_id: host.id }) }, env));
        if (!leased.job) continue;
        handed += 1;
        await app.request(`/v1/host/jobs/${leased.job.id}/fail`, { method: "POST", headers: host.auth, body: JSON.stringify({ error: `request_refused:${refusal}` }) }, env);
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const res = await pending;
    const text = await res.text();
    const took = Date.now() - started;
    const said = `${route} ${stream ? "streamed" : "whole"} ${res.status} after ${took} ms, handed out ${handed}: ${text.slice(0, 400)}`;

    expect(took, said).toBeLessThan(5_000);
    expect(handed, said).toBe(1);
    expect(text, said).toContain(REFUSALS[refusal]);
    expect(res.status, said).toBe(400);
    expect(res.headers.get("content-type") ?? "", said).toContain("application/json");
    const body = JSON.parse(text);
    if (route === "messages") expect(body, said).toEqual({ type: "error", error: { type: "invalid_request_error", message: REFUSALS[refusal] } });
    else expect(body.error, said).toMatchObject({ type: "invalid_request_error", code: refusal, message: REFUSALS[refusal] });
  });

  it.each(Array.from({ length: 24 }, (_, index) => 631 + index))("moves to another computer when the first one breaks before a word, or says so at once (seed %i)", async (seed) => {
    const random = seeded(seed);
    const { app, env } = makeApp({ firstTokenDeadlineMs: 400 });
    const { cookie } = await signup(app, env, `broke${seed}@example.com`);
    const session = { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" };
    const computers = 1 + (seed % 3);
    const hosts: { id: string; auth: Record<string, string> }[] = [];
    for (let index = 0; index < computers; index += 1) {
      const token = (await json<{ token: string }>(await app.request("/v1/host-tokens", { method: "POST", headers: session, body: "{}" }, env))).token;
      const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
      const made = await json<{ host: { id: string } }>(await app.request("/v1/host/register", { method: "POST", headers: auth, body: JSON.stringify({ os: "linux", hostname: `box-${index}`, runner: "llamacpp", models: [MODEL] }) }, env));
      hosts.push({ id: made.host.id, auth });
    }
    const key = (await json<{ key: string }>(await app.request("/v1/api-keys", { method: "POST", headers: session, body: "{}" }, env))).key;
    const route = ROUTES[seed % ROUTES.length]!;
    const stream = random() < 0.5;

    const started = Date.now();
    const pending = Promise.resolve(app.request(ASK[route].path, { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "X-NeuronPool-Route": "self", "anthropic-version": "2023-06-01" }, body: JSON.stringify(ASK[route].body("hello", stream)) }, env));
    const broke = new Set<string>();
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    for (let turn = 0; turn < 2_000 && !settled; turn += 1) {
      for (const host of hosts) {
        if (broke.has(host.id)) continue;
        const leased = await json<{ job: { id: string } | null }>(await app.request("/v1/host/lease", { method: "POST", headers: host.auth, body: JSON.stringify({ host_id: host.id }) }, env));
        if (!leased.job) continue;
        if (broke.size === 0) {
          broke.add(host.id);
          await app.request(`/v1/host/jobs/${leased.job.id}/fail`, { method: "POST", headers: host.auth, body: JSON.stringify({ error: "boom" }) }, env);
        } else {
          await app.request(`/v1/host/jobs/${leased.job.id}/complete`, { method: "POST", headers: host.auth, body: JSON.stringify({ result: { id: leased.job.id, choices: [{ message: { role: "assistant", content: "second computer says hi" }, finish_reason: "stop" }] }, usage: { prompt_tokens: 2, completion_tokens: 4 } }) }, env);
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const res = await pending;
    const text = await res.text();
    const took = Date.now() - started;
    const said = `${route} ${stream ? "streamed" : "whole"} with ${computers} computers: ${res.status} after ${took} ms: ${text.slice(0, 300)}`;
    expect(took, said).toBeLessThan(8_000);
    if (computers === 1) {
      expect(res.status, said).toBe(502);
      expect(res.headers.get("content-type") ?? "", said).toContain("application/json");
      expect(JSON.parse(text).error, said).toBeTruthy();
    } else {
      expect(res.status, said).toBe(200);
      expect(text, said).toContain("second computer says hi");
    }
  });
});

const MEDIA: { name: string; model: string; path: string; body: Record<string, unknown> }[] = [
  { name: "a picture", model: "flux-schnell", path: "/v1/images/generations", body: { model: "flux-schnell", prompt: "a red door" } },
  { name: "a recording", model: "whisper-small", path: "/v1/audio/transcriptions", body: { model: "whisper-small", audio_b64: btoa("RIFF sound") } },
  { name: "a meaning", model: "nomic-embed-text", path: "/v1/embeddings", body: { model: "nomic-embed-text", input: "a red door" } },
  { name: "a chat", model: MODEL, path: "/v1/chat/completions", body: { model: MODEL, messages: [{ role: "user", content: "hi" }] } },
];

describe("a question nobody can answer", () => {
  it.each(Array.from({ length: 16 }, (_, index) => 701 + index))("is not asked for credits until a computer that serves its model is online (seed %i)", async (seed) => {
    const random = seeded(seed);
    const { app, env } = makeApp();
    const asker = await signup(app, env, `empty${seed}@example.com`);
    const owner = await signup(app, env, `owner${seed}@example.com`);
    const session = (cookie: string) => ({ Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" });
    const key = (await json<{ key: string }>(await app.request("/v1/api-keys", { method: "POST", headers: session(asker.cookie), body: "{}" }, env))).key;
    const ask = (body: unknown, path: string) => app.request(path, { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify(body) }, env);
    const serve = async (model: string, shared: boolean) => {
      const token = (await json<{ token: string }>(await app.request("/v1/host-tokens", { method: "POST", headers: session(owner.cookie), body: "{}" }, env))).token;
      const made = await app.request("/v1/host/register", { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ sell_idle: shared, os: "linux", hostname: `box-${model}`, runner: "llamacpp", models: [model] }) }, env);
      expect(made.status).toBe(200);
    };
    const wanted = MEDIA[Math.floor(random() * MEDIA.length)]!;
    const other = MEDIA.find((one) => one !== wanted)!;
    const told = `seed ${seed}: ${wanted.name}`;

    expect((await ask(wanted.body, wanted.path)).status, told).toBe(503);
    await serve(other.model, true);
    expect((await ask(wanted.body, wanted.path)).status, told).toBe(503);
    await serve(wanted.model, false);
    expect((await ask(wanted.body, wanted.path)).status, told).toBe(503);
    await serve(wanted.model, true);
    const priced = await ask(wanted.body, wanted.path);
    expect(priced.status, told).toBe(402);
    expect(await json(priced), told).toMatchObject({ error: { code: "insufficient_credits" } });
  });

  it.each([801, 802, 803, 804, 805, 806])("names the formats that always work when no computer can read a recording (seed %i)", async (seed) => {
    const { app, env } = makeApp();
    const asker = await signup(app, env, `ogg${seed}@example.com`);
    const session = { Cookie: `neuronpool_session=${asker.cookie}`, "Content-Type": "application/json" };
    const hosts: { id: string; auth: Record<string, string> }[] = [];
    for (let index = 0; index < 1 + (seed % 3); index += 1) {
      const token = (await json<{ token: string }>(await app.request("/v1/host-tokens", { method: "POST", headers: session, body: "{}" }, env))).token;
      const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
      const made = await json<{ host: { id: string } }>(await app.request("/v1/host/register", { method: "POST", headers: auth, body: JSON.stringify({ os: "linux", hostname: `ear-${index}`, runner: "llamacpp", models: ["whisper-small"] }) }, env));
      hosts.push({ id: made.host.id, auth });
    }
    const key = (await json<{ key: string }>(await app.request("/v1/api-keys", { method: "POST", headers: session, body: "{}" }, env))).key;
    const pending = Promise.resolve(
      app.request("/v1/audio/transcriptions", { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "X-NeuronPool-Route": "self" }, body: JSON.stringify({ model: "whisper-small", audio_b64: btoa("OggS recording") }) }, env),
    );
    let settled = false;
    void pending.then(() => {
      settled = true;
    });
    for (let turn = 0; turn < 3_000 && !settled; turn += 1) {
      for (const host of hosts) {
        const leased = await json<{ job: { id: string } | null }>(await app.request("/v1/host/lease", { method: "POST", headers: host.auth, body: JSON.stringify({ host_id: host.id }) }, env));
        if (leased.job) await app.request(`/v1/host/jobs/${leased.job.id}/fail`, { method: "POST", headers: host.auth, body: JSON.stringify({ error: "audio_format_unsupported" }) }, env);
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const res = await pending;
    expect(res.status).toBe(415);
    expect(await json(res)).toMatchObject({ error: { code: "audio_format_unsupported", type: "invalid_request_error" } });
  });

  it.each(["not base64 at all!", "%%%", "a".repeat(41) + "="])("says a recording it cannot read is unreadable (%s)", async (sound) => {
    const { app, env } = makeApp();
    const asker = await signup(app, env, "sound@example.com");
    const key = (await json<{ key: string }>(await app.request("/v1/api-keys", { method: "POST", headers: { Cookie: `neuronpool_session=${asker.cookie}`, "Content-Type": "application/json" }, body: "{}" }, env))).key;
    const res = await app.request("/v1/audio/transcriptions", { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify({ model: "whisper-small", audio_b64: sound }) }, env);
    expect(res.status).toBe(400);
    expect(await json(res)).toMatchObject({ error: { code: "file_unreadable" } });
  });
});
