import { describe, expect, it } from "vitest";
import { CATALOG_SEED } from "../../apps/coordinator/src/catalog.ts";
import { listedCatalogModels } from "../../apps/coordinator/src/integrations/openrouter.ts";
import { catalogOpenRouterDocument } from "./export-openrouter-catalog.ts";

describe("OpenRouter catalog snapshot", () => {
  it("lists seed chat + embedding models and skips image/stt", () => {
    const ids = listedCatalogModels(CATALOG_SEED).map((m) => m.id).sort();
    expect(ids).toEqual([
      "gemma-3-12b-it",
      "gpt-oss-20b",
      "llama-3.1-8b-instruct",
      "llama-3.2-1b-instruct",
      "neuronpool-tiny-chat",
      "nomic-embed-text",
      "qwen2.5-7b-instruct",
      "qwen3-30b-a3b",
    ]);
    expect(ids).not.toContain("flux-schnell");
    expect(ids).not.toContain("whisper-small");
    expect(ids.length).toBeLessThan(CATALOG_SEED.length);
  });

  it("emits schema v2.4 rows that do not claim live capacity", () => {
    const doc = catalogOpenRouterDocument();
    expect(doc.data.length).toBe(8);
    for (const row of doc.data) {
      expect(row.schema_version).toBe("2.4");
      expect(row.is_ready).toBe(false);
      expect(row.capacity).toBeUndefined();
      expect(row.datacenters).toEqual([]);
      expect(row.deployment_region).toBe("global");
      expect(row.input_modalities[0]?.pricing[0]?.cost_usd).toMatch(/^\d+(\.\d+)?$/);
      expect(row.openrouter.slug).toBe(`neuronpool/${row.id}`);
      if (row.id === "neuronpool-tiny-chat") {
        expect(row.hugging_face_id).toBeUndefined();
      } else {
        expect(row.hugging_face_id).toMatch(/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/);
      }
    }
  });
});
