import { isSealedEnvelope, openFrom, openString, sealString, sealTo, type SealedEnvelope } from "@neuronpool/shared";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { x25519 } from "@noble/curves/ed25519.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadOrCreateKeys } from "./keys";
import type { JobClient } from "./serve";
import { openLeasedJob, sealingJobClient } from "./serve";

describe("host-agent seal round-trip", () => {
  it("seals to a pubkey and opens with the matching private key", () => {
    const priv = x25519.utils.randomSecretKey();
    const pub = Buffer.from(x25519.getPublicKey(priv)).toString("base64");
    const sealed = sealTo(pub, new TextEncoder().encode("secret prompt"));
    expect(isSealedEnvelope(sealed)).toBe(true);
    expect(JSON.stringify(sealed)).not.toContain("secret prompt");
    expect(new TextDecoder().decode(openFrom(priv, sealed))).toBe("secret prompt");
  });

  it("throws on a tampered ciphertext", () => {
    const priv = x25519.utils.randomSecretKey();
    const pub = Buffer.from(x25519.getPublicKey(priv)).toString("base64");
    const sealed = sealString(pub, "authentic");
    const bytes = new Uint8Array(Buffer.from(sealed.ct, "base64"));
    bytes[0] ^= 0xff;
    const tampered: SealedEnvelope = { ...sealed, ct: Buffer.from(bytes).toString("base64") };
    expect(() => openString(priv, tampered)).toThrow();
  });

  it("fails to open with the wrong private key", () => {
    const pub = Buffer.from(x25519.getPublicKey(x25519.utils.randomSecretKey())).toString("base64");
    const wrong = x25519.utils.randomSecretKey();
    const sealed = sealString(pub, "authentic");
    expect(() => openString(wrong, sealed)).toThrow();
  });
});

describe("openLeasedJob / sealingJobClient", () => {
  let keysDir: string;
  let prev: string | undefined;

  beforeEach(() => {
    prev = process.env.NEURONPOOL_KEYS_DIR;
    keysDir = fs.mkdtempSync(path.join(os.tmpdir(), "np-seal-keys-"));
    process.env.NEURONPOOL_KEYS_DIR = keysDir;
  });

  afterEach(() => {
    if (prev === undefined) delete process.env.NEURONPOOL_KEYS_DIR;
    else process.env.NEURONPOOL_KEYS_DIR = prev;
    fs.rmSync(keysDir, { recursive: true, force: true });
  });

  it("opens a sealed lease and seals push/complete back to the coordinator key", async () => {
    const keys = loadOrCreateKeys();
    const coordPriv = x25519.utils.randomSecretKey();
    const coordEpk = Buffer.from(x25519.getPublicKey(coordPriv)).toString("base64");
    const request = { model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "top secret" }] };
    const sealedRequest = sealString(keys.sealPub, JSON.stringify(request));

    const { job, coordinatorEpk } = openLeasedJob({
      id: "job-1",
      model: "neuronpool-tiny-chat",
      request: { sealed: sealedRequest, coordinator_epk: coordEpk },
    });
    expect(coordinatorEpk).toBe(coordEpk);
    expect(job.request.messages[0]!.content).toBe("top secret");

    const pushed: SealedEnvelope[] = [];
    let completed: SealedEnvelope | null = null;
    const base = {
      start: async () => {},
      pushSealed: async (_id: string, sealed: SealedEnvelope) => {
        pushed.push(sealed);
      },
      completeSealed: async (_id: string, sealed: SealedEnvelope) => {
        completed = sealed;
      },
      fail: async () => {},
    };
    const client: JobClient = sealingJobClient(base, coordEpk);

    await client.push("job-1", "hel");
    await client.push("job-1", "lo");
    await client.complete("job-1", { choices: [{ message: { content: "hello" } }] }, { prompt_tokens: 1, completion_tokens: 1 });

    expect(pushed.map((s) => openString(coordPriv, s))).toEqual(["hel", "lo"]);
    expect(completed).not.toBeNull();
    const result = JSON.parse(openString(coordPriv, completed!)) as { choices: Array<{ message: { content: string } }> };
    expect(result.choices[0]!.message.content).toBe("hello");
  });

  it("passes a legacy unsealed lease straight through with no response channel", () => {
    const { job, coordinatorEpk } = openLeasedJob({
      id: "job-2",
      model: "neuronpool-tiny-chat",
      request: { model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "plain" }] },
    });
    expect(coordinatorEpk).toBeNull();
    expect(job.request.messages[0]!.content).toBe("plain");
  });

  it("throws when the sealed request was sealed to a different key", () => {
    const otherPub = Buffer.from(x25519.getPublicKey(x25519.utils.randomSecretKey())).toString("base64");
    const sealedRequest = sealString(otherPub, JSON.stringify({ messages: [] }));
    expect(() =>
      openLeasedJob({ id: "job-3", model: "m", request: { sealed: sealedRequest, coordinator_epk: "x" } }),
    ).toThrow();
  });
});
