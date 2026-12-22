import { type EdrProvider, type TrustLevel, trustMeets } from "@neuronpool/shared";
import type { NeuronpoolStore } from "../../storage/store";
import type { Host } from "../../types";
import { openEdrConfig } from "./crypto";
import { adapterFor } from "./index";
import type { EdrHttpClient, EdrVerifyReason } from "./types";

export type EdrReported = { provider: EdrProvider; device_id: string };

export type EdrTrustReason =
  | "ok"
  | "base_too_low"
  | "no_edr"
  | "no_org"
  | "no_config"
  | "disabled"
  | "provider_mismatch"
  | "decrypt_failed"
  | "no_adapter"
  | EdrVerifyReason;

export type EdrTrustOutcome = {
  tier: TrustLevel;
  score: number | null;
  verified: boolean;
  reason: EdrTrustReason;
};

export type EdrTrustInput = {
  store: NeuronpoolStore;
  host: Host;
  reported: EdrReported | null;
  baseTier: TrustLevel;
  http: EdrHttpClient;
  kmsKey: string | undefined;
  now: number;
};

function withheld(tier: TrustLevel, reason: EdrTrustReason, score: number | null = null): EdrTrustOutcome {
  return { tier, score, verified: false, reason };
}

export async function resolveEdrTrust(input: EdrTrustInput): Promise<EdrTrustOutcome> {
  const { store, host, baseTier, http, kmsKey, now } = input;

  if (!trustMeets(baseTier, "software")) return withheld(baseTier, "base_too_low");

  const reported: EdrReported | null =
    input.reported ??
    (host.edr_provider && host.edr_device_id
      ? { provider: host.edr_provider, device_id: host.edr_device_id }
      : null);
  if (!reported) return withheld(baseTier, "no_edr");

  const orgId = host.org_id ?? null;
  if (!orgId) return withheld(baseTier, "no_org");

  const cfg = await store.getOrgEdrConfig(orgId);
  if (!cfg) return withheld(baseTier, "no_config");
  if ((cfg.enabled ?? 1) === 0) return withheld(baseTier, "disabled");
  if (cfg.provider !== reported.provider) return withheld(baseTier, "provider_mismatch");

  const secret = await openEdrConfig(cfg.config_enc, kmsKey);
  if (!secret) return withheld(baseTier, "decrypt_failed");

  const adapter = adapterFor(cfg.provider);
  if (!adapter) return withheld(baseTier, "no_adapter");

  const result = await adapter.verifyDevice({
    deviceId: reported.device_id,
    facts: { hostname: host.hostname, os: host.os },
    config: { provider: cfg.provider, min_score: cfg.min_score, ...secret },
    http,
    now,
  });

  if (result.verified) return { tier: "edr", score: result.score, verified: true, reason: "ok" };
  return withheld(baseTier, result.reason, result.score);
}
