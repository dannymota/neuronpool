import { describe, expect, it } from "vitest";
import { checkBank, formatReport, loadBankFile, seededRng } from "./canary-bank-check.ts";
import type { CanaryBank } from "../../apps/coordinator/src/jobs/canaries";

const BANK: CanaryBank = {
  version: "t",
  entries: [
    { id: "product-1", kind: "product", template: "What is {a} × {b}? Reply with the number only.", min: 2, max: 9 },
    { id: "sum-1", kind: "sum", template: "What is {a} + {b}? Reply with the number only.", min: 1, max: 9 },
  ],
};

describe("canary-bank-check (operator bank gate)", () => {
  it("grades with the coordinator's verdict and reports per-entry pass rates", async () => {
    const ask = async (prompt: string) => {
      const m = /(\d+)\D+(\d+)/.exec(prompt)!;
      const a = Number(m[1]);
      const b = Number(m[2]);
      return prompt.includes("×") ? `The answer is ${a * b}.` : `${a + b + 1}`;
    };
    const reports = await checkBank(BANK, ask, 12, seededRng(3));
    expect(reports.map((r) => [r.id, r.passes, r.draws])).toEqual([
      ["product-1", 12, 12],
      ["sum-1", 0, 12],
    ]);
    expect(reports[1]?.misses.length).toBeGreaterThan(0);
    const text = formatReport(reports, 0.95);
    expect(text).toContain("ok   product-1");
    expect(text).toContain("LOW  sum-1");
    expect(text).toContain("1 entry under 95% — do not rotate this bank in");
  });

  it("passes a clean bank and is reproducible for a seed", async () => {
    const ask = async (prompt: string) => {
      const m = /(\d+)\D+(\d+)/.exec(prompt)!;
      return String(prompt.includes("×") ? Number(m[1]) * Number(m[2]) : Number(m[1]) + Number(m[2]));
    };
    const a = await checkBank(BANK, ask, 8, seededRng(5));
    const b = await checkBank(BANK, ask, 8, seededRng(5));
    expect(a).toEqual(b);
    expect(formatReport(a, 0.95)).toContain("all entries ≥ 95%");
  });

  it("rejects a malformed bank file", () => {
    expect(() => loadBankFile("/dev/null")).toThrow();
  });
});
