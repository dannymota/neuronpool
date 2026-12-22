import { APP_URL } from "@neuronpool/shared";
import type { Bindings } from "./types";

export type AirGapEnv = Pick<Bindings, "AIR_GAPPED">;

export const AIR_GAPPED_BLOCKED_HOSTS: Readonly<Record<string, readonly string[]>> = {
  stripe: ["api.stripe.com", "files.stripe.com"],
  openrouter: ["openrouter.ai", "api.openrouter.ai"],
  rekor: ["rekor.sigstore.dev", "search.sigstore.dev"],
  huggingface: ["huggingface.co", "api-inference.huggingface.co"],
  resend: ["api.resend.com"],
  google: ["accounts.google.com", "oauth2.googleapis.com", "www.googleapis.com"],
} as const;

const OFF = new Set(["", "0", "false", "no", "off"]);

export const saysOff = (value: string): boolean => OFF.has(value.trim().toLowerCase());

export function isAirGapped(env: AirGapEnv | undefined | null): boolean {
  const raw = env?.AIR_GAPPED;
  if (typeof raw !== "string") return false;
  return !saysOff(raw);
}

export const isHostedAddress = (address: string | undefined): boolean => address?.trim().replace(/\/$/, "") === APP_URL;

export function invitesSearchEngines(env: { APP_URL?: string; SEARCH_INDEX?: string } | undefined | null): boolean {
  const asked = env?.SEARCH_INDEX?.trim();
  return asked ? !saysOff(asked) : isHostedAddress(env?.APP_URL);
}

function hostOf(target: string): string | null {
  const trimmed = target.trim();
  if (trimmed === "") return null;
  try {
    return new URL(trimmed).hostname.toLowerCase();
  } catch {
    return trimmed.toLowerCase();
  }
}

export function airGappedBlockedService(env: AirGapEnv, target: string): string | null {
  if (!isAirGapped(env)) return null;
  const host = hostOf(target);
  if (host === null) return null;
  for (const [service, hosts] of Object.entries(AIR_GAPPED_BLOCKED_HOSTS)) {
    for (const blocked of hosts) {
      if (host === blocked || host.endsWith(`.${blocked}`)) return service;
    }
  }
  return null;
}

export function isEgressAllowed(env: AirGapEnv, target: string): boolean {
  return airGappedBlockedService(env, target) === null;
}

export class AirGapViolationError extends Error {
  readonly service: string;
  constructor(service: string) {
    super(`air-gapped: outbound call to "${service}" is disabled (AIR_GAPPED=1)`);
    this.name = "AirGapViolationError";
    this.service = service;
  }
}

export function assertEgressAllowed(env: AirGapEnv, target: string): void {
  const service = airGappedBlockedService(env, target);
  if (service !== null) throw new AirGapViolationError(service);
}
