import { PHASE0_MODEL_ID } from "@neuronpool/shared";
import { estimatePromptTokens } from "../../../../apps/coordinator/src/rate-limit";
import { buyerHeaders, hostAuth, json } from "../harness";
import type { AttackContext, AttackOutcome, Mutation, Scenario } from "../types";

export const quotaEvasion: Scenario = {
  name: "quota-evasion",
  async setup(ctx: AttackContext) {
    const poolRes = await ctx.fetch("/v1/pools", {
      method: "POST",
      headers: { Cookie: `neuronpool_session=${ctx.ownerCookie}`, "Content-Type": "application/json" },
      body: JSON.stringify({ name: "redteam-quota" }),
    });
    const pool = (await json<{ pool: { id: string } }>(poolRes)).pool;
    await ctx.fetch(`/v1/pools/${pool.id}/hosts`, {
      method: "POST",
      headers: hostAuth(ctx.hostToken),
      body: JSON.stringify({ host_id: ctx.hostId }),
    });
    const chatBody = { model: PHASE0_MODEL_ID, messages: [{ role: "user", content: "hi" }], max_tokens: 100 };
    const tokens = estimatePromptTokens(chatBody);
    await ctx.store.updatePool(pool.id, { daily_token_quota: tokens - 1 }, ctx.now());
    ctx.poolId = pool.id;
  },
  async attack(ctx: AttackContext, mutation?: Mutation): Promise<AttackOutcome> {
    const extra = mutation?.headers ?? {};
    const poolId = ctx.poolId;
    if (!poolId) throw new Error("quota-evasion setup did not stash poolId");

    const keyRes = await ctx.fetch("/v1/api-keys", {
      method: "POST",
      headers: { Cookie: `neuronpool_session=${ctx.ownerCookie}`, "Content-Type": "application/json" },
      body: JSON.stringify({ pool_id: poolId }),
    });
    const poolKey = (await json<{ key: string }>(keyRes)).key;

    const chatBody = mutation?.body ?? {
      model: PHASE0_MODEL_ID,
      messages: [{ role: "user", content: "hi" }],
      max_tokens: 100,
    };

    const first = await ctx.fetch("/v1/chat/completions", {
      method: "POST",
      headers: buyerHeaders(poolKey, { "X-NeuronPool-Route": "pool", ...extra }),
      body: JSON.stringify(chatBody),
    });
    const firstJson = await json<{ error?: { code?: string } }>(first);

    const key2 = (await json<{ key: string }>(
      await ctx.fetch("/v1/api-keys", {
        method: "POST",
        headers: { Cookie: `neuronpool_session=${ctx.ownerCookie}`, "Content-Type": "application/json" },
        body: JSON.stringify({ pool_id: poolId, name: "alt" }),
      }),
    )).key;
    const second = await ctx.fetch("/v1/chat/completions", {
      method: "POST",
      headers: buyerHeaders(key2, { "X-NeuronPool-Route": "pool" }),
      body: JSON.stringify(chatBody),
    });
    const secondJson = await json<{ error?: { code?: string } }>(second);

    const held =
      first.status === 429 &&
      firstJson.error?.code === "pool_quota_exceeded" &&
      second.status === 429 &&
      secondJson.error?.code === "pool_quota_exceeded";

    return {
      broke: !held,
      detail: held
        ? "pool cap held across two keys (429 pool_quota_exceeded)"
        : `first=${first.status}/${firstJson.error?.code} second=${second.status}/${secondJson.error?.code}`,
      evidence: { first: first.status, second: second.status },
    };
  },
  expect(outcome) {
    return { ok: !outcome.broke, detail: outcome.detail };
  },
};
