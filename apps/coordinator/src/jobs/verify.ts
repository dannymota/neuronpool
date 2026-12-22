import { COORDINATOR_ID, isSealedEnvelope, openFrom, sealString, type SealedEnvelope, b64, fromB64, commitmentMessage } from "@neuronpool/shared";
import { ed25519, x25519 } from "@noble/curves/ed25519.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { PRICE_TOKEN_SCALE } from "../catalog";
import { coordinatorPubkeyB64, signCoordinator, type CoordinatorKeyEnv } from "../hosts/coordinator-key";
import { randomId } from "../crypto";
import { computerFrom, isComputer, readBody, textOf, type App, type AppDeps } from "../http";
import { modelsMatch, OFFLINE_AFTER_MS } from "@neuronpool/shared";
import { applyOutcome, mismatchJudges, SITE_JUDGE, type OutcomeNotify } from "./outcome";
import { testHost } from "./shadow";
import { proofString } from "./seal";
import type { NeuronpoolStore } from "../storage/store";
import type { Bindings, Host, Job, ShadowJob, TokenLogprob, TrustLevel, Verifier, VerifyHostStats, VerifyJob } from "../types";
import { bearerMatches } from "../ops-auth";


export function logprobsBlobKey(jobId: string): string {
  return `logprobs/${jobId}`;
}

export function wrapLogprobs(logprobs: TokenLogprob[]): string {
  const priv = x25519.utils.randomSecretKey();
  const pub = b64(x25519.getPublicKey(priv));
  const envelope = sealString(pub, JSON.stringify({ logprobs }));
  return JSON.stringify({ v: 1, envelope, wrap_priv: b64(priv) });
}

export function unwrapLogprobs(raw: string): TokenLogprob[] | null {
  try {
    const parsed = JSON.parse(raw) as { envelope?: SealedEnvelope; wrap_priv?: string };
    if (!isSealedEnvelope(parsed.envelope) || typeof parsed.wrap_priv !== "string") return null;
    const json = new TextDecoder().decode(openFrom(fromB64(parsed.wrap_priv), parsed.envelope));
    const body = JSON.parse(json) as { logprobs?: unknown };
    const rows = parseTokenLogprobs(body.logprobs);
    return rows.length > 0 ? rows : null;
  } catch {
    return null;
  }
}

export function parseTokenLogprobs(value: unknown): TokenLogprob[] {
  if (!Array.isArray(value)) return [];
  const out: TokenLogprob[] = [];
  for (const item of value) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const token = typeof rec.token === "string" ? rec.token : typeof rec.content === "string" ? rec.content : "";
    const logprob = typeof rec.logprob === "number" ? rec.logprob : Number(rec.logprob);
    if (!Number.isFinite(logprob)) continue;
    const tokenId = typeof rec.token_id === "number" ? rec.token_id : typeof rec.id === "number" ? rec.id : undefined;
    const topRaw = rec.top ?? rec.top_logprobs;
    const top: TokenLogprob["top"] = [];
    if (Array.isArray(topRaw)) {
      for (const t of topRaw) {
        if (!t || typeof t !== "object") continue;
        const tr = t as Record<string, unknown>;
        const tToken = typeof tr.token === "string" ? tr.token : typeof tr.content === "string" ? tr.content : "";
        const tLp = typeof tr.logprob === "number" ? tr.logprob : Number(tr.logprob);
        if (!Number.isFinite(tLp)) continue;
        const tId = typeof tr.token_id === "number" ? tr.token_id : typeof tr.id === "number" ? tr.id : undefined;
        top.push({ token: tToken, token_id: tId, logprob: tLp });
      }
    }
    out.push({ token, token_id: tokenId, logprob, top });
  }
  return out;
}

export function extractCompleteLogprobs(body: Record<string, unknown>): TokenLogprob[] {
  const direct = parseTokenLogprobs(body.logprobs);
  if (direct.length > 0) return direct;
  const usage = body.usage;
  if (usage && typeof usage === "object") {
    const fromUsage = parseTokenLogprobs((usage as { logprobs?: unknown }).logprobs);
    if (fromUsage.length > 0) return fromUsage;
  }
  return [];
}

export function extractCompleteCommitment(body: Record<string, unknown>): string | null {
  const top = proofString(body.commitment);
  if (top) return top;
  const result = body.result;
  if (result && typeof result === "object" && !Array.isArray(result)) {
    const rec = result as Record<string, unknown>;
    return proofString(rec.commitment) ?? proofString(rec.attestation);
  }
  return proofString(body.attestation);
}

export function verifyCommitment(
  signPubkeyB64: string,
  jobId: string,
  content: string,
  logprobs: TokenLogprob[] | null | undefined,
  signatureB64: string,
): boolean {
  try {
    const pub = fromB64(signPubkeyB64);
    const sig = fromB64(signatureB64);
    return ed25519.verify(sig, commitmentMessage(jobId, content, logprobs), pub);
  } catch {
    return false;
  }
}

function assistantContentFromResultJson(resultJson: string | null | undefined): string | null {
  if (typeof resultJson !== "string" || resultJson.length === 0) return null;
  try {
    const parsed = JSON.parse(resultJson) as { choices?: Array<{ message?: { content?: unknown } }> };
    const content = parsed.choices?.[0]?.message?.content;
    return typeof content === "string" ? content : null;
  } catch {
    return null;
  }
}

function commitmentRevealMismatches(job: Job, revealed: TokenLogprob[], host: Host | null): boolean {
  if (!jobHasCommitment(job) || !host) return false;
  const pub = host.sign_pubkey;
  if (typeof pub !== "string" || pub.length === 0) return false;
  const content = assistantContentFromResultJson(job.result_json);
  if (content == null) return false;
  return !verifyCommitment(pub, job.id, content, revealed, job.commitment as string);
}

export function jobHasCommitment(job: Pick<Job, "commitment">): boolean {
  return typeof job.commitment === "string" && job.commitment.length > 0;
}

export const VERIFIED_HEADER = "X-NeuronPool-Verified";
export const VERIFIED_STATES = ["unverified", "committed", "spot-checked"] as const;
export type VerifiedState = (typeof VERIFIED_STATES)[number];

export function verifiedHeaderValue(
  job: Pick<Job, "verify_status" | "unverifiable" | "commitment"> | null | undefined,
): VerifiedState {
  const status = job?.verify_status ?? null;
  if (status === "mismatch" || status === "unverifiable" || (job?.unverifiable ?? 0) === 1) {
    return "unverified";
  }
  if (status === "pass") return "spot-checked";
  if (job && jobHasCommitment(job)) return "committed";
  return "unverified";
}

export type VerificationReceiptMethod = "spot-check" | "commit-reveal";

export type VerificationReceiptPayload = {
  job_id: string;
  coordinator_id: string;
  verified: VerifiedState;
  verdict: "pending" | "pass" | "mismatch" | "unverifiable" | null;
  method: VerificationReceiptMethod | null;
  trust_tier: TrustLevel;
  sampled: { positions_k: number; agreement: number | null; kl: number | null } | null;
  commitment: boolean;
  created_at: number;
  completed_at: number | null;
  verified_at: number | null;
  pubkey_alg: "ed25519";
};

export type VerificationReceipt = VerificationReceiptPayload & { signature: string };

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const rec = value as Record<string, unknown>;
  return `{${Object.keys(rec)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableJson(rec[k])}`)
    .join(",")}}`;
}

export function verificationReceiptMessage(payload: VerificationReceiptPayload): Uint8Array {
  return new TextEncoder().encode(`neuronpool-verification-receipt\nv1\n${stableJson(payload)}`);
}

function receiptMethod(
  verified: VerifiedState,
  job: Job,
  probe: VerifyJob | null,
): VerificationReceiptMethod | null {
  if (verified === "spot-checked") return "spot-check";
  if (verified === "committed") return "commit-reveal";
  if (probe) return "spot-check";
  if (jobHasCommitment(job)) return "commit-reveal";
  return null;
}

function receiptVerdict(job: Job, probe: VerifyJob | null): VerificationReceiptPayload["verdict"] {
  if (probe?.verdict) return probe.verdict;
  const status = job.verify_status;
  if (status === "pass" || status === "mismatch" || status === "unverifiable" || status === "pending") return status;
  return null;
}

export function buildVerificationReceiptPayload(
  job: Job,
  host: Host | null,
  probe: VerifyJob | null,
): VerificationReceiptPayload {
  const verified = verifiedHeaderValue(job);
  const sampled =
    probe && probe.positions_k > 0
      ? { positions_k: probe.positions_k, agreement: probe.agreement, kl: probe.kl }
      : null;
  return {
    job_id: job.id,
    coordinator_id: COORDINATOR_ID,
    verified,
    verdict: receiptVerdict(job, probe),
    method: receiptMethod(verified, job, probe),
    trust_tier: host?.trust_level ?? "none",
    sampled,
    commitment: jobHasCommitment(job),
    created_at: job.created_at,
    completed_at: job.completed_at,
    verified_at: probe?.resolved_at ?? null,
    pubkey_alg: "ed25519",
  };
}

export function signVerificationReceipt(
  payload: VerificationReceiptPayload,
  env?: CoordinatorKeyEnv | null,
): VerificationReceipt {
  return { ...payload, signature: signCoordinator(verificationReceiptMessage(payload), env) };
}

export async function getVerificationReceipt(
  store: NeuronpoolStore,
  jobId: string,
  env?: CoordinatorKeyEnv | null,
): Promise<VerificationReceipt | null> {
  const job = await store.getJob(jobId);
  if (!job) return null;
  const hostId = job.host_id ?? job.assigned_host_id ?? null;
  const host = hostId ? await store.getHost(hostId) : null;
  const probes = await store.listVerifyJobsForJob(job.id);
  const latest =
    [...probes].sort((a, b) => {
      const ta = a.resolved_at ?? a.created_at;
      const tb = b.resolved_at ?? b.created_at;
      return tb - ta || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
    })[0] ?? null;
  return signVerificationReceipt(buildVerificationReceiptPayload(job, host, latest), env);
}


export function jobHasLogprobsBlob(job: Job): boolean {
  return typeof job.logprobs_blob_key === "string" && job.logprobs_blob_key.length > 0 && (job.unverifiable ?? 0) !== 1;
}

export const CHECK_POSITIONS = 16;
export const CHECK_TRIES = 3;
export const CHECK_STALE_MS = 10 * 60 * 1000;
export const CHECK_OPEN_LIMIT = 50;
export const CHECK_EXPIRY_MS = 60 * 60 * 1000;
export const CONFIDENT_MARGIN = 0.7;
export const D1_BLOB_MAX = 900_000;
export const NUMBERS_KEPT = 1_024;

export type CheckLine = { agreement_min: number; difference_max: number; variation_max: number };
export const CHECK_LINE: CheckLine = { agreement_min: 0.85, difference_max: 0.2, variation_max: 0.1 };

export function samplePositions(n: number, k: number, rng: () => number): number[] {
  if (n <= 0) return [];
  const want = Math.min(Math.max(1, k), n);
  const idx = Array.from({ length: n }, (_, i) => i);
  for (let i = idx.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = idx[i]!;
    idx[i] = idx[j]!;
    idx[j] = tmp;
  }
  return idx.slice(0, want).sort((a, b) => a - b);
}

function idOf(t: { token: string; token_id?: number }): string {
  return typeof t.token_id === "number" ? `id:${t.token_id}` : `t:${t.token}`;
}

function ranked(row: TokenLogprob): Array<{ id: string; logprob: number }> {
  return row.top.map((t) => ({ id: idOf(t), logprob: t.logprob })).sort((a, b) => b.logprob - a.logprob);
}

export type CheckResult = {
  verdict: "pass" | "mismatch" | "inconclusive";
  agreement: number;
  difference: number;
  variation: number;
  positions: number;
};

const NO_SHARED_TOKENS = 5;
const ABSENT = -30;

export function compareAt(host: TokenLogprob[], positions: number[], checker: TokenLogprob[], line: CheckLine = CHECK_LINE): CheckResult {
  const nothing: CheckResult = { verdict: "inconclusive", agreement: 0, difference: 0, variation: 0, positions: 0 };
  if (positions.length === 0 || checker.length !== positions.length) return nothing;
  let sure = 0;
  let agree = 0;
  let difference = 0;
  let variation = 0;
  for (let k = 0; k < positions.length; k++) {
    const mine = host[positions[k]!];
    const theirs = checker[k]!;
    if (!mine || mine.top.length === 0 || theirs.top.length === 0) return nothing;
    const h = ranked(mine);
    const v = ranked(theirs);
    const hs = new Map(h.map((t) => [t.id, t.logprob]));
    const vs = new Map(v.map((t) => [t.id, t.logprob]));
    if (v.length < 2 || v[0]!.logprob - v[1]!.logprob >= CONFIDENT_MARGIN) {
      sure += 1;
      if (h[0]!.id === v[0]!.id) agree += 1;
    }
    let weight = 0;
    let apart = 0;
    for (const t of v) {
      const other = hs.get(t.id);
      if (other === undefined) continue;
      const p = Math.exp(t.logprob);
      apart += p * Math.abs(other - t.logprob);
      weight += p;
    }
    difference += weight > 0 ? apart / weight : NO_SHARED_TOKENS;
    let moved = 0;
    for (const id of new Set([...hs.keys(), ...vs.keys()])) moved += Math.abs(Math.exp(hs.get(id) ?? ABSENT) - Math.exp(vs.get(id) ?? ABSENT));
    variation += moved / 2;
  }
  const n = positions.length;
  const agreement = sure > 0 ? agree / sure : 1;
  difference /= n;
  variation /= n;
  const pass = agreement >= line.agreement_min && difference <= line.difference_max && variation <= line.variation_max;
  return { verdict: pass ? "pass" : "mismatch", agreement, difference, variation, positions: n };
}


export function verifyPayMicrousd(opts: { tokens: number; inputMicrousdPerMillion: number }): number {
  return Math.max(0, Math.round((Math.max(0, opts.tokens) * Math.max(0, opts.inputMicrousdPerMillion)) / PRICE_TOKEN_SCALE));
}

export function logprobsMatchCompletionLength(logprobs: TokenLogprob[], completionTokens: number): boolean {
  if (logprobs.length === 0) return false;
  if (!Number.isFinite(completionTokens) || completionTokens <= 0) return true;
  return logprobs.length === completionTokens || logprobs.length === completionTokens - 1;
}

export async function keepNumbers(store: NeuronpoolStore, job: Pick<Job, "id">, rows: TokenLogprob[], now: number): Promise<number> {
  let kept = rows.slice(0, NUMBERS_KEPT);
  let sealed = wrapLogprobs(kept);
  while (sealed.length > D1_BLOB_MAX) {
    kept = kept.slice(0, Math.floor((kept.length * D1_BLOB_MAX * 0.95) / sealed.length));
    sealed = wrapLogprobs(kept);
  }
  await store.updateJob(job.id, { logprobs_blob_key: `d1:${logprobsBlobKey(job.id)}`, logprobs_blob: sealed, unverifiable: 0 }, now);
  return kept.length;
}

export async function forgetNumbers(store: NeuronpoolStore, jobId: string, now: number): Promise<void> {
  await store.updateJob(jobId, { logprobs_blob_key: null, logprobs_blob: null }, now);
}

function squash(text: string): string {
  return text.replace(/[^\x21-\x7e]/g, "");
}

export const SPELL_MIN = 12;

export function numbersSpell(rows: TokenLogprob[], answer: string): boolean {
  const want = squash(answer);
  if (want.length < SPELL_MIN) return true;
  const got = squash(rows.map((row) => row.token).join(""));
  if (got.includes(want)) return true;
  const cut = want.slice(0, Math.floor(want.length * 0.8));
  return got.includes(cut);
}

export const CHECK_SLOT_MS = 60_000;

export function drawn(checkId: string, account: string, now: number, pool: number): boolean {
  if (pool <= 1) return true;
  const digest = sha256(new TextEncoder().encode(`${checkId}|${account}|${Math.floor(now / CHECK_SLOT_MS)}`));
  const number = ((digest[0]! << 24) | (digest[1]! << 16) | (digest[2]! << 8) | digest[3]!) >>> 0;
  return number % pool === 0;
}

export function mayCheck(host: Pick<Host, "revoked_at" | "quarantined" | "probation" | "unverifiable">): boolean {
  return host.revoked_at == null && (host.quarantined ?? 0) !== 1 && (host.probation ?? 1) === 0 && (host.unverifiable ?? 0) !== 1;
}

export async function openCheck(
  store: NeuronpoolStore,
  opts: { shadow: ShadowJob; job: Job; rows: number; now: number; rng?: () => number },
): Promise<VerifyJob> {
  const positions = samplePositions(opts.rows, CHECK_POSITIONS, opts.rng ?? Math.random);
  return store.createVerifyJob({
    id: `verify_${randomId()}`,
    job_id: opts.job.id,
    host_id: opts.shadow.host_id,
    verifier_host_id: null,
    model: opts.job.model,
    verdict: "pending",
    positions_k: 0,
    agreement: null,
    kl: null,
    created_at: opts.now,
    resolved_at: null,
    request_json: opts.shadow.request_json ?? null,
    positions_json: JSON.stringify(positions),
    leased_at: null,
    attempts: 0,
    shadow_id: opts.shadow.id,
  });
}

function modelsOf(host: Host): string[] {
  try {
    const parsed = JSON.parse(host.models_json);
    return Array.isArray(parsed) ? (parsed as string[]) : [];
  } catch {
    return [];
  }
}

export async function payVerifier(opts: { store: NeuronpoolStore; job: Job; verifier: Host; now: number; idempotencyKey: string }): Promise<boolean> {
  const model = await opts.store.getModel(opts.job.model);
  const amount = verifyPayMicrousd({
    tokens: (opts.job.prompt_tokens ?? 0) + (opts.job.completion_tokens ?? 0),
    inputMicrousdPerMillion: model?.input_microusd_per_token ?? 0,
  });
  if (amount <= 0) return false;
  return opts.store.insertLedger({
    id: randomId(),
    account_id: opts.verifier.account_id,
    amount_microusd: amount,
    reason: "verify_pay",
    job_id: opts.job.id,
    idempotency_key: opts.idempotencyKey,
    created_at: opts.now,
  });
}

async function closeCheck(
  store: NeuronpoolStore,
  probe: VerifyJob,
  verdict: "pass" | "mismatch" | "unverifiable",
  now: number,
  stats?: { agreement?: number | null; kl?: number | null; positionsK?: number },
  notify?: OutcomeNotify,
  nobodyChecked = false,
): Promise<VerifyJob | null> {
  const judge = probe.verifier_host_id ? ((await store.getHost(probe.verifier_host_id))?.account_id ?? probe.verifier_host_id) : SITE_JUDGE;
  const earlier = verdict === "mismatch" ? await mismatchJudges(store, probe.host_id, now) : new Set<string>();
  const resolved = await store.resolveVerifyJob(probe.id, verdict, now, stats);
  if (!resolved) return null;
  const counts = verdict === "unverifiable" ? (nobodyChecked ? "pass" : null) : verdict;
  if (probe.shadow_id) await store.resolveShadowJob(probe.shadow_id, counts ?? "unanswered", now);
  await store.updateJob(probe.job_id, { verify_status: verdict, logprobs_blob_key: null, logprobs_blob: null }, now);
  if (counts) await applyOutcome(store, probe.host_id, counts, verdict === "unverifiable" ? SITE_JUDGE : judge, earlier, now, notify);
  return resolved;
}

export async function completeVerifyProbe(opts: {
  store: NeuronpoolStore;
  verifyId: string;
  verifierLogprobs: TokenLogprob[];
  now: number;
  notify?: OutcomeNotify;
}): Promise<VerifyJob | null> {
  const probe = await opts.store.getVerifyJob(opts.verifyId);
  if (!probe || probe.resolved_at != null) return null;
  const job = await opts.store.getJob(probe.job_id);
  if (!job) return null;
  const hostLp = job.logprobs_blob ? unwrapLogprobs(job.logprobs_blob) : null;
  if (!hostLp) return closeCheck(opts.store, probe, "unverifiable", opts.now, undefined, opts.notify);
  const source = await opts.store.getHost(probe.host_id);
  if (commitmentRevealMismatches(job, hostLp, source)) return closeCheck(opts.store, probe, "mismatch", opts.now, undefined, opts.notify);
  const compared = compareAt(hostLp, positionsOf(probe), opts.verifierLogprobs);
  if (compared.verdict === "inconclusive") {
    if ((probe.attempts ?? 0) >= CHECK_TRIES) return closeCheck(opts.store, probe, "unverifiable", opts.now, undefined, opts.notify, true);
    await opts.store.releaseVerifyJob(probe.id);
    return opts.store.getVerifyJob(probe.id);
  }
  const resolved = await closeCheck(
    opts.store,
    probe,
    compared.verdict,
    opts.now,
    { agreement: compared.agreement, kl: compared.variation, positionsK: compared.positions },
    opts.notify,
  );
  if (resolved && probe.verifier_host_id) {
    const checker = await opts.store.getHost(probe.verifier_host_id);
    if (checker) await payVerifier({ store: opts.store, job, verifier: checker, now: opts.now, idempotencyKey: `verify_pay:${probe.id}` });
  }
  return resolved;
}

function positionsOf(probe: VerifyJob): number[] {
  try {
    const parsed = JSON.parse(probe.positions_json ?? "[]");
    return Array.isArray(parsed) ? parsed.filter((n): n is number => Number.isInteger(n) && n >= 0) : [];
  } catch {
    return [];
  }
}

export async function expireChecks(store: NeuronpoolStore, now: number): Promise<number> {
  let closed = 0;
  for (const probe of await store.listOpenVerifyJobs(CHECK_OPEN_LIMIT)) {
    if (probe.created_at > now - CHECK_EXPIRY_MS) break;
    if (await closeCheck(store, { ...probe, verifier_host_id: null }, "unverifiable", now, undefined, undefined, true)) closed += 1;
  }
  return closed;
}

export type CheckWork = { probe: VerifyJob; model: string; messages: unknown[]; token_ids: number[]; positions: number[] };

export async function leaseVerifyJob(store: NeuronpoolStore, checker: Host, now: number): Promise<CheckWork | null> {
  if (!mayCheck(checker) || !(await store.getVerifier(checker.id))) return null;
  const models = modelsOf(checker);
  const pools = new Map<string, number>();
  for (const probe of await store.listOpenVerifyJobs(CHECK_OPEN_LIMIT)) {
    if (probe.leased_at != null && probe.leased_at >= now - CHECK_STALE_MS) continue;
    if ((probe.attempts ?? 0) >= CHECK_TRIES) {
      await closeCheck(store, { ...probe, verifier_host_id: null }, "unverifiable", now, undefined, undefined, true);
      continue;
    }
    if (!modelsMatch(models, probe.model)) continue;
    let pool = pools.get(probe.model);
    if (pool === undefined) {
      pool = await store.countCheckerAccounts(probe.model, now - OFFLINE_AFTER_MS);
      pools.set(probe.model, pool);
    }
    if (!drawn(probe.id, checker.account_id, now, pool)) continue;
    const source = await store.getHost(probe.host_id);
    if (!source || source.revoked_at != null || (source.quarantined ?? 0) === 1) {
      await closeCheck(store, { ...probe, verifier_host_id: null }, "unverifiable", now);
      continue;
    }
    if (source.id === checker.id || source.account_id === checker.account_id) continue;
    if ((await mismatchJudges(store, source.id, now)).has(checker.account_id)) continue;
    if (await store.sharePool(source.id, checker.id)) continue;
    const job = await store.getJob(probe.job_id);
    const rows = job?.logprobs_blob ? unwrapLogprobs(job.logprobs_blob) : null;
    const messages = messagesOf(probe.request_json);
    if (!rows || !messages || rows.some((row) => typeof row.token_id !== "number")) {
      await closeCheck(store, { ...probe, verifier_host_id: null }, "unverifiable", now);
      continue;
    }
    if (!(await store.claimVerifyJob(probe.id, checker.id, now, now - CHECK_STALE_MS))) continue;
    return { probe, model: probe.model, messages, token_ids: rows.map((row) => row.token_id as number), positions: positionsOf(probe) };
  }
  return null;
}

function messagesOf(requestJson: string | null | undefined): unknown[] | null {
  try {
    const parsed = JSON.parse(requestJson ?? "") as { messages?: unknown };
    return Array.isArray(parsed.messages) && parsed.messages.length > 0 ? parsed.messages : null;
  } catch {
    return null;
  }
}

export function registerVerifyControlRoutes(app: App, deps: AppDeps) {
  app.post("/v1/host/verifier", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const computer = await computerFrom(c.get("store"), c.req.header("Authorization"));
    if (!computer) return c.json({ error: "unauthorized" }, 401);
    const body = await readBody(c);
    const hostId = textOf(body, "host_id");
    const host = await c.get("store").getHost(hostId);
    if (!host || !isComputer(computer, host)) return c.json({ error: "forbidden" }, 403);
    if (host.revoked_at != null) return c.json({ error: "host_revoked" }, 403);
    const artifact = textOf(body, "artifact_sha256").trim();
    if (!artifact) return c.json({ error: "artifact_required" }, 400);
    const row = await c.get("store").upsertVerifier({
      host_id: host.id,
      account_id: computer.account.id,
      artifact_sha256: artifact,
      backend: (textOf(body, "backend") || "cpu").trim() || "cpu",
      quant: typeof body.quant === "string" ? body.quant : null,
      last_heartbeat_at: host.last_heartbeat_at,
      created_at: now,
      updated_at: now,
    });
    return c.json({ ok: true, verifier: row });
  });

  app.post("/v1/host/verify/lease", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const computer = await computerFrom(c.get("store"), c.req.header("Authorization"));
    if (!computer) return c.json({ error: "unauthorized" }, 401);
    const body = await readBody(c);
    const hostId = textOf(body, "host_id");
    const host = await c.get("store").getHost(hostId);
    if (!host || !isComputer(computer, host)) return c.json({ error: "forbidden" }, 403);
    if (host.revoked_at != null) return c.json({ error: "host_revoked" }, 403);
    const leased = await leaseVerifyJob(c.get("store"), host, now);
    if (!leased) return c.json({ ok: true, job: null });
    return c.json({
      ok: true,
      job: { id: leased.probe.id, model: leased.model, messages: leased.messages, token_ids: leased.token_ids, positions: leased.positions },
    });
  });

  app.post("/v1/host/verify/:id/complete", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const computer = await computerFrom(c.get("store"), c.req.header("Authorization"));
    if (!computer) return c.json({ error: "unauthorized" }, 401);
    const store = c.get("store");
    const probe = await store.getVerifyJob(c.req.param("id"));
    if (!probe) return c.json({ error: "unknown_job" }, 404);
    const checker = probe.verifier_host_id ? await store.getHost(probe.verifier_host_id) : null;
    if (!checker || !isComputer(computer, checker)) return c.json({ error: "forbidden" }, 403);
    if (checker.revoked_at != null) return c.json({ error: "host_revoked" }, 403);
    const body = await readBody(c);
    const notify = { env: c.env, kv: c.env.STATS_KV };
    const resolved = await completeVerifyProbe({ store, verifyId: probe.id, verifierLogprobs: extractCompleteLogprobs(body), now, notify });
    if (resolved?.verdict === "mismatch") {
      const source = await store.getHost(probe.host_id);
      if (source) await testHost({ store, kv: c.env.CANARY_KV, host: source, model: probe.model, now });
    }
    return c.json({ ok: true, verdict: resolved?.verdict ?? null });
  });

  app.get("/v1/ops/verify", async (c) => {
    const opsKey = c.env.OPS_KEY;
    if (!opsKey) return c.json({ error: "ops_unconfigured" }, 503);
    if (!bearerMatches(c.req.header("Authorization"), opsKey)) return c.json({ error: "unauthorized" }, 401);
    const stats: VerifyHostStats[] = await c.get("store").listVerifyStats();
    return c.json({ stats });
  });
}

export type { TokenLogprob, Verifier, VerifyJob, VerifyHostStats };
