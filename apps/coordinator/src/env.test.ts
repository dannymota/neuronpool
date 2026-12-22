import { describe, expect, it } from "vitest";
import {
  AIR_GAPPED_BLOCKED_HOSTS,
  AirGapViolationError,
  airGappedBlockedService,
  assertEgressAllowed,
  isAirGapped,
  isEgressAllowed,
  type AirGapEnv,
} from "./env";

const OFF: AirGapEnv = { AIR_GAPPED: "0" };
const ON: AirGapEnv = { AIR_GAPPED: "1" };

describe("isAirGapped", () => {
  it("is off when unset, empty or said to be off", () => {
    expect(isAirGapped(undefined)).toBe(false);
    expect(isAirGapped(null)).toBe(false);
    expect(isAirGapped({})).toBe(false);
    expect(isAirGapped({ AIR_GAPPED: "" })).toBe(false);
    expect(isAirGapped({ AIR_GAPPED: "0" })).toBe(false);
    expect(isAirGapped({ AIR_GAPPED: "false" })).toBe(false);
    expect(isAirGapped({ AIR_GAPPED: "off" })).toBe(false);
    expect(isAirGapped({ AIR_GAPPED: "No" })).toBe(false);
    expect(isAirGapped({ AIR_GAPPED: "enabled" })).toBe(true);
  });

  it("is on for the accepted truthy tokens, case/space-insensitive", () => {
    expect(isAirGapped({ AIR_GAPPED: "1" })).toBe(true);
    expect(isAirGapped({ AIR_GAPPED: "true" })).toBe(true);
    expect(isAirGapped({ AIR_GAPPED: "TRUE" })).toBe(true);
    expect(isAirGapped({ AIR_GAPPED: "yes" })).toBe(true);
    expect(isAirGapped({ AIR_GAPPED: " on " })).toBe(true);
  });
});

describe("egress guard when air-gapped is OFF", () => {
  it("allows every target and blocks nothing", () => {
    expect(isEgressAllowed(OFF, "https://api.stripe.com/v1/checkout/sessions")).toBe(true);
    expect(isEgressAllowed(OFF, "https://rekor.sigstore.dev/api/v1/log/entries/x")).toBe(true);
    expect(airGappedBlockedService(OFF, "https://openrouter.ai/api")).toBeNull();
    expect(() => assertEgressAllowed(OFF, "https://huggingface.co/model")).not.toThrow();
  });
});

describe("egress guard when air-gapped is ON", () => {
  it("blocks each external SaaS provider and names the service", () => {
    expect(airGappedBlockedService(ON, "https://api.stripe.com/v1/x")).toBe("stripe");
    expect(airGappedBlockedService(ON, "https://openrouter.ai/api/v1/x")).toBe("openrouter");
    expect(airGappedBlockedService(ON, "https://rekor.sigstore.dev/api/v1/log")).toBe("rekor");
    expect(airGappedBlockedService(ON, "https://huggingface.co/model")).toBe("huggingface");
    expect(airGappedBlockedService(ON, "https://api.resend.com/emails")).toBe("resend");
    for (const service of Object.keys(AIR_GAPPED_BLOCKED_HOSTS)) {
      const host = AIR_GAPPED_BLOCKED_HOSTS[service][0];
      expect(isEgressAllowed(ON, `https://${host}/path`)).toBe(false);
    }
  });

  it("matches subdomains of a blocked host", () => {
    expect(airGappedBlockedService(ON, "https://cdn.huggingface.co/x")).toBe("huggingface");
    expect(isEgressAllowed(ON, "https://api-inference.huggingface.co/x")).toBe(false);
  });

  it("accepts a bare hostname as well as a full URL", () => {
    expect(airGappedBlockedService(ON, "api.stripe.com")).toBe("stripe");
  });

  it("allows internal Durable Object fetches and the coordinator's own origin", () => {
    expect(isEgressAllowed(ON, "https://job-bridge/wait")).toBe(true);
    expect(isEgressAllowed(ON, "https://account-lock/acquire")).toBe(true);
    expect(isEgressAllowed(ON, "https://neuronpool.example.test/health")).toBe(true);
  });

  it("does not block a lookalike host that merely contains a provider name", () => {
    expect(isEgressAllowed(ON, "https://api.stripe.com.evil.test/x")).toBe(true);
    expect(isEgressAllowed(ON, "https://not-huggingface.co/x")).toBe(true);
  });

  it("treats an unparseable/empty target as allowed (nothing to block)", () => {
    expect(isEgressAllowed(ON, "")).toBe(true);
    expect(airGappedBlockedService(ON, "   ")).toBeNull();
  });

  it("assertEgressAllowed throws AirGapViolationError carrying the service name", () => {
    expect(() => assertEgressAllowed(ON, "https://api.stripe.com/v1/x")).toThrow(AirGapViolationError);
    try {
      assertEgressAllowed(ON, "https://openrouter.ai/api");
      throw new Error("expected throw");
    } catch (err) {
      expect(err).toBeInstanceOf(AirGapViolationError);
      expect((err as AirGapViolationError).service).toBe("openrouter");
    }
    expect(() => assertEgressAllowed(ON, "https://job-bridge/wait")).not.toThrow();
  });
});
