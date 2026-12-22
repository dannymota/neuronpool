import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadOrCreateKeys, verify } from "./keys";
import { x25519 } from "@noble/curves/ed25519.js";
import { commitmentMessage, FIRST_TOKEN_DEADLINE_MS, openString, type Posture, type SealedEnvelope } from "@neuronpool/shared";
import { MockRunner, UNSUPPORTED_HOST_MESSAGE, assertSupportedHost, hostOsFor, type ChatRequest, type RunnerResult, type TokenLogprob } from "./runner";
import { NON_STREAM_KEEPALIVE_MS, attestationMessage, evaluateServeGate, executeJob, gateFromConfig, heartbeatOnce, pausePollMs, sealingJobClient, serveLoopErrorCopy, servingCopy, shouldLease, syncRunnerToGate, type HeartbeatClient, type JobClient } from "./serve";

describe("host platform gates", () => {
  it("allows linux, darwin and win32", () => {
    expect(() => assertSupportedHost("linux")).not.toThrow();
    expect(() => assertSupportedHost("darwin")).not.toThrow();
    expect(() => assertSupportedHost("win32")).not.toThrow();
  });

  it("maps darwin to macos for registry", () => {
    expect(hostOsFor("darwin")).toBe("macos");
    expect(hostOsFor("linux")).toBe("linux");
    expect(hostOsFor("win32")).toBe("windows");
  });

  it("refuses genuinely unsupported platforms", () => {
    expect(() => assertSupportedHost("aix")).toThrow(UNSUPPORTED_HOST_MESSAGE);
  });
});

describe("windows smoke (mocked)", () => {
  it("registers os=windows and completes a leased job", async () => {
    assertSupportedHost("win32");
    const registerBody = { os: hostOsFor("win32"), runner: "llamacpp" as const };
    expect(registerBody.os).toBe("windows");

    const runner = new MockRunner();
    await runner.start();
    const events: string[] = [];
    const client: JobClient = {
      start: async () => {
        events.push("start");
      },
      push: async (_id, content) => {
        events.push(`push:${content}`);
      },
      complete: async () => {
        events.push("complete");
      },
      fail: async (_id, error) => {
        events.push(`fail:${error}`);
      },
    };

    const status = await executeJob(client, runner, {
      id: "win-job-1",
      model: "neuronpool-tiny-chat",
      request: { messages: [{ role: "user", content: "hi from windows" }] },
    });

    expect(status).toBe("completed");
    expect(events[0]).toBe("start");
    expect(events.at(-1)).toBe("complete");
    expect(events.some((e) => e.startsWith("fail"))).toBe(false);
    await runner.stop();
  });
});

describe("heartbeatOnce", () => {
  const posture: Posture = { sip: true, secure_boot: true, lockdown: null, debugger_blocked: null };

  it("answers the challenge returned on the beat with the collected posture", async () => {
    const calls: Array<{ challenge: { id: string; nonce: string }; posture: Posture }> = [];
    const client: HeartbeatClient = {
      heartbeat: async () => ({ online: true, challenge: { id: "chal_1", nonce: "nonce-1" } }),
      answerChallenge: async (_hostId, challenge, p) => {
        calls.push({ challenge, posture: p });
        return { ok: true, trust_level: "software" };
      },
    };

    const result = await heartbeatOnce(client, "host_1", ["llamacpp"], () => posture);
    expect(result.online).toBe(true);
    expect(result.answered).toMatchObject({ ok: true, trust_level: "software" });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ challenge: { id: "chal_1", nonce: "nonce-1" }, posture });
  });

  it("does not answer when no challenge is due", async () => {
    let answered = false;
    const client: HeartbeatClient = {
      heartbeat: async () => ({ online: true, challenge: null }),
      answerChallenge: async () => {
        answered = true;
        return { ok: true, trust_level: "software" };
      },
    };

    const result = await heartbeatOnce(client, "host_1", ["llamacpp"], () => posture);
    expect(result.answered).toBeNull();
    expect(answered).toBe(false);
  });

  it("forwards the resident set on the heartbeat", async () => {
    let captured: { models?: string[]; resident?: string[] } | undefined;
    const client: HeartbeatClient = {
      heartbeat: async (_hostId, models, resident) => {
        captured = { models, resident };
        return { online: true, challenge: null };
      },
      answerChallenge: async () => ({ ok: true, trust_level: "software" }),
    };
    await heartbeatOnce(client, "host_1", ["llamacpp", "extra"], () => posture, ["llamacpp"]);
    expect(captured).toEqual({ models: ["llamacpp", "extra"], resident: ["llamacpp"] });
  });

  it("forwards paused_reason on the heartbeat", async () => {
    let captured: unknown;
    const client: HeartbeatClient = {
      heartbeat: async (_hostId, _models, _resident, pausedReason) => {
        captured = pausedReason;
        return { online: true, challenge: null };
      },
      answerChallenge: async () => ({ ok: true, trust_level: "software" }),
    };
    await heartbeatOnce(client, "host_1", ["llamacpp"], () => posture, ["llamacpp"], { reason: "schedule", until: 5 });
    expect(captured).toEqual({ reason: "schedule", until: 5 });
  });
});

describe("response attestation", () => {
  let keysDir: string;
  let prev: string | undefined;

  beforeEach(() => {
    prev = process.env.NEURONPOOL_KEYS_DIR;
    keysDir = fs.mkdtempSync(path.join(os.tmpdir(), "np-attest-keys-"));
    process.env.NEURONPOOL_KEYS_DIR = keysDir;
  });

  afterEach(() => {
    if (prev === undefined) delete process.env.NEURONPOOL_KEYS_DIR;
    else process.env.NEURONPOOL_KEYS_DIR = prev;
    fs.rmSync(keysDir, { recursive: true, force: true });
  });

  it("signs job_id || sha256(content) and verifies with the host pubkey", async () => {
    const keys = loadOrCreateKeys();
    const runner = new MockRunner();
    await runner.start();
    let attestation: string | undefined;
    let content: string | undefined;
    const client: JobClient = {
      start: async () => {},
      push: async () => {},
      complete: async (_id, result) => {
        const rec = result as { attestation?: string; choices?: Array<{ message?: { content?: string } }> };
        attestation = rec.attestation;
        content = rec.choices?.[0]?.message?.content;
      },
      fail: async () => {},
    };

    const status = await executeJob(client, runner, {
      id: "job-attest-1",
      model: "neuronpool-tiny-chat",
      request: { messages: [{ role: "user", content: "hello attest" }] },
    });

    expect(status).toBe("completed");
    expect(typeof attestation).toBe("string");
    expect(content).toEqual(expect.any(String));
    const sig = new Uint8Array(Buffer.from(attestation!, "base64"));
    expect(verify(keys.signPub, attestationMessage("job-attest-1", content!), sig)).toBe(true);
    expect(verify(keys.signPub, attestationMessage("job-attest-1", `${content!}x`), sig)).toBe(false);
    await runner.stop();
  });

  it("omits attestation when no host keys exist", async () => {
    const runner = new MockRunner();
    await runner.start();
    let resultPayload: unknown;
    const client: JobClient = {
      start: async () => {},
      push: async () => {},
      complete: async (_id, result) => {
        resultPayload = result;
      },
      fail: async () => {},
    };

    const status = await executeJob(client, runner, {
      id: "job-no-keys",
      model: "neuronpool-tiny-chat",
      request: { messages: [{ role: "user", content: "hi" }] },
    });

    expect(status).toBe("completed");
    expect(resultPayload).toBeTruthy();
    expect((resultPayload as { attestation?: string }).attestation).toBeUndefined();
    await runner.stop();
  });
});

describe("commit-reveal commitment", () => {
  let keysDir: string;
  let prev: string | undefined;

  beforeEach(() => {
    prev = process.env.NEURONPOOL_KEYS_DIR;
    keysDir = fs.mkdtempSync(path.join(os.tmpdir(), "np-commit-keys-"));
    process.env.NEURONPOOL_KEYS_DIR = keysDir;
  });

  afterEach(() => {
    if (prev === undefined) delete process.env.NEURONPOOL_KEYS_DIR;
    else process.env.NEURONPOOL_KEYS_DIR = prev;
    fs.rmSync(keysDir, { recursive: true, force: true });
  });

  it("signs job_id || sha256(content) || sha256(logprobs) and verifies with the host pubkey", async () => {
    const keys = loadOrCreateKeys();
    const runner = new MockRunner();
    await runner.start();
    let commitment: string | undefined;
    let content: string | undefined;
    let logprobs: unknown;
    const client: JobClient = {
      start: async () => {},
      push: async () => {},
      complete: async (_id, result, usage) => {
        const rec = result as { commitment?: string; choices?: Array<{ message?: { content?: string } }> };
        commitment = rec.commitment;
        content = rec.choices?.[0]?.message?.content;
        logprobs = usage.logprobs;
      },
      fail: async () => {},
    };

    const status = await executeJob(client, runner, {
      id: "job-commit-1",
      model: "neuronpool-tiny-chat",
      request: { messages: [{ role: "user", content: "hello commit" }] },
    });

    expect(status).toBe("completed");
    expect(typeof commitment).toBe("string");
    expect(content).toEqual(expect.any(String));
    expect(Array.isArray(logprobs)).toBe(true);
    const sig = new Uint8Array(Buffer.from(commitment!, "base64"));
    expect(verify(keys.signPub, commitmentMessage("job-commit-1", content!, logprobs as never), sig)).toBe(true);
    expect(verify(keys.signPub, commitmentMessage("job-commit-1", `${content!}x`, logprobs as never), sig)).toBe(false);
    expect(verify(keys.signPub, attestationMessage("job-commit-1", content!), sig)).toBe(false);
    await runner.stop();
  });
});

class SingleShotLogprobsRunner extends MockRunner {
  async complete(req: ChatRequest, onToken?: (token: string) => Promise<void>): Promise<RunnerResult> {
    const result = await super.complete(req, onToken);
    return { ...result, logprobs: onToken ? null : result.logprobs };
  }
}

class SlowRunner extends SingleShotLogprobsRunner {
  constructor(private readonly delayMs: number, private readonly error?: string) {
    super();
  }
  async complete(req: ChatRequest, onToken?: (token: string) => Promise<void>): Promise<RunnerResult> {
    if (this.error) throw new Error(this.error);
    await new Promise((r) => setTimeout(r, this.delayMs));
    return super.complete(req, onToken);
  }
}

describe("executeJob stream vs single-shot (MLX logprobs)", () => {
  let keysDir: string;
  let prev: string | undefined;

  beforeEach(() => {
    prev = process.env.NEURONPOOL_KEYS_DIR;
    keysDir = fs.mkdtempSync(path.join(os.tmpdir(), "np-single-shot-keys-"));
    process.env.NEURONPOOL_KEYS_DIR = keysDir;
  });

  afterEach(() => {
    if (prev === undefined) delete process.env.NEURONPOOL_KEYS_DIR;
    else process.env.NEURONPOOL_KEYS_DIR = prev;
    fs.rmSync(keysDir, { recursive: true, force: true });
  });

  function recordingClient() {
    const events: string[] = [];
    let usage: { logprobs?: TokenLogprob[] | null } | undefined;
    let payload: { choices?: Array<{ message?: { content?: string } }> } | undefined;
    const client: JobClient = {
      start: async () => {
        events.push("start");
      },
      push: async (_id, content) => {
        events.push(`push:${content}`);
      },
      complete: async (_id, result, u) => {
        payload = result as typeof payload;
        usage = u;
        events.push("complete");
      },
      fail: async (_id, error) => {
        events.push(`fail:${error}`);
      },
    };
    return { client, events, usage: () => usage, payload: () => payload };
  }

  it("runs a non-streamed job single-shot so the backend's logprobs reach the completion", async () => {
    const runner = new SingleShotLogprobsRunner();
    await runner.start();
    const rec = recordingClient();
    const status = await executeJob(rec.client, runner, {
      id: "job-single-shot",
      model: "neuronpool-tiny-chat",
      request: { stream: false, messages: [{ role: "user", content: "no stream" }] },
    });
    expect(status).toBe("completed");
    expect(rec.events).toEqual(["start", "complete"]);
    expect(rec.payload()?.choices?.[0]?.message?.content).toContain("NeuronPool mock reply");
    expect(Array.isArray(rec.usage()?.logprobs)).toBe(true);
    expect(rec.usage()?.logprobs?.length).toBe(5);
    await runner.stop();
  });

  it("treats an absent stream flag as non-streamed (coordinator stores stream ? 1 : 0)", async () => {
    const runner = new SingleShotLogprobsRunner();
    await runner.start();
    const rec = recordingClient();
    await executeJob(rec.client, runner, {
      id: "job-no-flag",
      model: "neuronpool-tiny-chat",
      request: { messages: [{ role: "user", content: "no flag" }] },
    });
    expect(rec.events.some((e) => e.startsWith("push:"))).toBe(false);
    expect(Array.isArray(rec.usage()?.logprobs)).toBe(true);
    await runner.stop();
  });

  it("keeps streaming a stream:true job and reports whatever logprobs the stream gave (null here)", async () => {
    const runner = new SingleShotLogprobsRunner();
    await runner.start();
    const rec = recordingClient();
    const status = await executeJob(rec.client, runner, {
      id: "job-streamed",
      model: "neuronpool-tiny-chat",
      request: { stream: true, messages: [{ role: "user", content: "stream" }] },
    });
    expect(status).toBe("completed");
    expect(rec.events[0]).toBe("start");
    expect(rec.events).toContain("push:NeuronPool");
    expect(rec.events.at(-1)).toBe("complete");
    expect(rec.usage()?.logprobs).toBeNull();
    await runner.stop();
  });
});

describe("executeJob non-stream keepalive (failover TTFT)", () => {
  let keysDir: string;
  let prev: string | undefined;

  beforeEach(() => {
    prev = process.env.NEURONPOOL_KEYS_DIR;
    keysDir = fs.mkdtempSync(path.join(os.tmpdir(), "np-keepalive-keys-"));
    process.env.NEURONPOOL_KEYS_DIR = keysDir;
  });

  afterEach(() => {
    if (prev === undefined) delete process.env.NEURONPOOL_KEYS_DIR;
    else process.env.NEURONPOOL_KEYS_DIR = prev;
    fs.rmSync(keysDir, { recursive: true, force: true });
  });

  function recordingClient(pushBehaviour?: () => Promise<void>) {
    const events: string[] = [];
    let usage: { logprobs?: TokenLogprob[] | null } | undefined;
    let payload: { choices?: Array<{ message?: { content?: string } }> } | undefined;
    const client: JobClient = {
      start: async () => {
        events.push("start");
      },
      push: async (_id, content) => {
        events.push(`push:${content}`);
        if (pushBehaviour) await pushBehaviour();
      },
      complete: async (_id, result, u) => {
        payload = result as typeof payload;
        usage = u;
        events.push("complete");
      },
      fail: async (_id, error) => {
        events.push(`fail:${error}`);
      },
    };
    return { client, events, usage: () => usage, payload: () => payload };
  }

  it("lands well inside the coordinator's first-token deadline by default", () => {
    expect(NON_STREAM_KEEPALIVE_MS).toBeGreaterThan(0);
    expect(NON_STREAM_KEEPALIVE_MS).toBeLessThanOrEqual(FIRST_TOKEN_DEADLINE_MS / 4);
  });

  it("sends one empty chunk when a non-streamed generation outlasts the delay, then completes with the full answer and logprobs", async () => {
    const runner = new SlowRunner(80);
    await runner.start();
    const rec = recordingClient();
    const status = await executeJob(
      rec.client,
      runner,
      { id: "job-slow", model: "neuronpool-tiny-chat", request: { stream: false, messages: [{ role: "user", content: "slow" }] } },
      { keepaliveMs: 10 },
    );
    expect(status).toBe("completed");
    expect(rec.events).toEqual(["start", "push:", "complete"]);
    expect(rec.payload()?.choices?.[0]?.message?.content).toContain("NeuronPool mock reply to: slow");
    expect(rec.usage()?.logprobs?.length).toBe(5);
    await runner.stop();
  });

  it("sends nothing when the answer arrives first, and never after complete", async () => {
    const runner = new SlowRunner(0);
    await runner.start();
    const rec = recordingClient();
    await executeJob(
      rec.client,
      runner,
      { id: "job-fast", model: "neuronpool-tiny-chat", request: { stream: false, messages: [{ role: "user", content: "fast" }] } },
      { keepaliveMs: 10 },
    );
    expect(rec.events).toEqual(["start", "complete"]);
    await new Promise((r) => setTimeout(r, 40));
    expect(rec.events).toEqual(["start", "complete"]);
    await runner.stop();
  });

  it("waits for an in-flight keepalive before completing so the chunk cannot land after complete", async () => {
    const runner = new SlowRunner(20);
    await runner.start();
    const rec = recordingClient(() => new Promise((r) => setTimeout(r, 60)));
    await executeJob(
      rec.client,
      runner,
      { id: "job-racing", model: "neuronpool-tiny-chat", request: { stream: false, messages: [{ role: "user", content: "race" }] } },
      { keepaliveMs: 5 },
    );
    expect(rec.events).toEqual(["start", "push:", "complete"]);
    await runner.stop();
  });

  it("lets a backend that errors before the delay fail pre-chunk, so the coordinator can still fail over", async () => {
    const runner = new SlowRunner(0, "connect ECONNREFUSED");
    await runner.start();
    const rec = recordingClient();
    const status = await executeJob(
      rec.client,
      runner,
      { id: "job-dead-backend", model: "neuronpool-tiny-chat", request: { stream: false, messages: [{ role: "user", content: "x" }] } },
      { keepaliveMs: 50 },
    );
    expect(status).toBe("failed");
    expect(rec.events).toEqual(["start", "fail:connect ECONNREFUSED"]);
    await new Promise((r) => setTimeout(r, 80));
    expect(rec.events).toEqual(["start", "fail:connect ECONNREFUSED"]);
    await runner.stop();
  });

  it("ignores a failed keepalive push and lets complete report the job's real state", async () => {
    const runner = new SlowRunner(40);
    await runner.start();
    const rec = recordingClient(async () => {
      throw new Error("push 409: job reassigned");
    });
    const status = await executeJob(
      rec.client,
      runner,
      { id: "job-push-fails", model: "neuronpool-tiny-chat", request: { stream: false, messages: [{ role: "user", content: "x" }] } },
      { keepaliveMs: 5 },
    );
    expect(status).toBe("completed");
    expect(rec.events).toEqual(["start", "push:", "complete"]);
    await runner.stop();
  });

  it("seals the empty chunk on a sealed job (the coordinator relays it opaquely)", async () => {
    const coordPriv = x25519.utils.randomSecretKey();
    const coordEpk = Buffer.from(x25519.getPublicKey(coordPriv)).toString("base64");
    const pushed: SealedEnvelope[] = [];
    let completed: SealedEnvelope | null = null;
    const client = sealingJobClient(
      {
        start: async () => {},
        pushSealed: async (_id, sealed) => {
          pushed.push(sealed);
        },
        completeSealed: async (_id, sealed) => {
          completed = sealed;
        },
        fail: async () => {},
      },
      coordEpk,
    );
    const runner = new SlowRunner(60);
    await runner.start();
    const status = await executeJob(
      client,
      runner,
      { id: "job-sealed-slow", model: "neuronpool-tiny-chat", request: { stream: false, messages: [{ role: "user", content: "sealed" }] } },
      { keepaliveMs: 10 },
    );
    expect(status).toBe("completed");
    expect(pushed.map((s) => openString(coordPriv, s))).toEqual([""]);
    const result = JSON.parse(openString(coordPriv, completed!)) as { choices: Array<{ message: { content: string } }> };
    expect(result.choices[0]!.message.content).toContain("NeuronPool mock reply to: sealed");
    await runner.stop();
  });
});

describe("executeJob media kinds", () => {
  it("completes an image job without streaming tokens", async () => {
    const runner = new MockRunner();
    await runner.start();
    const events: string[] = [];
    let payload: unknown;
    let usage: { prompt_tokens: number; completion_tokens: number } | undefined;
    const client: JobClient = {
      start: async () => {
        events.push("start");
      },
      push: async (_id, content) => {
        events.push(`push:${content}`);
      },
      complete: async (_id, result, u) => {
        payload = result;
        usage = u;
        events.push("complete");
      },
      fail: async (_id, error) => {
        events.push(`fail:${error}`);
      },
    };
    const status = await executeJob(client, runner, {
      id: "img-1",
      model: "flux-schnell",
      kind: "image",
      request: { kind: "image", prompt: "a lamp", n: 2, messages: [{ role: "user", content: "a lamp" }] },
    });
    expect(status).toBe("completed");
    expect(events).toEqual(["start", "complete"]);
    expect(payload).toMatchObject({ data: [{ b64_json: expect.any(String) }, { b64_json: expect.any(String) }] });
    expect(usage).toEqual({ prompt_tokens: 0, completion_tokens: 2 });
    await runner.stop();
  });

  it("completes an stt job as { text } with seconds in prompt_tokens", async () => {
    const runner = new MockRunner();
    await runner.start();
    const events: string[] = [];
    let payload: unknown;
    let usage: { prompt_tokens: number; completion_tokens: number } | undefined;
    const client: JobClient = {
      start: async () => {
        events.push("start");
      },
      push: async (_id, content) => {
        events.push(`push:${content}`);
      },
      complete: async (_id, result, u) => {
        payload = result;
        usage = u;
        events.push("complete");
      },
      fail: async (_id, error) => {
        events.push(`fail:${error}`);
      },
    };
    const status = await executeJob(client, runner, {
      id: "stt-1",
      model: "whisper-small",
      kind: "stt",
      request: { kind: "stt", audio_b64: "QQ==", duration_seconds: 5, messages: [{ role: "user", content: "audio" }] },
    });
    expect(status).toBe("completed");
    expect(events).toEqual(["start", "complete"]);
    expect(payload).toEqual({ text: "mock transcript" });
    expect(usage).toEqual({ prompt_tokens: 5, completion_tokens: 0 });
    await runner.stop();
  });
});

describe("serve gate", () => {
  const tz = "UTC";
  const windows = ["mon-fri 22:00-08:00"];

  it("serves inside the window when idle, pauses outside", () => {
    const inside = evaluateServeGate({
      now: new Date("2026-01-12T23:00:00.000Z"),
      windows,
      tz,
      idleSeconds: 600,
    });
    expect(inside.state).toBe("active");
    expect(shouldLease(inside)).toBe(true);

    const outside = evaluateServeGate({
      now: new Date("2026-01-12T12:00:00.000Z"),
      windows,
      tz,
      idleSeconds: 600,
    });
    expect(outside.state).toBe("paused:schedule");
    expect(outside.pausedReason).toBe("schedule");
    expect(shouldLease(outside)).toBe(false);
  });

  it("pauses while the owner is active and resumes once idle", () => {
    const active = evaluateServeGate({
      now: new Date("2026-01-12T23:00:00.000Z"),
      windows,
      tz,
      idleSeconds: 10,
      pauseAfterMinutes: 5,
    });
    expect(active.state).toBe("paused:owner_active");

    const idle = evaluateServeGate({
      now: new Date("2026-01-12T23:00:00.000Z"),
      windows,
      tz,
      idleSeconds: 400,
      pauseAfterMinutes: 5,
    });
    expect(idle.state).toBe("active");
  });

  it("pauses for its own reason when idle is unknown, unless assume_idle_when_unknown", () => {
    const unknown = evaluateServeGate({
      now: new Date("2026-01-12T23:00:00.000Z"),
      windows,
      tz,
      idleSeconds: null,
      pauseAfterMinutes: 5,
    });
    expect(unknown.state).toBe("paused:unknown_idle");

    const assumed = evaluateServeGate({
      now: new Date("2026-01-12T23:00:00.000Z"),
      windows,
      tz,
      idleSeconds: null,
      pauseAfterMinutes: 5,
      assumeIdleWhenUnknown: true,
    });
    expect(assumed.state).toBe("active");
  });

  it("manual pause wins over window and idle", () => {
    const gate = evaluateServeGate({
      now: new Date("2026-01-12T23:00:00.000Z"),
      windows,
      tz,
      idleSeconds: 999,
      pauseAfterMinutes: 5,
      manualPause: true,
    });
    expect(gate.state).toBe("paused:manual");
  });

  it("walks a fake clock through pause and resume", () => {
    const ticks = [
      { now: new Date("2026-01-12T21:00:00.000Z"), idle: 900 },
      { now: new Date("2026-01-12T22:00:00.000Z"), idle: 900 },
      { now: new Date("2026-01-13T07:59:00.000Z"), idle: 10 },
      { now: new Date("2026-01-13T07:59:00.000Z"), idle: 400 },
      { now: new Date("2026-01-13T08:00:00.000Z"), idle: 400 },
    ];
    const states = ticks.map((t) =>
      evaluateServeGate({
        now: t.now,
        windows,
        tz,
        idleSeconds: t.idle,
        pauseAfterMinutes: 5,
      }).state,
    );
    expect(states).toEqual([
      "paused:schedule",
      "active",
      "paused:owner_active",
      "active",
      "paused:schedule",
    ]);
  });

  it("reads schedule + idle from config", () => {
    const gate = gateFromConfig(
      {
        apiUrl: "http://127.0.0.1:1",
        schedule: { windows, paused: false },
        idle: { pause_after_minutes: 5 },
      },
      new Date("2026-01-12T23:00:00.000Z"),
      10,
      tz,
    );
    expect(gate.state).toBe("paused:owner_active");
  });

  it("stops the runner on pause when stop_runner is set and restarts on resume", async () => {
    const events: string[] = [];
    const runner = {
      start: async () => {
        events.push("start");
      },
      stop: async () => {
        events.push("stop");
      },
    };
    const started = { value: true };
    const paused = evaluateServeGate({
      now: new Date("2026-01-12T12:00:00.000Z"),
      windows,
      tz,
      idleSeconds: 900,
    });
    expect(await syncRunnerToGate(paused, runner, started, true)).toBe("stopped");
    expect(started.value).toBe(false);
    const active = evaluateServeGate({
      now: new Date("2026-01-12T23:00:00.000Z"),
      windows,
      tz,
      idleSeconds: 900,
    });
    expect(await syncRunnerToGate(active, runner, started, true)).toBe("started");
    expect(started.value).toBe(true);
    expect(events).toEqual(["stop", "start"]);
    expect(await syncRunnerToGate(paused, runner, started, false)).toBe("unchanged");
    expect(started.value).toBe(true);
  });

  it("sleeps until the next window when paused for schedule", () => {
    const gate = evaluateServeGate({
      now: new Date("2026-01-12T21:00:00.000Z"),
      windows,
      tz,
      idleSeconds: 900,
    });
    const ms = pausePollMs(gate, new Date("2026-01-12T21:00:00.000Z"), windows, tz);
    expect(ms).toBeGreaterThan(0);
    expect(ms).toBeLessThanOrEqual(60_000);
  });
});

describe("serve daemon English", () => {
  it("prints paused reasons instead of codes", () => {
    expect(servingCopy("active")).toBe("active");
    expect(servingCopy("paused:schedule", ["mon-fri 22:00-08:00"], new Date(2026, 0, 12, 12))).toBe("Paused until your sharing hours start: 10:00 PM.");
    expect(servingCopy("paused:owner_active")).toBe("Paused while you use this computer.");
    expect(servingCopy("paused:manual")).toBe("Paused. Run neuronpool resume to take questions again.");
    expect(servingCopy("paused:owner_active")).not.toContain("owner_active");
  });

  it("prints English heartbeat/lease errors instead of JSON", () => {
    expect(
      serveLoopErrorCopy(new Error('heartbeat 403: {"error":"host_revoked"}'), "We couldn't check in. Trying again shortly."),
    ).toBe("This computer was removed from your account. Run neuronpool login, then neuronpool serve.");
    expect(
      serveLoopErrorCopy(new Error('lease 404: {"error":"unknown_host"}'), "We couldn't ask for the next question. Trying again shortly."),
    ).toContain("We don't know this computer");
    expect(
      serveLoopErrorCopy(new Error('lease 429: {"error":"rate_limited"}'), "We couldn't ask for the next question. Trying again shortly."),
    ).toContain("Too many requests");
    expect(serveLoopErrorCopy(new Error("fetch failed"), "We couldn't check in. Trying again shortly.")).toContain(
      "couldn't reach NeuronPool",
    );
    expect(serveLoopErrorCopy(new Error('heartbeat 403: {"error":"nope_code"}'), "We couldn't check in. Trying again shortly.")).toBe(
      "We couldn't check in. Trying again shortly.",
    );
    expect(serveLoopErrorCopy(new Error('heartbeat 403: {"error":"nope_code"}'), "We couldn't check in. Trying again shortly.")).not.toContain(
      "nope_code",
    );
    expect(serveLoopErrorCopy(new Error('heartbeat 403: {"error":"host_revoked"}'), "We couldn't check in. Trying again shortly.")).not.toContain(
      "host_revoked",
    );
  });
});
