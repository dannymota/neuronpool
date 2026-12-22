import { asThought } from "@neuronpool/shared";
import { afterEach, describe, expect, it } from "vitest";
import { resetStallStateForTests } from "../jobs/failover";
import { json, makeApp, signup } from "../test-helpers";

const MODEL = "neuronpool-tiny-chat";
const SEEDS = Array.from({ length: Number(process.env.SIM_SEEDS ?? 14) }, (_, at) => 9_401 + at);
const WORDS = ["hi", " there", "\n\n", "data: x", "😀", "日本", '{"a":1}', " end", "event: ping"];
const PICTURE = "iVBORw0KGgo=";
const FORMATS = ["/v1/chat/completions", "/v1/messages", "/v1/responses"] as const;
type Format = (typeof FORMATS)[number];

afterEach(() => resetStallStateForTests());

function seeded(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  const upTo = (most: number) => Math.floor(next() * (most + 1));
  const pick = <T>(from: readonly T[]): T => from[upTo(from.length - 1)]!;
  const words = () => Array.from({ length: 1 + upTo(4) }, () => pick(WORDS)).join("");
  return { chance: (odds: number) => next() < odds, upTo, pick, words };
}
type Dice = ReturnType<typeof seeded>;

type Call = { id: string; name: string; input: Record<string, unknown> };
type Turn = { said: string; picture: boolean } | { said: string; calls: Call[]; results: string[] };
type Talk = { system: string[]; turns: Turn[]; tools: string[]; choice: "auto" | "any" | "none" | { name: string } | null; topP: number | null; alone: boolean };
type Answer = { thought: string; text: string; calls: Call[]; finish: "stop" | "length" | "tool_calls"; prompt: number; completion: number };

const callsFrom = (dice: Dice, tools: string[], mark: string): Call[] =>
  tools.length === 0 ? [] : Array.from({ length: dice.upTo(2) }, (_, at) => ({ id: `call_${mark}_${at}`, name: dice.pick(tools), input: dice.chance(0.3) ? {} : { path: dice.words(), deep: { n: dice.upTo(9) } } }));

function talkFrom(dice: Dice): Talk {
  const tools = Array.from({ length: dice.upTo(3) }, (_, at) => `tool_${at}`);
  const turns: Turn[] = [];
  for (let at = 0; at <= dice.upTo(3); at += 1) {
    turns.push({ said: dice.words(), picture: dice.chance(0.3) });
    const calls = callsFrom(dice, tools, String(at));
    turns.push({ said: calls.length > 0 && dice.chance(0.5) ? "" : dice.words(), calls, results: calls.map(() => dice.words()) });
  }
  turns.push({ said: dice.words(), picture: dice.chance(0.3) });
  const choice = tools.length === 0 ? null : dice.pick([null, "auto", "any", "none", { name: tools[0]! }] as const);
  return { system: Array.from({ length: dice.upTo(2) }, dice.words), turns, tools, choice, topP: dice.chance(0.5) ? 0.5 : null, alone: choice !== null && dice.chance(0.3) };
}

function answerFrom(dice: Dice, tools: string[]): Answer {
  const calls = callsFrom(dice, tools, "answer");
  const text = calls.length > 0 && dice.chance(0.5) ? "" : dice.words();
  return { thought: dice.chance(0.4) ? dice.words() : "", text, calls, finish: calls.length > 0 ? "tool_calls" : dice.pick(["stop", "length"] as const), prompt: 3 + dice.upTo(5), completion: 1 + dice.upTo(2) };
}

const schema = { type: "object", properties: { path: { type: "string" } } };
const asChatCall = ({ id, name, input }: Call) => ({ id, type: "function", function: { name, arguments: JSON.stringify(input) } });
const dataUrl = `data:image/png;base64,${PICTURE}`;

const ASK: Record<Format, (talk: Talk) => Record<string, unknown>> = {
  "/v1/chat/completions": (talk) => ({
    messages: [
      ...(talk.system.length > 0 ? [{ role: "system", content: talk.system.join("\n\n") }] : []),
      ...talk.turns.flatMap((turn): Record<string, unknown>[] =>
        "picture" in turn
          ? [{ role: "user", content: turn.picture ? [{ type: "text", text: turn.said }, { type: "image_url", image_url: { url: dataUrl } }] : turn.said }]
          : [{ role: "assistant", content: turn.said, ...(turn.calls.length > 0 ? { tool_calls: turn.calls.map(asChatCall) } : {}) }, ...turn.calls.map((call, at) => ({ role: "tool", tool_call_id: call.id, content: turn.results[at] }))],
      ),
    ],
    ...(talk.tools.length > 0 ? { tools: talk.tools.map((name) => ({ type: "function", function: { name, description: `Does ${name}`, parameters: schema } })) } : {}),
    ...(talk.choice ? { tool_choice: typeof talk.choice === "object" ? { type: "function", function: talk.choice } : talk.choice === "any" ? "required" : talk.choice } : {}),
    ...(talk.topP === null ? {} : { top_p: talk.topP }),
    ...(talk.alone ? { parallel_tool_calls: false } : {}),
  }),
  "/v1/messages": (talk) => {
    const messages: { role: string; content: unknown[] }[] = [];
    const say = (role: string, content: unknown[]) => (messages.at(-1)?.role === role ? messages.at(-1)!.content.push(...content) : messages.push({ role, content }));
    for (const turn of talk.turns) {
      if ("picture" in turn) say("user", [{ type: "text", text: turn.said }, ...(turn.picture ? [{ type: "image", source: { type: "base64", media_type: "image/png", data: PICTURE } }] : [])]);
      else {
        say("assistant", [{ type: "thinking", thinking: "old thought", signature: "" }, ...(turn.said ? [{ type: "text", text: turn.said }] : []), ...turn.calls.map((call) => ({ type: "tool_use", ...call }))]);
        if (turn.calls.length > 0) say("user", turn.calls.map((call, at) => ({ type: "tool_result", tool_use_id: call.id, content: at % 2 ? turn.results[at] : [{ type: "text", text: turn.results[at] }] })));
      }
    }
    return {
      messages,
      thinking: { type: "enabled", budget_tokens: 1_024 },
      ...(talk.system.length > 0 ? { system: talk.system.map((text) => ({ type: "text", text, cache_control: { type: "ephemeral" } })) } : {}),
      ...(talk.tools.length > 0 ? { tools: talk.tools.map((name) => ({ name, description: `Does ${name}`, input_schema: schema })) } : {}),
      ...(talk.choice ? { tool_choice: { ...(typeof talk.choice === "object" ? { type: "tool", ...talk.choice } : { type: talk.choice }), ...(talk.alone ? { disable_parallel_tool_use: true } : {}) } } : {}),
      ...(talk.topP === null ? {} : { top_p: talk.topP }),
    };
  },
  "/v1/responses": (talk) => ({
    ...(talk.system.length > 0 ? { instructions: talk.system.join("\n\n") } : {}),
    input: talk.turns.flatMap((turn): Record<string, unknown>[] =>
      "picture" in turn
        ? [{ role: "user", content: [{ type: "input_text", text: turn.said }, ...(turn.picture ? [{ type: "input_image", image_url: dataUrl }] : [])] }]
        : [
            ...(turn.said ? [{ role: "assistant", content: [{ type: "output_text", text: turn.said }] }] : []),
            ...turn.calls.map(({ id, name, input }) => ({ type: "function_call", call_id: id, name, arguments: JSON.stringify(input) })),
            ...turn.calls.map((call, at) => ({ type: "function_call_output", call_id: call.id, output: turn.results[at] })),
          ],
    ),
    ...(talk.tools.length > 0 ? { tools: talk.tools.map((name) => ({ type: "function", name, description: `Does ${name}`, parameters: schema })) } : {}),
    ...(talk.choice ? { tool_choice: typeof talk.choice === "object" ? { type: "function", ...talk.choice } : talk.choice === "any" ? "required" : talk.choice } : {}),
    ...(talk.topP === null ? {} : { top_p: talk.topP }),
    ...(talk.alone ? { parallel_tool_calls: false } : {}),
  }),
};

type Asked = { messages: { role: string; content: unknown; tool_calls?: unknown[]; tool_call_id?: string }[]; tools?: unknown; tool_choice?: unknown; top_p?: number; parallel_tool_calls?: boolean };

function plainly(asked: Asked) {
  const turns: { role: string; text: string; pictures: string[]; calls: unknown[]; about: string | null }[] = [];
  for (const { role, content, tool_calls: calls = [], tool_call_id: about = null } of asked.messages) {
    const parts = (Array.isArray(content) ? content : [{ type: "text", text: content ?? "" }]) as { type: string; text?: string; image_url?: { url: string } }[];
    const turn = { role, text: parts.map((part) => part.text ?? "").join(""), pictures: parts.flatMap((part) => (part.image_url ? [part.image_url.url] : [])), calls, about };
    const last = turns.at(-1);
    if (last && last.role === role && role !== "tool") turns[turns.length - 1] = { ...last, text: last.text + turn.text, pictures: [...last.pictures, ...turn.pictures], calls: [...last.calls, ...turn.calls] };
    else turns.push(turn);
  }
  return { turns, tools: asked.tools ?? null, choice: asked.tool_choice ?? null, topP: asked.top_p ?? null, alone: asked.parallel_tool_calls ?? null };
}

type Heard = { thought: string; text: string; calls: Call[]; end: string; input: number; output: number };
type Event = Record<string, any>;

const eventsIn = (text: string): Event[] => text.split("\n\n").flatMap((frame) => frame.split("\n").filter((line) => line.startsWith("data: {")).map((line) => JSON.parse(line.slice(6)) as Event));
const parsed = (id: string, name: string, args: string): Call => ({ id, name, input: JSON.parse(args || "{}") as Record<string, unknown> });

const READ: Record<Format, { whole: (body: Event) => Heard; stream: (events: Event[]) => Heard }> = {
  "/v1/chat/completions": {
    whole: ({ choices: [{ message, finish_reason: end }], usage }) => {
      if (message.tool_calls) expect(message.content).not.toBe("");
      return { thought: message.reasoning_content ?? "", text: message.content ?? "", calls: (message.tool_calls ?? []).map((call: Event) => parsed(call.id, call.function.name, call.function.arguments)), end, input: usage.prompt_tokens, output: usage.completion_tokens };
    },
    stream: (events) => {
      const deltas = events.flatMap((event) => event.choices.map((choice: Event) => choice.delta ?? {}));
      const usage = events.find((event) => event.usage)!.usage;
      return {
        thought: deltas.map((delta) => delta.reasoning_content ?? "").join(""),
        text: deltas.map((delta) => delta.content ?? "").join(""),
        calls: deltas.flatMap((delta) => delta.tool_calls ?? []).map((call) => parsed(call.id, call.function.name, call.function.arguments)),
        end: events.flatMap((event) => event.choices).find((choice) => choice.finish_reason).finish_reason,
        input: usage.prompt_tokens,
        output: usage.completion_tokens,
      };
    },
  },
  "/v1/messages": {
    whole: ({ content, stop_reason: end, usage }) => ({
      thought: content.filter((block: Event) => block.type === "thinking").map((block: Event) => block.thinking).join(""),
      text: content.filter((block: Event) => block.type === "text").map((block: Event) => block.text).join(""),
      calls: content.filter((block: Event) => block.type === "tool_use").map(({ id, name, input }: Event) => ({ id, name, input })),
      end,
      input: usage.input_tokens,
      output: usage.output_tokens,
    }),
    stream: (events) => {
      expect(events[0]!.type).toBe("message_start");
      expect(events.at(-1)!.type).toBe("message_stop");
      const blocks: (Event & { closed?: boolean })[] = [];
      for (const event of events) {
        if (event.type === "content_block_start") {
          expect(event.index).toBe(blocks.length);
          expect(blocks.every((block) => block.closed)).toBe(true);
          blocks.push({ ...event.content_block, json: "" });
        }
        if (event.type === "content_block_delta") {
          const block = blocks[event.index]!;
          expect(block.closed).toBeUndefined();
          block.text += event.delta.text ?? "";
          block.thinking += event.delta.thinking ?? "";
          block.json += event.delta.partial_json ?? "";
        }
        if (event.type === "content_block_stop") blocks[event.index]!.closed = true;
      }
      expect(blocks.every((block) => block.closed)).toBe(true);
      const end = events.find((event) => event.type === "message_delta")!;
      return READ["/v1/messages"].whole({ content: blocks.map((block) => (block.type === "tool_use" ? { ...block, input: JSON.parse(block.json || "{}") } : block)), stop_reason: end.delta.stop_reason, usage: end.usage });
    },
  },
  "/v1/responses": {
    whole: ({ output, status, incomplete_details: why, usage }) => ({
      thought: "",
      text: output.filter((item: Event) => item.type === "message").flatMap((item: Event) => item.content).map((part: Event) => part.text).join(""),
      calls: output.filter((item: Event) => item.type === "function_call").map((item: Event) => parsed(item.call_id, item.name, item.arguments)),
      end: why?.reason ?? status,
      input: usage.input_tokens + usage.input_tokens_details.cached_tokens,
      output: usage.output_tokens,
    }),
    stream: (events) => {
      expect(events.map((event) => event.sequence_number)).toEqual(events.map((_, at) => at));
      const last = events.at(-1)!;
      expect(last.type).toBe(`response.${last.response.status}`);
      const whole = READ["/v1/responses"].whole(last.response);
      expect(events.filter((event) => event.type === "response.output_text.delta").map((event) => event.delta).join("")).toBe(whole.text);
      return whole;
    },
  },
};

const ENDS: Record<Format, Record<Answer["finish"], string>> = {
  "/v1/chat/completions": { stop: "stop", length: "length", tool_calls: "tool_calls" },
  "/v1/messages": { stop: "end_turn", length: "max_tokens", tool_calls: "tool_use" },
  "/v1/responses": { stop: "completed", length: "max_output_tokens", tool_calls: "completed" },
};

async function world() {
  const { app, env } = makeApp();
  const { cookie } = await signup(app, env, "formats@example.com");
  const session = { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" };
  const post = (path: string, headers: Record<string, string>, body: unknown) => app.request(path, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) }, env);
  const { token } = await json<{ token: string }>(await post("/v1/host-tokens", session, {}));
  const computer = { Authorization: `Bearer ${token}` };
  const { host } = await json<{ host: { id: string } }>(await post("/v1/host/register", computer, { os: "linux", hostname: "box", runner: "llamacpp", models: [MODEL] }));
  const { key } = await json<{ key: string }>(await post("/v1/api-keys", session, { tpm: 100_000 }));
  const asker = { Authorization: `Bearer ${key}`, "X-NeuronPool-Route": "self" };
  const lease = async () => {
    for (let look = 0; look < 80; look += 1) {
      const { job } = await json<{ job: { id: string; request: Asked } | null }>(await post("/v1/host/lease", computer, { host_id: host.id }));
      if (job) return job;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error("nothing to answer");
  };
  const say = async (job: string, answer: Answer, stream: boolean) => {
    await post(`/v1/host/jobs/${job}/start`, computer, {});
    if (stream && answer.thought) await post(`/v1/host/jobs/${job}/push`, computer, { content: asThought(answer.thought) });
    if (stream && answer.text) for (const piece of [answer.text.slice(0, 2), answer.text.slice(2)]) if (piece) await post(`/v1/host/jobs/${job}/push`, computer, { content: piece });
    const message = { role: "assistant", content: answer.text, ...(answer.thought ? { reasoning_content: answer.thought } : {}), ...(answer.calls.length > 0 ? { tool_calls: answer.calls.map(asChatCall) } : {}) };
    const usage = { prompt_tokens: answer.prompt, completion_tokens: answer.completion, total_tokens: answer.prompt + answer.completion };
    await post(`/v1/host/jobs/${job}/complete`, computer, { result: { model: MODEL, choices: [{ index: 0, message, finish_reason: answer.finish }], usage }, usage });
  };
  return { app, env, post, asker, key, lease, say };
}

describe("one conversation in every API format, simulated", () => {
  it.each(SEEDS)("reaches the computer the same and comes back the same (seed %i)", async (seed) => {
    const dice = seeded(seed);
    const { post, asker, lease, say } = await world();
    for (let round = 0; round < 3; round += 1) {
      const talk = talkFrom(dice);
      const answer = answerFrom(dice, talk.tools);
      const seen: ReturnType<typeof plainly>[] = [];
      const counts: { input: number; output: number }[] = [];
      for (const format of FORMATS) {
        for (const stream of [true, false]) {
          const story = JSON.stringify({ seed, round, format, stream, talk, answer });
          const asked = post(format, asker, { model: MODEL, stream, ...(format === "/v1/responses" ? { max_output_tokens: 99 } : { max_tokens: 99 }), ...(stream && format === "/v1/chat/completions" ? { stream_options: { include_usage: true } } : {}), ...ASK[format](talk) });
          const job = await lease().catch(async (error: unknown) => Promise.reject(new Error(`${String(error)} ${await (await asked).text()} ${story}`)));
          await say(job.id, answer, stream);
          const res = await asked;
          expect(res.status, story).toBe(200);
          seen.push(plainly(job.request));
          const { input, output, ...heard } = stream ? READ[format].stream(eventsIn(await res.text())) : READ[format].whole(await json<Event>(res));
          expect(heard, story).toEqual({ thought: format === "/v1/responses" ? "" : answer.thought, text: answer.text, calls: answer.calls, end: ENDS[format][answer.finish] });
          counts.push({ input, output });
        }
      }
      for (const other of seen) expect(other, JSON.stringify({ seed, round })).toEqual(seen[0]);
      for (const count of counts) {
        expect(count, JSON.stringify({ seed, round, answer })).toEqual(counts[0]);
        expect(count.output).toBeGreaterThanOrEqual(1);
        expect(count.input).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it("puts system words in the middle of a chat where strict models read them, and never two turns of one person in a row", async () => {
    const { post, asker, lease, say } = await world();
    const picture = { type: "image", source: { type: "base64", media_type: "image/png", data: PICTURE } };
    const asked = post("/v1/messages", asker, {
      model: MODEL,
      max_tokens: 9,
      system: "one",
      messages: [
        { role: "system", content: "two" },
        { role: "user", content: "hi" },
        { role: "system", content: [{ type: "text", text: "note" }] },
        { role: "assistant", content: "yes" },
        { role: "system", content: "more" },
        { role: "user", content: [picture] },
      ],
    });
    const job = await lease();
    expect(job.request.messages).toEqual([
      { role: "system", content: "one\n\ntwo" },
      { role: "user", content: "hi\n\nnote" },
      { role: "assistant", content: "yes" },
      { role: "user", content: [{ type: "text", text: "more" }, { type: "text", text: "\n\n" }, { type: "image_url", image_url: { url: dataUrl } }] },
    ]);
    await say(job.id, { thought: "", text: "ok", calls: [], finish: "stop", prompt: 9, completion: 1 }, false);
    expect((await asked).status).toBe(200);
  });

  it("refuses what no computer could answer, naming the field", async () => {
    const { post, asker } = await world();
    const user = (content: unknown) => ({ messages: [{ role: "user", content }] });
    const far = { type: "image_url", image_url: { url: "http://192.168.1.1/admin" } };
    const wrong: [Format | "/v1/completions", Record<string, unknown>, RegExp][] = [
      ["/v1/chat/completions", user([far]), /open no web links/],
      ["/v1/messages", user([{ type: "image", source: { type: "url", url: "https://example.com/a.png" } }]), /open no web links/],
      ["/v1/responses", { input: [{ role: "user", content: [{ type: "input_image", image_url: "file:///etc/passwd" }] }] }, /open no web links/],
      ["/v1/messages", user([{ type: "document", source: { type: "base64", media_type: "application/pdf", data: "AA==" } }]), /type document/],
      ["/v1/messages", { ...user("hi"), tools: [{ type: "web_search_20250305", name: "web_search" }] }, /web_search needs/],
      ["/v1/messages", { ...user("hi"), stop_sequences: "END" }, /stop_sequences/],
      ["/v1/messages", { messages: [null] }, /messages\.0/],
      ["/v1/responses", { input: "hi", previous_response_id: "resp_1" }, /whole conversation/],
      ["/v1/responses", { input: [{ role: "user", content: [{ type: "input_file", file_id: "f" }] }] }, /Files are not read/],
      ["/v1/chat/completions", { ...user("hi"), n: 2 }, /One answer/],
      ["/v1/chat/completions", { ...user("hi"), logprobs: true }, /logprobs/],
      ["/v1/chat/completions", { ...user("hi"), logit_bias: { "5": 1 } }, /logit_bias/],
      ["/v1/completions", { prompt: "hi", n: 3 }, /One answer/],
    ];
    for (const [path, body, words] of wrong) {
      const res = await post(path, asker, { model: MODEL, max_tokens: 9, ...body });
      const said = await json<{ error: { message: string } }>(res);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(said.error.message).toMatch(words);
    }
  });

  it("names the model and carries the settings and the count of a text completion", async () => {
    const { post, asker, lease, say } = await world();
    const asked = post("/v1/completions", asker, { model: MODEL, prompt: "Once", stream: true, stream_options: { include_usage: true }, stop: ["END"], seed: 7, top_p: 0.4 });
    const job = await lease();
    expect(job.request).toMatchObject({ stop: ["END"], seed: 7, top_p: 0.4 });
    await say(job.id, { thought: "", text: "upon", calls: [], finish: "stop", prompt: 2, completion: 1 }, true);
    const text = await (await asked).text();
    const events = eventsIn(text);
    expect(events.every((event) => event.model === MODEL && event.object === "text_completion")).toBe(true);
    expect(events.flatMap((event) => event.choices).map((choice) => choice.text).join("")).toBe("upon");
    expect(events.at(-1)!.usage).toMatchObject({ prompt_tokens: 2, completion_tokens: 1 });
    expect(text.trimEnd().endsWith("data: [DONE]")).toBe(true);
  });

  it("lists models to a known key, one by one too, and to no wrong key", async () => {
    const { app, env, key } = await world();
    const get = (path: string, auth?: string) => app.request(path, auth ? { headers: { Authorization: `Bearer ${auth}` } } : {}, env);
    const { data } = await json<{ data: Event[] }>(await get("/v1/models", key));
    const one = data.find((model) => model.id === MODEL)!;
    expect(Number.isInteger(one.created)).toBe(true);
    expect(one.modalities).toContain("text");
    expect(one.kind).toBe("chat");
    expect(await json(await get(`/v1/models/${MODEL}`, key))).toEqual(one);
    expect((await get("/v1/models/no/such-model", key)).status).toBe(404);
    expect((await get("/v1/models", "sk-neuronpool-wrong")).status).toBe(401);
    expect((await get(`/v1/models/${MODEL}`, "sk-neuronpool-wrong")).status).toBe(401);
  });

  it("takes long conversations and large pictures, and counts a picture as a picture", async () => {
    const { post, asker, lease, say } = await world();
    const big = `data:image/png;base64,${"A".repeat(1_000_000)}`;
    const messages = [...Array.from({ length: 1_200 }, (_, at) => ({ role: at % 2 ? "assistant" : "user", content: "word" })), { role: "user", content: [{ type: "image_url", image_url: { url: big } }] }];
    const asked = post("/v1/chat/completions", asker, { model: MODEL, max_tokens: 9, messages });
    const job = await lease();
    expect(job.request.messages).toHaveLength(1_201);
    await say(job.id, { thought: "", text: "ok", calls: [], finish: "stop", prompt: 900, completion: 1 }, false);
    expect((await asked).status).toBe(200);
    expect((await post("/v1/chat/completions", asker, { model: MODEL, messages: [{ role: "user", content: "x".repeat(1_300_000) }] })).status).toBe(413);
  });
});
