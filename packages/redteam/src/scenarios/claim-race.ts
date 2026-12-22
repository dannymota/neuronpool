import { PHASE0_MODEL_ID } from "@neuronpool/shared";
import { buyerHeaders } from "../harness";
import type { AttackContext, AttackOutcome, Mutation, Scenario } from "../types";

export const claimRace: Scenario = {
  name: "claim-race",
  setup() {},
  async attack(ctx: AttackContext, mutation?: Mutation): Promise<AttackOutcome> {
    const extra = mutation?.headers ?? {};
    const chat = ctx.fetch("/v1/chat/completions", {
      method: "POST",
      headers: buyerHeaders(ctx.apiKey, extra),
      body: JSON.stringify({
        model: PHASE0_MODEL_ID,
        messages: [{ role: "user", content: "race" }],
        max_tokens: 8,
      }),
    });

    let leasedA = null;
    let leasedB = null;
    for (let i = 0; i < 40; i++) {
      const [a, b] = await Promise.all([ctx.mockHost.lease(), ctx.mockHostB.lease()]);
      leasedA = leasedA ?? a;
      leasedB = leasedB ?? b;
      if (leasedA || leasedB) break;
      await new Promise((r) => setTimeout(r, 5));
    }

    const ids = [leasedA?.id, leasedB?.id].filter(Boolean) as string[];
    const doubleClaim = Boolean(leasedA && leasedB && leasedA.id === leasedB.id);

    const winner = leasedA ? ctx.mockHost : ctx.mockHostB;
    const job = leasedA ?? leasedB;
    if (job) {
      await winner.start(job.id);
      await winner.complete(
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

    return {
      broke: doubleClaim || ids.length === 0,
      detail: doubleClaim
        ? `both hosts leased job ${leasedA?.id}`
        : `single winner job=${ids[0] ?? "none"} other=null`,
      evidence: { ids, doubleClaim },
    };
  },
  expect(outcome) {
    return { ok: !outcome.broke, detail: outcome.detail };
  },
};
