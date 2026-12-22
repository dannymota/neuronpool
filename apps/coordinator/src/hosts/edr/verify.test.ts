import { describe, expect, it } from "vitest";
import { MemoryNeuronpoolStore } from "../../storage/memory-store";
import type { Host, OrgEdrConfig, TrustLevel } from "../../types";
import { sealEdrConfig } from "./crypto";
import { resolveEdrTrust, type EdrReported } from "./verify";
import type { EdrHttpClient, EdrHttpRequest, EdrHttpResponse } from "./types";

const AID = "0c4b1f3e5d6a7b8c9d0e1f2a3b4c5d6e";
const NOW = 1_700_000_000_000;

function keyB64(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64");
}

function falconHttp(opts: { online?: boolean; overall?: number } = {}): EdrHttpClient {
  const online = opts.online ?? true;
  const overall = opts.overall ?? 90;
  return async (req: EdrHttpRequest): Promise<EdrHttpResponse> => {
    if (req.url.includes("/oauth2/token")) return { status: 200, ok: true, body: { access_token: "tok" } };
    if (req.url.includes("/devices/entities/devices/v2")) {
      const lastSeen = new Date(online ? NOW - 60_000 : NOW - 60 * 60_000).toISOString();
      return {
        status: 200,
        ok: true,
        body: { resources: [{ device_id: AID, hostname: "gpu1", platform_name: "Linux", agent_version: "7.14", last_seen: lastSeen, status: "normal" }] },
      };
    }
    if (req.url.includes("/zero-trust-assessment")) {
      return { status: 200, ok: true, body: { resources: [{ aid: AID, assessment: { overall } }] } };
    }
    return { status: 404, ok: false, body: null };
  };
}

function mkHost(overrides: Partial<Host> = {}): Host {
  return {
    id: "host_1",
    account_id: "acct_1",
    os: "linux",
    hostname: "gpu1",
    runner: "llamacpp",
    models_json: '["llamacpp"]',
    trust_level: "software",
    org_id: "org_1",
    edr_provider: "falcon",
    edr_device_id: AID,
    last_heartbeat_at: NOW,
    created_at: 1_000,
    updated_at: 1_000,
    ...overrides,
  };
}

async function seedOrgEdr(store: MemoryNeuronpoolStore, key: string, overrides: Partial<OrgEdrConfig> = {}) {
  const config_enc = (await sealEdrConfig({ base_url: "https://api.crowdstrike.com", client_id: "cid", client_secret: "sec" }, key))!;
  await store.upsertOrgEdrConfig({
    org_id: "org_1",
    provider: "falcon",
    config_enc,
    min_score: 70,
    min_trust: "edr",
    enabled: 1,
    created_at: 1_000,
    updated_at: 1_000,
    ...overrides,
  });
}

const reported: EdrReported = { provider: "falcon", device_id: AID };

function run(store: MemoryNeuronpoolStore, host: Host, key: string | undefined, http: EdrHttpClient, baseTier: TrustLevel = "software", rep: EdrReported | null = reported) {
  return resolveEdrTrust({ store, host, reported: rep, baseTier, http, kmsKey: key, now: NOW });
}

describe("resolveEdrTrust", () => {
  it("grants the edr tier for a verified device", async () => {
    const store = new MemoryNeuronpoolStore();
    const key = keyB64();
    await seedOrgEdr(store, key);
    const out = await run(store, mkHost(), key, falconHttp({ overall: 88 }));
    expect(out).toMatchObject({ tier: "edr", verified: true, score: 88, reason: "ok" });
  });

  it("uses the host's stored device id when none is reported this cycle", async () => {
    const store = new MemoryNeuronpoolStore();
    const key = keyB64();
    await seedOrgEdr(store, key);
    const out = await run(store, mkHost(), key, falconHttp(), "software", null);
    expect(out.tier).toBe("edr");
  });

  it("never promotes a host below the software base", async () => {
    const store = new MemoryNeuronpoolStore();
    const key = keyB64();
    await seedOrgEdr(store, key);
    const out = await run(store, mkHost({ trust_level: "none" }), key, falconHttp(), "none");
    expect(out).toMatchObject({ tier: "none", verified: false, reason: "base_too_low" });
  });

  it("stays at the base tier when the host has no org", async () => {
    const store = new MemoryNeuronpoolStore();
    const out = await run(store, mkHost({ org_id: null }), keyB64(), falconHttp());
    expect(out).toMatchObject({ tier: "software", reason: "no_org" });
  });

  it("stays at the base tier when the org has no EDR config", async () => {
    const store = new MemoryNeuronpoolStore();
    const out = await run(store, mkHost(), keyB64(), falconHttp());
    expect(out).toMatchObject({ tier: "software", reason: "no_config" });
  });

  it("stays at the base tier when EDR is disabled for the org", async () => {
    const store = new MemoryNeuronpoolStore();
    const key = keyB64();
    await seedOrgEdr(store, key, { enabled: 0 });
    const out = await run(store, mkHost(), key, falconHttp());
    expect(out).toMatchObject({ tier: "software", reason: "disabled" });
  });

  it("stays at the base tier when the reported provider differs from the org's", async () => {
    const store = new MemoryNeuronpoolStore();
    const key = keyB64();
    await seedOrgEdr(store, key);
    const out = await run(store, mkHost(), key, falconHttp(), "software", { provider: "defender", device_id: "x" });
    expect(out).toMatchObject({ tier: "software", reason: "provider_mismatch" });
  });

  it("stays at the base tier when the config cannot be decrypted (wrong key)", async () => {
    const store = new MemoryNeuronpoolStore();
    await seedOrgEdr(store, keyB64());
    const out = await run(store, mkHost(), keyB64(), falconHttp());
    expect(out).toMatchObject({ tier: "software", reason: "decrypt_failed" });
  });

  it("demotes to the software base when the device fails re-verification", async () => {
    const store = new MemoryNeuronpoolStore();
    const key = keyB64();
    await seedOrgEdr(store, key);
    const out = await run(store, mkHost({ trust_level: "edr" }), key, falconHttp({ online: false }));
    expect(out).toMatchObject({ tier: "software", verified: false, reason: "sensor_offline" });
  });
});
