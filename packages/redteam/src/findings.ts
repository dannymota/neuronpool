import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { mutationHash } from "./mutate";
import type { Mutation } from "./types";

export type Finding = {
  scenario: string;
  seed: number;
  mutation: Mutation;
  detail: string;
  hash: string;
};

const here = dirname(fileURLToPath(import.meta.url));
export const FIXTURES_DIR = join(here, "..", "fixtures");
export const TEMPLATE_PATH = join(here, "..", "templates", "regression.test.ts.hbs");

export function renderTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_, key: string) => vars[key] ?? "");
}

export function findingToVars(finding: Finding): Record<string, string> {
  return {
    scenario: finding.scenario,
    seed: String(finding.seed),
    hash: finding.hash,
    detail: finding.detail.replace(/\\/g, "\\\\").replace(/`/g, "\\`"),
    mutationJson: JSON.stringify(finding.mutation, null, 2),
  };
}

export function writeFixture(finding: Finding, dir = FIXTURES_DIR): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${finding.scenario}-${finding.hash}.json`);
  writeFileSync(path, `${JSON.stringify(finding, null, 2)}\n`);
  return path;
}

export function renderRegression(finding: Finding, templateSource?: string): string {
  const template = templateSource ?? readFileSync(TEMPLATE_PATH, "utf8");
  return renderTemplate(template, findingToVars(finding));
}

export function findingFrom(scenario: string, seed: number, mutation: Mutation, detail: string): Finding {
  return { scenario, seed, mutation, detail, hash: mutationHash(mutation) };
}
