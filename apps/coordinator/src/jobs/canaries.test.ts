import { describe, expect, it } from "vitest";
import {
  CANARY_BANK_KEY,
  type CanaryBank,
  type CanaryKV,
  drawCanary,
  loadCanaryBank,
} from "./canaries";

function fakeKV(value: unknown, opts: { throwOnGet?: boolean } = {}): CanaryKV {
  return {
    async get(key: string, _type: "json") {
      if (opts.throwOnGet) throw new Error("kv down");
      return key === CANARY_BANK_KEY ? value : null;
    },
  };
}

const BANK: CanaryBank = {
  version: "2026-W36",
  entries: [
    { id: "c_sum", kind: "sum", template: "Add {a} and {b}. Reply with only the number.", min: 10, max: 99 },
    { id: "c_prod", kind: "product", template: "Multiply {a} by {b}.", min: 2, max: 9 },
  ],
};

function seqRng(values: number[]): () => number {
  let i = 0;
  return () => values[i++ % values.length];
}

describe("loadCanaryBank (F8: bank lives in KV, not the repo)", () => {

  it("loads and filters to valid entries", async () => {
    const bank = await loadCanaryBank(
      fakeKV({ version: "v", entries: [BANK.entries[0], { id: "bad", kind: "nope" }] }),
    );
    expect(bank?.entries.map((e) => e.id)).toEqual(["c_sum"]);
  });
});

describe("drawCanary (computed answers + per-use perturbation)", () => {
  it("computes the exact answer for the perturbed operands", () => {
    const canary = drawCanary(BANK, seqRng([0, 0.5, 0]));
    expect(canary).not.toBeNull();
    expect(canary?.id).toBe("c_sum");
    expect(canary?.prompt).toBe("Add 55 and 10. Reply with only the number.");
    expect(canary?.expected).toBe("65");
  });

  it("selects a different entry and computes a product", () => {
    const canary = drawCanary(BANK, seqRng([0.9, 0, 0.99]));
    expect(canary?.id).toBe("c_prod");
    expect(canary?.prompt).toBe("Multiply 2 by 9.");
    expect(canary?.expected).toBe("18");
  });

  it("perturbs operands across draws (no fixed prompt→answer)", () => {
    const a = drawCanary(BANK, seqRng([0, 0.1, 0.2]));
    const b = drawCanary(BANK, seqRng([0, 0.8, 0.9]));
    expect(a?.prompt).not.toBe(b?.prompt);
    expect(a?.expected).not.toBe(b?.expected);
  });

  it("returns null for an empty bank", () => {
    expect(drawCanary({ version: "x", entries: [] }, seqRng([0]))).toBeNull();
  });
});
