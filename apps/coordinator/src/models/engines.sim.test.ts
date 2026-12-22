import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { EngineStore, ENGINE_LIST_KEEP_MS } from "../../../../packages/host-agent/src/engine";
import { createApp } from "../app";
import { MemoryJobHub } from "../jobs/job-hub";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import { seeded, testEnv } from "../test-helpers";
import { ENGINE_FRESH_MS, ENGINE_RETRY_MS, forgetEngineReleases } from "./engines";

const SITE = "https://neuronpool.example.test";
const HOUR = 60 * 60_000;
const GITHUB_PER_HOUR = 60;

function release(tag: string) {
  const digest = `sha256:${"ab".repeat(32)}`;
  return {
    tag_name: tag,
    body: "notes ".repeat(2_000),
    assets: [
      { name: `llama-${tag}-bin-macos-arm64.tar.gz`, browser_download_url: `https://github.com/ggml-org/llama.cpp/releases/download/${tag}/llama-${tag}-bin-macos-arm64.tar.gz`, size: 30_000_000, digest, uploader: { login: "someone" } },
      { name: `llama-${tag}-bin-ubuntu-x64.tar.gz`, browser_download_url: `https://github.com/ggml-org/llama.cpp/releases/download/${tag}/llama-${tag}-bin-ubuntu-x64.tar.gz`, size: 30_000_000, digest },
      { name: "elsewhere.tar.gz", browser_download_url: "https://downloads.example.test/elsewhere.tar.gz", size: 1, digest },
      { name: "unsigned.tar.gz", browser_download_url: `https://github.com/ggml-org/llama.cpp/releases/download/${tag}/unsigned.tar.gz`, size: 1 },
    ],
  };
}

function network(seed: number) {
  const random = seeded(seed);
  const state = { now: Date.UTC(2026, 11, 20, 9), siteUp: true, githubUp: true, tag: "b7000", calls: new Map<string, number[]>(), total: new Map<string, number>() };
  const kv = new Map<string, string>();
  const env = testEnv({ STATS_KV: { get: async (key: string) => kv.get(key) ?? null, put: async (key: string, value: string) => void kv.set(key, value) } as never });
  const github = (from: string): Response => {
    const recent = (state.calls.get(from) ?? []).filter((at) => state.now - at < HOUR);
    recent.push(state.now);
    state.calls.set(from, recent);
    state.total.set(from, (state.total.get(from) ?? 0) + 1);
    if (!state.githubUp) return new Response("down", { status: 503 });
    if (recent.length > GITHUB_PER_HOUR) return new Response("rate limited", { status: 403 });
    return Response.json([release(state.tag), release("b6999")]);
  };
  const app = createApp({ store: new MemoryNeuronpoolStore(), jobs: new MemoryJobHub(), now: () => state.now, engineFetch: async function (this: unknown) {
    if (this !== undefined) throw new TypeError("Illegal invocation");
    return github("site");
  } as typeof fetch });
  const rackFetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith("https://api.github.com/")) return github("rack");
    if (!state.siteUp) throw new Error("site unreachable");
    return app.request(url.slice(SITE.length), {}, env);
  }) as typeof fetch;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "np-engines-"));
  const computer = (index: number) => new EngineStore({ product: "text", gpus: [], dir: path.join(dir, String(index)), fetch: rackFetch, apiUrl: SITE, now: () => state.now });
  const asked = (from: string) => state.total.get(from) ?? 0;
  return { state, computer, asked, random, clean: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

describe("a rack of computers setting up the engine behind one address", () => {
  it.each([131, 132, 133, 134])("gets the list from the site, which asks GitHub about once an hour (seed %i)", async (seed) => {
    forgetEngineReleases();
    const world = network(seed);
    try {
      const rack = Array.from({ length: 100 + Math.floor(world.random() * 100) }, (_, index) => world.computer(index));
      const lists = await Promise.all(rack.map((computer) => computer.releases()));
      for (const list of lists) {
        expect(list.map((item) => item.tag_name)).toEqual(["b7000", "b6999"]);
        expect(list[0]!.assets.map((asset) => asset.name)).toEqual(["llama-b7000-bin-macos-arm64.tar.gz", "llama-b7000-bin-ubuntu-x64.tar.gz"]);
        expect(JSON.stringify(list)).not.toMatch(/notes|uploader/);
      }
      expect(world.asked("site")).toBe(1);
      expect(world.asked("rack")).toBe(0);

      for (let retry = 0; retry < 20; retry += 1) await rack[retry % rack.length]!.releases();
      expect(world.asked("site")).toBe(1);

      world.state.now += ENGINE_FRESH_MS + 1;
      world.state.tag = "b7001";
      const later = await Promise.all(rack.slice(0, 50).map((_, index) => world.computer(1_000 + index).releases()));
      expect(new Set(later.map((list) => list[0]!.tag_name))).toEqual(new Set(["b7001"]));
      expect(world.asked("site")).toBe(2);
      expect(world.asked("rack")).toBe(0);
    } finally {
      world.clean();
    }
  });

  it.each([141, 142, 143])("keeps serving the last good list while GitHub is down, and falls back to GitHub while the site is down (seed %i)", async (seed) => {
    forgetEngineReleases();
    const world = network(seed);
    try {
      expect((await world.computer(0).releases())[0]!.tag_name).toBe("b7000");
      world.state.githubUp = false;
      world.state.now += ENGINE_FRESH_MS + 1 + Math.floor(world.random() * HOUR);
      const during = await Promise.all(Array.from({ length: 80 }, (_, index) => world.computer(100 + index).releases()));
      expect(new Set(during.map((list) => list[0]!.tag_name))).toEqual(new Set(["b7000"]));
      expect(world.asked("site")).toBeLessThanOrEqual(2);
      world.state.now += ENGINE_RETRY_MS - 1;
      await world.computer(300).releases();
      expect(world.asked("site")).toBeLessThanOrEqual(2);

      world.state.githubUp = true;
      world.state.siteUp = false;
      const lone = world.computer(400);
      for (let retry = 0; retry < 30; retry += 1) expect((await lone.releases())[0]!.tag_name).toBe("b7000");
      expect(world.asked("rack")).toBe(1);
      world.state.now += ENGINE_LIST_KEEP_MS + 1;
      await lone.releases();
      expect(world.asked("rack")).toBe(2);
    } finally {
      world.clean();
    }
  });

  it("answers 502 when it has never had a list, and 404 for an engine it does not know", async () => {
    forgetEngineReleases();
    const app = createApp({ store: new MemoryNeuronpoolStore(), jobs: new MemoryJobHub(), engineFetch: (async () => new Response("no", { status: 403 })) as typeof fetch });
    expect((await app.request("/v1/engines/text", {}, testEnv({}))).status).toBe(502);
    expect((await app.request("/v1/engines/other", {}, testEnv({}))).status).toBe(404);
  });
});
