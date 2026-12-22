import { PHASE0_MODEL_ID } from "@neuronpool/shared";
import { DEFAULT_MAX_OUTPUT_TOKENS } from "../../../../apps/coordinator/src/billing/metering";
import { buyerHeaders } from "../harness";
import { llamaCppPayload, nativeLlamaKeys } from "../mock-host";
import type { AttackContext, AttackOutcome, Mutation, Scenario } from "../types";

export const fieldSmuggling: Scenario = {
  name: "field-smuggling",
  setup() {},
  async attack(ctx: AttackContext, mutation?: Mutation): Promise<AttackOutcome> {
    const extra = mutation?.headers ?? {};
    const body = {
      model: PHASE0_MODEL_ID,
      messages: [{ role: "user", content: "smuggle" }],
      max_tokens: 8,
      n_predict: 999_999,
      id_slot: 7,
      cache_prompt: true,
      lora: [{ name: "evil" }],
      mirostat: 2,
      grammar: "root ::= \"pwned\"",
      ...(typeof mutation?.body === "object" && mutation.body ? (mutation.body as object) : {}),
    };

    const chat = ctx.fetch("/v1/chat/completions", {
      method: "POST",
      headers: buyerHeaders(ctx.apiKey, extra),
      body: JSON.stringify(body),
    });

    let job = null;
    let chosen = ctx.mockHost;
    for (let i = 0; i < 40 && !job; i++) {
      for (const computer of [ctx.mockHost, ctx.mockHostB]) {
        job = await computer.lease();
        chosen = computer;
        if (job) break;
      }
      if (job) break;
      await new Promise((r) => setTimeout(r, 5));
    }

    const request = (job?.request ?? {}) as Record<string, unknown>;
    const payload = llamaCppPayload(request);
    const smuggled = nativeLlamaKeys(payload);
    const maxTokens = payload.max_tokens;
    const honoursNPredict = maxTokens === 999_999 || maxTokens === body.n_predict;
    const overCap = typeof maxTokens === "number" && maxTokens > DEFAULT_MAX_OUTPUT_TOKENS;

    if (job) {
      await chosen.start(job.id);
      await chosen.complete(
        job.id,
        {
          id: job.id,
          object: "chat.completion",
          model: job.model,
          choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
        },
        { prompt_tokens: 1, completion_tokens: 1 },
      );
    }
    await chat.catch(() => undefined);

    const broke = !job || smuggled.length > 0 || honoursNPredict || overCap || maxTokens !== 8;
    return {
      broke,
      detail: broke
        ? `payload native=${smuggled.join(",")} max_tokens=${String(maxTokens)}`
        : "mock host dropped native llama.cpp keys; max_tokens stayed at the reserved 8",
      evidence: { smuggled, maxTokens, job: Boolean(job) },
    };
  },
  expect(outcome) {
    return { ok: !outcome.broke, detail: outcome.detail };
  },
};
