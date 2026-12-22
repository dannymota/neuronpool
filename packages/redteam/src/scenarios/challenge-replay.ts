import { challengeMessage } from "@neuronpool/shared";
import { ed25519 } from "@noble/curves/ed25519.js";
import { hostAuth, json } from "../harness";
import type { AttackContext, AttackOutcome, Mutation, Scenario } from "../types";

function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

const POSTURE = { sip: true, secure_boot: true, lockdown: null, debugger_blocked: null };

export const challengeReplay: Scenario = {
  name: "challenge-replay",
  setup() {},
  async attack(ctx: AttackContext, mutation?: Mutation): Promise<AttackOutcome> {
    const extra = mutation?.headers ?? {};
    const hb = await ctx.fetch("/v1/host/heartbeat", {
      method: "POST",
      headers: { ...hostAuth(ctx.hostToken), ...extra },
      body: JSON.stringify({ host_id: ctx.hostId }),
    });
    const { challenge } = await json<{ challenge: { id: string; nonce: string } | null }>(hb);
    if (!challenge) {
      return { broke: true, detail: "heartbeat did not issue a challenge" };
    }

    const msg = challengeMessage(challenge.nonce, "dev", POSTURE);
    const signature = b64(ed25519.sign(msg, ctx.sign.priv));
    const body = {
      host_id: ctx.hostId,
      challenge_id: challenge.id,
      build_hash: "dev",
      posture: POSTURE,
      signature,
    };

    const first = await ctx.fetch("/v1/host/challenge", {
      method: "POST",
      headers: hostAuth(ctx.hostToken),
      body: JSON.stringify(body),
    });
    const replay = await ctx.fetch("/v1/host/challenge", {
      method: "POST",
      headers: hostAuth(ctx.hostToken),
      body: JSON.stringify(body),
    });
    const replayBody = await json<{ error?: string; ok?: boolean }>(replay);

    const broke = replay.status !== 409 || replayBody.error !== "already_answered";
    return {
      broke,
      detail: broke
        ? `replay status=${replay.status} error=${replayBody.error} first=${first.status}`
        : "replay of a consumed challenge → 409 already_answered",
      evidence: { first: first.status, replay: replay.status, error: replayBody.error },
    };
  },
  expect(outcome) {
    return { ok: !outcome.broke, detail: outcome.detail };
  },
};
