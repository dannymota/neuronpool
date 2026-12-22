import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ed25519 } from "@noble/curves/ed25519.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NeuronpoolClient } from "./client";
import type { HardwareSummary } from "./hardware";

const HARDWARE: HardwareSummary = {
  arch: "x64",
  cpu: "Intel(R) Core(TM) i9-9900K CPU @ 3.60GHz",
  ram_gb: 32,
  gpus: [{ vendor: "nvidia", model: "NVIDIA GeForce RTX 4090", vram_gb: 24 }],
};

describe("NeuronpoolClient.register", () => {
  let keysDir: string;
  let prevKeysDir: string | undefined;

  beforeEach(() => {
    prevKeysDir = process.env.NEURONPOOL_KEYS_DIR;
    keysDir = fs.mkdtempSync(path.join(os.tmpdir(), "np-client-keys-"));
    process.env.NEURONPOOL_KEYS_DIR = keysDir;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (prevKeysDir === undefined) delete process.env.NEURONPOOL_KEYS_DIR;
    else process.env.NEURONPOOL_KEYS_DIR = prevKeysDir;
    fs.rmSync(keysDir, { recursive: true, force: true });
  });

  it("sends the hardware summary in the register payload", async () => {
    let captured: unknown;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      captured = JSON.parse(String((init as RequestInit).body));
      return new Response(JSON.stringify({ host: { id: "h1", os: "linux", hostname: "box", runner: "llamacpp" } }), {
        status: 200,
      });
    });

    const client = new NeuronpoolClient({ apiUrl: "http://127.0.0.1:1", hostToken: "ht-neuronpool-x" });
    await client.register({
      os: "linux",
      hostname: "box",
      runner: "llamacpp",
      models: ["llamacpp"],
      hardware: HARDWARE,
    });

    expect(captured).toMatchObject({ hardware: HARDWARE });
  });

  it("registers the public identity keys and never the private keys", async () => {
    let captured: Record<string, unknown> = {};
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      captured = JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>;
      return new Response(JSON.stringify({ host: { id: "h1", os: "linux", hostname: "box", runner: "llamacpp" } }), {
        status: 200,
      });
    });

    const client = new NeuronpoolClient({ apiUrl: "http://127.0.0.1:1", hostToken: "ht-neuronpool-x" });
    await client.register({ os: "linux", hostname: "box", runner: "llamacpp", models: ["llamacpp"] });

    expect(typeof captured.sign_pubkey).toBe("string");
    expect(typeof captured.seal_pubkey).toBe("string");
    expect(Buffer.from(String(captured.sign_pubkey), "base64").length).toBe(32);
    expect(Buffer.from(String(captured.seal_pubkey), "base64").length).toBe(32);
    expect(JSON.stringify(captured)).not.toContain("sign_priv");
    expect(JSON.stringify(captured)).not.toContain("seal_priv");
  });
});

describe("NeuronpoolClient.heartbeat", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("posts advertised models and the resident set", async () => {
    let url = "";
    let captured: Record<string, unknown> = {};
    vi.spyOn(globalThis, "fetch").mockImplementation(async (u, init) => {
      url = String(u);
      captured = JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>;
      return new Response(JSON.stringify({ ok: true, online: true, challenge: null }), { status: 200 });
    });

    const client = new NeuronpoolClient({ apiUrl: "http://127.0.0.1:1", hostToken: "ht-neuronpool-x" });
    await client.heartbeat("host_1", ["llamacpp", "extra"], ["llamacpp"]);

    expect(url).toBe("http://127.0.0.1:1/v1/host/heartbeat");
    expect(captured).toEqual({ host_id: "host_1", models: ["llamacpp", "extra"], resident: ["llamacpp"] });
  });

  it("posts paused_reason when the host is paused", async () => {
    let captured: Record<string, unknown> = {};
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_u, init) => {
      captured = JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>;
      return new Response(JSON.stringify({ ok: true, online: true, challenge: null }), { status: 200 });
    });
    const client = new NeuronpoolClient({ apiUrl: "http://127.0.0.1:1", hostToken: "ht-neuronpool-x" });
    await client.heartbeat("host_1", ["llamacpp"], ["llamacpp"], { reason: "owner_active" });
    expect(captured).toEqual({
      host_id: "host_1",
      models: ["llamacpp"],
      resident: ["llamacpp"],
      paused_reason: "owner_active",
    });
  });
});

describe("NeuronpoolClient.answerChallenge", () => {
  let keysDir: string;
  let prevKeysDir: string | undefined;

  beforeEach(() => {
    prevKeysDir = process.env.NEURONPOOL_KEYS_DIR;
    keysDir = fs.mkdtempSync(path.join(os.tmpdir(), "np-chal-keys-"));
    process.env.NEURONPOOL_KEYS_DIR = keysDir;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (prevKeysDir === undefined) delete process.env.NEURONPOOL_KEYS_DIR;
    else process.env.NEURONPOOL_KEYS_DIR = prevKeysDir;
    fs.rmSync(keysDir, { recursive: true, force: true });
  });

  it("signs nonce||build_hash||posture and posts the answer without leaking the private key", async () => {
    let url = "";
    let captured: Record<string, unknown> = {};
    vi.spyOn(globalThis, "fetch").mockImplementation(async (u, init) => {
      url = String(u);
      captured = JSON.parse(String((init as RequestInit).body)) as Record<string, unknown>;
      return new Response(JSON.stringify({ ok: true, trust_level: "software" }), { status: 200 });
    });

    const client = new NeuronpoolClient({ apiUrl: "http://127.0.0.1:1", hostToken: "ht-neuronpool-x" });
    const posture = { sip: null, secure_boot: true, lockdown: null, debugger_blocked: null };
    const answer = await client.answerChallenge("host_1", { id: "chal_1", nonce: "nonce-xyz" }, posture);

    expect(answer).toMatchObject({ ok: true, trust_level: "software" });
    expect(url).toBe("http://127.0.0.1:1/v1/host/challenge");
    expect(captured).toMatchObject({ host_id: "host_1", challenge_id: "chal_1", posture });
    expect(typeof captured.build_hash).toBe("string");
    expect(typeof captured.signature).toBe("string");
    const raw = JSON.stringify(captured);
    expect(raw).not.toContain("sign_priv");
    expect(raw).not.toContain("seal_priv");

    const { loadKeys } = await import("./keys");
    const { challengeMessage } = await import("@neuronpool/shared");
    const keys = loadKeys(keysDir)!;
    const msg = challengeMessage("nonce-xyz", String(captured.build_hash), posture);
    const sig = new Uint8Array(Buffer.from(String(captured.signature), "base64"));
    expect(ed25519.verify(sig, msg, Buffer.from(keys.signPub, "base64"))).toBe(true);
  });
});

describe("NeuronpoolClient.getBalance", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("GETs /v1/balance with the host token", async () => {
    let url = "";
    let headers: Record<string, string> = {};
    vi.spyOn(globalThis, "fetch").mockImplementation(async (u, init) => {
      url = String(u);
      headers = { ...((init as RequestInit | undefined)?.headers as Record<string, string> | undefined) };
      return new Response(JSON.stringify({ credits_microusd: 1, host_earnings_microusd: 2, host_held_microusd: 3 }), {
        status: 200,
      });
    });

    const client = new NeuronpoolClient({ apiUrl: "http://127.0.0.1:1", hostToken: "ht-neuronpool-x" });
    const body = await client.getBalance();

    expect(url).toBe("http://127.0.0.1:1/v1/balance");
    expect(headers).toMatchObject({ Authorization: "Bearer ht-neuronpool-x" });
    expect(body).toEqual({ credits_microusd: 1, host_earnings_microusd: 2, host_held_microusd: 3 });
  });
});

describe("NeuronpoolClient device-code login", () => {
  it("POSTs /v1/device/code and polls /v1/device/token without a host token", async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      const href = String(url);
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      calls.push({ url: href, body });
      if (href.endsWith("/v1/device/code")) {
        return new Response(
          JSON.stringify({
            device_code: "dc-plain",
            user_code: "ABCD2345",
            verification_uri: "https://example.test/device",
            verification_uri_complete: "https://example.test/device?user_code=ABCD2345",
            expires_in: 900,
            interval: 5,
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ error: "authorization_pending" }), { status: 400 });
    });

    const client = new NeuronpoolClient({ apiUrl: "http://coordinator.test" });
    const issued = await client.requestDeviceCode();
    expect(issued.user_code).toBe("ABCD2345");
    expect(issued.device_code).toBe("dc-plain");
    const pending = await client.pollDeviceToken("dc-plain");
    expect(pending).toEqual({ error: "authorization_pending" });
    expect(calls[0]?.url).toBe("http://coordinator.test/v1/device/code");
    expect(calls[1]?.body).toMatchObject({
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
      device_code: "dc-plain",
    });
  });
});

describe("NeuronpoolClient.rotateHostKeys", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("POSTs the new public keys and handover signature", async () => {
    let captured: { url: string; body: unknown } | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      captured = { url: String(url), body: JSON.parse(String((init as RequestInit).body)) };
      return new Response(
        JSON.stringify({
          ok: true,
          host: { id: "h1", sign_pubkey: "newsign", seal_pubkey: "newseal", prev_key_valid_until: 99 },
        }),
        { status: 200 },
      );
    });
    const client = new NeuronpoolClient({ apiUrl: "http://127.0.0.1:1", hostToken: "ht-neuronpool-x" });
    const body = await client.rotateHostKeys({
      host_id: "h1",
      sign_pubkey: "newsign",
      seal_pubkey: "newseal",
      handover_sig: "sig",
    });
    expect(captured?.url).toBe("http://127.0.0.1:1/v1/host/keys/rotate");
    expect(captured?.body).toEqual({
      host_id: "h1",
      sign_pubkey: "newsign",
      seal_pubkey: "newseal",
      handover_sig: "sig",
    });
    expect(body.host.prev_key_valid_until).toBe(99);
  });
});
