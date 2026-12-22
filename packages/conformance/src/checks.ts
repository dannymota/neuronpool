import {
  HEARTBEAT_INTERVAL_MS,
  HOST_TOKEN_PREFIXES,
  JOB_WAIT_MS,
  LEASE_MS,
  OFFLINE_AFTER_MS,
  PHASE0_MODEL_ID,
  type HostOs,
  type RunnerId,
} from "@neuronpool/shared";

export type Fetcher = (path: string, init?: RequestInit) => Promise<Response>;

export type CheckStatus = "pass" | "fail" | "skip";

export interface CheckResult {
  name: string;
  status: CheckStatus;
  detail: string;
}

export interface ConformanceOptions {
  fetch: Fetcher;
  hostToken: string;
  apiKey?: string;
  route?: "self" | "public";
  os?: HostOs;
  runner?: RunnerId;
  models?: string[];
  hostname?: string;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  leaseAttempts?: number;
  leaseDelayMs?: number;
}

export class SkipCheck extends Error {}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function attempt(name: string, fn: () => Promise<string>): Promise<CheckResult> {
  try {
    return { name, status: "pass", detail: await fn() };
  } catch (err) {
    if (err instanceof SkipCheck) return { name, status: "skip", detail: err.message };
    return { name, status: "fail", detail: err instanceof Error ? err.message : String(err) };
  }
}

function authHeaders(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
}

async function readJson(res: Response): Promise<Record<string, unknown>> {
  const text = await res.text();
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error(`non-JSON body (status ${res.status}): ${text.slice(0, 120)}`);
  }
}

export interface CheckContext {
  hostId?: string;
  os: HostOs;
  runner: RunnerId;
  models: string[];
  hostname: string;
}

export function newContext(opts: ConformanceOptions): CheckContext {
  return {
    os: opts.os ?? "linux",
    runner: opts.runner ?? "llamacpp",
    models: opts.models ?? ["llamacpp", "neuronpool-tiny-chat"],
    hostname: opts.hostname ?? "conformance-host",
  };
}

export function checkHostToken(token: string): CheckResult {
  const ok = HOST_TOKEN_PREFIXES.some((p) => token.startsWith(p));
  return {
    name: "host-token-format",
    status: ok ? "pass" : "fail",
    detail: ok ? "token has a recognized ht- prefix" : "token is missing an ht-neuronpool-/ht-sharepool- prefix",
  };
}

export function checkHealth(opts: ConformanceOptions): Promise<CheckResult> {
  return attempt("health", async () => {
    const res = await opts.fetch("/health");
    assert(res.status === 200, `expected 200, got ${res.status}`);
    const body = await readJson(res);
    assert(body.ok === true, `expected ok:true, got ${JSON.stringify(body.ok)}`);
    assert(typeof body.service === "string" && body.service.length > 0, "missing service id");
    return `service=${body.service}`;
  });
}

export function checkRegister(opts: ConformanceOptions, ctx: CheckContext): Promise<CheckResult> {
  return attempt("register", async () => {
    const res = await opts.fetch("/v1/host/register", {
      method: "POST",
      headers: authHeaders(opts.hostToken),
      body: JSON.stringify({ os: ctx.os, hostname: ctx.hostname, runner: ctx.runner, models: ctx.models }),
    });
    assert(res.status === 200, `expected 200, got ${res.status}`);
    const body = await readJson(res);
    const host = body.host as { id?: unknown; os?: unknown; hostname?: unknown; runner?: unknown } | undefined;
    assert(host && typeof host.id === "string" && host.id.length > 0, "missing host.id");
    assert(host.os === ctx.os, `host.os ${JSON.stringify(host.os)} != ${ctx.os}`);
    assert(host.runner === ctx.runner, `host.runner ${JSON.stringify(host.runner)} != ${ctx.runner}`);
    ctx.hostId = host.id as string;
    return `host_id=${ctx.hostId} runner=${host.runner}`;
  });
}

export function checkHeartbeat(opts: ConformanceOptions, ctx: CheckContext): Promise<CheckResult> {
  return attempt("heartbeat", async () => {
    assert(ctx.hostId, "register must succeed before heartbeat");
    const res = await opts.fetch("/v1/host/heartbeat", {
      method: "POST",
      headers: authHeaders(opts.hostToken),
      body: JSON.stringify({ host_id: ctx.hostId, models: ctx.models }),
    });
    assert(res.status === 200, `expected 200, got ${res.status}`);
    const body = await readJson(res);
    assert(body.ok === true, `expected ok:true, got ${JSON.stringify(body.ok)}`);
    assert(body.online === true, `expected online:true immediately after heartbeat, got ${JSON.stringify(body.online)}`);
    assert(typeof body.last_heartbeat_at === "number", "missing numeric last_heartbeat_at");
    return `online=true last_heartbeat_at=${body.last_heartbeat_at}`;
  });
}

export function checkHostsList(opts: ConformanceOptions, ctx: CheckContext): Promise<CheckResult> {
  return attempt("hosts-list", async () => {
    assert(ctx.hostId, "register must succeed before hosts-list");
    const res = await opts.fetch("/v1/hosts", { headers: { Authorization: `Bearer ${opts.hostToken}` } });
    assert(res.status === 200, `expected 200, got ${res.status}`);
    const body = await readJson(res);
    const hosts = body.hosts as Array<{ id?: string; online?: boolean }> | undefined;
    assert(Array.isArray(hosts), "expected hosts array");
    const mine = hosts.find((h) => h.id === ctx.hostId);
    assert(mine, `registered host ${ctx.hostId} not present in /v1/hosts`);
    assert(mine.online === true, "registered host should be online after heartbeat");
    return `hosts=${hosts.length} self.online=true`;
  });
}

export async function runRegistrationChecks(opts: ConformanceOptions, ctx: CheckContext): Promise<CheckResult[]> {
  const results: CheckResult[] = [checkHostToken(opts.hostToken)];
  results.push(await checkHealth(opts));
  results.push(await checkRegister(opts, ctx));
  results.push(await checkHeartbeat(opts, ctx));
  results.push(await checkHostsList(opts, ctx));
  return results;
}

export function checkLeaseEmpty(opts: ConformanceOptions, ctx: CheckContext): Promise<CheckResult> {
  return attempt("lease-empty", async () => {
    assert(ctx.hostId, "register must succeed before lease");
    const res = await opts.fetch("/v1/host/lease", {
      method: "POST",
      headers: authHeaders(opts.hostToken),
      body: JSON.stringify({ host_id: ctx.hostId }),
    });
    assert(res.status === 200, `expected 200, got ${res.status}`);
    const body = await readJson(res);
    assert(body.job === null, `expected job:null on an empty queue, got ${JSON.stringify(body.job)}`);
    return "job:null on empty queue";
  });
}

export function checkTiming(): CheckResult[] {
  const expects: Array<[string, number, number]> = [
    ["timing-heartbeat-interval", HEARTBEAT_INTERVAL_MS, 15_000],
    ["timing-offline-threshold", OFFLINE_AFTER_MS, 150_000],
    ["timing-lease-duration", LEASE_MS, 120_000],
    ["timing-job-wait", JOB_WAIT_MS, 180_000],
  ];
  return expects.map(([name, actual, expected]) => ({
    name,
    status: (actual === expected ? "pass" : "fail") as CheckStatus,
    detail: actual === expected ? `${expected} ms` : `expected ${expected} ms, shared has ${actual} ms`,
  }));
}

export async function checkJobErrorContract(opts: ConformanceOptions): Promise<CheckResult[]> {
  const endpoints = ["start", "push", "complete", "fail"] as const;
  const out: CheckResult[] = [];
  for (const ep of endpoints) {
    out.push(
      await attempt(`job-${ep}-contract`, async () => {
        const res = await opts.fetch(`/v1/host/jobs/conformance-missing-job/${ep}`, {
          method: "POST",
          headers: authHeaders(opts.hostToken),
          body: "{}",
        });
        assert(res.status === 404, `expected 404 for unknown job, got ${res.status}`);
        const body = await readJson(res);
        assert(body.error === "unknown_job", `expected error:unknown_job, got ${JSON.stringify(body.error)}`);
        return "unknown job → 404 unknown_job";
      }),
    );
  }
  return out;
}

interface LeasedJob {
  id: string;
  model: string;
  stream: boolean;
  request: Record<string, unknown>;
  lease_expires_at: number;
}

export function buyerRouteHeaders(opts: Pick<ConformanceOptions, "route">): Record<string, string> {
  return opts.route === "public" ? {} : { "X-NeuronPool-Route": "self" };
}

type FiredChat = { promise: Promise<Response>; state: { done: boolean; res?: Response; err?: unknown } };

function fireChat(opts: ConformanceOptions): FiredChat {
  const promise = opts.fetch("/v1/chat/completions", {
    method: "POST",
    headers: { ...buyerRouteHeaders(opts), Authorization: `Bearer ${opts.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ model: PHASE0_MODEL_ID, messages: [{ role: "user", content: "ping" }], max_tokens: 1 }),
  });
  const state: FiredChat["state"] = { done: false };
  promise
    .then((res) => {
      state.res = res;
      state.done = true;
    })
    .catch((err) => {
      state.err = err;
      state.done = true;
    });
  return { promise, state };
}

async function leaseQueuedJob(
  opts: ConformanceOptions,
  ctx: CheckContext,
  chat: FiredChat,
): Promise<{ job: LeasedJob; leasedAt: number } | { skip: string } | { fail: string }> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const attempts = opts.leaseAttempts ?? 30;
  const delay = opts.leaseDelayMs ?? 200;
  for (let i = 0; i < attempts; i++) {
    if (chat.state.done && chat.state.res && chat.state.res.status !== 200) {
      return { skip: `buyer chat returned ${chat.state.res.status} (needs a funded key + capable host)` };
    }
    if (chat.state.done && chat.state.err) return { fail: `buyer chat request failed: ${String(chat.state.err)}` };
    const leasedAt = now();
    const res = await opts.fetch("/v1/host/lease", {
      method: "POST",
      headers: authHeaders(opts.hostToken),
      body: JSON.stringify({ host_id: ctx.hostId }),
    });
    if (res.status === 200) {
      const body = await readJson(res);
      if (body.job) return { job: body.job as unknown as LeasedJob, leasedAt };
    }
    await sleep(delay);
  }
  if (chat.state.res && chat.state.res.status !== 200) {
    return { skip: `buyer chat returned ${chat.state.res.status}` };
  }
  return { fail: "no job appeared on the lease queue within the poll window" };
}

export async function checkJobLifecycle(opts: ConformanceOptions, ctx: CheckContext): Promise<CheckResult[]> {
  const names = ["lease-job", "lease-timing", "job-start", "job-push", "job-complete", "job-fail"] as const;
  const results = new Map<string, CheckResult>();
  const fill = (status: CheckStatus, detail: string) => {
    for (const n of names) if (!results.has(n)) results.set(n, { name: n, status, detail });
  };

  if (!opts.apiKey) {
    fill("skip", "no --api-key; job lifecycle not exercised");
    return names.map((n) => results.get(n)!);
  }
  if (!ctx.hostId) {
    fill("fail", "register must succeed before the job lifecycle");
    return names.map((n) => results.get(n)!);
  }

  const completeChat = fireChat(opts);
  const leased = await leaseQueuedJob(opts, ctx, completeChat);
  if ("skip" in leased) {
    fill("skip", leased.skip);
    await completeChat.promise.catch(() => undefined);
    return names.map((n) => results.get(n)!);
  }
  if ("fail" in leased) {
    fill("fail", leased.fail);
    await completeChat.promise.catch(() => undefined);
    return names.map((n) => results.get(n)!);
  }

  const { job, leasedAt } = leased;
  results.set("lease-job", validateLeasedJob(job));
  results.set("lease-timing", validateLeaseTiming(job, leasedAt));

  results.set(
    "job-start",
    await attempt("job-start", async () => {
      const res = await opts.fetch(`/v1/host/jobs/${job.id}/start`, { method: "POST", headers: authHeaders(opts.hostToken), body: "{}" });
      assert(res.status === 200, `expected 200, got ${res.status}`);
      assert((await readJson(res)).ok === true, "expected ok:true");
      return "job marked running";
    }),
  );
  results.set(
    "job-push",
    await attempt("job-push", async () => {
      const res = await opts.fetch(`/v1/host/jobs/${job.id}/push`, {
        method: "POST",
        headers: authHeaders(opts.hostToken),
        body: JSON.stringify({ content: "pong" }),
      });
      assert(res.status === 200, `expected 200, got ${res.status}`);
      assert((await readJson(res)).ok === true, "expected ok:true");
      return "token pushed";
    }),
  );
  results.set(
    "job-complete",
    await attempt("job-complete", async () => {
      const res = await opts.fetch(`/v1/host/jobs/${job.id}/complete`, {
        method: "POST",
        headers: authHeaders(opts.hostToken),
        body: JSON.stringify({ result: completion(job.id, job.model), usage: { prompt_tokens: 1, completion_tokens: 1 } }),
      });
      assert(res.status === 200, `expected 200, got ${res.status}`);
      assert((await readJson(res)).ok === true, "expected ok:true");
      const buyer = await completeChat.promise;
      assert(buyer.status === 200, `buyer expected 200 after completion, got ${buyer.status}`);
      const body = await readJson(buyer);
      const choices = body.choices as unknown[] | undefined;
      assert(Array.isArray(choices) && choices.length > 0, "buyer response missing choices");
      return "completed; buyer received choices";
    }),
  );

  results.set(
    "job-fail",
    await attempt("job-fail", async () => {
      const failChat = fireChat(opts);
      const leasedFail = await leaseQueuedJob(opts, ctx, failChat);
      if ("skip" in leasedFail) {
        await failChat.promise.catch(() => undefined);
        throw new SkipCheck(leasedFail.skip);
      }
      if ("fail" in leasedFail) {
        await failChat.promise.catch(() => undefined);
        throw new Error(leasedFail.fail);
      }
      const res = await opts.fetch(`/v1/host/jobs/${leasedFail.job.id}/fail`, {
        method: "POST",
        headers: authHeaders(opts.hostToken),
        body: JSON.stringify({ error: "conformance_fail" }),
      });
      assert(res.status === 200, `expected 200, got ${res.status}`);
      assert((await readJson(res)).ok === true, "expected ok:true");
      const buyer = await failChat.promise;
      assert(buyer.status >= 400, `buyer expected an error status after fail, got ${buyer.status}`);
      return `failed; buyer received ${buyer.status}`;
    }),
  );

  return names.map((n) => results.get(n)!);
}

function validateLeasedJob(job: LeasedJob): CheckResult {
  try {
    assert(typeof job.id === "string" && job.id.length > 0, "missing job.id");
    assert(typeof job.model === "string" && job.model.length > 0, "missing job.model");
    assert(typeof job.stream === "boolean", "job.stream must be boolean");
    assert(job.request && typeof job.request === "object", "missing job.request object");
    assert(typeof job.lease_expires_at === "number", "missing numeric lease_expires_at");
    return { name: "lease-job", status: "pass", detail: `job_id=${job.id} model=${job.model}` };
  } catch (err) {
    return { name: "lease-job", status: "fail", detail: err instanceof Error ? err.message : String(err) };
  }
}

function validateLeaseTiming(job: LeasedJob, leasedAt: number): CheckResult {
  const ttl = job.lease_expires_at - leasedAt;
  const tolerance = 15_000;
  const ok = Math.abs(ttl - LEASE_MS) <= tolerance;
  return {
    name: "lease-timing",
    status: ok ? "pass" : "fail",
    detail: ok
      ? `lease ttl≈${ttl} ms (LEASE_MS=${LEASE_MS})`
      : `lease ttl ${ttl} ms not within ${tolerance} ms of LEASE_MS ${LEASE_MS}`,
  };
}

function completion(id: string, model: string) {
  return {
    id,
    object: "chat.completion",
    model,
    choices: [{ index: 0, message: { role: "assistant", content: "pong" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  };
}

export async function runConformance(opts: ConformanceOptions): Promise<CheckResult[]> {
  const ctx = newContext(opts);
  const results = await runRegistrationChecks(opts, ctx);
  results.push(await checkLeaseEmpty(opts, ctx));
  results.push(...checkTiming());
  results.push(...(await checkJobErrorContract(opts)));
  results.push(...(await checkJobLifecycle(opts, ctx)));
  return results;
}

export function summarize(results: CheckResult[]): { passed: number; failed: number; skipped: number; ok: boolean } {
  const passed = results.filter((r) => r.status === "pass").length;
  const failed = results.filter((r) => r.status === "fail").length;
  const skipped = results.filter((r) => r.status === "skip").length;
  return { passed, failed, skipped, ok: failed === 0 };
}

export function formatResults(results: CheckResult[]): string {
  const icon: Record<CheckStatus, string> = { pass: "PASS", fail: "FAIL", skip: "SKIP" };
  const nameWidth = Math.max(6, ...results.map((r) => r.name.length));
  const lines = results.map((r) => `  ${icon[r.status]}  ${r.name.padEnd(nameWidth)}  ${r.detail}`);
  const { passed, failed, skipped } = summarize(results);
  lines.push("");
  lines.push(`  ${passed} passed, ${failed} failed, ${skipped} skipped`);
  return lines.join("\n");
}
