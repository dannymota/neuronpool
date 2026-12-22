import { signCoordinator, verifyCoordinator, type CoordinatorKeyEnv } from "../../hosts/coordinator-key";

export function federationStableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(federationStableJson).join(",")}]`;
  const rec = value as Record<string, unknown>;
  return `{${Object.keys(rec)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${federationStableJson(rec[k])}`)
    .join(",")}}`;
}

export function federationSignMessage(domain: string, payload: unknown): Uint8Array {
  return new TextEncoder().encode(`${domain}\nv1\n${federationStableJson(payload)}`);
}

export function signFederationPayload(
  domain: string,
  payload: unknown,
  env?: CoordinatorKeyEnv | null,
): string {
  return signCoordinator(federationSignMessage(domain, payload), env);
}

export function verifyFederationPayload(
  domain: string,
  payload: unknown,
  pubkeyB64: string,
  signatureB64: string,
): boolean {
  return verifyCoordinator(pubkeyB64, federationSignMessage(domain, payload), signatureB64);
}
