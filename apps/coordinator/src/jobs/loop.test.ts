import { CASHOUT_MIN_MICROUSD, PLATFORM_ACCOUNT_ID, sealString, type SealedEnvelope } from "@neuronpool/shared";
import { describe, expect, it, vi } from "vitest";
import { hmacSha256Hex } from "../crypto";
import { decodeRelayFrames, decodeRelayResultJson, MemoryJobHub } from "./job-hub";
import { buyerBalance, hostBalance, hostHeldBalance } from "../billing/metering";
import { createCoordinatorChannel, dropCoordinatorChannel } from "./seal";
import { json, makeApp, signup } from "../test-helpers";

async function sign(payload: string, secret: string, t = Math.floor(Date.now() / 1000)): Promise<string> {
  const hex = await hmacSha256Hex(secret, `${t}.${payload}`);
  return `t=${t},v1=${hex}`;
}

async function linuxHost(app: ReturnType<typeof makeApp>["app"], env: ReturnType<typeof makeApp>["env"], cookie: string) {
  const tokenRes = await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
  const token = (await json<{ token: string }>(tokenRes)).token;
  const reg = await app.request(
    "/v1/host/register",
    {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ sell_idle: true, os: "linux", hostname: "box", runner: "llamacpp", models: ["neuronpool-tiny-chat"] }),
    },
    env,
  );
  const host = (await json<{ host: { id: string } }>(reg)).host;
  return { token, host };
}

describe("phase-0 paid loop", () => {
  it("login → Checkout credit → llama.cpp completion → 80/20 → Connect cash-out", async () => {
    const stripeCalls: Array<{ path: string; body: string }> = [];
    const { app, env, store } = makeApp({
      stripeHttp: async (path, init) => {
        const body = String(init.body ?? "");
        stripeCalls.push({ path, body });
        if (path === "/v1/checkout/sessions") {
          expect(body).not.toContain("payment_method_types");
          return new Response(JSON.stringify({ url: "https://checkout.stripe.com/c/pay/cs_test" }), { status: 200 });
        }
        if (path === "/v2/core/accounts") {
          expect(body).toContain("fees_collector");
          expect(body).toContain("express");
          expect(body).toContain('"identity":{"country":"de"}');
          return new Response(JSON.stringify({ id: "acct_test_host" }), { status: 200 });
        }
        if (path === "/v1/account_links") {
          return new Response(JSON.stringify({ url: "https://connect.stripe.com/setup/s/test" }), { status: 200 });
        }
        if (path === "/v1/transfers") {
          expect(init.headers && (init.headers as Record<string, string>)["Idempotency-Key"]).toBeTruthy();
          return new Response(JSON.stringify({ id: "tr_test" }), { status: 200 });
        }
        return new Response(JSON.stringify({ error: { message: path } }), { status: 404 });
      },
    });

    const { cookie, body: signupBody } = await signup(app, env, "loop@example.com");
    const accountId = signupBody.account.id;

    const checkout = await app.request(
      "/v1/checkout",
      {
        method: "POST",
        headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" },
        body: JSON.stringify({ pack_id: "pack_10" }),
      },
      env,
    );
    expect(checkout.status).toBe(302);
    expect(stripeCalls.some((c) => c.path === "/v1/checkout/sessions")).toBe(true);
    expect(stripeCalls.find((c) => c.path === "/v1/checkout/sessions")?.body).toContain("flash%3Dcheckout_success");
    expect(stripeCalls.find((c) => c.path === "/v1/checkout/sessions")?.body).toContain("flash%3Dcheckout_cancel");

    const event = {
      id: "evt_loop",
      type: "checkout.session.completed",
      data: {
        object: {
          payment_status: "paid",
          metadata: { account_id: accountId, pack_id: "pack_10", microusd: "10000000" },
        },
      },
    };
    const payload = JSON.stringify(event);
    const credited = await app.request(
      "/v1/stripe/webhook",
      {
        method: "POST",
        headers: { "Stripe-Signature": await sign(payload, "whsec_test"), "Content-Type": "application/json" },
        body: payload,
      },
      env,
    );
    expect(await json(credited)).toMatchObject({ applied: true });
    expect(await buyerBalance(store, accountId)).toBe(10_000_000);

    const owner = await signup(app, env, "computers@example.com");
    const ownerId = owner.body.account.id;
    const { token, host } = await linuxHost(app, env, owner.cookie);
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const keyRes = await app.request(
      "/v1/api-keys",
      { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: "{}" },
      env,
    );
    const apiKey = (await json<{ key: string }>(keyRes)).key;

    const pending = app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", "X-NeuronPool-Route": "public" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "hi from neuronpool" }] }),
      },
      env,
    );

    let jobId = "";
    for (let i = 0; i < 40; i++) {
      const leased = await json<{ job: { id: string } | null }>(
        await app.request("/v1/host/lease", { method: "POST", headers: auth, body: JSON.stringify({ host_id: host.id }) }, env),
      );
      if (leased.job?.id) {
        jobId = leased.job.id;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(jobId).toBeTruthy();

    await app.request(
      `/v1/host/jobs/${jobId}/complete`,
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          result: {
            id: jobId,
            object: "chat.completion",
            choices: [{ message: { role: "assistant", content: "llama-pong" } }],
          },
          usage: { prompt_tokens: 8, completion_tokens: 4 },
        }),
      },
      env,
    );

    const completion = await pending;
    expect(completion.status).toBe(200);
    expect((await json<{ choices: Array<{ message: { content: string } }> }>(completion)).choices[0]?.message.content).toBe(
      "llama-pong",
    );

    const job = await store.getJob(jobId);
    expect(job?.gross_microusd).toBeTruthy();
    const hostShare = job!.gross_microusd!;
    const platform = 0;
    expect(await buyerBalance(store, accountId)).toBe(10_000_000 - job!.gross_microusd!);
    expect(await hostBalance(store, ownerId)).toBe(0);
    expect(await hostHeldBalance(store, ownerId)).toBe(hostShare);
    expect(await store.getBalance(PLATFORM_ACCOUNT_ID)).toBe(platform);

    const onboard = await app.request("/connect/onboard", { method: "POST", headers: { Cookie: `neuronpool_session=${owner.cookie}`, "Content-Type": "application/x-www-form-urlencoded" }, body: "country=DE" }, env);
    expect(onboard.status).toBe(302);
    expect(onboard.headers.get("location")).toContain("connect.stripe.com");
    expect(stripeCalls.some((c) => c.path === "/v2/core/accounts")).toBe(true);
    const linkBody = stripeCalls.find((c) => c.path === "/v1/account_links")?.body ?? "";
    expect(linkBody).toContain("flash%3Dconnect_return");
    expect(linkBody).toContain("flash%3Dconnect_refresh");
    expect(linkBody).toContain("%2Fdashboard%2Fearnings");

    await store.updateAccount(ownerId, { connect_payouts_ready: 1 }, Date.now());
    await store.insertLedger({
      id: "seed-host",
      account_id: ownerId,
      amount_microusd: CASHOUT_MIN_MICROUSD,
      reason: "host_earn",
      job_id: null,
      idempotency_key: "seed-host-min",
      created_at: Date.now(),
    });
    const cash = await app.request("/cashout", { method: "POST", headers: { Cookie: `neuronpool_session=${owner.cookie}` } }, env);
    expect(cash.status).toBe(302);
    expect(cash.headers.get("location")).toContain("cashout_submitted");
    expect(stripeCalls.some((c) => c.path === "/v1/transfers")).toBe(true);
    expect(await hostBalance(store, ownerId)).toBe(0);
    expect(await hostHeldBalance(store, ownerId)).toBe(hostShare);
  });
});

describe("sealed ciphertext relay", () => {
  const relayChunk = (sealed: SealedEnvelope) => `data: ${JSON.stringify({ np_seal: { kind: "chunk", sealed } })}\n\n`;
  const relayResult = (sealed: SealedEnvelope) => ({ np_seal: { kind: "result", sealed } });

  it("decodes a relayed sealed chunk into a plaintext token frame", () => {
    const jobId = "relay-chunk-1";
    const epk = createCoordinatorChannel(jobId);
    const frame = relayChunk(sealString(epk, "hello"));
    const out = decodeRelayFrames(jobId, frame, false);
    expect(out).toHaveLength(1);
    expect(out[0]).toContain("chat.completion.chunk");
    expect(out[0]).toContain('"content":"hello"');
    dropCoordinatorChannel(jobId);
  });

  it("passes [DONE] through and emits a usage frame only when requested", () => {
    const jobId = "relay-usage-1";
    const epk = createCoordinatorChannel(jobId);
    expect(decodeRelayFrames(jobId, "data: [DONE]\n\n", false)).toEqual(["data: [DONE]\n\n"]);

    const result = {
      id: jobId,
      choices: [{ finish_reason: "stop" }],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    };
    const resultFrame = `data: ${JSON.stringify({ np_seal: { kind: "result", sealed: sealString(epk, JSON.stringify(result)) } })}\n\n`;
    const withoutUsage = decodeRelayFrames(jobId, resultFrame, false);
    expect(withoutUsage).toHaveLength(1);
    expect(withoutUsage[0]).toContain('"finish_reason":"stop"');
    expect(withoutUsage[0]).not.toContain('"usage"');
    const withUsage = decodeRelayFrames(jobId, resultFrame, true);
    expect(withUsage).toHaveLength(2);
    expect(withUsage[0]).toContain('"finish_reason":"stop"');
    expect(withUsage[1]).toContain('"usage"');
    expect(withUsage[1]).toContain('"completion_tokens":2');
    dropCoordinatorChannel(jobId);
  });

  it("emits a tool_calls chunk before the finish_reason terminator", () => {
    const jobId = "relay-tools-1";
    const epk = createCoordinatorChannel(jobId);
    const result = {
      id: jobId,
      model: "llama-3.2-1b-instruct",
      choices: [
        {
          message: {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: "{}" } }],
          },
          finish_reason: "tool_calls",
        },
      ],
    };
    const resultFrame = `data: ${JSON.stringify({ np_seal: { kind: "result", sealed: sealString(epk, JSON.stringify(result)) } })}\n\n`;
    const frames = decodeRelayFrames(jobId, resultFrame, false);
    expect(frames).toHaveLength(2);
    expect(frames[0]).toContain('"tool_calls"');
    expect(frames[0]).toContain("get_weather");
    expect(frames[1]).toContain('"finish_reason":"tool_calls"');
    dropCoordinatorChannel(jobId);
  });

  it("decrypts the non-streaming sealed result body", () => {
    const jobId = "relay-json-1";
    const epk = createCoordinatorChannel(jobId);
    const result = { id: jobId, choices: [{ message: { role: "assistant", content: "sealed-json" } }] };
    const decoded = decodeRelayResultJson(jobId, relayResult(sealString(epk, JSON.stringify(result)))) as typeof result;
    expect(decoded.choices[0]!.message.content).toBe("sealed-json");
    dropCoordinatorChannel(jobId);
  });

  it("drops a tampered relayed chunk and reports a failed open for the result", () => {
    const jobId = "relay-tamper-1";
    const epk = createCoordinatorChannel(jobId);
    const sealed = sealString(epk, "victim");
    const bytes = Uint8Array.from(atob(sealed.ct), (ch) => ch.charCodeAt(0));
    bytes[0] ^= 0xff;
    const tampered: SealedEnvelope = { ...sealed, ct: btoa(String.fromCharCode(...bytes)) };
    expect(decodeRelayFrames(jobId, relayChunk(tampered), false)).toEqual([]);
    expect(decodeRelayResultJson(jobId, relayResult(tampered))).toMatchObject({ error: { code: "seal_open_failed" } });
    dropCoordinatorChannel(jobId);
  });

  it("passes SSE keep-alive comments through the relay decoder", () => {
    expect(decodeRelayFrames("any", ": ping\n\n", false)).toEqual([": ping\n\n"]);
  });
});

describe("stream model identity", () => {
  it("uses the wait-time model on token chunks, not PHASE0_MODEL_ID", async () => {
    const hub = new MemoryJobHub();
    const pending = hub.wait("job-model", true, 5_000, { model: "llama-3.2-1b-instruct" });
    await hub.push("job-model", "hi");
    await hub.complete("job-model", {
      model: "llama-3.2-1b-instruct",
      choices: [{ finish_reason: "stop" }],
    });
    const text = await (await pending).text();
    expect(text).toContain('"model":"llama-3.2-1b-instruct"');
    expect(text).toContain('"content":"hi"');
    expect(text).not.toContain("neuronpool-tiny-chat");
  });
});

describe("SSE keep-alives", () => {
  it("emits a `: ping` comment every 10 s while a stream is waiting", async () => {
    vi.useFakeTimers();
    const hub = new MemoryJobHub();
    try {
      const waiting = hub.wait("ka-1", true, 180_000);
      await vi.advanceTimersByTimeAsync(2_000);
      const res = await waiting;
      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      expect(decoder.decode((await reader.read()).value)).toContain('"role":"assistant"');
      await vi.advanceTimersByTimeAsync(10_000);
      const { value } = await reader.read();
      expect(decoder.decode(value)).toContain(": ping");
    } finally {
      vi.useRealTimers();
    }
  });
});
