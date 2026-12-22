import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { LlamaCppRunner } from "./runner";

const SEEDS = Array.from({ length: 12 }, (_, index) => 9_101 + index);

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Shape = "list of rows" | "nested" | "flat" | "empty" | "missing";

const servers: Server[] = [];

async function engine(shape: (text: string) => Shape, vector: (text: string) => number[]): Promise<string> {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      if (req.url !== "/embedding") {
        res.writeHead(404).end("{}");
        return;
      }
      const text = String((JSON.parse(body) as { content?: unknown }).content ?? "");
      const numbers = vector(text);
      const replies: Record<Shape, unknown> = {
        "list of rows": [{ index: 0, embedding: [numbers] }],
        nested: { embedding: [numbers] },
        flat: { embedding: numbers },
        empty: [{ index: 0, embedding: [[]] }],
        missing: {},
      };
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(replies[shape(text)]));
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise((resolve) => server.close(resolve));
});

describe("embeddings from an engine that only has its own route, simulated", () => {
  it.each(SEEDS)("returns every vector whole, whichever shape the engine answers in (seed %i)", async (seed) => {
    const random = seeded(seed);
    const good: Shape[] = ["list of rows", "nested", "flat"];
    const texts = Array.from({ length: 1 + Math.floor(random() * 6) }, (_, index) => `text ${seed} ${index} ${"x".repeat(Math.floor(random() * 40))}`);
    const shapes = new Map(texts.map((text) => [text, good[Math.floor(random() * good.length)]!]));
    const width = 4 + Math.floor(random() * 28);
    const vectors = new Map(texts.map((text) => [text, Array.from({ length: width }, () => random() * 2 - 1)]));
    const runner = new LlamaCppRunner(await engine((text) => shapes.get(text)!, (text) => vectors.get(text)!));
    const result = await runner.embed(texts, "any");
    expect(result.data.map((row) => row.index)).toEqual(texts.map((_, index) => index));
    expect(result.data.map((row) => row.embedding)).toEqual(texts.map((text) => vectors.get(text)));
  });

  it.each(["empty", "missing"] as const)("fails instead of answering with an %s vector", async (bad) => {
    const runner = new LlamaCppRunner(await engine((text) => (text === "second" ? bad : "flat"), () => [0.25, 0.5]));
    await expect(runner.embed(["first", "second"], "any")).rejects.toThrow("embedding came back incomplete");
  });

  it("passes on the reason when the engine refuses a text, instead of asking its other route", async () => {
    const paths: string[] = [];
    const server = createServer((req, res) => {
      paths.push(req.url!);
      req.resume();
      res.writeHead(500, { "Content-Type": "application/json" }).end(JSON.stringify({ error: { message: "input (9000 tokens) is too large to process. increase the physical batch size" } }));
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const runner = new LlamaCppRunner(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    await expect(runner.embed(["long"], "any")).rejects.toThrow(/context_length_exceeded/);
    expect(paths).toEqual(["/v1/embeddings"]);
  });
});
