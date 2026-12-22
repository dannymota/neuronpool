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

export const SENTINELONE_AGENTS_PATH = "/web/api/v2.1/agents";
export const SENTINELONE_ONLINE_WINDOW_MS = 10 * 60 * 1000;

function trimBase(base: string | undefined): string {
  return (base ?? "").trim().replace(/\/+$/, "");
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() !== "" ? v : null;
}

function shortHost(name: string | null): string | null {
  if (!name) return null;
  return name.trim().toLowerCase().split(".")[0] || null;
}

function sentineloneOsToAgent(osType: string | null): string | null {
  const p = (osType ?? "").toLowerCase();
  if (p.startsWith("windows")) return "windows";
  if (p.startsWith("mac") || p === "osx") return "macos";
  if (p.startsWith("linux")) return "linux";
  return null;
}

function agentScore(agent: Record<string, unknown>): number {
  if (agent.infected === true) return 0;
  const activeThreats = typeof agent.activeThreats === "number" ? agent.activeThreats : 0;
  if (activeThreats > 0) return 40;
  if (agent.isUpToDate === false) return 80;
  return 100;
}

function factsMatch(agent: Record<string, unknown>, facts: EdrHostFacts): boolean {
  const host = shortHost(str(agent.computerName));
  const wanted = shortHost(facts.hostname);
  if (!host || !wanted || host !== wanted) return false;
  const os = sentineloneOsToAgent(str(agent.osType));
  if (os && facts.os && os !== facts.os.toLowerCase()) return false;
  return true;
}

type AgentLookup = { agent: Record<string, unknown> | null; reason: EdrVerifyReason | null };

async function fetchAgent(http: EdrHttpClient, base: string, token: string, id: string): Promise<AgentLookup> {
  const res = await http({
    method: "GET",
    url: `${base}${SENTINELONE_AGENTS_PATH}?ids=${encodeURIComponent(id)}`,
    headers: { Authorization: `ApiToken ${token}`, Accept: "application/json" },
  });
  if (res.status === 401 || res.status === 403) return { agent: null, reason: "auth_failed" };
  if (!res.ok) return { agent: null, reason: "provider_error" };
  const data = (res.body as { data?: unknown } | null)?.data;
  const rows = Array.isArray(data) ? (data.filter((r) => r && typeof r === "object") as Record<string, unknown>[]) : [];
  const agent = rows.find((r) => str(r.id)) ?? null;
  return { agent, reason: agent ? null : "unknown_device" };
}

export function createSentineloneAdapter(): EdrAdapter {
  return {
    id: "sentinelone",
    async verifyDevice(input: EdrVerifyInput): Promise<EdrVerifyResult> {
      const { deviceId, facts, config, http, now } = input;
      if (!deviceId) return failedVerify("no_device_id");
      const token = config.client_secret ?? str(config.extra?.api_token) ?? undefined;
      const base = trimBase(config.base_url);
      if (!token || !base) return failedVerify("not_configured");
      const minScore = config.min_score ?? 0;

      try {
        const { agent, reason: lookupReason } = await fetchAgent(http, base, token, deviceId);
        if (!agent) return failedVerify(lookupReason ?? "unknown_device");

        const score = agentScore(agent);
        const lastActiveRaw = str(agent.lastActiveDate);
        const lastSeenMs = lastActiveRaw ? Date.parse(lastActiveRaw) : NaN;
        const lastSeenAt = Number.isFinite(lastSeenMs) ? lastSeenMs : null;
        const fresh = lastSeenAt != null && now - lastSeenAt <= SENTINELONE_ONLINE_WINDOW_MS;
        const online = agent.isActive === true && fresh;
        const posture: EdrPosture = {
          os: str(agent.osType),
          hostname: str(agent.computerName),
          sensor_version: str(agent.agentVersion),
          online,
          last_seen_at: lastSeenAt,
          signals: {
            network_status: str(agent.networkStatus),
            infected: typeof agent.infected === "boolean" ? agent.infected : null,
            active_threats: typeof agent.activeThreats === "number" ? agent.activeThreats : null,
            is_up_to_date: typeof agent.isUpToDate === "boolean" ? agent.isUpToDate : null,
          },
        };

        let reason: EdrVerifyReason = "ok";
        if (!online) reason = "sensor_offline";
        else if (!factsMatch(agent, facts)) reason = "facts_mismatch";
        else if (score < minScore) reason = "low_score";

        return { verified: reason === "ok", score, posture, sensor_version: posture.sensor_version, reason };
      } catch {
        return failedVerify("provider_error");
      }
    },
  };
}
