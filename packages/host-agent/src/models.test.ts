import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  ArtifactPullError,
  addAdvertisedModel,
  fetchArtifactGrant,
  formatModelList,
  listInstalled,
  listModels,
  ModelInUseError,
  pull,
  rm,
} from "./models";
import type { HostConfig } from "./config";

const WEIGHTS = Buffer.from("neuronpool-private-gguf-fixture");
const SHA = createHash("sha256").update(WEIGHTS).digest("hex");

type FakeOpts = {
  orgAToken: string;
  body?: Buffer;
  catalog?: Array<{ id: string; size?: number }>;
};

async function startFake(opts: FakeOpts): Promise<{ url: string; close: () => Promise<void> }> {
  const payload = opts.body ?? WEIGHTS;
  const server: Server = createServer((req, res) => {
    const host = req.headers.host ?? "127.0.0.1";
    const url = new URL(req.url ?? "/", `http://${host}`);
    if (url.pathname === "/v1/pricing") {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ object: "list", data: opts.catalog ?? [] }));
      return;
    }
    if (url.pathname.startsWith("/v1/catalog/") && url.pathname.endsWith("/artifacts")) {
      const auth = req.headers.authorization ?? "";
      if (!auth.startsWith("Bearer ")) {
        res.statusCode = 401;
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      if (auth.slice("Bearer ".length) !== opts.orgAToken) {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: "not_found" }));
        return;
      }
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          url: `http://${host}/weights.gguf?X-Amz-Signature=cafe`,
          sha256: SHA,
          size: payload.length,
          source: "s3",
          expires_at: Date.now() + 3_600_000,
        }),
      );
      return;
    }
    if (url.pathname === "/weights.gguf") {
      const range = req.headers.range;
      let start = 0;
      if (typeof range === "string") {
        const match = /^bytes=(\d+)-/.exec(range);
        start = match ? Number(match[1]) : 0;
        res.statusCode = 206;
        res.setHeader("Content-Range", `bytes ${start}-${payload.length - 1}/${payload.length}`);
        res.end(payload.subarray(start));
        return;
      }
      res.statusCode = 200;
      res.end(payload);
      return;
    }
    res.statusCode = 404;
    res.end("missing");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw new Error("no listen port");
  return {
    url: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

describe("private model pull", () => {
  it("host in org A pulls via the signed grant; host in org B gets 404", async () => {
    const server = await startFake({ orgAToken: "ht-neuronpool-a" });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "np-models-"));
    const cfgA: HostConfig = { apiUrl: server.url, hostToken: "ht-neuronpool-a" };
    const cfgB: HostConfig = { apiUrl: server.url, hostToken: "ht-neuronpool-b" };

    const result = await pull(cfgA, "acme-secure-8b", { modelsDir: dir });
    expect(result.sha256).toBe(SHA);
    expect(fs.readFileSync(result.path).equals(WEIGHTS)).toBe(true);
    expect(cfgA.models).toEqual(["acme-secure-8b"]);

    let status: number | undefined;
    try {
      await fetchArtifactGrant(cfgB, "acme-secure-8b");
    } catch (err) {
      status = (err as ArtifactPullError).status;
    }
    expect(status).toBe(404);

    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("rejects a hash mismatch and deletes the part file", async () => {
    const server = await startFake({ orgAToken: "ht-neuronpool-a", body: Buffer.from("tampered-weights") });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "np-models-"));
    const cfg: HostConfig = { apiUrl: server.url, hostToken: "ht-neuronpool-a" };

    let code: string | undefined;
    try {
      await pull(cfg, "acme-secure-8b", { modelsDir: dir });
    } catch (err) {
      code = (err as ArtifactPullError).message;
    }
    expect(code).toBe("sha256_mismatch");
    expect(fs.existsSync(path.join(dir, "acme-secure-8b.gguf.part"))).toBe(false);
    expect(fs.existsSync(path.join(dir, "acme-secure-8b.gguf"))).toBe(false);
    expect(cfg.models).toBeUndefined();

    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe("models pull resume + list/rm", () => {
  it("resumes an interrupted download via Range and verifies sha256", async () => {
    const server = await startFake({ orgAToken: "ht-neuronpool-a" });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "np-models-"));
    const cfg: HostConfig = { apiUrl: server.url, hostToken: "ht-neuronpool-a" };
    const partPath = path.join(dir, "acme-secure-8b.gguf.part");
    fs.writeFileSync(partPath, WEIGHTS.subarray(0, 10));

    const result = await pull(cfg, "acme-secure-8b", { modelsDir: dir });
    expect(result.sha256).toBe(SHA);
    expect(fs.readFileSync(result.path).equals(WEIGHTS)).toBe(true);
    expect(fs.existsSync(partPath)).toBe(false);
    expect(cfg.models).toEqual(["acme-secure-8b"]);

    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("list shows installed vs catalog with sizes", async () => {
    const server = await startFake({
      orgAToken: "ht-neuronpool-a",
      catalog: [
        { id: "acme-secure-8b", size: WEIGHTS.length },
        { id: "qwen2.5-7b-instruct", size: 4_000_000_000 },
      ],
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "np-models-"));
    fs.writeFileSync(path.join(dir, "acme-secure-8b.gguf"), WEIGHTS);
    const cfg: HostConfig = { apiUrl: server.url, hostToken: "ht-neuronpool-a" };

    const listed = await listModels(cfg, { modelsDir: dir });
    expect(listed.catalogError).toBeUndefined();
    expect(listed.rows).toEqual([
      { id: "acme-secure-8b", status: "installed", size: WEIGHTS.length },
      { id: "qwen2.5-7b-instruct", status: "catalog", size: 4_000_000_000 },
    ]);
    const lines = formatModelList(listed.rows);
    expect(lines.some((line) => line.includes("installed") && line.includes("acme-secure-8b"))).toBe(true);
    expect(lines.some((line) => line.includes("catalog") && line.includes("qwen2.5-7b-instruct"))).toBe(true);

    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("list keeps installed rows and reports catalogError when pricing is down", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "np-models-"));
    fs.writeFileSync(path.join(dir, "acme-secure-8b.gguf"), WEIGHTS);
    const cfg: HostConfig = { apiUrl: "http://127.0.0.1:1", hostToken: "ht-neuronpool-a" };

    const listed = await listModels(cfg, {
      modelsDir: dir,
      fetch: async () => new Response("nope", { status: 503 }),
    });
    expect(listed.rows).toEqual([{ id: "acme-secure-8b", status: "installed", size: WEIGHTS.length }]);
    expect(listed.catalogError).toBeInstanceOf(ArtifactPullError);
    expect((listed.catalogError as ArtifactPullError).message).toBe("catalog 503");

    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("rm deletes the artifact and drops it from the advertised list", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "np-models-"));
    const file = path.join(dir, "acme-secure-8b.gguf");
    fs.writeFileSync(file, WEIGHTS);
    const cfg: HostConfig = { apiUrl: "http://127.0.0.1:1", models: ["acme-secure-8b", "keep-me"] };

    await rm(cfg, "acme-secure-8b", { modelsDir: dir, loadedIds: async () => [] });
    expect(fs.existsSync(file)).toBe(false);
    expect(cfg.models).toEqual(["keep-me"]);
    expect(listInstalled(dir)).toEqual([]);

    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("rm refuses while the model is loaded by a running runner", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "np-models-"));
    const file = path.join(dir, "acme-secure-8b.gguf");
    fs.writeFileSync(file, WEIGHTS);
    const cfg: HostConfig = { apiUrl: "http://127.0.0.1:1", models: ["acme-secure-8b"] };

    await expect(
      rm(cfg, "acme-secure-8b", { modelsDir: dir, loadedIds: async () => ["acme-secure-8b"] }),
    ).rejects.toBeInstanceOf(ModelInUseError);
    expect(fs.existsSync(file)).toBe(true);
    expect(cfg.models).toEqual(["acme-secure-8b"]);

    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("addAdvertisedModel is idempotent", () => {
    const cfg: HostConfig = { apiUrl: "http://127.0.0.1:1" };
    expect(addAdvertisedModel(cfg, "llama-3.2-1b-instruct")).toEqual(["llama-3.2-1b-instruct"]);
    expect(addAdvertisedModel(cfg, "llama-3.2-1b-instruct")).toEqual(["llama-3.2-1b-instruct"]);
  });

  it("ollama runner pull invokes ollama pull when the tag is missing", async () => {
    const prev = process.env.NEURONPOOL_RUNNER;
    process.env.NEURONPOOL_RUNNER = "ollama";
    const pulls: string[][] = [];
    const cfg: HostConfig = { apiUrl: "http://127.0.0.1:1", hostToken: "ht-neuronpool-x" };
    try {
      const result = await pull(cfg, "llama-3.2-1b-instruct", {
        ollamaTag: "llama3.2:1b",
        ollamaBaseUrl: "http://127.0.0.1:1",
        ollamaExec: (cmd, args) => {
          pulls.push([cmd, ...args]);
          return { status: 0, stdout: "pulled", stderr: "" };
        },
      });
      expect(result.path).toBe("ollama:llama3.2:1b");
      expect(cfg.models).toEqual(["llama-3.2-1b-instruct"]);
      expect(pulls).toEqual([["ollama", "pull", "llama3.2:1b"]]);
    } finally {
      if (prev === undefined) delete process.env.NEURONPOOL_RUNNER;
      else process.env.NEURONPOOL_RUNNER = prev;
    }
  });
});
