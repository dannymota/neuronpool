import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { APP_URL } from "@neuronpool/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../app";
import { MemoryJobHub } from "../jobs/job-hub";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import { makeApp, testEnv } from "../test-helpers";
import { INSTALL_CACHE_CONTROL, INSTALL_SCRIPTS } from "./install";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "../../../..");

function diskScript(name: "install.sh" | "install.ps1"): string {
  return readFileSync(join(ROOT, "scripts", name), "utf8");
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

describe("GET /install.sh and /install.ps1", () => {
  it.each([
    { path: "/install.sh" as const, file: "install.sh" as const, sniff: "#!/bin/sh" },
    { path: "/install.ps1" as const, file: "install.ps1" as const, sniff: "DryRun" },
  ])("$path is public text/plain with X-Content-Sha256 matching the body", async ({ path, file, sniff }) => {
    const { app, env } = makeApp();
    const res = await app.request(path, {}, { ...env, APP_URL });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type") ?? "").toMatch(/text\/plain/);
    expect(res.headers.get("cache-control")).toBe(INSTALL_CACHE_CONTROL);
    const body = await res.text();
    expect(body).toContain(sniff);
    expect(body).toBe(diskScript(file));
    expect(body).toBe(INSTALL_SCRIPTS[path]);
    expect(res.headers.get("x-content-sha256")).toBe(sha256(body));
    const own = await app.request(path, {}, { ...env, APP_URL: "https://pool.example.com" });
    const ownBody = await own.text();
    expect(ownBody).toContain("https://pool.example.com");
    expect(ownBody).not.toContain(APP_URL);
    expect(own.headers.get("x-content-sha256")).toBe(sha256(ownBody));
  });

  it("does not require a session", async () => {
    const store = new MemoryNeuronpoolStore();
    const jobs = new MemoryJobHub();
    const app = createApp({ store, jobs });
    const env = testEnv();
    for (const path of ["/install.sh", "/install.ps1"] as const) {
      const res = await app.request(path, {}, env);
      expect(res.status).toBe(200);
      expect(res.headers.get("location")).toBeNull();
    }
  });

  it("install.sh names the unix assets", async () => {
    const { app, env } = makeApp();
    const body = await (await app.request("/install.sh", {}, env)).text();
    expect(body).toContain("neuronpool-linux-x64");
    expect(body).toContain("neuronpool-linux-arm64");
    expect(body).toContain("neuronpool-darwin-arm64");
    expect(body).toContain("cosign verify-blob");
  });

  it("install.ps1 names the windows asset", async () => {
    const { app, env } = makeApp();
    const body = await (await app.request("/install.ps1", {}, env)).text();
    expect(body).toContain("neuronpool-windows-x64.exe");
    expect(body).toContain("NeuronPool");
  });
});
