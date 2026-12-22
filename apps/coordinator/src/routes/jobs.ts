import { filesFor } from "../files";
import { dropVideoAsk, moveVideo } from "../jobs/videos";
import { COORDINATOR_ID, LEASE_MS, isSealedEnvelope, type SealedEnvelope } from "@neuronpool/shared";
import { authorizeHostJob, readBody, safeJson, textOf, type App, type AppDeps } from "../http";
import { log } from "../log";
import { settleJob } from "../billing/metering";
import { fairCounts, usedCounts, withCounts, withinMost } from "../billing/token-count";
import { jobLatency, writeJobPoint } from "../network/metrics";
import { tokensPerSecond } from "../hosts/reputation";
import { ANSWER_STOP_MS } from "../jobs/job-hub";
import { answerSample } from "../jobs/answer-sample";
import { completeShadowProbe, failShadowProbe, sampleAnswer } from "../jobs/shadow";
import { creditSuccess } from "../hosts/reputation";
import { measureAnswer } from "../jobs/speed";
import { extractCompleteCommitment } from "../jobs/verify";
import type { Host, Job } from "../types";

function openaiCompletion(id: string, model: string, content: string, prompt: number, completion: number) {
  return {
    id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion },
  };
}

const MAX_REPORTED_COUNT = 10_000_000;

export function reportedCount(value: unknown): number {
  const n = typeof value === "string" && value.trim() !== "" ? Number(value) : typeof value === "number" ? value : 0;
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(Math.floor(n), MAX_REPORTED_COUNT);
}

export const STORED_ANSWER_MOST = 600_000;

export function storedAnswer(answer: string): string {
  const fits = answer.length * 3 <= STORED_ANSWER_MOST || new TextEncoder().encode(answer).byteLength <= STORED_ANSWER_MOST;
  return fits ? answer : JSON.stringify({ omitted: "too_large", characters: answer.length });
}

async function emitJobObservability(input: {
  ae: { writeDataPoint(event: { indexes?: string[]; blobs?: (string | null)[]; doubles?: number[] }): void } | undefined;
  store: { listApiKeys(accountId: string): Promise<Array<{ id: string; channel?: string | null }>> };
  job: Job;
  host: Host | null | undefined;
  now: number;
  requestId?: string;
}): Promise<void> {
  try {
    const latency = jobLatency(input.job, input.now);
    const keys = input.job.key_id ? await input.store.listApiKeys(input.job.buyer_account_id) : [];
    const channel = keys.find((key) => key.id === input.job.key_id)?.channel ?? "direct";
    log("info", input.job.status === "completed" ? "job.complete" : "job.fail", {
      request_id: input.requestId,
      account_id: input.job.buyer_account_id,
      host_id: input.job.host_id,
      job_id: input.job.id,
      model: input.job.model,
      latency_ms: latency.ttft_ms,
      status: input.job.status,
      tokens: (input.job.prompt_tokens ?? 0) + (input.job.completion_tokens ?? 0),
      microusd: input.job.gross_microusd,
    });
    writeJobPoint(input.ae, input.job, {
      trust: input.host?.trust_level ?? "none",
      channel,
      ttft_ms: latency.ttft_ms,
      tps: latency.tps,
    });
  } catch {
  }
}

export function registerJobsRoutes(app: App, deps: AppDeps) {
  app.post("/v1/host/jobs/:id/start", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const authz = await authorizeHostJob(c, now);
    if ("error" in authz) return c.json({ error: authz.error }, authz.status);
    const started = await c.get("store").updateJob(authz.job.id, { status: "running", lease_expires_at: now + LEASE_MS}, now, { heldBy: authz.host.id });
    if (!started) return c.json({ error: "bad_status" }, 409);
    return c.json({ coordinator_id: COORDINATOR_ID, ok: true });
  });

  app.get("/v1/host/jobs/:id/line", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const jobs = c.get("jobs");
    const authz = await authorizeHostJob(c, now);
    if ("error" in authz) return c.json({ error: authz.error }, authz.status);
    if (c.req.header("Upgrade") !== "websocket" || !jobs.connect) return c.json({ error: "upgrade_required" }, 426);
    const { job, host } = authz;
    if (job.status === "leased") {
      const started = await c.get("store").updateJob(job.id, { status: "running", lease_expires_at: now + LEASE_MS }, now, { heldBy: host.id });
      if (!started) return c.json({ error: "bad_status" }, 409);
    }
    const free = job.billable === 0;
    return jobs.connect(job.id, c.req.raw, { job: job.id, host: host.id, attempt: job.attempt ?? 0, counts: free || job.stream !== 1, stopAt: job.created_at + ANSWER_STOP_MS });
  });

  app.post("/v1/host/jobs/:id/push", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const authz = await authorizeHostJob(c, now);
    if ("error" in authz) return c.json({ error: authz.error }, authz.status);
    const body = await readBody(c);
    const progress = authz.job.kind === "video" ? Math.min(99, reportedCount(body.progress)) : 0;
    if (progress > (authz.job.progress ?? 0)) await c.get("store").updateJob(authz.job.id, { progress }, now, { heldBy: authz.host.id });
    const piece = typeof body.piece === "number" && Number.isSafeInteger(body.piece) && body.piece >= 0 ? body.piece : undefined;
    const { unread, first } = isSealedEnvelope(body.sealed)
      ? await c.get("jobs").push(authz.job.id, "", body.sealed as SealedEnvelope, authz.job.attempt ?? 0, piece)
      : await c.get("jobs").push(authz.job.id, textOf(body, "content"), undefined, authz.job.attempt ?? 0, piece);
    if (first) await c.get("store").recordFirstWords(authz.job.id, now);
    if (authz.job.status === "running" && (authz.job.lease_expires_at ?? 0) < now + LEASE_MS / 2) await c.get("store").renewLease(authz.job.id, authz.host.id, now + LEASE_MS);
    const stop = unread || ((authz.job.kind ?? "chat") === "chat" && now >= authz.job.created_at + ANSWER_STOP_MS);
    return c.json({ coordinator_id: COORDINATOR_ID, ok: true, ...(stop ? { stop: true } : {}) });
  });

  app.post("/v1/host/jobs/:id/complete", async (c) => {
    const authz = await authorizeHostJob(c, deps.now?.() ?? Date.now(), true);
    if ("error" in authz) return c.json({ error: authz.error }, authz.status);
    const body = await readBody(c);
    const now = deps.now?.() ?? Date.now();
    const usage = (body.usage ?? {}) as { prompt_tokens?: unknown; completion_tokens?: unknown; media_units?: unknown };
    const pieces = reportedCount(body.pieces);
    const told = { prompt: reportedCount(usage.prompt_tokens ?? body.prompt_tokens), completion: reportedCount(usage.completion_tokens ?? body.completion_tokens) };
    const sealed = isSealedEnvelope(body.sealed) ? (body.sealed as SealedEnvelope) : null;
    const kind = authz.job.kind ?? "chat";
    const readCounts = () => {
      const asked = (safeJson(authz.job.request_json) ?? {}) as object;
      const answer = body.result ?? { choices: [{ message: { content: body.content } }] };
      const fair = fairCounts(asked, answer, null, told);
      return authz.job.billable === 0 ? usedCounts(asked, answer, null, fair) : fair;
    };
    const { prompt: promptTokens, completion: completionTokens } = kind !== "chat" ? { prompt: 0, completion: 0 } : sealed ? withinMost(told, authz.job) : readCounts();
    const mostUnits = authz.job.media_units ?? null;
    const madeUnits = reportedCount(usage.media_units ?? (kind === "image" ? told.completion : told.prompt));
    const mediaUnits = kind === "image" || kind === "stt" ? Math.min(madeUnits, mostUnits ?? Infinity) : mostUnits;
    const result = body.result as { choices?: Array<{ message?: { content?: string } }> } | undefined;
    const resultJson = storedAnswer(sealed ? JSON.stringify({ sealed }) : JSON.stringify(body.result ?? body));
    const commitment = extractCompleteCommitment(body);
    const deliver = async () => {
      if (sealed) return c.get("jobs").complete(authz.job.id, undefined, sealed, pieces, authz.job.attempt ?? 0, told);
      const openai =
        (kind === "chat" && body.result ? withCounts(body.result, { prompt: promptTokens, completion: completionTokens }) : body.result) ??
        openaiCompletion(
          authz.job.id,
          authz.job.model,
          String(body.content ?? result?.choices?.[0]?.message?.content ?? ""),
          promptTokens,
          completionTokens,
        );
      const payload =
        openai && typeof openai === "object" && !Array.isArray(openai)
          ? { ...(openai as Record<string, unknown>), ...("created" in openai ? { created: Math.floor(now / 1000) } : {}), ...(commitment ? { commitment } : {}) }
          : openai;
      return c.get("jobs").complete(authz.job.id, payload, undefined, pieces, authz.job.attempt ?? 0);
    };
    const updated = await c.get("store").updateJob(
      authz.job.id,
      {
        status: "completed",
        result_json: resultJson,
        prompt_tokens: promptTokens,
        completion_tokens: completionTokens,
        completed_at: now,
        ...(mediaUnits != null ? { media_units: mediaUnits } : {}),
        ...(commitment ? { commitment } : {}),
      },
      now,
      { heldBy: authz.host.id },
    );
    if (!updated) {
      if (authz.job.status !== "completed" || authz.job.host_id !== authz.host.id) return c.json({ error: "bad_status" }, 409);
      await deliver();
      return c.json({ coordinator_id: COORDINATOR_ID, ok: true });
    }
    try {
      await settleJob(c.get("store"), updated, now, authz.host);
    } catch (err) {
      log("error", "job.settle_failed", { job_id: updated.id, error: err instanceof Error ? err.message : String(err) });
    }
    const delivery = deliver();
    delivery.catch(() => null);
    if (kind === "video") await dropVideoAsk(filesFor(deps, c.env), updated.id);
    if (!sealed && kind === "chat") await measureAnswer(c.get("store"), updated.id, body.result ?? { choices: [{ message: { content: body.content } }] }, null, now);
    const seen = emitJobObservability({
      ae: c.env.AE,
      store: c.get("store"),
      job: updated,
      host: authz.host,
      now,
      requestId: c.get("request_id"),
    });
    const checks = { env: c.env, kv: c.env.STATS_KV };
    try {
      const test = (updated.billable ?? 1) === 0 ? await completeShadowProbe({ store: c.get("store"), kv: c.env.CANARY_KV, job: updated, body, now, notify: checks }) : null;
      if (!test) {
        await sampleAnswer({ store: c.get("store"), kv: c.env.CANARY_KV, job: updated, host: authz.host, now, rate: answerSample.rate });
        if (updated.pool_id == null && (updated.billable ?? 1) === 1) await creditSuccess(c.get("store"), authz.host, updated, now);
      }
    } catch {
    }
    await seen;
    await delivery;
    return c.json({ coordinator_id: COORDINATOR_ID, ok: true });
  });

  app.post("/v1/host/jobs/:id/fail", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const authz = await authorizeHostJob(c, now);
    if ("error" in authz) return c.json({ error: authz.error }, authz.status);
    const body = await readBody(c);
    const reason = (textOf(body, "error") || "host_failed").slice(0, 120);
    const updated = await c.get("store").updateJob(
      authz.job.id,
      { status: "failed", error: reason, completed_at: now },
      now,
      { heldBy: authz.host.id },
    );
    if (!updated) return c.json({ error: "bad_status" }, 409);
    if (await moveVideo({ store: c.get("store"), files: filesFor(deps, c.env), ring: c.get("ring"), now }, updated)) return c.json({ coordinator_id: COORDINATOR_ID, ok: true });
    try {
      await failShadowProbe({ store: c.get("store"), job: updated, now, notify: { env: c.env, kv: c.env.STATS_KV } });
    } catch {
    }
    await emitJobObservability({
      ae: c.env.AE,
      store: c.get("store"),
      job: updated,
      host: authz.host,
      now,
      requestId: c.get("request_id"),
    });
    await c.get("jobs").fail(authz.job.id, reason);
    return c.json({ coordinator_id: COORDINATOR_ID, ok: true });
  });
}
