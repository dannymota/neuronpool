import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CATALOG_SEED } from "../catalog";
import { AirGapViolationError } from "../env";
import {
  OPENROUTER_MODELS_URL,
  fetchOpenRouterModelList,
  medianPricePerCatalogModel,
  parseOpenRouterModelList,
  usdPerTokenToMicrousdPerMillion,
} from "./openrouter-pricing";

const fixturePath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "test-fixtures",
  "openrouter-models.json",
);
const fixture = JSON.parse(readFileSync(fixturePath, "utf8")) as unknown;
const catalogIds = CATALOG_SEED.map((m) => m.id);

describe("OpenRouter pricing parser", () => {
  it("converts OpenRouter USD-per-token strings into catalog micro-USD per million tokens", () => {
    expect(usdPerTokenToMicrousdPerMillion("0.00000002")).toBe(20_000);
    expect(usdPerTokenToMicrousdPerMillion(0.00000007)).toBe(70_000);
    expect(usdPerTokenToMicrousdPerMillion("0")).toBe(0);
    expect(usdPerTokenToMicrousdPerMillion("not-a-number")).toBeNull();
    expect(usdPerTokenToMicrousdPerMillion(-1)).toBeNull();
  });

  it("parses the fixture without hitting the network", () => {
    const listings = parseOpenRouterModelList(fixture);
    expect(listings.map((l) => l.openrouterId)).toEqual([
      "meta-llama/llama-3.1-8b-instruct",
      "together/llama-3.1-8b-instruct",
      "groq/llama-3.1-8b-instruct",
      "openai/gpt-oss-20b",
      "fireworks/gpt-oss-20b",
      "qwen/qwen-2.5-7b-instruct",
      "google/gemma-3-12b-it",
      "meta-llama/llama-3.2-1b-instruct",
      "qwen/qwen3-30b-a3b",
      "nomic/nomic-embed-text",
      "openai/gpt-4o",
    ]);
    expect(listings.every((l) => l.promptMicrousd >= 0 && l.completionMicrousd >= 0)).toBe(true);
    expect(listings.some((l) => l.openrouterId.includes(":free"))).toBe(false);
    expect(listings.some((l) => l.openrouterId.startsWith("broken/"))).toBe(false);
    expect(listings.some((l) => l.openrouterId === "openai/gpt-4o")).toBe(true);
  });

  it("takes the median prompt/completion price per comparable catalog model", () => {
    const listings = parseOpenRouterModelList(fixture);
    const medians = medianPricePerCatalogModel(listings, catalogIds);
    const byId = Object.fromEntries(medians.map((m) => [m.catalogId, m]));

    expect(byId["llama-3.1-8b-instruct"]).toMatchObject({
      catalogId: "llama-3.1-8b-instruct",
      promptMicrousd: 40_000,
      completionMicrousd: 50_000,
      sampleSize: 3,
    });

    expect(byId["gpt-oss-20b"]).toMatchObject({
      promptMicrousd: 40_000,
      completionMicrousd: 150_000,
      sampleSize: 2,
    });

    expect(byId["qwen2.5-7b-instruct"]).toMatchObject({
      promptMicrousd: 40_000,
      completionMicrousd: 60_000,
      sampleSize: 1,
    });

    expect(byId["gemma-3-12b-it"]?.promptMicrousd).toBe(80_000);
    expect(byId["llama-3.2-1b-instruct"]?.promptMicrousd).toBe(10_000);
    expect(byId["qwen3-30b-a3b"]?.completionMicrousd).toBe(180_000);
    expect(byId["nomic-embed-text"]?.promptMicrousd).toBe(10_000);

    expect(byId["neuronpool-tiny-chat"]).toBeUndefined();
    expect(medians.some((m) => m.catalogId.includes("gpt-4o"))).toBe(false);
  });
});

describe("OpenRouter pricing fetcher", () => {
  it("uses the injected fetch against the public models URL and never hits the network", async () => {
    let called = 0;
    const fetchFn: typeof fetch = async (input) => {
      called += 1;
      expect(String(input)).toBe(OPENROUTER_MODELS_URL);
      return new Response(JSON.stringify(fixture), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const payload = await fetchOpenRouterModelList({ fetch: fetchFn });
    expect(called).toBe(1);
    expect(medianPricePerCatalogModel(parseOpenRouterModelList(payload), catalogIds).length).toBeGreaterThan(0);
  });

  it("throws on a non-OK OpenRouter response", async () => {
    await expect(
      fetchOpenRouterModelList({
        fetch: async () => new Response("nope", { status: 503 }),
      }),
    ).rejects.toThrow(/503/);
  });

  it("refuses to fetch when the coordinator is air-gapped", async () => {
    let called = 0;
    await expect(
      fetchOpenRouterModelList({
        env: { AIR_GAPPED: "1" },
        fetch: async () => {
          called += 1;
          return new Response("{}");
        },
      }),
    ).rejects.toBeInstanceOf(AirGapViolationError);
    expect(called).toBe(0);
  });
});
