import { describe, expect, it } from "vitest";
import {
  applyEvent,
  ewma,
  EWMA_ALPHA,
  initialReputation,
  isPublicEligible,
  PROBATION_MIN_AGE_MS,
  QUARANTINE_THRESHOLD,
  REPUTATION_START,
  reputationBand,
  tokensPerSecond,
} from "./reputation";

describe("ewma", () => {
  it("seeds the average with the first sample", () => {
    expect(ewma(null, 120)).toBe(120);
    expect(ewma(undefined, 40)).toBe(40);
  });

  it("blends later samples with the configured alpha", () => {
    expect(ewma(100, 200, 0.3)).toBeCloseTo(130, 6);
    expect(ewma(100, 200)).toBeCloseTo(0.3 * 200 + 0.7 * 100, 6);
    expect(EWMA_ALPHA).toBe(0.3);
  });

  it("clamps a nonsensical alpha into [0,1]", () => {
    expect(ewma(100, 200, 5)).toBeCloseTo(200, 6);
    expect(ewma(100, 200, -1)).toBeCloseTo(100, 6);
  });

  it("ignores a non-finite or negative sample (keeps previous / 0)", () => {
    expect(ewma(100, Number.NaN)).toBe(100);
    expect(ewma(100, -5)).toBe(100);
    expect(ewma(null, Number.POSITIVE_INFINITY)).toBe(0);
  });
});

describe("tokensPerSecond", () => {
  it("computes tokens/sec over the elapsed window", () => {
    expect(tokensPerSecond(100, 2000)).toBeCloseTo(50, 6);
    expect(tokensPerSecond(30, 1000)).toBeCloseTo(30, 6);
  });

  it("returns null when it cannot be measured", () => {
    expect(tokensPerSecond(0, 1000)).toBeNull();
    expect(tokensPerSecond(100, 0)).toBeNull();
    expect(tokensPerSecond(-1, 1000)).toBeNull();
    expect(tokensPerSecond(100, -1)).toBeNull();
  });
});

describe("initialReputation", () => {
  it("starts a new host at 50, on probation, not quarantined", () => {
    expect(initialReputation()).toEqual({
      reputation: REPUTATION_START,
      probation: 1,
      quarantined: 0,
      canary_passes: 0,
      success_count: 0,
    });
    expect(REPUTATION_START).toBe(50);
  });
});

describe("applyEvent", () => {
  const OLD = PROBATION_MIN_AGE_MS;

  it("earns +1 reputation per 50 successful public jobs (cap 100)", () => {
    let state = { reputation: 50, probation: 0, quarantined: 0, canary_passes: 0, success_count: 49 };
    state = applyEvent(state, "success");
    expect(state).toMatchObject({ success_count: 50, reputation: 51 });
    state = applyEvent(state, "success");
    expect(state).toMatchObject({ success_count: 51, reputation: 51 });

    let capped = { reputation: 100, probation: 0, quarantined: 0, canary_passes: 0, success_count: 99 };
    capped = applyEvent(capped, "success");
    expect(capped.reputation).toBe(100);
  });

  it("drops -10 on mismatch and -5 on timeout, clamped at 0", () => {
    const afterMismatch = applyEvent({ reputation: 70, probation: 0, quarantined: 0, canary_passes: 0, success_count: 0 }, "mismatch");
    expect(afterMismatch.reputation).toBe(60);
    const afterTimeout = applyEvent({ reputation: 70, probation: 0, quarantined: 0, canary_passes: 0, success_count: 0 }, "timeout");
    expect(afterTimeout.reputation).toBe(65);
    const floored = applyEvent({ reputation: 3, probation: 0, quarantined: 0, canary_passes: 0, success_count: 0 }, "mismatch");
    expect(floored.reputation).toBe(0);
  });


  it("clears probation only after >=20 canary passes AND age >=24h", () => {
    let s = initialReputation();
    for (let i = 0; i < 19; i++) s = applyEvent(s, "canary_pass", { ageMs: OLD });
    expect(s).toMatchObject({ canary_passes: 19, probation: 1 });
    const young = applyEvent(s, "canary_pass", { ageMs: 60_000 });
    expect(young).toMatchObject({ canary_passes: 20, probation: 1 });
    const cleared = applyEvent(s, "canary_pass", { ageMs: OLD });
    expect(cleared).toMatchObject({ canary_passes: 20, probation: 0 });
  });

  it("does not mutate the input state", () => {
    const input = initialReputation();
    const out = applyEvent(input, "mismatch");
    expect(input).toEqual(initialReputation());
    expect(out).not.toBe(input);
  });
});

describe("isPublicEligible", () => {
  it("is false while on probation or quarantined, true once trusted", () => {
    expect(isPublicEligible({ probation: 1, quarantined: 0 })).toBe(false);
    expect(isPublicEligible({ probation: 0, quarantined: 1 })).toBe(false);
    expect(isPublicEligible({ probation: 0, quarantined: 0 })).toBe(true);
    expect(isPublicEligible({})).toBe(false);
  });

  it("is false when the host is unverifiable (public-tier gate; pools unaffected)", () => {
    expect(isPublicEligible({ probation: 0, quarantined: 0, unverifiable: 1 })).toBe(false);
    expect(isPublicEligible({ probation: 0, quarantined: 0, unverifiable: 0 })).toBe(true);
  });
});

describe("reputationBand", () => {
  it("maps state to a dashboard badge band", () => {
    expect(reputationBand({ quarantined: 1 })).toMatchObject({ kind: "bad" });
    expect(reputationBand({ probation: 1, reputation: 50 })).toMatchObject({ kind: "warn" });
    expect(reputationBand({ probation: 0, quarantined: 0, reputation: 85 })).toMatchObject({ kind: "good" });
    expect(reputationBand({ probation: 0, quarantined: 0, reputation: 55 })).toMatchObject({ kind: "warn" });
  });
});
