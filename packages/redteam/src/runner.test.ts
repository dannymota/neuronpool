import { describe, expect, it } from "vitest";
import { llamaCppPayload, nativeLlamaKeys } from "./mock-host";
import { createRng } from "./rng";
import { formatReport, runRedteam, runScenario } from "./runner";
import { SCENARIOS } from "./scenarios";

describe("redteam rng", () => {
  it("is deterministic for a given seed", () => {
    const a = createRng(7);
    const b = createRng(7);
    expect([a.next(), a.int(0, 10), a.hex(4)]).toEqual([b.next(), b.int(0, 10), b.hex(4)]);
    expect(createRng(8).next()).not.toBe(createRng(7).next());
  });
});

describe("redteam mock host allowlist", () => {
  it("drops native llama.cpp keys from the payload the mock runner honors", () => {
    const request = { model: "m", messages: [], max_tokens: 8, n_predict: 99, id_slot: 1 };
    const payload = llamaCppPayload(request);
    expect(payload).toEqual({ model: "m", messages: [], max_tokens: 8 });
    expect(nativeLlamaKeys(payload)).toEqual([]);
    expect(nativeLlamaKeys(request)).toEqual(["n_predict", "id_slot"]);
  });
});

describe("redteam scenario runner", () => {
  it("registers the nine pack scenarios", () => {
    expect(SCENARIOS.map((s) => s.name)).toEqual([
      "auth-bypass",
      "claim-race",
      "sealed-tamper",
      "challenge-replay",
      "quota-evasion",
      "field-smuggling",
      "rate-limit-evasion",
      "ledger-race",
      "ops-fail-closed",
    ]);
  });

  it("prints PASS/FAIL and reports every current scenario as PASS", async () => {
    const report = await runRedteam({ seed: 1 });
    expect(formatReport(report)).toMatch(/PASS\s+auth-bypass/);
    expect(formatReport(report), formatReport(report)).toMatch(/9 passed, 0 failed/);
    expect(report.ok, formatReport(report)).toBe(true);
    expect(report.results.every((r) => r.status === "pass"), formatReport(report)).toBe(true);
  });

  it("fails a scenario whose expect rejects a break", async () => {
    const result = await runScenario(
      {
        name: "always-break",
        setup() {},
        async attack() {
          return { broke: true, detail: "injected" };
        },
        expect(outcome) {
          return { ok: !outcome.broke, detail: outcome.detail };
        },
      },
      1,
    );
    expect(result.status).toBe("fail");
    expect(result.detail).toBe("injected");
  });
});
