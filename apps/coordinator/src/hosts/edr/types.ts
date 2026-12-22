import type { EdrProvider } from "@neuronpool/shared";

export type EdrHostFacts = {
  hostname: string | null;
  os: string | null;
};

export type EdrPosture = {
  os: string | null;
  hostname: string | null;
  sensor_version: string | null;
  online: boolean | null;
  last_seen_at: number | null;
  signals: Record<string, unknown>;
};

export type EdrAdapterConfig = {
  provider: EdrProvider;
  base_url?: string;
  client_id?: string;
  client_secret?: string;
  min_score?: number;
  extra?: Record<string, unknown>;
};

export type EdrVerifyReason =
  | "ok"
  | "not_configured"
  | "no_device_id"
  | "unknown_device"
  | "sensor_offline"
  | "facts_mismatch"
  | "low_score"
  | "auth_failed"
  | "provider_error";

export type EdrVerifyResult = {
  verified: boolean;
  score: number | null;
  posture: EdrPosture;
  sensor_version: string | null;
  reason: EdrVerifyReason;
};

export type EdrHttpRequest = {
  method: "GET" | "POST";
  url: string;
  headers?: Record<string, string>;
  body?: string;
};

export type EdrHttpResponse = {
  status: number;
  ok: boolean;
  body: unknown;
};

export type EdrHttpClient = (req: EdrHttpRequest) => Promise<EdrHttpResponse>;

export type EdrVerifyInput = {
  deviceId: string;
  facts: EdrHostFacts;
  config: EdrAdapterConfig;
  http: EdrHttpClient;
  now: number;
};

export interface EdrAdapter {
  readonly id: EdrProvider;
  verifyDevice(input: EdrVerifyInput): Promise<EdrVerifyResult>;
}

export type EdrSecretConfig = {
  base_url?: string;
  client_id?: string;
  client_secret?: string;
  extra?: Record<string, unknown>;
};

export function emptyPosture(): EdrPosture {
  return { os: null, hostname: null, sensor_version: null, online: null, last_seen_at: null, signals: {} };
}

export function failedVerify(reason: EdrVerifyReason): EdrVerifyResult {
  return { verified: false, score: null, posture: emptyPosture(), sensor_version: null, reason };
}
