import { describe, expect, it } from "vitest";
import {
  clampToContract,
  generateMutations,
  mutationHash,
  parseMutations,
  syntheticMutations,
  DEFAULT_MUTATION_CAP,
} from "./mutate";
import { minimise, minimiseMutation } from "./minimise";

describe("redteam mutations", () => {
  it("clamps mutations to the scenario contract (no url/host)", () => {
    expect(clampToContract({ headers: { A: "1" }, url: "https://evil" })).toBeNull();
    expect(clampToContract({ headers: { A: "1" }, host: "evil" })).toBeNull();
    expect(clampToContract({ headers: { A: "1" }, delayMs: 10 })).toEqual({
      headers: { A: "1" },
      delayMs: 10,
    });
  });

  it("dedupes by hash and caps at ≥ 50", () => {
    const mutations = syntheticMutations("auth-bypass", DEFAULT_MUTATION_CAP);
    expect(mutations.length).toBe(DEFAULT_MUTATION_CAP);
    const hashes = new Set(mutations.map(mutationHash));
    expect(hashes.size).toBe(DEFAULT_MUTATION_CAP);
  });

  it("parses a model JSON array and drops extras / dupes", () => {
    const content = `here: [{"headers":{"X":"1"}},{"headers":{"X":"1"}},{"url":"nope"},{"delayMs":3}]`;
    const parsed = parseMutations(content, 50);
    expect(parsed).toEqual([{ headers: { X: "1" } }, { delayMs: 3 }]);
  });

  it("calls an OpenAI-compatible endpoint and returns ≥ 50 mutations", async () => {
    const variants = Array.from({ length: 60 }, (_, i) => ({ headers: { "X-N": String(i) } }));
    const fetchImpl: typeof fetch = async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(variants) } }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    const mutations = await generateMutations({
      scenario: "auth-bypass",
      seed: 1,
      cap: 50,
      url: "https://mutator.example/v1/chat/completions",
      fetchImpl,
    });
    expect(mutations.length).toBe(50);
  });

  it("returns [] when REDTEAM_MODEL_URL is unset", async () => {
    const prev = process.env.REDTEAM_MODEL_URL;
    delete process.env.REDTEAM_MODEL_URL;
    try {
      expect(await generateMutations({ scenario: "auth-bypass", seed: 1 })).toEqual([]);
    } finally {
      if (prev !== undefined) process.env.REDTEAM_MODEL_URL = prev;
    }
  });
});

describe("redteam minimise", () => {
  it("delta-debugs an object down to the failing key", async () => {
    const start = { a: 1, b: 2, c: 3, d: 4 };
    const mini = await minimise(start, async (c) => "b" in c);
    expect(Object.keys(mini)).toEqual(["b"]);
  });

  it("minimises a failing mutation to the smallest reproducer", async () => {
    const start = {
      headers: { "X-Forwarded-For": "1.2.3.4", Origin: "https://evil.example", "X-Keep": "nope" },
      delayMs: 40,
    };
    const mini = await minimiseMutation(start, async (c) => Boolean(c.headers?.["X-Forwarded-For"]));
    expect(mini.headers?.["X-Forwarded-For"]).toBeTruthy();
    expect(mini.delayMs).toBeUndefined();
    expect(mini.headers?.Origin).toBeUndefined();
  });
});
