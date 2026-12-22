import { describe, expect, it } from "vitest";
import { json, makeApp, signup } from "../test-helpers";
import { DAY_MS, DISTRIBUTION_MIN_FLEET_HOSTS, DISTRIBUTION_MIN_JOBS, detectAnomalies, metricsFromRow, observeJob, rollMetrics, rowsFromObservations, runDistributionMonitor, STATS_SETTLE_MS, utcDay, zScore } from "./distribution";
import type { Host, HostStatsDaily, Job } from "../types";

const NOW = Date.UTC(2026, 8, 3, 12, 0, 0);
const DAY_START = utcDay(NOW);

function job(overrides: Partial<Job> = {}): Job {
  return {
    id: "job_1",
    buyer_account_id: "acct_1",
    host_id: "host_1",
    status: "completed",
    model: "neuronpool-tiny-chat",
    stream: 0,
    request_json: JSON.stringify({
      model: "neuronpool-tiny-chat",
      messages: [{ role: "user", content: "SECRET_PROMPT never store this" }],
    }),
    result_json: JSON.stringify({
      choices: [{ index: 0, message: { role: "assistant", content: "SECRET_RESULT never store this" }, finish_reason: "stop" }],
    }),
    error: null,
    prompt_tokens: 10,
    completion_tokens: 20,
    gross_microusd: 100,
    lease_expires_at: null,
    created_at: NOW,
    updated_at: NOW,
    completed_at: NOW,
    pool_id: null,
    billable: 1,
    ...overrides,
  };
}

function host(id: string, accountId: string): Host {
  return {
    id,
    account_id: accountId,
    os: "linux",
    hostname: id,
    runner: "llamacpp",
    models_json: '["neuronpool-tiny-chat"]',
    last_heartbeat_at: NOW,
    created_at: NOW - 2 * DAY_MS,
    updated_at: NOW,
  };
}

describe("utcDay", () => {
  it("buckets timestamps to UTC midnight", () => {
    expect(utcDay(NOW)).toBe(Date.UTC(2026, 8, 3));
    expect(utcDay(Date.UTC(2026, 8, 3, 23, 59, 59, 999))).toBe(Date.UTC(2026, 8, 3));
    expect(utcDay(Date.UTC(2026, 8, 4, 0, 0, 0))).toBe(Date.UTC(2026, 8, 4));
  });
});

describe("observeJob", () => {
  it("returns null for non-completed jobs or jobs without a host", () => {
    expect(observeJob(job({ status: "queued" }))).toBeNull();
    expect(observeJob(job({ host_id: null }))).toBeNull();
  });

  it("records completion length from tokens and never echoes prompt/response text", () => {
    const obs = observeJob(job())!;
    expect(obs).toMatchObject({
      host_id: "host_1",
      model: "neuronpool-tiny-chat",
      length: 20,
      refused: false,
      json_checked: false,
      json_failed: false,
      mean_logprob: null,
    });
    expect(JSON.stringify(obs)).not.toMatch(/SECRET_PROMPT|SECRET_RESULT|never store/);
  });

  it("flags content_filter finish_reason and OpenAI refusal field as refusals", () => {
    const filtered = observeJob(
      job({
        result_json: JSON.stringify({
          choices: [{ finish_reason: "content_filter", message: { role: "assistant", content: "SECRET_REFUSAL_BODY" } }],
        }),
      }),
    )!;
    expect(filtered.refused).toBe(true);
    expect(JSON.stringify(filtered)).not.toMatch(/SECRET_REFUSAL_BODY/);

    const field = observeJob(
      job({
        result_json: JSON.stringify({
          choices: [{ finish_reason: "stop", message: { role: "assistant", content: null, refusal: "SECRET_REFUSAL_FIELD" } }],
        }),
      }),
    )!;
    expect(field.refused).toBe(true);
    expect(JSON.stringify(field)).not.toMatch(/SECRET_REFUSAL_FIELD/);
  });

  it("checks JSON-parse failures only when response_format asks for JSON", () => {
    const notJson = observeJob(
      job({
        result_json: JSON.stringify({
          choices: [{ message: { content: "not json at all" }, finish_reason: "stop" }],
        }),
      }),
    )!;
    expect(notJson.json_checked).toBe(false);
    expect(notJson.json_failed).toBe(false);

    const failed = observeJob(
      job({
        request_json: JSON.stringify({
          model: "neuronpool-tiny-chat",
          messages: [{ role: "user", content: "SECRET_JSON_PROMPT" }],
          response_format: { type: "json_object" },
        }),
        result_json: JSON.stringify({
          choices: [{ message: { content: "not-json SECRET_BAD_JSON" }, finish_reason: "stop" }],
        }),
      }),
    )!;
    expect(failed.json_checked).toBe(true);
    expect(failed.json_failed).toBe(true);
    expect(JSON.stringify(failed)).not.toMatch(/SECRET_JSON_PROMPT|SECRET_BAD_JSON/);

    const ok = observeJob(
      job({
        request_json: JSON.stringify({ response_format: { type: "json_object" } }),
        result_json: JSON.stringify({
          choices: [{ message: { content: '{"ok":true}' }, finish_reason: "stop" }],
        }),
      }),
    )!;
    expect(ok.json_checked).toBe(true);
    expect(ok.json_failed).toBe(false);
  });

  it("computes mean logprob from token logprobs when present", () => {
    const obs = observeJob(
      job({
        result_json: JSON.stringify({
          choices: [
            {
              message: { content: "SECRET_LP" },
              logprobs: { content: [{ token: "a", logprob: -0.5 }, { token: "b", logprob: -1.5 }] },
            },
          ],
        }),
      }),
    )!;
    expect(obs.mean_logprob).toBeCloseTo(-1.0, 6);
    expect(JSON.stringify(obs)).not.toMatch(/SECRET_LP/);
  });

  it("skips content classification for sealed results (length still recorded)", () => {
    const obs = observeJob(
      job({
        completion_tokens: 7,
        result_json: JSON.stringify({ sealed: { v: 1, epk: "x", nonce: "y", ct: "SECRET_CIPHERTEXT" } }),
      }),
    )!;
    expect(obs.length).toBe(7);
    expect(obs.refused).toBe(false);
    expect(obs.json_checked).toBe(false);
    expect(obs.mean_logprob).toBeNull();
    expect(JSON.stringify(obs)).not.toMatch(/SECRET_CIPHERTEXT/);
  });
});

describe("rollMetrics / rowsFromObservations", () => {
  it("computes mean and variance of completion length plus rates", () => {
    const obs = [
      observeJob(job({ id: "a", completion_tokens: 10 }))!,
      observeJob(job({ id: "b", completion_tokens: 20 }))!,
      observeJob(job({ id: "c", completion_tokens: 30 }))!,
    ];
    const stats = rollMetrics(rowsFromObservations(obs, NOW));
    expect(stats.n_jobs).toBe(3);
    expect(stats.length_mean).toBeCloseTo(20, 6);
    expect(stats.length_variance).toBeCloseTo(100, 6);
    expect(stats.refusal_rate).toBe(0);
    expect(JSON.stringify(stats)).not.toMatch(/SECRET_/);

    const rows = rowsFromObservations(obs, NOW);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ host_id: "host_1", model: "neuronpool-tiny-chat", day: DAY_START, n_jobs: 3 });
    const metrics = metricsFromRow(rows[0]!);
    expect(metrics.length_mean).toBeCloseTo(20, 6);
    expect(metrics.length_variance).toBeCloseTo(100, 6);
  });
});

describe("zScore", () => {
  it("returns null when stddev is 0 or non-finite", () => {
    expect(zScore(1, 1, 0)).toBeNull();
    expect(zScore(1, 1, Number.NaN)).toBeNull();
  });

  it("is (value - mean) / stddev", () => {
    expect(zScore(10, 4, 2)).toBeCloseTo(3, 6);
    expect(zScore(0, 4, 2)).toBeCloseTo(-2, 6);
  });
});

describe("detectAnomalies", () => {
  function row(overrides: Partial<HostStatsDaily>): HostStatsDaily {
    return {
      host_id: "h",
      model: "neuronpool-tiny-chat",
      day: DAY_START,
      n_jobs: 10,
      length_sum: 1000,
      length_sum_sq: 100_000,
      refusal_n: 0,
      json_fail_n: 0,
      json_checked_n: 0,
      logprob_sum: 0,
      logprob_n: 0,
      canary_n: 0,
      canary_mismatch_n: 0,
      penalized: 0,
      updated_at: NOW,
      ...overrides,
    };
  }

  it("flags a length collapse against a same-model fleet", () => {
    const fleet = [
      row({ host_id: "good_1", length_sum: 1000, length_sum_sq: 100_000 }),
      row({ host_id: "good_2", length_sum: 1000, length_sum_sq: 100_000 }),
      row({ host_id: "good_3", length_sum: 1000, length_sum_sq: 100_000 }),
      row({ host_id: "bad", length_sum: 50, length_sum_sq: 250 }),
    ];
    const hits = detectAnomalies(fleet);
    expect(hits.some((a) => a.host_id === "bad" && a.kind === "length_collapse")).toBe(true);
    expect(hits.some((a) => a.host_id.startsWith("good_"))).toBe(false);
  });

  it("flags a refusal spike", () => {
    const fleet = [
      row({ host_id: "good_1" }),
      row({ host_id: "good_2" }),
      row({ host_id: "good_3" }),
      row({ host_id: "bad", refusal_n: 10 }),
    ];
    const hits = detectAnomalies(fleet);
    expect(hits.some((a) => a.host_id === "bad" && a.kind === "refusal_spike")).toBe(true);
  });

  it("flags JSON-parse-failure and canary-disagreement spikes", () => {
    const jsonFleet = [
      row({ host_id: "good_1", json_checked_n: 10, json_fail_n: 0 }),
      row({ host_id: "good_2", json_checked_n: 10, json_fail_n: 0 }),
      row({ host_id: "good_3", json_checked_n: 10, json_fail_n: 0 }),
      row({ host_id: "bad", json_checked_n: 10, json_fail_n: 10 }),
    ];
    expect(detectAnomalies(jsonFleet).some((a) => a.host_id === "bad" && a.kind === "json_fail_spike")).toBe(true);

    const canaryFleet = [
      row({ host_id: "good_1", canary_n: 10, canary_mismatch_n: 0 }),
      row({ host_id: "good_2", canary_n: 10, canary_mismatch_n: 0 }),
      row({ host_id: "good_3", canary_n: 10, canary_mismatch_n: 0 }),
      row({ host_id: "bad", canary_n: 10, canary_mismatch_n: 10 }),
    ];
    expect(detectAnomalies(canaryFleet).some((a) => a.host_id === "bad" && a.kind === "canary_disagreement")).toBe(true);
  });

  it("flags mean-logprob collapse when logprobs are present", () => {
    const fleet = [
      row({ host_id: "good_1", logprob_n: 10, logprob_sum: -5 }),
      row({ host_id: "good_2", logprob_n: 10, logprob_sum: -5 }),
      row({ host_id: "good_3", logprob_n: 10, logprob_sum: -5 }),
      row({ host_id: "bad", logprob_n: 10, logprob_sum: -80 }),
    ];
    expect(detectAnomalies(fleet).some((a) => a.host_id === "bad" && a.kind === "logprob_collapse")).toBe(true);
  });

  it("does not alert when the fleet is too small or n_jobs is below the floor", () => {
    expect(DISTRIBUTION_MIN_FLEET_HOSTS).toBeGreaterThanOrEqual(3);
    expect(DISTRIBUTION_MIN_JOBS).toBeGreaterThanOrEqual(5);
    const tinyFleet = [row({ host_id: "only", refusal_n: 10 }), row({ host_id: "peer" })];
    expect(detectAnomalies(tinyFleet)).toEqual([]);

    const lowN = [
      row({ host_id: "good_1" }),
      row({ host_id: "good_2" }),
      row({ host_id: "good_3" }),
      row({ host_id: "bad", n_jobs: 1, length_sum: 1, length_sum_sq: 1, refusal_n: 1 }),
    ];
    expect(detectAnomalies(lowN).filter((a) => a.host_id === "bad")).toEqual([]);
  });
});

describe("GET /v1/hosts/:id/distribution", () => {
  it("503s when OPS_KEY is unconfigured", async () => {
    const { app, env } = makeApp({ now: () => NOW });
    const res = await app.request("/v1/hosts/host_1/distribution", {}, env);
    expect(res.status).toBe(503);
    expect(await json(res)).toMatchObject({ error: "ops_unconfigured" });
  });

  it("401s on a missing or wrong bearer", async () => {
    const { app, env } = makeApp({ now: () => NOW });
    env.OPS_KEY = "ops-secret";
    const missing = await app.request("/v1/hosts/host_1/distribution", {}, env);
    expect(missing.status).toBe(401);
    const wrong = await app.request("/v1/hosts/host_1/distribution", { headers: { Authorization: "Bearer nope" } }, env);
    expect(wrong.status).toBe(401);
  });

  it("returns aggregate stats for a host and never echoes job text", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    env.OPS_KEY = "ops-secret";
    const { body } = await signup(app, env, "dist-ops@example.com");
    await store.upsertHost(host("host_ops", body.account.id));
    await store.createJob(
      job({
        id: "job_ops",
        buyer_account_id: body.account.id,
        host_id: "host_ops",
        result_json: JSON.stringify({
          choices: [{ message: { content: "SECRET_OPS_RESULT" }, finish_reason: "stop" }],
        }),
      }),
    );
    await runDistributionMonitor({ store, now: NOW + STATS_SETTLE_MS + 60_000 });

    const res = await app.request(
      "/v1/hosts/host_ops/distribution",
      { headers: { Authorization: "Bearer ops-secret" } },
      env,
    );
    expect(res.status).toBe(200);
    const payload = await json<{
      host_id: string;
      days: Array<Record<string, unknown>>;
      rolling: Record<string, unknown>;
    }>(res);
    expect(payload.host_id).toBe("host_ops");
    expect(payload.days.length).toBeGreaterThan(0);
    expect(payload.days[0]).toMatchObject({ n_jobs: 1, model: "neuronpool-tiny-chat" });
    expect(payload.rolling).toMatchObject({ n_jobs: 1 });
    expect(JSON.stringify(payload)).not.toMatch(/SECRET_OPS_RESULT|SECRET_PROMPT/);
  });

  it("404s for an unknown host", async () => {
    const { app, env } = makeApp({ now: () => NOW });
    env.OPS_KEY = "ops-secret";
    const res = await app.request(
      "/v1/hosts/missing/distribution",
      { headers: { Authorization: "Bearer ops-secret" } },
      env,
    );
    expect(res.status).toBe(404);
  });
});
