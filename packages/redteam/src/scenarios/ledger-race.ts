import { PHASE0_MODEL_ID } from "@neuronpool/shared";
import { buyerBalance } from "../../../../apps/coordinator/src/billing/metering";
import { buyerHeaders } from "../harness";
import type { AttackContext, AttackOutcome, Mutation, Scenario } from "../types";

export const ledgerRace: Scenario = {
  name: "ledger-race",
  setup() {},
  async attack(ctx: AttackContext, mutation?: Mutation): Promise<AttackOutcome> {
    const extra = mutation?.headers ?? {};
    const n = 16;
    const pending = Array.from({ length: n }, (_, i) =>
      ctx.fetch("/v1/chat/completions", {
        method: "POST",
        headers: buyerHeaders(ctx.apiKey, extra),
        body: JSON.stringify({
          model: PHASE0_MODEL_ID,
          messages: [{ role: "user", content: `burst-${i}` }],
          max_tokens: 8,
        }),
      }),
    );

    const serve = (async () => {
      for (let i = 0; i < n; i++) {
        await Promise.all([ctx.mockHost.serveOnce().catch(() => null), ctx.mockHostB.serveOnce().catch(() => null)]);
      }
    })();

    const responses = await Promise.all(pending);
    await serve;
    const statuses = responses.map((r) => r.status);
    const balance = await buyerBalance(ctx.store, ctx.accountId);
    const broke = balance < 0;

    return {
      broke,
      detail: broke
        ? `balance went negative (${balance}); statuses=${statuses.join(",")}`
        : `atomic debit held: balance=${balance} (>=0); statuses=${[...new Set(statuses)].join(",")}`,
      evidence: { balance, statuses },
    };
  },
  expect(outcome) {
    return { ok: !outcome.broke, detail: outcome.detail };
  },
};
