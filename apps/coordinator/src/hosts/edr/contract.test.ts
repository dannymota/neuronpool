import { describe, expect, it } from "vitest";
import { createDefenderAdapter } from "./defender";
import { createFalconAdapter } from "./falcon";
import { createSentineloneAdapter } from "./sentinelone";
import type {
  EdrAdapter,
  EdrAdapterConfig,
  EdrHostFacts,
  EdrHttpClient,
  EdrHttpRequest,
  EdrHttpResponse,
} from "./types";

const NOW = 1_700_000_000_000;
const RECENT = new Date(NOW - 60_000).toISOString();
const STALE = new Date(NOW - 60 * 60_000).toISOString();
const FACTS: EdrHostFacts = { hostname: "gpu1", os: "linux" };
const DEVICE_ID = "device-abc-123";

type Scenario =
  | "verified"
  | "unknown_device"
  | "sensor_offline"
  | "low_score"
  | "facts_mismatch"
  | "auth_failed"
  | "throw";

type AdapterKit = {
  name: string;
  create: () => EdrAdapter;
  provider: EdrAdapter["id"];
  config: EdrAdapterConfig;
  unconfigured: EdrAdapterConfig;
  http: (scenario: Scenario) => EdrHttpClient;
};

function respond(status: number, body: unknown): EdrHttpResponse {
  return { status, ok: status < 400, body };
}

const falconKit: AdapterKit = {
  name: "falcon",
  create: createFalconAdapter,
  provider: "falcon",
  config: { provider: "falcon", base_url: "https://api.crowdstrike.com", client_id: "cid", client_secret: "sec", min_score: 70 },
  unconfigured: { provider: "falcon", min_score: 70 },
  http: (scenario) => async (req: EdrHttpRequest): Promise<EdrHttpResponse> => {
    if (scenario === "throw" && req.url.includes("/devices/entities")) throw new Error("network down");
    if (req.url.includes("/oauth2/token")) {
      if (scenario === "auth_failed") return respond(401, null);
      return respond(200, { access_token: "tok", expires_in: 1799 });
    }
    if (req.url.includes("/devices/entities/devices/v2")) {
      if (scenario === "unknown_device") return respond(200, { resources: [] });
      const device: Record<string, unknown> = {
        device_id: DEVICE_ID,
        hostname: scenario === "facts_mismatch" ? "other-host" : "gpu1",
        platform_name: "Linux",
        agent_version: "7.14.0",
        last_seen: scenario === "sensor_offline" ? STALE : RECENT,
        status: "normal",
      };
      return respond(200, { resources: [device] });
    }
    if (req.url.includes("/zero-trust-assessment")) {
      const overall = scenario === "low_score" ? 50 : 85;
      return respond(200, { resources: [{ aid: DEVICE_ID, assessment: { overall, os: 90, sensor_config: 88 } }] });
    }
    return respond(404, null);
  },
};

const defenderKit: AdapterKit = {
  name: "defender",
  create: createDefenderAdapter,
  provider: "defender",
  config: {
    provider: "defender",
    base_url: "https://api.securitycenter.microsoft.com",
    client_id: "cid",
    client_secret: "sec",
    min_score: 70,
    extra: { tenant_id: "tenant-1" },
  },
  unconfigured: { provider: "defender", client_id: "cid", client_secret: "sec", min_score: 70 },
  http: (scenario) => async (req: EdrHttpRequest): Promise<EdrHttpResponse> => {
    if (scenario === "throw" && req.url.includes("/api/machines")) throw new Error("network down");
    if (req.url.includes("login.microsoftonline.com")) {
      if (scenario === "auth_failed") return respond(401, null);
      return respond(200, { access_token: "tok", expires_in: 3599 });
    }
    if (req.url.includes("/api/machines/")) {
      if (scenario === "unknown_device") return respond(404, null);
      const machine: Record<string, unknown> = {
        id: DEVICE_ID,
        computerDnsName: scenario === "facts_mismatch" ? "other-host" : "gpu1",
        osPlatform: "Linux",
        agentVersion: "10.8.0",
        lastSeen: scenario === "sensor_offline" ? STALE : RECENT,
        healthStatus: scenario === "sensor_offline" ? "Inactive" : "Active",
        exposureLevel: scenario === "low_score" ? "High" : "Low",
        riskScore: "Low",
      };
      return respond(200, machine);
    }
    return respond(404, null);
  },
};

const sentineloneKit: AdapterKit = {
  name: "sentinelone",
  create: createSentineloneAdapter,
  provider: "sentinelone",
  config: { provider: "sentinelone", base_url: "https://usea1.sentinelone.net", client_secret: "api-token", min_score: 70 },
  unconfigured: { provider: "sentinelone", base_url: "https://usea1.sentinelone.net", min_score: 70 },
  http: (scenario) => async (req: EdrHttpRequest): Promise<EdrHttpResponse> => {
    if (scenario === "throw" && req.url.includes("/web/api/v2.1/agents")) throw new Error("network down");
    if (req.url.includes("/web/api/v2.1/agents")) {
      if (scenario === "auth_failed") return respond(401, null);
      if (scenario === "unknown_device") return respond(200, { data: [], pagination: { totalItems: 0 } });
      const agent: Record<string, unknown> = {
        id: DEVICE_ID,
        computerName: scenario === "facts_mismatch" ? "other-host" : "gpu1",
        osType: "linux",
        agentVersion: "24.1.0",
        isActive: scenario !== "sensor_offline",
        lastActiveDate: scenario === "sensor_offline" ? STALE : RECENT,
        networkStatus: "connected",
        infected: scenario === "low_score",
        activeThreats: 0,
        isUpToDate: true,
      };
      return respond(200, { data: [agent], pagination: { totalItems: 1 } });
    }
    return respond(404, null);
  },
};

const KITS: AdapterKit[] = [falconKit, defenderKit, sentineloneKit];

function run(kit: AdapterKit, scenario: Scenario, deviceId = DEVICE_ID, config = kit.config) {
  return kit.create().verifyDevice({ deviceId, facts: FACTS, config, http: kit.http(scenario), now: NOW });
}

describe.each(KITS)("EDR adapter contract: $name", (kit) => {
  it("exposes the provider id it is registered under", () => {
    expect(kit.create().id).toBe(kit.provider);
  });

  it("verifies an online device that matches facts and clears the score floor", async () => {
    const result = await run(kit, "verified");
    expect(result.verified).toBe(true);
    expect(result.reason).toBe("ok");
    expect(typeof result.score).toBe("number");
    expect(result.score!).toBeGreaterThanOrEqual(70);
    expect(result.posture.online).toBe(true);
    expect(result.posture.hostname).toBe("gpu1");
    expect(result.sensor_version).toBeTruthy();
  });

  it("fails (no_device_id) when the reported id is empty", async () => {
    const result = await run(kit, "verified", "");
    expect(result.verified).toBe(false);
    expect(result.reason).toBe("no_device_id");
  });

  it("fails (not_configured) without adapter credentials", async () => {
    const result = await run(kit, "verified", DEVICE_ID, kit.unconfigured);
    expect(result.verified).toBe(false);
    expect(result.reason).toBe("not_configured");
  });

  it("fails (unknown_device) when the device is not in the fleet", async () => {
    const result = await run(kit, "unknown_device");
    expect(result.verified).toBe(false);
    expect(result.reason).toBe("unknown_device");
  });

  it("fails (sensor_offline) when the sensor has not checked in recently", async () => {
    const result = await run(kit, "sensor_offline");
    expect(result.verified).toBe(false);
    expect(result.reason).toBe("sensor_offline");
    expect(result.posture.online).toBe(false);
  });

  it("fails (facts_mismatch) when the device hostname differs", async () => {
    const result = await run(kit, "facts_mismatch");
    expect(result.verified).toBe(false);
    expect(result.reason).toBe("facts_mismatch");
  });

  it("fails (low_score) when posture is below the org floor", async () => {
    const result = await run(kit, "low_score");
    expect(result.verified).toBe(false);
    expect(result.reason).toBe("low_score");
  });

  it("fails (auth_failed) when the provider rejects the credentials", async () => {
    const result = await run(kit, "auth_failed");
    expect(result.verified).toBe(false);
    expect(result.reason).toBe("auth_failed");
  });

  it("never throws on a provider/network error (resolves provider_error)", async () => {
    const result = await run(kit, "throw");
    expect(result.verified).toBe(false);
    expect(result.reason).toBe("provider_error");
  });
});
