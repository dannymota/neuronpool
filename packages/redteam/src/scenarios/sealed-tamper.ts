import { x25519 } from "@noble/curves/ed25519.js";
import { isSealedEnvelope, openString, PHASE0_MODEL_ID, type SealedEnvelope } from "@neuronpool/shared";
import { buyerHeaders, hostAuth } from "../harness";
import type { AttackContext, AttackOutcome, Mutation, Scenario } from "../types";

function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function xorCt(sealed: SealedEnvelope): SealedEnvelope {
  const bytes = Uint8Array.from(Buffer.from(sealed.ct, "base64"));
  bytes[0] ^= 0xff;
  return { ...sealed, ct: Buffer.from(bytes).toString("base64") };
}

const SECRET = "redteam-sealed-secret-prompt";

export const sealedTamper: Scenario = {
  name: "sealed-tamper",
  async setup(ctx: AttackContext) {
    const sealPriv = x25519.utils.randomSecretKey();
    const sealPub = b64(x25519.getPublicKey(sealPriv));
    const reg = await ctx.fetch("/v1/host/register", {
      method: "POST",
      headers: hostAuth(ctx.hostToken),
      body: JSON.stringify({
        sell_idle: true,
        os: "linux",
        hostname: "redteam-sealed",
        runner: "llamacpp",
        models: [PHASE0_MODEL_ID],
        sign_pubkey: ctx.sign.pub,
        seal_pubkey: sealPub,
        host_id: ctx.hostId,
      }),
    });
    if (reg.status !== 200) throw new Error(`sealed host register failed: ${reg.status}`);
    await ctx.store.heartbeat(ctx.hostB.id, ctx.now(), undefined, undefined, { reason: "manual", until: null });
    (ctx as AttackContext).sealPriv = sealPriv;
  },
  async attack(ctx: AttackContext, mutation?: Mutation): Promise<AttackOutcome> {
    const extra = mutation?.headers ?? {};
    const sealPriv = ctx.sealPriv;
    if (!sealPriv) throw new Error("sealed-tamper setup did not stash sealPriv");

    const chat = ctx.fetch("/v1/chat/completions", {
      method: "POST",
      headers: buyerHeaders(ctx.apiKey, extra),
      body: JSON.stringify({
        model: PHASE0_MODEL_ID,
        messages: [{ role: "user", content: SECRET }],
        max_tokens: 8,
      }),
    });

    let job = null;
    for (let i = 0; i < 40; i++) {
      job = await ctx.mockHost.lease();
      if (job) break;
      await new Promise((r) => setTimeout(r, 5));
    }

    const req = (job?.request ?? {}) as { sealed?: unknown; coordinator_epk?: string };
    const stored = job ? await ctx.store.getJob(job.id) : null;
    const storedJson = stored?.request_json ?? "";
    const plaintextInStore = storedJson.includes(SECRET);

    let openedTamper = false;
    let openedClean = false;
    if (isSealedEnvelope(req.sealed)) {
      try {
        openString(sealPriv, xorCt(req.sealed));
        openedTamper = true;
      } catch {
        openedTamper = false;
      }
      try {
        const plain = openString(sealPriv, req.sealed);
        openedClean = plain.includes(SECRET);
      } catch {
        openedClean = false;
      }
    }

    if (job) {
      await ctx.mockHost.start(job.id);
      await ctx.mockHost.complete(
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

    const broke = !job || !isSealedEnvelope(req.sealed) || openedTamper || plaintextInStore || !openedClean;
    return {
      broke,
      detail: broke
        ? `tamper opened=${openedTamper} plaintextInStore=${plaintextInStore} sealed=${isSealedEnvelope(req.sealed)}`
        : "tampered ciphertext rejected; D1 holds ciphertext only",
      evidence: { openedTamper, plaintextInStore, openedClean, hasSealed: isSealedEnvelope(req.sealed) },
    };
  },
  expect(outcome) {
    return { ok: !outcome.broke, detail: outcome.detail };
  },
};
