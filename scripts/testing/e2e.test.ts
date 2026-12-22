import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  chatCompletionResult,
  createMemoryTransport,
  isFirstContentToken,
  isSealedRequest,
  logTail,
  openLeasedRequest,
  parseArgs,
  parseSseContent,
  runE2e,
} from "./e2e.ts";
import { sealString } from "@neuronpool/shared";
import { x25519 } from "@noble/curves/ed25519.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

describe("e2e helpers", () => {
  it("parses CLI flags", () => {
    const args = parseArgs(["--api", "http://127.0.0.1:9999", "--in-process"]);
    expect(args.api).toBe("http://127.0.0.1:9999");
    expect(args.inProcess).toBe(true);
    expect(args.start).toBe(true);
    expect(args.persistTo).toBeUndefined();
    expect(parseArgs(["--no-start", "--persist-to", ".wrangler/audit-state"]).persistTo).toBe(".wrangler/audit-state");
  });

  it("detects a sealed lease request", () => {
    const priv = x25519.utils.randomSecretKey();
    const pub = Buffer.from(x25519.getPublicKey(priv)).toString("base64");
    const sealed = sealString(pub, JSON.stringify({ model: "neuronpool-tiny-chat", messages: [] }));
    expect(isSealedRequest({ sealed, coordinator_epk: pub })).toBe(true);
    expect(isSealedRequest({ model: "neuronpool-tiny-chat" })).toBe(false);
    const opened = openLeasedRequest({ sealed, coordinator_epk: pub }, priv);
    expect(opened.sealed).toBe(true);
    expect(opened.coordinatorEpk).toBe(pub);
    expect(opened.request).toMatchObject({ model: "neuronpool-tiny-chat" });
  });

  it("parses SSE content tokens and [DONE]", () => {
    const text = [
      ": ping",
      "",
      'data: {"choices":[{"delta":{"content":"hello"}}]}',
      "",
      'data: {"choices":[{"delta":{"content":"!"}}]}',
      "",
      "data: [DONE]",
      "",
    ].join("\n");
    expect(parseSseContent(text)).toEqual({ tokens: ["hello", "!"], done: true });
    expect(isFirstContentToken('data: {"choices":[{"delta":{"content":"hello"}}]}')).toBe(true);
    expect(isFirstContentToken(": ping")).toBe(false);
  });

  it("builds an OpenAI-shaped completion", () => {
    const result = chatCompletionResult("job_1", "neuronpool-tiny-chat", "ok");
    expect(result.choices[0]?.message.content).toBe("ok");
    expect(result.usage.total_tokens).toBe(6);
  });

  it("tails coordinator logs", () => {
    const lines = Array.from({ length: 100 }, (_, i) => `line-${i}`).join("\n");
    const tail = logTail(lines, 3);
    expect(tail).toBe("line-97\nline-98\nline-99");
  });
});

describe("e2e in-process loop", () => {
  beforeEach(() => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("signup → key → sealed host → stream → settle, then a free pool job", async () => {
    const transport = await createMemoryTransport();
    const result = await runE2e(transport);
    expect(result.ok).toBe(true);
    expect(result.publicSealed).toBe(true);
    expect(result.usageJobs).toBeGreaterThanOrEqual(1);
    expect(result.spend).toBeGreaterThan(0);
    expect(result.poolId.length).toBeGreaterThan(0);
    expect(result.ledgerReasons).toContain("credit_pack");
    expect(result.ledgerReasons).toContain("inference");
  }, 20_000);
});
