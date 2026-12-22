import { eachAlone } from "../cron";
import { measureAnswer } from "./speed";
import { x25519 } from "@noble/curves/ed25519.js";
import { hostOnline, modelsMatch, OFFLINE_AFTER_MS, isSealedEnvelope, openString, sealString, type SealedEnvelope, b64, fromB64 } from "@neuronpool/shared";
import { askLikeAPerson, drawCanary, loadCanaryBank, type Canary, type CanaryBank, type CanaryKV, type CanaryRequest } from "./canaries";
import { getModel, hasModality } from "../catalog";
import { randomId } from "../crypto";
import { log } from "../log";
import { applyOutcome, mismatchJudges, SITE_JUDGE, type OutcomeNotify } from "./outcome";
import { expireChecks, extractCompleteLogprobs, keepNumbers, logprobsMatchCompletionLength, numbersSpell, openCheck } from "./verify";
import { isConnectReady } from "./scoring";
import type { NeuronpoolStore } from "../storage/store";
import { SHADOW_BUYER_EMAIL, type Account, type Host, type Job, type ShadowJob } from "../types";

export { SHADOW_BUYER_EMAIL };

export const SHADOW_RATE = 0.02;
export const SHADOW_RECOVERY_LIMIT = 60;
export const SHADOW_RECOVERY_INTERVAL_MS = 60 * 60 * 1000;

export type ShadowSamplerDeps = {
  store: NeuronpoolStore;
  kv?: CanaryKV | null;
  now: number;
  rng?: () => number;
  newId?: () => string;
  recoveryLimit?: number;
  recoveryIntervalMs?: number;
};

type TickContext = {
  bank: CanaryBank;
  rng: () => number;
  newId: () => string;
  loadBuyer: () => Promise<Account | null>;
};

export async function runShadowSampler(deps: ShadowSamplerDeps): Promise<ShadowJob[]> {
  const rng = deps.rng ?? Math.random;
  const newId = deps.newId ?? (() => `shadow_${randomId()}`);
  const bank = await loadCanaryBank(deps.kv ?? null);
  await expireChecks(deps.store, deps.now);
  let buyer: Account | null | undefined;
  const loadBuyer = async () => (buyer === undefined ? (buyer = await shadowBuyerAccount(deps.store, deps.now)) : buyer);
  return dispatchRecoveryProbes(deps, {
    bank,
    rng,
    newId,
    loadBuyer,
    limit: deps.recoveryLimit ?? SHADOW_RECOVERY_LIMIT,
    intervalMs: deps.recoveryIntervalMs ?? SHADOW_RECOVERY_INTERVAL_MS,
  });
}

export async function testHost(deps: { store: NeuronpoolStore; kv?: CanaryKV | null; host: Host; model: string; now: number; rng?: () => number; sourceJobId?: string }): Promise<ShadowJob | null> {
  const rng = deps.rng ?? Math.random;
  if (deps.host.revoked_at != null || (deps.host.quarantined ?? 0) === 1 || !hostOnline(deps.host.last_heartbeat_at, deps.now)) return null;
  const canary = drawCanary(await loadCanaryBank(deps.kv ?? null), rng);
  const buyer = await shadowBuyerAccount(deps.store, deps.now);
  if (!canary || !buyer) return null;
  return dispatchCanary({ store: deps.store, host: deps.host, buyer, model: deps.model, canary, now: deps.now, shadowId: `shadow_${randomId()}`, sourceJobId: deps.sourceJobId, rng });
}

export async function sampleAnswer(deps: { store: NeuronpoolStore; kv?: CanaryKV | null; job: Job; host: Host; now: number; rng?: () => number; rate?: number }): Promise<ShadowJob | null> {
  const rng = deps.rng ?? Math.random;
  const job = deps.job;
  if ((job.pool_id ?? null) !== null || (job.billable ?? 1) !== 1 || (job.kind ?? "chat") !== "chat" || job.org_id != null) return null;
  if (rng() >= (deps.rate ?? SHADOW_RATE)) return null;
  return testHost({ store: deps.store, kv: deps.kv, host: deps.host, model: job.model, now: deps.now, rng, sourceJobId: job.id });
}

async function dispatchRecoveryProbes(
  deps: ShadowSamplerDeps,
  ctx: TickContext & { limit: number; intervalMs: number },
): Promise<ShadowJob[]> {
  const { bank, rng, newId, loadBuyer, limit, intervalMs } = ctx;
  if (limit <= 0) return [];
  const due = await deps.store.listHostsDueForTest(deps.now - OFFLINE_AFTER_MS, deps.now - intervalMs, limit);
  const known = new Map<string, boolean>();
  const recorded: ShadowJob[] = [];
  await eachAlone("shadow_sampler", due, async (host) => {
    const model = await recoveryProbeModel(deps.store, host, known);
    const canary = drawCanary(bank, rng);
    if (!model || !canary) return;
    const buyer = await loadBuyer();
    if (!buyer) return;
    recorded.push(await dispatchCanary({ store: deps.store, host, buyer, model, canary, now: deps.now, shadowId: newId(), rng }));
  });
  return recorded;
}

async function recoveryProbeModel(store: NeuronpoolStore, host: Host, known: Map<string, boolean>): Promise<string | null> {
  for (const id of hostModels(host)) {
    if (typeof id !== "string" || !id) continue;
    const key = `${host.org_id ?? ""}|${id}`;
    let text = known.get(key);
    if (text === undefined) {
      const model = await getModel(store, id, host.org_id ?? null);
      text = !model || hasModality(model, "text");
      known.set(key, text);
    }
    if (text) return id;
  }
  return null;
}

export const SHADOW_BUYER_PASSWORD_HASH = "!shadow-sampler";

export async function shadowBuyerAccount(store: NeuronpoolStore, now: number): Promise<Account | null> {
  let account = await store.getAccountByEmail(SHADOW_BUYER_EMAIL);
  if (!account) {
    try {
      account = await store.createAccount(SHADOW_BUYER_EMAIL, SHADOW_BUYER_PASSWORD_HASH, now);
    } catch {
      account = await store.getAccountByEmail(SHADOW_BUYER_EMAIL);
    }
  }
  if (!account) {
    log("error", "shadow.buyer_unavailable", { condition: "create_failed" });
    return null;
  }
  if (account.password_hash !== SHADOW_BUYER_PASSWORD_HASH) {
    log("error", "shadow.buyer_unavailable", { condition: "address_held", account_id: account.id });
    return null;
  }
  return account;
}

export function buildCanaryRequest(
  host: Pick<Host, "seal_pubkey">,
  model: string,
  question: CanaryRequest,
): { request_json: string; channel_key: string | null; plain: string } {
  const plain = JSON.stringify({ model, ...question });
  if (!isConnectReady(host)) return { request_json: plain, channel_key: null, plain };
  const priv = x25519.utils.randomSecretKey();
  const coordinatorEpk = b64(x25519.getPublicKey(priv));
  const sealed = sealString(host.seal_pubkey!, plain);
  return { request_json: JSON.stringify({ sealed, coordinator_epk: coordinatorEpk }), channel_key: b64(priv), plain };
}

export async function dispatchCanary(opts: {
  store: NeuronpoolStore;
  host: Host;
  buyer: Pick<Account, "id">;
  model: string;
  canary: Canary;
  now: number;
  shadowId: string;
  sourceJobId?: string;
  rng?: () => number;
}): Promise<ShadowJob> {
  const jobId = randomId();
  const question = askLikeAPerson(opts.canary, opts.rng ?? Math.random);
  const { request_json, channel_key, plain } = buildCanaryRequest(opts.host, opts.model, question);
  const row: ShadowJob = {
    id: opts.shadowId,
    source_job_id: opts.sourceJobId ?? jobId,
    host_id: opts.host.id,
    kind: "canary",
    verdict: null,
    created_at: opts.now,
    resolved_at: null,
    probe_job_id: jobId,
    expected: opts.canary.expected,
    channel_key,
    request_json: plain,
  };
  const job: Job = {
    id: jobId,
    buyer_account_id: opts.buyer.id,
    host_id: null,
    status: "queued",
    model: opts.model,
    stream: question.stream ? 1 : 0,
    request_json,
    result_json: null,
    error: null,
    prompt_tokens: null,
    completion_tokens: null,
    gross_microusd: null,
    lease_expires_at: null,
    created_at: opts.now,
    updated_at: opts.now,
    completed_at: null,
    pool_id: null,
    billable: 0,
    assigned_host_id: opts.host.id,
    kind: "chat",
    media_units: null,
  };
  if (opts.sourceJobId) {
    const created = await opts.store.createShadowJob(row);
    await opts.store.createJob(job);
    return created;
  }
  await opts.store.createJob(job);
  return opts.store.createShadowJob(row);
}

function assistantContent(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const rec = value as { content?: unknown; result?: unknown; choices?: Array<{ message?: { content?: unknown } }> };
  if (typeof rec.content === "string") return rec.content;
  const choices = rec.choices ?? (rec.result as { choices?: typeof rec.choices } | undefined)?.choices;
  const content = choices?.[0]?.message?.content;
  return typeof content === "string" ? content : null;
}

export function probeAnswer(probe: Pick<ShadowJob, "channel_key">, body: Record<string, unknown>): string | null {
  if (isSealedEnvelope(body.sealed)) {
    if (!probe.channel_key) return null;
    try {
      const plaintext = openString(fromB64(probe.channel_key), body.sealed as SealedEnvelope);
      let parsed: unknown = plaintext;
      try {
        parsed = JSON.parse(plaintext);
      } catch {
      }
      return typeof parsed === "string" ? parsed : assistantContent(parsed);
    } catch {
      return null;
    }
  }
  return assistantContent(body);
}

export const MERGED_RETRIES = 2;
export const MERGED_WINDOW_MS = 10 * 60 * 1000;

function mergedRows(rows: Array<{ token_id?: number }>, tokens: number, answer: string | null): boolean {
  return rows.length > 0 && rows.length < tokens - 1 && answer != null && /[^\x00-\x7f]/.test(answer) && rows.every((row) => typeof row.token_id === "number");
}

export async function completeShadowProbe(deps: {
  store: NeuronpoolStore;
  kv?: CanaryKV | null;
  job: Pick<Job, "id">;
  body: Record<string, unknown>;
  now: number;
  rng?: () => number;
  notify?: OutcomeNotify;
}): Promise<ShadowJob | null> {
  const probe = await deps.store.getShadowJobByProbeJob(deps.job.id);
  if (!probe || probe.kind !== "canary" || probe.verdict != null) return null;
  const [host, job] = await Promise.all([deps.store.getHost(probe.host_id), deps.store.getJob(deps.job.id)]);
  if (!host || !job) return null;
  const answer = probeAnswer(probe, deps.body);
  if (answer != null && isSealedEnvelope(deps.body.sealed)) await measureAnswer(deps.store, job.id, null, answer, deps.now);
  if (probe.expected != null && (answer == null || canaryVerdict(probe.expected, answer) === "mismatch")) {
    return applyShadowVerdict(deps.store, probe.id, "mismatch", deps.now, deps.notify);
  }
  const rows = extractCompleteLogprobs(deps.body);
  const counted = logprobsMatchCompletionLength(rows, Number(job.completion_tokens ?? 0));
  const exact = rows.every((row) => typeof row.token_id === "number" && row.top.length > 0);
  if (!counted && mergedRows(rows, Number(job.completion_tokens ?? 0), answer)) {
    const earlier = (await deps.store.listShadowJobsForHost(host.id, MERGED_RETRIES + 1)).filter(
      (test) => test.id !== probe.id && test.verdict === "unanswered" && test.created_at > deps.now - MERGED_WINDOW_MS,
    );
    if (earlier.length < MERGED_RETRIES) {
      const set = await deps.store.resolveShadowJob(probe.id, "unanswered", deps.now);
      await testHost({ store: deps.store, kv: deps.kv, host, model: job.model, now: deps.now, rng: deps.rng });
      return set;
    }
  }
  if (!counted || (host.runner === "llamacpp" && !exact) || (answer != null && !numbersSpell(rows, answer))) {
    await deps.store.updateHostUnverifiable(host.id, 1, deps.now);
    return deps.store.resolveShadowJob(probe.id, "unanswered", deps.now);
  }
  if ((host.unverifiable ?? 0) === 1) await deps.store.updateHostUnverifiable(host.id, 0, deps.now);
  if (exact && probe.request_json) {
    const kept = await keepNumbers(deps.store, job, rows, deps.now);
    await openCheck(deps.store, { shadow: probe, job, rows: kept, now: deps.now, rng: deps.rng });
    return probe;
  }
  return applyShadowVerdict(deps.store, probe.id, "pass", deps.now, deps.notify);
}

export async function failShadowProbe(deps: {
  store: NeuronpoolStore;
  job: Pick<Job, "id" | "host_id" | "error">;
  now: number;
  notify?: OutcomeNotify;
}): Promise<ShadowJob | null> {
  if (!deps.job.host_id) return null;
  const probe = await deps.store.getShadowJobByProbeJob(deps.job.id);
  if (!probe || probe.kind !== "canary" || probe.verdict != null) return null;
  return deps.store.resolveShadowJob(probe.id, "unanswered", deps.now);
}

function hostModels(host: Host): string[] {
  try {
    const parsed = JSON.parse(host.models_json);
    return Array.isArray(parsed) ? (parsed as string[]) : [];
  } catch {
    return [];
  }
}



function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function canaryVerdict(expected: string, actual: string): "pass" | "mismatch" {
  const want = expected.trim().toLowerCase();
  const got = actual.trim().toLowerCase();
  if (got === want) return "pass";
  const boundary = new RegExp(`(^|[^0-9a-z])${escapeRegExp(want)}([^0-9a-z]|$)`);
  return boundary.test(got) ? "pass" : "mismatch";
}






export async function applyShadowVerdict(
  store: NeuronpoolStore,
  shadowId: string,
  verdict: "pass" | "mismatch",
  now: number,
  notify?: OutcomeNotify,
): Promise<ShadowJob | null> {
  const probe = await store.getShadowJob(shadowId);
  if (!probe || probe.verdict != null) return null;
  const earlier = await mismatchJudges(store, probe.host_id, now);
  const resolved = await store.resolveShadowJob(shadowId, verdict, now);
  if (!resolved) return null;
  await applyOutcome(store, resolved.host_id, verdict, SITE_JUDGE, earlier, now, notify);
  return resolved;
}
