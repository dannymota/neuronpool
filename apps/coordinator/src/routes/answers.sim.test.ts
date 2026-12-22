import { ANSWER_TROUBLES, REFUSALS, REFUSED, type Refusal } from "@neuronpool/shared";
import { afterEach, describe, expect, it } from "vitest";
import { resetStallStateForTests } from "../jobs/failover";
import { json, makeApp, signup } from "../test-helpers";

const MODEL = "neuronpool-tiny-chat";
const PATHS = ["/v1/chat/completions", "/v1/completions", "/v1/messages", "/v1/responses"] as const;
const ENDINGS = ["finishes", "fails", "invalid_tools", "tools_unsupported", "context_length_exceeded", "unsupported_input"] as const;
const CASES = PATHS.flatMap((path) => ENDINGS.flatMap((ending) => [true, false].map((stream) => ({ path, ending, stream }))));

afterEach(() => resetStallStateForTests());

async function pool() {
  const { app, env } = makeApp();
  const { cookie } = await signup(app, env, "answers@example.com");
  const session = { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" };
  const post = (path: string, headers: Record<string, string>, body: unknown) => app.request(path, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) }, env);
  const { token } = await json<{ token: string }>(await post("/v1/host-tokens", session, {}));
  const computer = { Authorization: `Bearer ${token}` };
  const { host } = await json<{ host: { id: string } }>(await post("/v1/host/register", computer, { os: "linux", hostname: "box", runner: "llamacpp", models: [MODEL] }));
  const { key } = await json<{ key: string }>(await post("/v1/api-keys", session, { rpm: 50, tpm: 500_000 }));
  const lease = async () => {
    for (let look = 0; look < 80; look += 1) {
      const { job } = await json<{ job: { id: string } | null }>(await post("/v1/host/lease", computer, { host_id: host.id }));
      if (job) return job.id;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error("nothing to answer");
  };
  return { app, env, post, computer, lease, asker: { Authorization: `Bearer ${key}`, "X-NeuronPool-Route": "self" } };
}

const question = (path: string, stream: boolean) =>
  path === "/v1/completions" ? { model: MODEL, stream, prompt: "hi" } : path === "/v1/responses" ? { model: MODEL, stream, input: "hi" } : { model: MODEL, stream, max_tokens: 50, messages: [{ role: "user", content: "hi" }] };

const FINISHED = ["message_stop", "response.completed", '"finish_reason":"stop"'];

describe("answers over every API", () => {
  it.each(CASES)("says in words and with a code how an answer ended, and carries its ids: $path $ending, streamed $stream", async ({ path, ending, stream }) => {
    const spoken = stream && ending === "fails";
    const { post, computer, lease, asker } = await pool();
    const asked = post(path, asker, question(path, stream));
    const job = await lease();
    await post(`/v1/host/jobs/${job}/start`, computer, {});
    if (spoken) await post(`/v1/host/jobs/${job}/push`, computer, { content: "some " });
    if (ending === "finishes") await post(`/v1/host/jobs/${job}/complete`, computer, { result: { created: 1, model: MODEL, choices: [{ index: 0, message: { role: "assistant", content: "some words" }, finish_reason: "stop" }] }, usage: { prompt_tokens: 2, completion_tokens: 2 } });
    else await post(`/v1/host/jobs/${job}/fail`, computer, { error: ending === "fails" ? "engine exploded at 0x33" : `${REFUSED}${ending}` });
    const res = await asked;
    const text = await res.text();
    const story = JSON.stringify({ path, ending, stream, status: res.status, text });
    expect(res.headers.get("Inference-Id"), story).toBe(job);
    expect(res.headers.get(path === "/v1/messages" ? "request-id" : "x-request-id"), story).toBeTruthy();
    expect(res.headers.get("x-ratelimit-limit-requests"), story).toBe("50");
    if (ending === "finishes") {
      expect(res.status, story).toBe(200);
      const [, stamp] = /"created(?:_at)?":(\d+)/.exec(text) ?? [];
      if (path !== "/v1/messages") expect(Math.abs(Number(stamp) - Date.now() / 1000), story).toBeLessThan(120);
      return;
    }
    expect(text, story).not.toContain("0x33");
    for (const sign of FINISHED) expect(text, story).not.toContain(sign);
    const words = ending === "fails" ? [ANSWER_TROUBLES.host_failed!, ANSWER_TROUBLES.no_failover_host!] : [REFUSALS[ending as Refusal]];
    expect(words.some((one) => text.includes(one)), story).toBe(true);
    if (path !== "/v1/messages") expect(["host_failed", "no_failover_host", ending].some((code) => text.includes(`"code":"${code}"`)), story).toBe(true);
    if (ending !== "fails" && !stream) expect(res.status, story).toBe(400);
  });

  it("refuses tools that cannot work before any computer sees them", async () => {
    const { post, asker } = await pool();
    const tool = { type: "function", function: { name: "look_up" } };
    const wrong: [Record<string, unknown>, string][] = [
      [{ tools: { look_up: {} } }, "tools"],
      [{ tools: [{ type: "function" }] }, "tools"],
      [{ tools: [null] }, "tools"],
      [{ tool_choice: "required" }, "tool_choice"],
      [{ tools: [], tool_choice: "required" }, "tool_choice"],
      [{ tools: [tool], tool_choice: "bogus" }, "tool_choice"],
      [{ tools: [tool], tool_choice: { type: "function", function: { name: "get_context" } } }, "tool_choice"],
    ];
    for (const [extra, param] of wrong) {
      const res = await post("/v1/chat/completions", asker, { ...question("", false), ...extra });
      expect(res.status, JSON.stringify(extra)).toBe(400);
      expect((await json<{ error: { param: string } }>(res)).error.param).toBe(param);
    }
  });
});
