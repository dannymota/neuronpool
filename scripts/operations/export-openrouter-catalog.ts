#!/usr/bin/env npx tsx
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CATALOG_SEED, type CatalogModel } from "../../apps/coordinator/src/catalog.ts";
import { listedCatalogModels, toOpenRouterModel } from "../../apps/coordinator/src/integrations/openrouter.ts";
import type { OpenRouterModelDocument } from "../../apps/coordinator/src/types.ts";

export function catalogOpenRouterDocument(
  models: readonly CatalogModel[] = CATALOG_SEED,
): OpenRouterModelDocument {
  return {
    data: listedCatalogModels(models).map((model) => toOpenRouterModel(model)),
  };
}

function parseOut(argv: string[]): string | null {
  const i = argv.indexOf("--out");
  if (i === -1) return null;
  return argv[i + 1] ?? null;
}

const isMain = Boolean(process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url));
if (isMain) {
  const doc = catalogOpenRouterDocument();
  const json = `${JSON.stringify(doc, null, 2)}\n`;
  const out = parseOut(process.argv.slice(2));
  if (out) fs.writeFileSync(out, json);
  else process.stdout.write(json);
}
