import { describe, expect, it } from "vitest";
import { createApp } from "../app";
import { MemoryJobHub } from "../jobs/job-hub";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { AnalyticsEngineWriter } from "../network/metrics";
import { fakeRateLimit } from "../rate-limit";
import { json, testEnv } from "../test-helpers";
import {
  acceptTelemetry,
  telemetryPoint,
  writeTelemetryPoint,
  type TelemetryPoint,
} from "./telemetry";

function telemetryHasPii(value: unknown): boolean {
  const raw = JSON.stringify(value);
  if (/"prompt"\s*:/i.test(raw)) return true;
  if (/"content"\s*:/i.test(raw)) return true;
  if (/"messages"\s*:/i.test(raw)) return true;
  if (/"host_token"\s*:/i.test(raw) || /"hostToken"\s*:/.test(raw)) return true;
  if (/"hostname"\s*:/i.test(raw)) return true;
  if (/"email"\s*:/i.test(raw)) return true;
  if (/(?:ht|sk)-(?:neuronpool|sharepool)-[A-Za-z0-9_-]+/.test(raw)) return true;
  if (/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(raw)) return true;
  return false;
}

const SECRET_PROMPT = "UNIQUE_PROMPT_BODY_SHOULD_NEVER_APPEAR";
const SECRET_TOKEN = "ht-neuronpool-supersecrethosttoken";
const SECRET_EMAIL = "owner@example.com";

class FakeAE implements AnalyticsEngineWriter {
  points: TelemetryPoint[] = [];
  writeDataPoint(event: { indexes?: string[]; blobs?: (string | null)[]; doubles?: number[] }): void {
    this.points.push({
      indexes: [...(event.indexes ?? [])],
      blobs: (event.blobs ?? []).map((b) => b ?? ""),
      doubles: [...(event.doubles ?? [])],
    });
  }
}

function validBody(overrides: Record<string, unknown> = {}) {
  return {
    kind: "runner_stats",
    version: "0.1.0",
    os: "linux",
    runner: "llamacpp",
    model_family: "llama",
    ttft_ms: 80,
    tps: 12,
    ...overrides,
  };
}

describe("acceptTelemetry", () => {
  it("allowlists runner stats and drops extra secret fields", () => {
    const accepted = acceptTelemetry({
      ...validBody(),
      prompt: SECRET_PROMPT,
      content: SECRET_PROMPT,
      messages: [{ role: "user", content: SECRET_PROMPT }],
      email: SECRET_EMAIL,
      hostname: "dans-mac.local",
      host_token: SECRET_TOKEN,
      hostToken: SECRET_TOKEN,
      token: SECRET_TOKEN,
    });
    expect(accepted).toEqual({
      kind: "runner_stats",
      version: "0.1.0",
      os: "linux",
      runner: "llamacpp",
      model_family: "llama",
      ttft_ms: 80,
      tps: 12,
      crash_name: "",
    });
    expect(telemetryHasPii(accepted)).toBe(false);
    expect(JSON.stringify(accepted)).not.toContain(SECRET_PROMPT);
    expect(JSON.stringify(accepted)).not.toContain(SECRET_TOKEN);
    expect(JSON.stringify(accepted)).not.toContain(SECRET_EMAIL);
  });

  it("sanitizes crash name and ignores stack/message secrets", () => {
    const accepted = acceptTelemetry({
      kind: "crash",
      version: "0.1.0",
      os: "macos",
      runner: "mlx",
      model_family: "qwen",
      crash: {
        name: "Error",
        message: `${SECRET_PROMPT} ${SECRET_TOKEN} ${SECRET_EMAIL}`,
        stack: `at run (/Users/danny/src/cli.ts:1) ${SECRET_TOKEN}`,
      },
    });
    expect(accepted?.kind).toBe("crash");
    expect(accepted?.crash_name).toBe("Error");
    expect(JSON.stringify(accepted)).not.toContain(SECRET_PROMPT);
    expect(JSON.stringify(accepted)).not.toContain(SECRET_TOKEN);
    expect(JSON.stringify(accepted)).not.toContain("/Users/danny");
    expect(telemetryHasPii(accepted)).toBe(false);
  });

  it("rejects unknown kinds", () => {
    expect(acceptTelemetry({ kind: "analytics" })).toBeNull();
    expect(acceptTelemetry({})).toBeNull();
    expect(acceptTelemetry(null)).toBeNull();
  });
});

describe("telemetryPoint", () => {
  it("emits kind/os/runner/family/version/crash_name + ttft/tps", () => {
    const accepted = acceptTelemetry(validBody())!;
    expect(telemetryPoint(accepted)).toEqual({
      indexes: ["runner_stats"],
      blobs: ["runner_stats", "linux", "llamacpp", "llama", "0.1.0", ""],
      doubles: [80, 12],
    });
  });
});

describe("POST /v1/telemetry", () => {
  it("stores an opted-in runner_stats payload on AE without PII", async () => {
    const ae = new FakeAE();
    const app = createApp({ store: new MemoryNeuronpoolStore(), jobs: new MemoryJobHub() });
    const env = testEnv({ AE: ae as unknown as AnalyticsEngineDataset });
    const res = await app.request(
      "/v1/telemetry",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...validBody(),
          prompt: SECRET_PROMPT,
          host_token: SECRET_TOKEN,
          email: SECRET_EMAIL,
        }),
      },
      env,
    );
    expect(res.status).toBe(200);
    expect(await json<{ ok: boolean; stored: boolean }>(res)).toEqual({ ok: true, stored: true });
    expect(ae.points).toHaveLength(1);
    expect(telemetryHasPii(ae.points[0])).toBe(false);
    expect(JSON.stringify(ae.points[0])).not.toContain(SECRET_PROMPT);
    expect(JSON.stringify(ae.points[0])).not.toContain(SECRET_TOKEN);
  });

  it("does not write AE when the coordinator is air-gapped", async () => {
    const ae = new FakeAE();
    const app = createApp({ store: new MemoryNeuronpoolStore(), jobs: new MemoryJobHub() });
    const env = testEnv({ AE: ae as unknown as AnalyticsEngineDataset, AIR_GAPPED: "1" });
    const res = await app.request(
      "/v1/telemetry",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(validBody()) },
      env,
    );
    expect(res.status).toBe(200);
    expect(await json<{ stored: boolean; reason: string }>(res)).toEqual({
      ok: true,
      stored: false,
      reason: "air_gapped",
    });
    expect(ae.points).toEqual([]);
  });

  it("rate-limits unauthenticated posts", async () => {
    const app = createApp({
      store: new MemoryNeuronpoolStore(),
      jobs: new MemoryJobHub(),
      rateLimits: { RL_JOIN: fakeRateLimit(0) },
    });
    const res = await app.request(
      "/v1/telemetry",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(validBody()) },
      testEnv(),
    );
    expect(res.status).toBe(429);
    expect(await json<{ error: string }>(res)).toMatchObject({ error: "rate_limited" });
  });

  it("rejects an invalid kind with 400", async () => {
    const app = createApp({ store: new MemoryNeuronpoolStore(), jobs: new MemoryJobHub() });
    const res = await app.request(
      "/v1/telemetry",
      { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ kind: "pii_dump" }) },
      testEnv(),
    );
    expect(res.status).toBe(400);
  });
});

describe("writeTelemetryPoint", () => {
  it("no-ops when AE is missing", () => {
    const accepted = acceptTelemetry(validBody())!;
    expect(writeTelemetryPoint(undefined, accepted).indexes).toEqual(["runner_stats"]);
  });
});
