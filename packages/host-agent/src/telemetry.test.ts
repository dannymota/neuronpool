import { describe, expect, it, vi } from "vitest";
import type { HostConfig } from "./config";
import {
  assertNoSecrets,
  buildCrashPayload,
  buildRunnerStatsPayload,
  isHostAirGapped,
  isTelemetryEnabled,
  modelFamily,
  previewPayloads,
  sanitizeCrashText,
  sendTelemetry,
  TELEMETRY_CONSENT,
} from "./telemetry";

const SECRET_PROMPT = "UNIQUE_PROMPT_SHOULD_NEVER_APPEAR";
const SECRET_TOKEN = "ht-neuronpool-supersecrethosttoken";
const SECRET_EMAIL = "host-op@example.com";

function cfg(overrides: Partial<HostConfig> = {}): HostConfig {
  return { apiUrl: "https://coord.example.test", ...overrides };
}

describe("isTelemetryEnabled (default off)", () => {
  it("is off when unset, false, or missing", () => {
    expect(isTelemetryEnabled(cfg())).toBe(false);
    expect(isTelemetryEnabled(cfg({ telemetry: false }))).toBe(false);
  });

  it("is on only when telemetry === true", () => {
    expect(isTelemetryEnabled(cfg({ telemetry: true }))).toBe(true);
  });
});

describe("isHostAirGapped", () => {
  it("is off unless NEURONPOOL_AIR_GAPPED is truthy", () => {
    expect(isHostAirGapped({})).toBe(false);
    expect(isHostAirGapped({ NEURONPOOL_AIR_GAPPED: "0" })).toBe(false);
    expect(isHostAirGapped({ NEURONPOOL_AIR_GAPPED: "1" })).toBe(true);
    expect(isHostAirGapped({ NEURONPOOL_AIR_GAPPED: "true" })).toBe(true);
  });
});

describe("modelFamily", () => {
  it("keeps only the leading alphabetic family", () => {
    expect(modelFamily("llama-3.2-1b-instruct")).toBe("llama");
    expect(modelFamily("qwen2.5-7b-instruct")).toBe("qwen");
    expect(modelFamily("mlx-community/Llama-3.2-1B")).toBe("llama");
    expect(modelFamily("neuronpool-tiny-chat")).toBe("neuronpool");
  });
});

describe("sanitizeCrashText", () => {
  it("redacts paths, emails, and host tokens", () => {
    const raw = [
      `Error at /home/danny/src/runner.ts:12 contact ${SECRET_EMAIL}`,
      `C:\\Users\\danny\\.neuronpool\\config.json`,
      `Authorization: Bearer ${SECRET_TOKEN}`,
      SECRET_PROMPT,
    ].join("\n");
    const out = sanitizeCrashText(raw);
    expect(out).not.toContain("/home/");
    expect(out).not.toContain("C:\\Users");
    expect(out).not.toContain(SECRET_EMAIL);
    expect(out).not.toContain(SECRET_TOKEN);
    expect(out).toContain("<path>");
    expect(out).toContain("<email>");
    expect(out).toContain("<token>");
  });
});

describe("payload never includes secrets", () => {
  it("crash payload redacts paths/tokens and has no secret keys", () => {
    const err = new Error(
      `failed ${SECRET_PROMPT} token=${SECRET_TOKEN} email=${SECRET_EMAIL} file=/Users/danny/secret.gguf`,
    );
    err.stack = `${err.message}\n    at run (/Users/danny/neuronpool/packages/host-agent/src/serve.ts:1:1)`;
    const payload = buildCrashPayload(err, { runner: "llamacpp", platform: "linux" });
    const raw = JSON.stringify(payload);
    expect(raw).not.toContain(SECRET_TOKEN);
    expect(raw).not.toContain(SECRET_EMAIL);
    expect(raw).not.toContain("/Users/danny");
    expect(raw).not.toMatch(/"prompt"\s*:/);
    expect(raw).not.toMatch(/"content"\s*:/);
    expect(raw).not.toMatch(/"messages"\s*:/);
    expect(raw).not.toMatch(/"host_token"\s*:/);
    expect(raw).not.toMatch(/"hostname"\s*:/);
    expect(payload.kind).toBe("crash");
    expect(payload.os).toBe("linux");
    assertNoSecrets(payload);
  });

  it("runner stats carry family + latency only", () => {
    const payload = buildRunnerStatsPayload({
      runner: "mlx",
      model: "llama-3.2-1b-instruct",
      ttft_ms: 120,
      tps: 40,
      platform: "darwin",
    });
    expect(payload).toMatchObject({
      kind: "runner_stats",
      os: "macos",
      runner: "mlx",
      model_family: "llama",
      ttft_ms: 120,
      tps: 40,
    });
    const raw = JSON.stringify(payload);
    expect(raw).not.toContain(SECRET_PROMPT);
    expect(raw).not.toContain("llama-3.2-1b-instruct");
    assertNoSecrets(payload);
  });

  it("preview payloads match show output and stay secret-free", () => {
    const payloads = previewPayloads(cfg({ models: ["qwen2.5-7b-instruct"], hostToken: SECRET_TOKEN }));
    expect(payloads).toHaveLength(2);
    for (const p of payloads) assertNoSecrets(p);
    expect(JSON.stringify(payloads)).not.toContain(SECRET_TOKEN);
    expect(TELEMETRY_CONSENT).toContain("never send prompts");
  });
});

describe("sendTelemetry", () => {
  it("does not fetch when telemetry is off (default)", async () => {
    const fetchImpl = vi.fn();
    const result = await sendTelemetry(cfg(), buildRunnerStatsPayload({ runner: "llamacpp" }), { fetchImpl });
    expect(result).toEqual({ sent: false, reason: "off" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("does not fetch when air-gapped even if opted in", async () => {
    const fetchImpl = vi.fn();
    const result = await sendTelemetry(
      cfg({ telemetry: true }),
      buildRunnerStatsPayload({ runner: "llamacpp" }),
      { fetchImpl, env: { NEURONPOOL_AIR_GAPPED: "1" } },
    );
    expect(result).toEqual({ sent: false, reason: "air_gapped" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("POSTs /v1/telemetry without Authorization when on", async () => {
    const fetchImpl = vi.fn(async (...args: Parameters<typeof fetch>) => {
      expect(String(args[0])).toBe("https://coord.example.test/v1/telemetry");
      const init = args[1];
      expect(init?.method).toBe("POST");
      const headers = init?.headers as Record<string, string>;
      expect(headers.Authorization).toBeUndefined();
      const body = JSON.parse(String(init?.body)) as { kind: string };
      expect(body.kind).toBe("runner_stats");
      assertNoSecrets(body);
      return new Response("{}", { status: 200 });
    });
    const result = await sendTelemetry(
      cfg({ telemetry: true, hostToken: SECRET_TOKEN }),
      buildRunnerStatsPayload({ runner: "llamacpp", model: "qwen2.5-7b-instruct", ttft_ms: 10, tps: 5 }),
      { fetchImpl },
    );
    expect(result).toEqual({ sent: true });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });
});
