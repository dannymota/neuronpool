import { describe, expect, it } from "vitest";
import { creditAccount } from "../billing/metering";
import {
  jobLatency,
  jobPoint,
  writeJobPoint,
  type AnalyticsEngineWriter,
  type JobPoint,
} from "./metrics";
import { json, makeApp, signup } from "../test-helpers";
import type { Job } from "../types";

const NOW = 5_000_000;
const SECRET_PROMPT = "UNIQUE_PROMPT_BODY_SHOULD_NEVER_APPEAR";
const SECRET_RESPONSE = "UNIQUE_RESPONSE_BODY_SHOULD_NEVER_APPEAR";

function job(overrides: Partial<Job> = {}): Job {
  return {
    id: "job_1",
    buyer_account_id: "acct_1",
    host_id: "host_1",
    status: "completed",
    model: "neuronpool-tiny-chat",
    stream: 0,
    request_json: JSON.stringify({ messages: [{ role: "user", content: SECRET_PROMPT }] }),
    result_json: JSON.stringify({ choices: [{ message: { content: SECRET_RESPONSE } }] }),
    error: null,
    prompt_tokens: 4,
    completion_tokens: 8,
    gross_microusd: 1234,
    lease_expires_at: null,
    created_at: NOW - 1_000,
    updated_at: NOW - 800,
    started_at: NOW - 800,
    completed_at: NOW,
    ...overrides,
  };
}

class FakeAE implements AnalyticsEngineWriter {
  points: JobPoint[] = [];
  writeDataPoint(event: { indexes?: string[]; blobs?: (string | null)[]; doubles?: number[] }): void {
    this.points.push({
      indexes: [...(event.indexes ?? [])],
      blobs: (event.blobs ?? []).map((b) => b ?? ""),
      doubles: [...(event.doubles ?? [])],
    });
  }
}

describe("jobPoint shape", () => {
  it("emits blobs model/host/trust/channel/status and doubles ttft/tps/tokens/microusd", () => {
    const point = jobPoint(job(), { trust: "software", channel: "openrouter", ttft_ms: 800, tps: 10 });
    expect(point).toEqual({
      indexes: ["job_1"],
      blobs: ["neuronpool-tiny-chat", "host_1", "software", "openrouter", "completed"],
      doubles: [800, 10, 12, 1234],
    });
  });

  it("returns one point for failed jobs and none for in-flight states", () => {
    expect(jobPoint(job({ status: "failed" }))?.blobs[4]).toBe("failed");
    expect(jobPoint(job({ status: "queued" }))).toBeNull();
    expect(jobPoint(job({ status: "leased" }))).toBeNull();
    expect(jobPoint(job({ status: "running" }))).toBeNull();
  });

  it("never copies prompt or response text into the point", () => {
    const point = jobPoint(job(), { trust: "none", channel: "direct", ttft_ms: 1, tps: 1 });
    const raw = JSON.stringify(point);
    expect(raw).not.toContain(SECRET_PROMPT);
    expect(raw).not.toContain(SECRET_RESPONSE);
    expect(raw).not.toContain("request_json");
    expect(raw).not.toContain("result_json");
    expect(raw).not.toContain("messages");
  });
});

describe("writeJobPoint", () => {
  it("writes exactly one datapoint per terminal job to the fake binding", () => {
    const ae = new FakeAE();
    const completed = writeJobPoint(ae, job(), { trust: "software", channel: "direct", ttft_ms: 500, tps: 2 });
    const failed = writeJobPoint(ae, job({ id: "job_2", status: "failed" }), {
      trust: "none",
      channel: "poe",
      ttft_ms: 0,
      tps: 0,
    });
    expect(completed).not.toBeNull();
    expect(failed).not.toBeNull();
    expect(ae.points).toHaveLength(2);
    expect(ae.points[0]).toEqual(completed);
    expect(ae.points[1]?.blobs[4]).toBe("failed");
    expect(JSON.stringify(ae.points)).not.toContain(SECRET_PROMPT);
  });

  it("no-ops when the binding is missing but still returns the shape", () => {
    const point = writeJobPoint(undefined, job(), { ttft_ms: 10, tps: 1 });
    expect(point?.indexes).toEqual(["job_1"]);
  });
});

describe("jobLatency", () => {
  it("uses the lease/run window and skips a zero-elapsed sample", () => {
    expect(jobLatency(job(), NOW)).toEqual({ ttft_ms: 800, tps: 8 / 0.8 });
    expect(jobLatency(job({ started_at: NOW, completed_at: NOW, completion_tokens: 0 }), NOW)).toEqual({
      ttft_ms: null,
      tps: null,
    });
  });
});

describe("complete/fail write one AE point each", () => {
  async function linuxHost(
    app: ReturnType<typeof makeApp>["app"],
    env: ReturnType<typeof makeApp>["env"],
    cookie: string,
  ) {
    const tokenRes = await app.request(
      "/v1/host-tokens",
      { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } },
      env,
    );
    const token = (await json<{ token: string }>(tokenRes)).token;
    const reg = await app.request(
      "/v1/host/register",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ sell_idle: true, os: "linux", hostname: "box", runner: "llamacpp", models: ["neuronpool-tiny-chat"] }),
      },
      env,
    );
    const host = (await json<{ host: { id: string } }>(reg)).host;
    return { token, host };
  }

  async function leaseOne(
    app: ReturnType<typeof makeApp>["app"],
    env: ReturnType<typeof makeApp>["env"],
    auth: Record<string, string>,
    hostId: string,
  ): Promise<string> {
    for (let i = 0; i < 40; i++) {
      const leased = await json<{ job: { id: string } | null }>(
        await app.request("/v1/host/lease", { method: "POST", headers: auth, body: JSON.stringify({ host_id: hostId }) }, env),
      );
      if (leased.job?.id) return leased.job.id;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error("job was never leased");
  }

  it("records the expected blob/double shape on complete and on fail", async () => {
    const ae = new FakeAE();
    const { app, env, store } = makeApp({ now: () => NOW });
    const bound = { ...env, AE: ae };
    const { cookie, body } = await signup(app, bound, "metrics.a@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed", NOW);
    const { token, host } = await linuxHost(app, bound, cookie);
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const keyRes = await app.request(
      "/v1/api-keys",
      { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: "{}" },
      bound,
    );
    const apiKey = (await json<{ key: string }>(keyRes)).key;

    const pending = app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "neuronpool-tiny-chat",
          messages: [{ role: "user", content: SECRET_PROMPT }],
        }),
      },
      bound,
    );
    const jobId = await leaseOne(app, bound, auth, host.id);
    await app.request(
      `/v1/host/jobs/${jobId}/complete`,
      {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          result: { id: jobId, choices: [{ message: { role: "assistant", content: SECRET_RESPONSE } }] },
          usage: { prompt_tokens: 4, completion_tokens: 8 },
        }),
      },
      bound,
    );
    expect((await pending).status).toBe(200);

    const pendingFail = app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: "neuronpool-tiny-chat",
          messages: [{ role: "user", content: SECRET_PROMPT }],
        }),
      },
      bound,
    );
    const failId = await leaseOne(app, bound, auth, host.id);
    await app.request(
      `/v1/host/jobs/${failId}/fail`,
      { method: "POST", headers: auth, body: JSON.stringify({ error: "host_failed" }) },
      bound,
    );
    await pendingFail;

    const terminal = ae.points.filter((p) => p.blobs[4] === "completed" || p.blobs[4] === "failed");
    expect(terminal).toHaveLength(2);
    expect(terminal.map((p) => p.blobs[4]).sort()).toEqual(["completed", "failed"]);
    const done = terminal.find((p) => p.blobs[4] === "completed")!;
    expect(done.indexes).toEqual([jobId]);
    expect(done.blobs[0]).toBe("neuronpool-tiny-chat");
    expect(done.blobs[1]).toBe(host.id);
    expect(done.blobs[3]).toBe("direct");
    expect(done.doubles[2]).toBe(12);
    const dumped = JSON.stringify(ae.points);
    expect(dumped).not.toContain(SECRET_PROMPT);
    expect(dumped).not.toContain(SECRET_RESPONSE);
  });
});
