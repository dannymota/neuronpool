import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { COORDINATOR_ID, PROTOCOL_VERSION } from "@neuronpool/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "./app";
import { makeApp } from "./test-helpers";

const docPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "packages", "shared", "PROTOCOL.md");
const doc = readFileSync(docPath, "utf8");

describe("PROTOCOL.md", () => {
  it("documents every /v1/host/* route registered in the app", () => {
    const app = createApp();
    const hostRoutes = [
      ...new Set(
        app.routes
          .filter((r) => r.method === "POST" && r.path.startsWith("/v1/host/"))
          .map((r) => r.path),
      ),
    ];
    expect(hostRoutes.length).toBeGreaterThan(0);
    for (const path of hostRoutes) {
      expect(doc, `PROTOCOL.md is missing ${path}`).toContain(path);
    }
  });

  it("documents the version header, 426 negotiation and coordinator identity", () => {
    expect(doc).toContain("X-NeuronPool-Protocol");
    expect(doc).toContain("426");
    expect(doc).toContain("upgrade_required");
    expect(doc).toContain("coordinator_id");
    expect(doc).toContain("/.well-known/neuronpool.json");
    expect(doc).toContain(`protocol v${PROTOCOL_VERSION}`);
    expect(doc).toContain(COORDINATOR_ID);
  });

  it("documents the protocol timing constants", () => {
    for (const marker of ["15 s", "150 s", "120 s", "180 s"]) {
      expect(doc, `PROTOCOL.md is missing timing ${marker}`).toContain(marker);
    }
  });

  it("discovery JSON endpoints match GET /.well-known/neuronpool.json", async () => {
    const start = doc.indexOf("### Discovery");
    const fence = doc.indexOf("```json", start);
    const jsonStart = doc.indexOf("{", fence);
    const jsonEnd = doc.indexOf("```", jsonStart);
    const documented = JSON.parse(doc.slice(jsonStart, jsonEnd)) as { endpoints: Record<string, string> };
    const { app, env } = makeApp();
    const res = await app.request("/.well-known/neuronpool.json", {}, env);
    const live = (await res.json()) as { endpoints: Record<string, string> };
    expect(documented.endpoints).toEqual(live.endpoints);
  });
});
