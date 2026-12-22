import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BLOCKED_LOG_FIELDS, jobIdFromPath, log } from "./log";
import { makeApp } from "./test-helpers";

const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)));

const FORBIDDEN = ["messages", "content", "request_json"] as const;

const CONSOLE_CALL =
  /console\.(?:log|info|warn|error|debug)\s*\((?:[^;()]|\([^;()]*\))*\)/g;

function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

export function findPromptLogViolations(source: string): string[] {
  const body = stripComments(source);
  const hits: string[] = [];
  for (const match of body.matchAll(CONSOLE_CALL)) {
    const call = match[0] ?? "";
    for (const word of FORBIDDEN) {
      if (new RegExp(`\\b${word}\\b`).test(call)) hits.push(call.replace(/\s+/g, " ").trim());
    }
  }
  return [...new Set(hits)];
}

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...walkTsFiles(full));
      continue;
    }
    if (!name.endsWith(".ts")) continue;
    if (name.endsWith(".test.ts") || name.endsWith(".d.ts")) continue;
    out.push(full);
  }
  return out;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("log() helper", () => {
  it("emits one JSON line with ids, counts, and durations — never bodies", () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    log("info", "job.complete", {
      request_id: "req_1",
      account_id: "acct_1",
      host_id: "host_1",
      job_id: "job_1",
      model: "neuronpool-tiny-chat",
      latency_ms: 42,
      status: "completed",
      tokens: 12,
    });
    expect(lines).toHaveLength(1);
    const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(parsed.level).toBe("info");
    expect(parsed.event).toBe("job.complete");
    expect(parsed.request_id).toBe("req_1");
    expect(parsed.account_id).toBe("acct_1");
    expect(parsed.host_id).toBe("host_1");
    expect(parsed.job_id).toBe("job_1");
    expect(parsed.model).toBe("neuronpool-tiny-chat");
    expect(parsed.latency_ms).toBe(42);
    expect(parsed.status).toBe("completed");
    expect(parsed.tokens).toBe(12);
    expect(typeof parsed.ts).toBe("number");
    const raw = lines[0]!;
    for (const word of FORBIDDEN) expect(raw).not.toContain(word);
  });

  it("drops prompt/response fields and non-allowlisted keys at runtime", () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    log("warn", "job.fail", {
      job_id: "job_x",
      status: "failed",
      prompt: "do not log this prompt",
      response: "do not log this completion",
      messages: [{ role: "user", content: "hi" }],
      content: "secret body",
      request_json: '{"messages":[]}',
      result_json: '{"choices":[]}',
      password: "hunter2",
      leftover: "nope",
    });
    const parsed = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(parsed.job_id).toBe("job_x");
    expect(parsed.status).toBe("failed");
    expect(parsed.prompt).toBeUndefined();
    expect(parsed.response).toBeUndefined();
    expect(parsed.messages).toBeUndefined();
    expect(parsed.content).toBeUndefined();
    expect(parsed.request_json).toBeUndefined();
    expect(parsed.result_json).toBeUndefined();
    expect(parsed.password).toBeUndefined();
    expect(parsed.leftover).toBeUndefined();
    const raw = lines[0]!;
    expect(raw).not.toContain("do not log this prompt");
    expect(raw).not.toContain("do not log this completion");
    expect(raw).not.toContain("secret body");
    expect(raw).not.toContain("hunter2");
    for (const key of BLOCKED_LOG_FIELDS) expect(parsed).not.toHaveProperty(key);
  });

  it("extracts a job id from the host-protocol path", () => {
    expect(jobIdFromPath("/v1/host/jobs/abc/complete")).toBe("abc");
    expect(jobIdFromPath("/v1/host/jobs/abc/fail")).toBe("abc");
    expect(jobIdFromPath("/v1/chat/completions")).toBeUndefined();
    expect(jobIdFromPath("/health")).toBeUndefined();
  });
});

describe("no-prompt-logs CI guard", () => {
  it("fails on a deliberate console.* violation", () => {
    const violating = `
      function dump(job: { request_json: string; content: string }) {
        console.log(job.request_json);
        console.info(job.messages);
        console.error({ content: job.content });
      }
    `;
    const hits = findPromptLogViolations(violating);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.some((h) => h.includes("request_json"))).toBe(true);
  });

  it("does not flag structured log() or an opaque console.log(line)", () => {
    expect(findPromptLogViolations(`console.log(JSON.stringify(line));`)).toEqual([]);
    expect(findPromptLogViolations(`console.log(line);`)).toEqual([]);
    expect(findPromptLogViolations(`const content = body.content;\nconsole.log(id);`)).toEqual([]);
  });

  it("apps/coordinator/src production files never console.* prompt or request bodies", () => {
    const files = walkTsFiles(SRC_ROOT);
    expect(files.length).toBeGreaterThan(10);
    const violations: string[] = [];
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      for (const hit of findPromptLogViolations(source)) {
        violations.push(`${path.relative(SRC_ROOT, file)}: ${hit}`);
      }
    }
    expect(violations).toEqual([]);
  });
});

describe("request path structured logs", () => {
  it("logs host job complete/fail requests with ids/status/latency and no body fields", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    const { app, env } = makeApp({ now: () => 5_000_000 });
    const res = await app.request(
      "/v1/host/jobs/job_guard/complete",
      { method: "POST", headers: { "cf-ray": "ray-test-1", "Content-Type": "application/json" }, body: "{}" },
      env,
    );
    expect(res.status).toBe(401);
    const parsed = lines.map((l) => JSON.parse(l) as Record<string, unknown>).find((row) => row.event === "request");
    expect(parsed).toMatchObject({
      level: "info",
      event: "request",
      request_id: "ray-test-1",
      method: "POST",
      path: "/v1/host/jobs/job_guard/complete",
      status_code: 401,
      job_id: "job_guard",
    });
    expect(typeof parsed!.latency_ms).toBe("number");
    const raw = JSON.stringify(parsed);
    for (const word of FORBIDDEN) expect(raw).not.toContain(`"${word}"`);
  });
});
