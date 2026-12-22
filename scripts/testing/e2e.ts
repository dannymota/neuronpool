#!/usr/bin/env npx tsx
import { spawn, type ChildProcess } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PHASE0_MODEL_ID, SESSION_COOKIE } from "@neuronpool/shared";
import { x25519 } from "@noble/curves/ed25519.js";
import { answerSealer, isSealedEnvelope, openString, type SealedEnvelope } from "@neuronpool/shared";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const DEFAULT_API = "http://127.0.0.1:8787";
const DEFAULT_PORT = 8787;
const PASSWORD = "password1234";
const SEED_CREDITS = 10_000_000;
const MODEL = PHASE0_MODEL_ID;
const LOG_TAIL_LINES = 80;

export type Fetcher = (path: string, init?: RequestInit) => Promise<Response>;

export type LedgerRow = { reason: string; amount_microusd: number; job_id: string | null };
export type PoolUsageRow = { pool_id: string | null; prompt_tokens: number; completion_tokens: number };

export type E2eTransport = {
  kind: "wrangler" | "memory";
  fetch: Fetcher;
  credit: (accountId: string, microusd: number) => Promise<void>;
  patchHost: (hostId: string, patch: { trust_level: "none" | "software" | "hardware" | "edr"; probation: number; max_concurrency: number; reputation: number }) => Promise<void>;
  listLedger: (accountId: string) => Promise<LedgerRow[]>;
  listPoolUsage: (poolId: string) => Promise<PoolUsageRow[]>;
};

export type CliArgs = {
  api: string;
  port: number;
  start: boolean;
  inProcess: boolean;
  logPath: string;
  persistTo?: string;
  help: boolean;
};

export type LeasedJob = {
  id: string;
  model: string;
  stream: boolean;
  request: Record<string, unknown>;
  lease_expires_at: number;
};

export type OpenedLease = {
  request: Record<string, unknown>;
  coordinatorEpk: string | null;
  sealed: boolean;
};

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function has(args: string[], name: string): boolean {
  return args.includes(name);
}

export function parseArgs(argv: string[]): CliArgs {
  return {
    api: flag(argv, "--api") ?? process.env.NEURONPOOL_API_URL ?? DEFAULT_API,
    port: Number(flag(argv, "--port") ?? DEFAULT_PORT),
    start: !has(argv, "--no-start"),
    inProcess: has(argv, "--in-process"),
    logPath: flag(argv, "--log") ?? path.join(tmpdir(), "neuronpool-wrangler-dev.log"),
    persistTo: flag(argv, "--persist-to"),
    help: has(argv, "--help") || has(argv, "-h"),
  };
}

export function isSealedRequest(request: unknown): request is { sealed: SealedEnvelope; coordinator_epk?: string } {
  if (!request || typeof request !== "object") return false;
  const rec = request as { sealed?: unknown; coordinator_epk?: unknown };
  return isSealedEnvelope(rec.sealed);
}

export function openLeasedRequest(request: Record<string, unknown>, sealPriv: Uint8Array): OpenedLease {
  if (isSealedRequest(request)) {
    const plaintext = JSON.parse(openString(sealPriv, request.sealed)) as Record<string, unknown>;
    const epk = typeof request.coordinator_epk === "string" ? request.coordinator_epk : null;
    return { request: plaintext, coordinatorEpk: epk, sealed: true };
  }
  return { request, coordinatorEpk: null, sealed: false };
}

export function chatCompletionResult(jobId: string, model: string, content: string) {
  return {
    id: jobId,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
    usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
  };
}

export function isFirstContentToken(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.startsWith("data:")) return false;
  const payload = trimmed.slice(5).trim();
  if (!payload || payload === "[DONE]") return false;
  try {
    const chunk = JSON.parse(payload) as { choices?: Array<{ delta?: { content?: unknown } }> };
    const content = chunk.choices?.[0]?.delta?.content;
    return typeof content === "string" && content.length > 0;
  } catch {
    return false;
  }
}

export function parseSseContent(text: string): { tokens: string[]; done: boolean } {
  const tokens: string[] = [];
  let done = false;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "data: [DONE]") done = true;
    if (!trimmed.startsWith("data:")) continue;
    const payload = trimmed.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const chunk = JSON.parse(payload) as { choices?: Array<{ delta?: { content?: unknown } }> };
      const content = chunk.choices?.[0]?.delta?.content;
      if (typeof content === "string" && content.length > 0) tokens.push(content);
    } catch {
    }
  }
  return { tokens, done };
}

export function logTail(text: string, lines = LOG_TAIL_LINES): string {
  const all = text.trimEnd().split("\n");
  return all.slice(-lines).join("\n");
}

function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function hostHeaders(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
}

function buyerHeaders(apiKey: string, extra: Record<string, string> = {}): Record<string, string> {
  return { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json", ...extra };
}

function sessionCookie(res: Response): string {
  const cookies =
    typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [res.headers.get("set-cookie") ?? ""];
  for (const cookie of cookies) {
    const match = cookie.match(new RegExp(`${SESSION_COOKIE}=([^;]+)`));
    if (match?.[1]) return match[1];
  }
  return "";
}

async function readJson<T>(res: Response): Promise<T> {
  const text = await res.text();
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`non-JSON body (status ${res.status}): ${text.slice(0, 200)}`);
  }
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export class FakeHost {
  constructor(
    private readonly fetch: Fetcher,
    readonly token: string,
    readonly hostId: string,
    readonly sealPriv: Uint8Array,
  ) {}

  async lease(): Promise<LeasedJob | null> {
    const res = await this.fetch("/v1/host/lease", {
      method: "POST",
      headers: hostHeaders(this.token),
      body: JSON.stringify({ host_id: this.hostId }),
    });
    if (res.status !== 200) return null;
    const body = await readJson<{ job: LeasedJob | null }>(res);
    return body.job ?? null;
  }

  async start(jobId: string): Promise<void> {
    const res = await this.fetch(`/v1/host/jobs/${jobId}/start`, {
      method: "POST",
      headers: hostHeaders(this.token),
      body: "{}",
    });
    assert(res.status === 200, `start ${jobId} → ${res.status}`);
  }

  private readonly sealers = new Map<string, ReturnType<typeof answerSealer>>();

  private seal(coordinatorEpk: string, plaintext: string): SealedEnvelope {
    const seal = this.sealers.get(coordinatorEpk) ?? answerSealer(coordinatorEpk);
    this.sealers.set(coordinatorEpk, seal);
    return seal(plaintext);
  }

  async push(jobId: string, content: string, coordinatorEpk: string | null): Promise<void> {
    const body = coordinatorEpk ? { sealed: this.seal(coordinatorEpk, content) } : { content };
    const res = await this.fetch(`/v1/host/jobs/${jobId}/push`, {
      method: "POST",
      headers: hostHeaders(this.token),
      body: JSON.stringify(body),
    });
    assert(res.status === 200, `push ${jobId} → ${res.status}`);
  }

  async complete(jobId: string, model: string, content: string, coordinatorEpk: string | null): Promise<void> {
    const result = chatCompletionResult(jobId, model, content);
    const usage = { prompt_tokens: 4, completion_tokens: 2 };
    const body = coordinatorEpk
      ? { sealed: this.seal(coordinatorEpk, JSON.stringify(result)), usage }
      : { result, usage };
    const res = await this.fetch(`/v1/host/jobs/${jobId}/complete`, {
      method: "POST",
      headers: hostHeaders(this.token),
      body: JSON.stringify(body),
    });
    assert(res.status === 200, `complete ${jobId} → ${res.status}: ${await res.clone().text().catch(() => "")}`);
  }

  async serveOnce(reply = "e2e-ok"): Promise<{ job: LeasedJob; opened: OpenedLease } | null> {
    const job = await this.lease();
    if (!job) return null;
    const opened = openLeasedRequest(job.request, this.sealPriv);
    await this.start(job.id);
    await this.push(job.id, reply, opened.coordinatorEpk);
    await this.complete(job.id, job.model, reply, opened.coordinatorEpk);
    return { job, opened };
  }
}

async function pollLease(host: FakeHost, attempts = 80, delayMs = 25): Promise<{ job: LeasedJob; opened: OpenedLease }> {
  for (let i = 0; i < attempts; i++) {
    const served = await host.serveOnce();
    if (served) return served;
    await new Promise((r) => setTimeout(r, delayMs));
  }
  throw new Error("no job appeared on the lease queue");
}

async function join(transport: E2eTransport, email: string) {
  const signup = await transport.fetch("/v1/auth/signup", {
    method: "POST",
    headers: { "Content-Type": "application/json", "CF-Connecting-IP": "203.0.113.63" },
    body: JSON.stringify({ email, password: PASSWORD, accepted_terms: true }),
  });
  assert(signup.status === 200 || signup.status === 201, `signup ${signup.status}: ${await signup.clone().text()}`);
  const cookie = sessionCookie(signup);
  assert(cookie, "signup did not set a session cookie");
  const { account } = await readJson<{ account: { id: string } }>(signup);
  return { account, session: { Cookie: `${SESSION_COOKIE}=${cookie}`, "Content-Type": "application/json" }, cookie };
}

async function bootstrap(transport: E2eTransport, email: string) {
  const { account, session } = await join(transport, email);
  const owner = await join(transport, `computers-${email}`);
  await transport.credit(account.id, SEED_CREDITS);

  const tokenRes = await transport.fetch("/v1/host-tokens", { method: "POST", headers: owner.session });
  const { token } = await readJson<{ token: string }>(tokenRes);
  assert(token, `host-tokens failed: ${tokenRes.status}`);
  const keyRes = await transport.fetch("/v1/api-keys", { method: "POST", headers: session, body: "{}" });
  const { key } = await readJson<{ key: string }>(keyRes);
  assert(key, `api-keys failed: ${keyRes.status}`);

  const sealPriv = x25519.utils.randomSecretKey();
  const sealPub = b64(x25519.getPublicKey(sealPriv));
  const reg = await transport.fetch("/v1/host/register", {
    method: "POST",
    headers: hostHeaders(token),
    body: JSON.stringify({
      sell_idle: true,
      os: "linux",
      hostname: "e2e-fake-host",
      runner: "llamacpp",
      models: [MODEL],
      seal_pubkey: sealPub,
    }),
  });
  assert(reg.status === 200, `register ${reg.status}: ${await reg.clone().text()}`);
  const { host } = await readJson<{ host: { id: string } }>(reg);

  await transport.patchHost(host.id, {
    trust_level: "software",
    probation: 0,
    reputation: 80,
    max_concurrency: 1,
  });

  return { accountId: account.id, ownerCookie: owner.cookie, token, apiKey: key, hostId: host.id, sealPriv };
}

async function runPublicStream(transport: E2eTransport, apiKey: string, host: FakeHost): Promise<{ sealed: boolean; usageJobs: number; spend: number }> {
  const pending = transport.fetch("/v1/chat/completions", {
    method: "POST",
    headers: buyerHeaders(apiKey, { "X-NeuronPool-Route": "public" }),
    body: JSON.stringify({
      model: MODEL,
      stream: true,
      stream_options: { include_usage: true },
      messages: [{ role: "user", content: "ping" }],
      max_tokens: 8,
    }),
  });
  const served = await pollLease(host);
  assert(served.opened.sealed, "public job was not sealed — host needs seal_pubkey + public eligibility");
  const res = await pending;
  assert(res.status === 200, `public stream ${res.status}: ${await res.clone().text()}`);
  assert((res.headers.get("content-type") ?? "").includes("text/event-stream"), "public job was not SSE");
  const text = await res.text();
  const sse = parseSseContent(text);
  assert(sse.tokens.length > 0, `public stream had no content tokens:\n${text.slice(0, 400)}`);
  assert(sse.done, "public stream missing [DONE]");

  const usage = await readJson<{ totals: { jobs: number; spend_microusd: number; completion_tokens: number } }>(
    await transport.fetch("/v1/usage", { headers: { Authorization: `Bearer ${apiKey}` } }),
  );
  assert(usage.totals.jobs >= 1, `expected usage.jobs >= 1, got ${usage.totals.jobs}`);
  assert(usage.totals.spend_microusd > 0, `expected spend after public job, got ${usage.totals.spend_microusd}`);
  return { sealed: served.opened.sealed, usageJobs: usage.totals.jobs, spend: usage.totals.spend_microusd };
}

async function runPoolJob(
  transport: E2eTransport,
  cookie: string,
  apiKey: string,
  host: FakeHost,
  hostId: string,
): Promise<{ poolId: string; poolHeader: string | null }> {
  const session = { Cookie: `${SESSION_COOKIE}=${cookie}`, "Content-Type": "application/json" };
  const created = await transport.fetch("/v1/pools", {
    method: "POST",
    headers: session,
    body: JSON.stringify({ name: "e2e-pool", routing_mode: "pool" }),
  });
  assert(created.status === 201, `create pool ${created.status}: ${await created.clone().text()}`);
  const { pool } = await readJson<{ pool: { id: string } }>(created);

  const attach = await transport.fetch(`/v1/pools/${pool.id}/hosts`, {
    method: "POST",
    headers: session,
    body: JSON.stringify({ host_id: hostId }),
  });
  assert(attach.status === 200, `attach host ${attach.status}: ${await attach.clone().text()}`);

  const poolKeyRes = await transport.fetch("/v1/api-keys", {
    method: "POST",
    headers: session,
    body: JSON.stringify({ pool_id: pool.id }),
  });
  const poolKey = (await readJson<{ key: string }>(poolKeyRes)).key;

  const pending = transport.fetch("/v1/chat/completions", {
    method: "POST",
    headers: buyerHeaders(poolKey, { "X-NeuronPool-Route": "pool" }),
    body: JSON.stringify({ model: MODEL, messages: [{ role: "user", content: "hi" }], max_tokens: 8 }),
  });
  await pollLease(host);
  const res = await pending;
  assert(res.status === 200, `pool chat ${res.status}: ${await res.clone().text()}`);
  const poolHeader = res.headers.get("X-NeuronPool-Pool");
  assert(poolHeader === pool.id, `X-NeuronPool-Pool expected ${pool.id}, got ${poolHeader}`);

  const usage = await transport.listPoolUsage(pool.id);
  assert(usage.length >= 1, "pool_usage had no rows after the free pool job");
  assert(usage[0]!.completion_tokens > 0, "pool_usage completion_tokens was 0");

  const after = await readJson<{ credits_microusd: number }>(
    await transport.fetch("/v1/balance", { headers: { Authorization: `Bearer ${apiKey}` } }),
  );
  void after;
  return { poolId: pool.id, poolHeader };
}

export type E2eResult = {
  ok: true;
  publicSealed: boolean;
  usageJobs: number;
  spend: number;
  poolId: string;
  ledgerReasons: string[];
};

export async function runE2e(transport: E2eTransport): Promise<E2eResult> {
  const boot = await bootstrap(transport, `e2e-${Date.now()}@example.com`);
  const host = new FakeHost(transport.fetch, boot.token, boot.hostId, boot.sealPriv);
  const pub = await runPublicStream(transport, boot.apiKey, host);
  const pool = await runPoolJob(transport, boot.ownerCookie, boot.apiKey, host, boot.hostId);
  const ledger = await transport.listLedger(boot.accountId);
  const reasons = ledger.map((r) => r.reason);
  assert(reasons.includes("credit_pack"), "ledger missing credit_pack seed");
  assert(reasons.includes("inference"), "ledger missing inference debit after public settle");
  return {
    ok: true,
    publicSealed: pub.sealed,
    usageJobs: pub.usageJobs,
    spend: pub.spend,
    poolId: pool.poolId,
    ledgerReasons: reasons,
  };
}

export async function createMemoryTransport(): Promise<E2eTransport & { stop: () => void }> {
  const { createApp } = await import("../../apps/coordinator/src/app.ts");
  const { MemoryJobHub } = await import("../../apps/coordinator/src/jobs/job-hub.ts");
  const { MemoryNeuronpoolStore } = await import("../../apps/coordinator/src/storage/memory-store.ts");
  const { creditAccount } = await import("../../apps/coordinator/src/billing/metering.ts");
  const { fakeRateLimit } = await import("../../apps/coordinator/src/rate-limit.ts");
  const { testEnv } = await import("../../apps/coordinator/src/test-helpers.ts");

  const store = new MemoryNeuronpoolStore();
  const jobs = new MemoryJobHub();
  const app = createApp({
    store,
    jobs,
    rateLimits: {
      RL_SIGNUP: fakeRateLimit(10_000),
      RL_API: fakeRateLimit(10_000),
      RL_LEASE: fakeRateLimit(10_000),
      RL_JOIN: fakeRateLimit(10_000),
      RL_LOGIN: fakeRateLimit(10_000),
    },
  });
  const env = testEnv({ STRIPE_WEBHOOK_SECRET: "whsec_test" });
  const fetch: Fetcher = (path, init) => app.request(path, init, env);
  return {
    kind: "memory",
    fetch,
    async credit(accountId, microusd) {
      await creditAccount(store, accountId, microusd, "credit_pack", `seed:e2e:${accountId}`, Date.now());
    },
    async patchHost(hostId, patch) {
      const row = await store.getHost(hostId);
      assert(row, `unknown host ${hostId}`);
      await store.upsertHost({ ...row, trust_level: patch.trust_level, max_concurrency: patch.max_concurrency });
      await store.updateHostReputation(hostId, { probation: patch.probation, reputation: patch.reputation }, Date.now());
    },
    async listLedger(accountId) {
      return store.listLedger(accountId, 50);
    },
    async listPoolUsage(poolId) {
      return store.listPoolUsage(poolId, 0);
    },
    stop() {},
  };
}

function sqlQuote(value: string): string {
  return value.replace(/'/g, "''");
}

async function d1Execute(command: string, persistTo?: string): Promise<string> {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const exec = promisify(execFile);
  const persist = persistTo ? ["--persist-to", persistTo] : [];
  const { stdout, stderr } = await exec("npx", ["wrangler", "d1", "execute", "neuronpool-db", "--local", ...persist, "--json", "--command", command], {
    cwd: ROOT,
    timeout: 30_000,
  });
  return stdout || stderr;
}

function d1Results<T>(raw: string): T[] {
  try {
    const parsed = JSON.parse(raw) as Array<{ results?: T[] }> | { results?: T[] };
    const blocks = Array.isArray(parsed) ? parsed : [parsed];
    return blocks.flatMap((b) => b.results ?? []);
  } catch {
    return [];
  }
}

export async function createWranglerTransport(api: string, persistTo?: string): Promise<E2eTransport> {
  const base = api.replace(/\/$/, "");
  const d1 = (command: string) => d1Execute(command, persistTo);
  const fetch: Fetcher = (p, init) => globalThis.fetch(`${base}${p}`, init);
  return {
    kind: "wrangler",
    fetch,
    async credit(accountId, microusd) {
      const id = `seed-e2e-${crypto.randomUUID()}`;
      const now = Date.now();
      await d1(
        `INSERT INTO ledger_entries (id, account_id, amount_microusd, reason, job_id, idempotency_key, created_at) VALUES ('${sqlQuote(id)}', '${sqlQuote(accountId)}', ${microusd}, 'credit_pack', NULL, '${sqlQuote(id)}', ${now});`,
      );
    },
    async patchHost(hostId, patch) {
      await d1(
        `UPDATE hosts SET trust_level='${sqlQuote(patch.trust_level)}', probation=${patch.probation}, reputation=${patch.reputation}, max_concurrency=${patch.max_concurrency} WHERE id='${sqlQuote(hostId)}';`,
      );
    },
    async listLedger(accountId) {
      const raw = await d1(
        `SELECT reason, amount_microusd, job_id FROM ledger_entries WHERE account_id='${sqlQuote(accountId)}' ORDER BY created_at DESC LIMIT 50;`,
      );
      return d1Results<LedgerRow>(raw);
    },
    async listPoolUsage(poolId) {
      const raw = await d1(
        `SELECT pool_id, prompt_tokens, completion_tokens FROM pool_usage WHERE pool_id='${sqlQuote(poolId)}';`,
      );
      return d1Results<PoolUsageRow>(raw);
    },
  };
}

async function waitForHealth(api: string, proc: ChildProcess | null, logPath: string, timeoutMs = 60_000): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetch(`${api.replace(/\/$/, "")}/health`, { signal: AbortSignal.timeout(2000) });
      if (res.ok) return;
    } catch {
    }
    if (proc && proc.exitCode != null) {
      throw new Error(`wrangler dev exited early (code ${proc.exitCode}). Log tail:\n${logTail(await readFile(logPath, "utf8").catch(() => ""))}`);
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`coordinator never became ready at ${api}. Log tail:\n${logTail(await readFile(logPath, "utf8").catch(() => ""))}`);
}

async function applyLocalMigrations(): Promise<void> {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const exec = promisify(execFile);
  await exec("npx", ["wrangler", "d1", "migrations", "apply", "neuronpool-db", "--local"], { cwd: ROOT, timeout: 60_000 });
}

function normalizeWranglerConfig(src: string): string {
  return src.replace(/("period":\s*)([0-9]+)/g, (_m, p: string, n: string) => `${p}${Number(n) === 10 || Number(n) === 60 ? n : 60}`);
}

async function startWrangler(port: number, logPath: string): Promise<{ proc: ChildProcess; restore: () => Promise<void> }> {
  const wranglerPath = path.join(ROOT, "wrangler.jsonc");
  const original = await readFile(wranglerPath, "utf8");
  const normalized = normalizeWranglerConfig(original);
  if (normalized !== original) await writeFile(wranglerPath, normalized);
  await applyLocalMigrations();
  const logChunks: Buffer[] = [];
  const proc = spawn("npx", ["wrangler", "dev", "--port", String(port), "--local"], {
    cwd: ROOT,
    env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const dump = () => {
    const text = Buffer.concat(logChunks).toString("utf8");
    return writeFile(logPath, text).catch(() => undefined);
  };
  proc.stdout?.on("data", (c: Buffer) => logChunks.push(c));
  proc.stderr?.on("data", (c: Buffer) => logChunks.push(c));
  proc.on("exit", () => void dump());
  const restore = async () => {
    if (normalized !== original) await writeFile(wranglerPath, original).catch(() => undefined);
    if (proc.pid && proc.exitCode == null) {
      try {
        process.kill(proc.pid, "SIGTERM");
      } catch {
      }
    }
    await dump();
  };
  return { proc, restore };
}

function helpText(): string {
  return [
    "scripts/testing/e2e.ts — NeuronPool e2e against wrangler dev",
    "",
    "  --api URL              coordinator (default http://127.0.0.1:8787)",
    "  --port N               wrangler port when starting (default 8787)",
    "  --no-start             do not spawn wrangler (attach to --api)",
    "  --in-process           memory store + createApp (no wrangler)",
    "  --log PATH             wrangler log path (printed on failure)",
    "  --persist-to DIR       D1 state dir of an attached `wrangler dev --persist-to` server",
  ].join("\n");
}

async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  if (args.help) {
    console.log(helpText());
    return 0;
  }

  let restore: (() => Promise<void>) | undefined;
  try {
    if (args.inProcess) {
      const transport = await createMemoryTransport();
      const result = await runE2e(transport);
      console.log(`e2e ok sealed=${result.publicSealed} usage_jobs=${result.usageJobs} spend=${result.spend} pool=${result.poolId}`);
      return 0;
    }

    if (args.start) {
      const started = await startWrangler(args.port, args.logPath);
      restore = started.restore;
      await waitForHealth(args.api, started.proc, args.logPath);
    } else {
      await waitForHealth(args.api, null, args.logPath, 15_000);
    }

    const transport = await createWranglerTransport(args.api, args.persistTo);
    const result = await runE2e(transport);
    console.log(`e2e ok sealed=${result.publicSealed} usage_jobs=${result.usageJobs} spend=${result.spend} pool=${result.poolId}`);
    return 0;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`e2e FAILED: ${message}`);
    try {
      const log = await readFile(args.logPath, "utf8");
      console.error("--- wrangler log tail ---");
      console.error(logTail(log));
    } catch {
    }
    return 1;
  } finally {
    if (restore) await restore();
  }
}

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (err) => {
    console.error(err);
    process.exit(1);
  });
}
