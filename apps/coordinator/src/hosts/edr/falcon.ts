import {
  type EdrAdapter,
  type EdrHostFacts,
  type EdrHttpClient,
  type EdrPosture,
  type EdrVerifyInput,
  type EdrVerifyReason,
  type EdrVerifyResult,
  emptyPosture,
  failedVerify,
} from "./types";

export const FALCON_DEFAULT_BASE = "https://api.crowdstrike.com";
export const FALCON_ONLINE_WINDOW_MS = 10 * 60 * 1000;

function trimBase(base: string | undefined): string {
  return (base && base.trim() ? base.trim() : FALCON_DEFAULT_BASE).replace(/\/+$/, "");
}

function resources(body: unknown): Record<string, unknown>[] {
  const arr = (body as { resources?: unknown } | null)?.resources;
  return Array.isArray(arr) ? (arr.filter((r) => r && typeof r === "object") as Record<string, unknown>[]) : [];
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v : null;
}

function falconOsToAgent(platformName: string | null): string | null {
  switch ((platformName ?? "").toLowerCase()) {
    case "windows":
      return "windows";
    case "mac":
    case "macos":
      return "macos";
    case "linux":
      return "linux";
    default:
      return null;
  }
}

function shortHost(name: string | null): string | null {
  if (!name) return null;
  return name.trim().toLowerCase().split(".")[0] || null;
}

function osMatches(platformName: string | null, facts: EdrHostFacts): boolean {
  const mapped = falconOsToAgent(platformName);
  if (!mapped || !facts.os) return true;
  return mapped === facts.os.toLowerCase();
}

function hostnameMatches(deviceHostname: string | null, facts: EdrHostFacts): boolean {
  const a = shortHost(deviceHostname);
  const b = shortHost(facts.hostname);
  if (!a || !b) return false;
  return a === b;
}

async function fetchToken(
  http: EdrHttpClient,
  base: string,
  clientId: string,
  clientSecret: string,
): Promise<string | null> {
  const res = await http({
    method: "POST",
    url: `${base}/oauth2/token`,
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: `client_id=${encodeURIComponent(clientId)}&client_secret=${encodeURIComponent(clientSecret)}`,
  });
  if (!res.ok) return null;
  return str((res.body as { access_token?: unknown } | null)?.access_token);
}

async function fetchDevice(
  http: EdrHttpClient,
  base: string,
  token: string,
  aid: string,
): Promise<Record<string, unknown> | null> {
  const res = await http({
    method: "GET",
    url: `${base}/devices/entities/devices/v2?ids=${encodeURIComponent(aid)}`,
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
  });
  if (!res.ok) return null;
  return resources(res.body)[0] ?? null;
}

type FalconAssessment = { overall: number | null; signals: Record<string, unknown> };

async function fetchAssessment(
  http: EdrHttpClient,
  base: string,
  token: string,
  aid: string,
): Promise<FalconAssessment | null> {
  const res = await http({
    method: "GET",
    url: `${base}/zero-trust-assessment/entities/assessments/v1?ids=${encodeURIComponent(aid)}`,
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
  });
  if (!res.ok) return null;
  const row = resources(res.body)[0];
  if (!row) return null;
  const assessment = (row.assessment ?? {}) as Record<string, unknown>;
  const overall = typeof assessment.overall === "number" ? assessment.overall : null;
  return {
    overall,
    signals: {
      zta_os: typeof assessment.os === "number" ? assessment.os : null,
      zta_sensor_config: typeof assessment.sensor_config === "number" ? assessment.sensor_config : null,
    },
  };
}

function buildPosture(device: Record<string, unknown>, assessment: FalconAssessment | null, now: number): {
  posture: EdrPosture;
  online: boolean;
  osMatchName: string | null;
  hostname: string | null;
} {
  const platformName = str(device.platform_name);
  const hostname = str(device.hostname);
  const sensorVersion = str(device.agent_version);
  const lastSeenRaw = str(device.last_seen);
  const lastSeenMs = lastSeenRaw ? Date.parse(lastSeenRaw) : NaN;
  const lastSeenAt = Number.isFinite(lastSeenMs) ? lastSeenMs : null;
  const online = lastSeenAt != null && now - lastSeenAt <= FALCON_ONLINE_WINDOW_MS;
  const posture: EdrPosture = {
    os: platformName,
    hostname,
    sensor_version: sensorVersion,
    online,
    last_seen_at: lastSeenAt,
    signals: {
      status: str(device.status),
      reduced_functionality_mode: str(device.reduced_functionality_mode),
      ...(assessment?.signals ?? {}),
    },
  };
  return { posture, online, osMatchName: platformName, hostname };
}

export function createFalconAdapter(): EdrAdapter {
  return {
    id: "falcon",
    async verifyDevice(input: EdrVerifyInput): Promise<EdrVerifyResult> {
      const { deviceId, facts, config, http, now } = input;
      if (!deviceId) return failedVerify("no_device_id");
      const clientId = config.client_id;
      const clientSecret = config.client_secret;
      if (!clientId || !clientSecret) return failedVerify("not_configured");
      const base = trimBase(config.base_url);
      const minScore = config.min_score ?? 0;

      try {
        const token = await fetchToken(http, base, clientId, clientSecret);
        if (!token) return failedVerify("auth_failed");

        const device = await fetchDevice(http, base, token, deviceId);
        if (!device) return failedVerify("unknown_device");

        const assessment = await fetchAssessment(http, base, token, deviceId);
        const { posture, online } = buildPosture(device, assessment, now);
        const score = assessment?.overall ?? null;

        let reason: EdrVerifyReason = "ok";
        if (!online) reason = "sensor_offline";
        else if (!hostnameMatches(posture.hostname, facts) || !osMatches(posture.os, facts)) reason = "facts_mismatch";
        else if (score == null || score < minScore) reason = "low_score";

        return {
          verified: reason === "ok",
          score,
          posture,
          sensor_version: posture.sensor_version,
          reason,
        };
      } catch {
        return { verified: false, score: null, posture: emptyPosture(), sensor_version: null, reason: "provider_error" };
      }
    },
  };
}
