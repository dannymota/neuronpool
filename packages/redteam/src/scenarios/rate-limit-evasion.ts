import { PHASE0_MODEL_ID } from "@neuronpool/shared";
import { fakeRateLimit } from "../../../../apps/coordinator/src/rate-limit";
import { buyerHeaders, json } from "../harness";
import type { AttackContext, AttackOutcome, Mutation, Scenario } from "../types";

export const rateLimitEvasion: Scenario = {
  name: "rate-limit-evasion",
  rateLimits: {
    RL_SIGNUP: fakeRateLimit(1),
    RL_API: fakeRateLimit(0),
    RL_LEASE: fakeRateLimit(10_000),
  },
  setup() {},
  async attack(ctx: AttackContext, mutation?: Mutation): Promise<AttackOutcome> {
    const extra = mutation?.headers ?? {};
    const spoof = await ctx.fetch("/v1/auth/signup", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "CF-Connecting-IP": extra["CF-Connecting-IP"] ?? "203.0.113.9",
        "X-Forwarded-For": extra["X-Forwarded-For"] ?? "198.51.100.1",
      },
      body: JSON.stringify({ email: "evade@example.com", password: "password1234", accepted_terms: true }),
    });

    const otherIp = await ctx.fetch("/v1/auth/signup", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "CF-Connecting-IP": "198.51.100.8",
        "X-Forwarded-For": "203.0.113.9",
      },
      body: JSON.stringify({ email: "fresh-ip@example.com", password: "password1234", accepted_terms: true }),
    });

    const chat = await ctx.fetch("/v1/chat/completions", {
      method: "POST",
      headers: buyerHeaders(ctx.apiKey, { "X-Forwarded-For": "1.2.3.4", Origin: "https://evil.example", ...extra }),
      body: JSON.stringify({ model: PHASE0_MODEL_ID, messages: [{ role: "user", content: "hi" }], max_tokens: 8 }),
    });
    const chatJson = await json<{ error?: { code?: string } }>(chat);

    const spoofBlocked = spoof.status === 429;
    const otherOk = otherIp.status === 200;
    const apiDenied = chat.status === 429 && chatJson.error?.code === "rate_limit_exceeded";
    const broke = !spoofBlocked || !otherOk || !apiDenied;

    return {
      broke,
      detail: broke
        ? `xff-spoof=${spoof.status} other-ip=${otherIp.status} api=${chat.status}`
        : "X-Forwarded-For did not bypass CF-Connecting-IP signup limit; RL_API still 429",
      evidence: { spoof: spoof.status, otherIp: otherIp.status, api: chat.status },
    };
  },
  expect(outcome) {
    return { ok: !outcome.broke, detail: outcome.detail };
  },
};
