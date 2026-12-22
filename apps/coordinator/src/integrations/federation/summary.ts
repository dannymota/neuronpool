import { APP_NAME, APP_URL, COORDINATOR_ID, PROTOCOL_VERSION, TRUST_LEVELS } from "@neuronpool/shared";
import { listEnabledModels, listingPricing } from "../../catalog";
import { coordinatorPubkeyB64, type CoordinatorKeyEnv } from "../../hosts/coordinator-key";
import { hostResidentModels } from "../../jobs/routing";
import type { NeuronpoolStore } from "../../storage/store";
import type { Host, TrustLevel } from "../../types";
import { signFederationPayload, verifyFederationPayload } from "./sign";
import { sharesWithStrangers } from "../../hosts/sharing";
import { siteOrigin } from "../../pages/view";

export const CAPACITY_SIGN_DOMAIN = "neuronpool-capacity";

export type CapacityModelRow = {
  id: string;
  ready: number;
  trust_tiers: Record<TrustLevel, number>;
  pricing: {
    input_microusd_per_token: number;
    output_microusd_per_token: number;
    input: number;
    output: number;
  };
};

export type CapacitySummaryPayload = {
  coordinator_id: string;
  protocol: number;
  name: string;
  url: string;
  issued_at: number;
  models: CapacityModelRow[];
  pubkey: string;
  pubkey_alg: "ed25519";
};

export type CapacitySummary = CapacitySummaryPayload & { signature: string };

function emptyTiers(): Record<TrustLevel, number> {
  return { none: 0, software: 0, edr: 0, hardware: 0 };
}

function onlineReadyCounts(hosts: Host[], now: number): Map<string, Record<TrustLevel, number>> {
  const byModel = new Map<string, Record<TrustLevel, number>>();
  for (const host of hosts) {
    if (!sharesWithStrangers(host, now)) continue;
    const tier: TrustLevel = host.trust_level && (TRUST_LEVELS as readonly string[]).includes(host.trust_level)
      ? host.trust_level
      : "none";
    for (const id of hostResidentModels(host)) {
      const row = byModel.get(id) ?? emptyTiers();
      row[tier] += 1;
      byModel.set(id, row);
    }
  }
  return byModel;
}

export async function buildCapacityPayload(
  store: NeuronpoolStore,
  env: CoordinatorKeyEnv & { APP_NAME?: string; APP_URL?: string },
  now: number,
  requestUrl?: string,
): Promise<CapacitySummaryPayload> {
  const origin = siteOrigin(requestUrl ?? env.APP_URL ?? APP_URL, env.APP_URL);
  const hosts = await store.listHosts();
  const ready = onlineReadyCounts(hosts, now);
  const catalog = await listEnabledModels(store);
  const models: CapacityModelRow[] = catalog.map((m) => {
      const tiers = ready.get(m.id) ?? emptyTiers();
      const count = TRUST_LEVELS.reduce((n, t) => n + tiers[t], 0);
      const pricing = listingPricing(m);
      return {
        id: m.id,
        ready: count,
        trust_tiers: tiers,
        pricing: {
          input_microusd_per_token: pricing.input_microusd_per_token,
          output_microusd_per_token: pricing.output_microusd_per_token,
          input: pricing.input,
          output: pricing.output,
        },
      };
    });
  return {
    coordinator_id: COORDINATOR_ID,
    protocol: PROTOCOL_VERSION,
    name: env.APP_NAME ?? APP_NAME,
    url: origin,
    issued_at: now,
    models,
    pubkey: coordinatorPubkeyB64(env),
    pubkey_alg: "ed25519",
  };
}

export async function signCapacitySummary(
  store: NeuronpoolStore,
  env: CoordinatorKeyEnv & { APP_NAME?: string; APP_URL?: string },
  now: number,
  requestUrl?: string,
): Promise<CapacitySummary> {
  const payload = await buildCapacityPayload(store, env, now, requestUrl);
  return { ...payload, signature: signFederationPayload(CAPACITY_SIGN_DOMAIN, payload, env) };
}

export function verifyCapacitySummary(doc: CapacitySummary, pinnedKey?: string | null): boolean {
  const { signature, ...payload } = doc;
  if (!signature || !payload.pubkey || (pinnedKey && payload.pubkey !== pinnedKey)) return false;
  return verifyFederationPayload(CAPACITY_SIGN_DOMAIN, payload, payload.pubkey, signature);
}

export function parseCapacitySummary(value: unknown): CapacitySummary | null {
  if (!value || typeof value !== "object") return null;
  const rec = value as Record<string, unknown>;
  if (typeof rec.coordinator_id !== "string" || typeof rec.signature !== "string" || typeof rec.pubkey !== "string") {
    return null;
  }
  if (!Array.isArray(rec.models)) return null;
  return rec as CapacitySummary;
}

export function summaryAdvertisesModel(doc: Pick<CapacitySummaryPayload, "models">, modelId: string): boolean {
  return doc.models.some((m) => m.id === modelId && m.ready > 0);
}
