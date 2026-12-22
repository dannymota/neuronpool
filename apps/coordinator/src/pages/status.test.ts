import { describe, expect, it } from "vitest";
import { createApp } from "../app";
import { MemoryJobHub } from "../jobs/job-hub";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import { makeApp, signup, testEnv } from "../test-helpers";
import type { Bindings, Host, Job } from "../types";
import {
  parseIncidents,
  type StatusIncident,
} from "./status";

const NOW = 1_700_000_000_000;
const MODEL = "llama-3.1-8b-instruct";

class FakeR2 {
  constructor(readonly objects: Record<string, string> = {}) {}
  async get(key: string): Promise<{ text(): Promise<string> } | null> {
    const value = this.objects[key];
    if (value === undefined) return null;
    return { text: async () => value };
  }
}

const THROWING_R2 = {
  get() {
    throw new Error("r2 down");
  },
} as unknown as Bindings["LOGPROBS"];

function host(overrides: Partial<Host> & { id: string; account_id: string }): Host {
  return {
    os: "linux",
    hostname: `box-${overrides.id}`,
    runner: "llamacpp",
    models_json: JSON.stringify([MODEL]),
    last_heartbeat_at: NOW,
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  } as Host;
}

async function completedJob(
  store: MemoryNeuronpoolStore,
  overrides: { id: string; accountId: string; model: string; createdAt: number; latencyMs: number },
): Promise<void> {
  const job: Job = {
    id: overrides.id,
    buyer_account_id: overrides.accountId,
    host_id: null,
    status: "completed",
    model: overrides.model,
    stream: 0,
    request_json: "{}",
    result_json: null,
    error: null,
    prompt_tokens: 1,
    completion_tokens: 1,
    gross_microusd: 100,
    lease_expires_at: null,
    created_at: overrides.createdAt,
    updated_at: overrides.createdAt + overrides.latencyMs,
    completed_at: overrides.createdAt + overrides.latencyMs,
  };
  await store.createJob(job);
}

describe("parseIncidents", () => {
  it("parses a JSON incident list", () => {
    const parsed = parseIncidents(
      JSON.stringify({
        incidents: [
          {
            title: "API latency",
            status: "investigating",
            started_at: "2026-09-01T00:00:00.000Z",
            body: "Looking into elevated latency.",
          },
        ],
      }),
      "incidents.json",
    );
    expect(parsed).toHaveLength(1);
    expect(parsed[0]!.title).toBe("API latency");
    expect(parsed[0]!.status).toBe("investigating");
    expect(parsed[0]!.started_at).toBe(Date.parse("2026-09-01T00:00:00.000Z"));
    expect(parsed[0]!.resolved_at).toBeNull();
    expect(parsed[0]!.body).toContain("elevated latency");
  });

  it("parses markdown incidents separated by headings", () => {
    const parsed = parseIncidents(
      `# Elevated error rate
status: resolved
started: 2026-08-01T00:00:00.000Z
resolved: 2026-08-01T04:00:00.000Z

We rolled back the bad deploy.

## Current blip
status: monitoring
started: 2026-09-01T12:00:00.000Z

Watching a brief spike.
`,
      "incidents.md",
    );
    expect(parsed.map((i) => i.title)).toEqual(["Elevated error rate", "Current blip"]);
    expect(parsed[0]!.status).toBe("resolved");
    expect(parsed[0]!.resolved_at).toBe(Date.parse("2026-08-01T04:00:00.000Z"));
    expect(parsed[1]!.status).toBe("monitoring");
    expect(parsed[1]!.resolved_at).toBeNull();
  });

  it("returns an empty list for empty or unparseable input", () => {
    expect(parseIncidents("", "incidents.md")).toEqual([]);
    expect(parseIncidents("   ", "incidents.json")).toEqual([]);
    expect(parseIncidents("{not json", "incidents.json")).toEqual([]);
  });
});

describe("GET /status", () => {
  it("is public: 200 HTML with no auth, cache-friendly", async () => {
    const { app, env } = makeApp({ now: () => NOW });
    const res = await app.request("/status", {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type") ?? "").toMatch(/text\/html/);
    expect(res.headers.get("cache-control")).toBe("public, max-age=60");
    const html = await res.text();
    expect(html).toContain("<!doctype html>");
    expect(html).toContain("Status");
  });

  it("does not require a session even when other pages would redirect", async () => {
    const store = new MemoryNeuronpoolStore();
    const jobs = new MemoryJobHub();
    const app = createApp({ store, jobs, now: () => NOW });
    const env = testEnv();
    const res = await app.request("/status", {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
  });

  it("with no incidents and no hosts online, says the network can't serve instead of 'operational'", async () => {
    const { app, env } = makeApp({ now: () => NOW });
    env.LOGPROBS = new FakeR2() as unknown as Bindings["LOGPROBS"];
    const res = await app.request("/status", {}, env);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Pools Operational");
    expect(html).not.toContain("All Systems Operational");
  });

  it("never crashes when the R2 binding is missing or throws", async () => {
    const { app, env } = makeApp({ now: () => NOW });
    const missing = await app.request("/status", {}, env);
    expect(missing.status).toBe(200);

    env.LOGPROBS = THROWING_R2;
    const thrown = await app.request("/status", {}, env);
    expect(thrown.status).toBe(200);
  });

  it("renders per-model availability and success rates from the existing model stats", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const { body: acct } = await signup(app, env, "status.owner@example.com");
    await store.upsertHost(
      host({ id: "host_ok", account_id: acct.account.id, models_json: JSON.stringify([MODEL]) }),
    );
    await completedJob(store, {
      id: "j1",
      accountId: acct.account.id,
      model: MODEL,
      createdAt: NOW - 1_000,
      latencyMs: 120,
    });
    await completedJob(store, {
      id: "j2",
      accountId: acct.account.id,
      model: MODEL,
      createdAt: NOW - 2_000,
      latencyMs: 180,
    });
    await store.createJob({
      id: "j_fail",
      buyer_account_id: acct.account.id,
      host_id: null,
      status: "failed",
      model: MODEL,
      stream: 0,
      request_json: JSON.stringify({ messages: [{ role: "user", content: "SECRET_PROMPT" }] }),
      result_json: JSON.stringify({ choices: [{ message: { content: "SECRET_RESULT" } }] }),
      error: "boom",
      prompt_tokens: 0,
      completion_tokens: 0,
      gross_microusd: null,
      lease_expires_at: null,
      created_at: NOW - 1_500,
      updated_at: NOW,
      completed_at: null,
    });

    const res = await app.request("/status", {}, env);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain(MODEL);
    expect(html).toContain("<table");
    expect(html).toMatch(/66\.7%/);
    expect(html).not.toContain("SECRET_PROMPT");
    expect(html).not.toContain("SECRET_RESULT");
    expect(html).not.toContain("host_ok");
    expect(html).not.toContain(acct.account.id);
    expect(html).not.toContain("status.owner@example.com");
  });

  it("renders current and past incidents from incidents.md in R2", async () => {
    const { app, env } = makeApp({ now: () => NOW });
    env.LOGPROBS = new FakeR2({
      "incidents.md": `# API outage
status: investigating
started: 2026-09-01T10:00:00.000Z

Gateway timeouts in one region.

---

## Brief blip last week
status: resolved
started: 2026-08-20T00:00:00.000Z
resolved: 2026-08-20T01:00:00.000Z

Recovered after a host restart.
`,
    }) as unknown as Bindings["LOGPROBS"];

    const res = await app.request("/status", {}, env);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).not.toContain("All Systems Operational");
    expect(html).toContain("API outage");
    expect(html).toContain("Gateway timeouts in one region.");
    expect(html).toContain("Brief blip last week");
    expect(html).not.toMatch(/>investigating</);
    expect(html).not.toMatch(/>resolved</);
  });

  it("renders JSON incidents from incidents.json when markdown is absent", async () => {
    const { app, env } = makeApp({ now: () => NOW });
    const incidents: StatusIncident[] = [
      {
        title: "Partial degradation",
        status: "identified",
        started_at: Date.parse("2026-09-02T00:00:00.000Z"),
        resolved_at: null,
        body: "One model family is slow.",
      },
    ];
    env.LOGPROBS = new FakeR2({
      "incidents.json": JSON.stringify({ incidents }),
    }) as unknown as Bindings["LOGPROBS"];
    const html = await (await app.request("/status", {}, env)).text();
    expect(html).toContain("Partial degradation");
    expect(html).toContain("One model family is slow.");
    expect(html).not.toMatch(/>identified</);
  });
});
