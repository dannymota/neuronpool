import { describe, expect, it } from "vitest";
import { createFalconAdapter, FALCON_ONLINE_WINDOW_MS } from "./falcon";
import type { EdrAdapterConfig, EdrHttpClient, EdrHttpRequest, EdrHttpResponse } from "./types";

const AID = "0c4b1f3e5d6a7b8c9d0e1f2a3b4c5d6e";
const NOW = 1_700_000_000_000;

type FalconFixture = {
  tokenStatus?: number;
  token?: string;
  deviceStatus?: number;
  device?: Record<string, unknown> | null;
  assessmentStatus?: number;
  assessment?: Record<string, unknown> | null;
  throwOn?: string;
};

function fakeFalcon(fx: FalconFixture): { http: EdrHttpClient; calls: EdrHttpRequest[] } {
  const calls: EdrHttpRequest[] = [];
  const http: EdrHttpClient = async (req: EdrHttpRequest): Promise<EdrHttpResponse> => {
    calls.push(req);
    if (fx.throwOn && req.url.includes(fx.throwOn)) throw new Error("network down");
    if (req.url.includes("/oauth2/token")) {
      const status = fx.tokenStatus ?? 200;
      return { status, ok: status < 400, body: { access_token: fx.token ?? "tok-123", expires_in: 1799 } };
    }
    if (req.url.includes("/devices/entities/devices/v2")) {
      const status = fx.deviceStatus ?? 200;
      return { status, ok: status < 400, body: { resources: fx.device === null ? [] : [fx.device] } };
    }
    if (req.url.includes("/zero-trust-assessment")) {
      const status = fx.assessmentStatus ?? 200;
      return { status, ok: status < 400, body: { resources: fx.assessment === null ? [] : [fx.assessment] } };
    }
    return { status: 404, ok: false, body: null };
  };
  return { http, calls };
}

function deviceRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    device_id: AID,
    hostname: "gpu1",
    platform_name: "Linux",
    agent_version: "7.14.0",
    last_seen: new Date(NOW - 60_000).toISOString(),
    status: "normal",
    ...overrides,
  };
}

function assessmentRow(overall: number): Record<string, unknown> {
  return { aid: AID, assessment: { overall, os: 90, sensor_config: 88 } };
}

const CONFIG: EdrAdapterConfig = {
  provider: "falcon",
  base_url: "https://api.crowdstrike.com",
  client_id: "cid",
  client_secret: "secret",
  min_score: 70,
};

function verify(fx: FalconFixture, config: EdrAdapterConfig = CONFIG, facts = { hostname: "gpu1", os: "linux" }) {
  const { http } = fakeFalcon(fx);
  return createFalconAdapter().verifyDevice({ deviceId: AID, facts, config, http, now: NOW });
}

describe("FalconAdapter.verifyDevice", () => {
  it("verifies an online device that matches facts and clears the score floor", async () => {
    const result = await verify({ device: deviceRow(), assessment: assessmentRow(85) });
    expect(result.verified).toBe(true);
    expect(result.reason).toBe("ok");
    expect(result.score).toBe(85);
    expect(result.sensor_version).toBe("7.14.0");
    expect(result.posture).toMatchObject({ os: "Linux", hostname: "gpu1", online: true });
    expect(result.posture.signals).toMatchObject({ zta_os: 90, zta_sensor_config: 88, status: "normal" });
  });

  it("fails when the AID is unknown to Falcon", async () => {
    const result = await verify({ device: null, assessment: assessmentRow(85) });
    expect(result.verified).toBe(false);
    expect(result.reason).toBe("unknown_device");
  });

  it("fails (sensor_offline) when the last check-in is stale", async () => {
    const stale = deviceRow({ last_seen: new Date(NOW - FALCON_ONLINE_WINDOW_MS - 60_000).toISOString() });
    const result = await verify({ device: stale, assessment: assessmentRow(85) });
    expect(result.verified).toBe(false);
    expect(result.reason).toBe("sensor_offline");
    expect(result.posture.online).toBe(false);
  });

  it("fails (low_score) when the assessment is below the org floor", async () => {
    const result = await verify({ device: deviceRow(), assessment: assessmentRow(50) });
    expect(result.verified).toBe(false);
    expect(result.reason).toBe("low_score");
    expect(result.score).toBe(50);
  });

  it("fails (facts_mismatch) when the hostname differs", async () => {
    const result = await verify({ device: deviceRow({ hostname: "someone-else" }), assessment: assessmentRow(85) });
    expect(result.verified).toBe(false);
    expect(result.reason).toBe("facts_mismatch");
  });

  it("fails (facts_mismatch) when the OS differs", async () => {
    const result = await verify(
      { device: deviceRow({ platform_name: "Windows" }), assessment: assessmentRow(85) },
      CONFIG,
      { hostname: "gpu1", os: "linux" },
    );
    expect(result.verified).toBe(false);
    expect(result.reason).toBe("facts_mismatch");
  });

  it("tolerates FQDN vs short hostname (matches on the short name)", async () => {
    const result = await verify({ device: deviceRow({ hostname: "GPU1.corp.example.com" }), assessment: assessmentRow(85) });
    expect(result.verified).toBe(true);
  });

  it("fails (auth_failed) when the token call is rejected", async () => {
    const result = await verify({ tokenStatus: 401, device: deviceRow(), assessment: assessmentRow(85) });
    expect(result.verified).toBe(false);
    expect(result.reason).toBe("auth_failed");
  });

  it("fails (not_configured) without client credentials", async () => {
    const result = await verify(
      { device: deviceRow(), assessment: assessmentRow(85) },
      { provider: "falcon", min_score: 70 },
    );
    expect(result.reason).toBe("not_configured");
  });

  it("fails (provider_error) on a network error without throwing", async () => {
    const result = await verify({ throwOn: "/devices/entities", device: deviceRow(), assessment: assessmentRow(85) });
    expect(result.verified).toBe(false);
    expect(result.reason).toBe("provider_error");
  });

  it("sends the OAuth token as a Bearer on the data calls", async () => {
    const { http, calls } = fakeFalcon({ token: "tok-xyz", device: deviceRow(), assessment: assessmentRow(85) });
    await createFalconAdapter().verifyDevice({
      deviceId: AID,
      facts: { hostname: "gpu1", os: "linux" },
      config: CONFIG,
      http,
      now: NOW,
    });
    const dataCalls = calls.filter((c) => !c.url.includes("/oauth2/token"));
    expect(dataCalls.length).toBe(2);
    for (const call of dataCalls) expect(call.headers?.Authorization).toBe("Bearer tok-xyz");
  });
});
