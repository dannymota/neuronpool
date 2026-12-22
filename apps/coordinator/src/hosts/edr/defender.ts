import {
  type EdrAdapter,
  type EdrHostFacts,
  type EdrHttpClient,
  type EdrPosture,
  type EdrVerifyInput,
  type EdrVerifyReason,
  type EdrVerifyResult,
  failedVerify,
} from "./types";

export const DEFENDER_DEFAULT_BASE = "https://api.securitycenter.microsoft.com";
export const DEFENDER_SCOPE = "https://api.securitycenter.microsoft.com/.default";

const EXPOSURE_SCORE: Record<string, number> = { none: 100, low: 90, medium: 70, high: 40 };

function trimBase(base: string | undefined): string {
  return (base && base.trim() ? base.trim() : DEFENDER_DEFAULT_BASE).replace(/\/+$/, "");
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v : null;
}

function shortHost(name: string | null): string | null {
  if (!name) return null;
  return name.trim().toLowerCase().split(".")[0] || null;
}

function defenderOsToAgent(osPlatform: string | null): string | null {
  const p = (osPlatform ?? "").toLowerCase();
  if (p.startsWith("windows")) return "windows";
  if (p.startsWith("mac")) return "macos";
  if (p.startsWith("linux")) return "linux";
  return null;
}

function factsMatch(machine: Record<string, unknown>, facts: EdrHostFacts): boolean {
  const host = shortHost(str(machine.computerDnsName));
  const wanted = shortHost(facts.hostname);
  if (!host || !wanted || host !== wanted) return false;
  const os = defenderOsToAgent(str(machine.osPlatform));
  if (os && facts.os && os !== facts.os.toLowerCase()) return false;
  return true;
}

async function fetchToken(http: EdrHttpClient, tenant: string, clientId: string, clientSecret: string): Promise<string | null> {
  const res = await http({
    method: "POST",
    url: `https://login.microsoftonline.com/${encodeURIComponent(tenant)}/oauth2/v2.0/token`,
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: `grant_type=client_credentials&client_id=${encodeURIComponent(clientId)}&client_secret=${encodeURIComponent(clientSecret)}&scope=${encodeURIComponent(DEFENDER_SCOPE)}`,
  });
  if (!res.ok) return null;
  return str((res.body as { access_token?: unknown } | null)?.access_token);
}

async function fetchMachine(http: EdrHttpClient, base: string, token: string, id: string): Promise<Record<string, unknown> | null> {
  const res = await http({
    method: "GET",
    url: `${base}/api/machines/${encodeURIComponent(id)}`,
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
  });
  if (res.status === 404) return null;
  if (!res.ok) return null;
  const body = res.body as Record<string, unknown> | null;
  return body && typeof body === "object" && str(body.id) ? body : null;
}

export function createDefenderAdapter(): EdrAdapter {
  return {
    id: "defender",
    async verifyDevice(input: EdrVerifyInput): Promise<EdrVerifyResult> {
      const { deviceId, facts, config, http, now } = input;
      if (!deviceId) return failedVerify("no_device_id");
      const clientId = config.client_id;
      const clientSecret = config.client_secret;
      const tenant = str(config.extra?.tenant_id);
      if (!clientId || !clientSecret || !tenant) return failedVerify("not_configured");
      const base = trimBase(config.base_url);
      const minScore = config.min_score ?? 0;

      try {
        const token = await fetchToken(http, tenant, clientId, clientSecret);
        if (!token) return failedVerify("auth_failed");

        const machine = await fetchMachine(http, base, token, deviceId);
        if (!machine) return failedVerify("unknown_device");

        const exposure = (str(machine.exposureLevel) ?? "").toLowerCase();
        const score = exposure in EXPOSURE_SCORE ? EXPOSURE_SCORE[exposure]! : null;
        const lastSeenMs = str(machine.lastSeen) ? Date.parse(str(machine.lastSeen)!) : NaN;
        const online = (str(machine.healthStatus) ?? "").toLowerCase() === "active";
        const posture: EdrPosture = {
          os: str(machine.osPlatform),
          hostname: str(machine.computerDnsName),
          sensor_version: str(machine.agentVersion),
          online,
          last_seen_at: Number.isFinite(lastSeenMs) ? lastSeenMs : null,
          signals: { health_status: str(machine.healthStatus), exposure_level: str(machine.exposureLevel), risk_score: str(machine.riskScore) },
        };

        let reason: EdrVerifyReason = "ok";
        if (!online) reason = "sensor_offline";
        else if (!factsMatch(machine, facts)) reason = "facts_mismatch";
        else if (score == null || score < minScore) reason = "low_score";

        void now;
        return { verified: reason === "ok", score, posture, sensor_version: posture.sensor_version, reason };
      } catch {
        return failedVerify("provider_error");
      }
    },
  };
}
