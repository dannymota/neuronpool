import { eachAlone } from "../cron";
import {
  BUYER_LEDGER_REASONS,
  HOST_CASHABLE_LEDGER_REASONS,
  HOST_EARN_HELD_REASON,
  HOST_HELD_LEDGER_REASONS,
  priceJob,
  LONGEST_ANSWER_TOKENS,
} from "@neuronpool/shared";
import { randomId } from "../crypto";
import { priceForAudioSeconds, priceForImages, priceForModel, pricedAsAsked, type CatalogModel } from "../catalog";
import type { NotifyEnv, NotifyKv } from "../notifications/notify";
import { countPoolAnswer } from "../pools/pool-quota";
import type { HoldLimit, NeuronpoolStore } from "../storage/store";
import { earlierParts, isInvoiceAccount, type Account, type Host, type Job, type LedgerEntry } from "../types";

export async function creditAccount(
  store: NeuronpoolStore,
  accountId: string,
  amountMicrousd: number,
  reason: string,
  idempotencyKey: string,
  now: number,
  jobId: string | null = null,
  note: string | null = null,
): Promise<boolean> {
  return store.insertLedger({
    id: randomId(),
    account_id: accountId,
    amount_microusd: amountMicrousd,
    reason,
    job_id: jobId,
    idempotency_key: idempotencyKey,
    created_at: now,
    note,
  });
}

export function buyerBalance(store: NeuronpoolStore, accountId: string): Promise<number> {
  return store.getBalance(accountId, BUYER_LEDGER_REASONS);
}

export function hostBalance(store: NeuronpoolStore, accountId: string): Promise<number> {
  return store.getBalance(accountId, HOST_CASHABLE_LEDGER_REASONS);
}

export function hostHeldBalance(store: NeuronpoolStore, accountId: string): Promise<number> {
  return store.getBalance(accountId, HOST_HELD_LEDGER_REASONS);
}

export const DEFAULT_MAX_OUTPUT_TOKENS = 4096;

export function utcMonthBounds(now: number): { start: number; end: number } {
  const d = new Date(now);
  return {
    start: Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1),
    end: Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1),
  };
}

export { isInvoiceAccount };

export function effectiveMaxTokens(
  requested: number | null | undefined,
  cap = LONGEST_ANSWER_TOKENS,
): number {
  const wanted = Number.isFinite(requested) ? requested! : DEFAULT_MAX_OUTPUT_TOKENS;
  return Math.max(1, Math.min(wanted, cap));
}

export function holdFor(accountId: string, account: Account | null, jobId: string, estimateMicrousd: number, now: number): { entry: LedgerEntry; limit: HoldLimit } {
  const entry = {
    id: randomId(),
    account_id: accountId,
    amount_microusd: -estimateMicrousd,
    reason: "reserve",
    job_id: jobId,
    idempotency_key: `job:${jobId}:reserve`,
    created_at: now,
  };
  if (!isInvoiceAccount(account)) return { entry, limit: { kind: "balance", least: estimateMicrousd, reasons: BUYER_LEDGER_REASONS } };
  const { start, end } = utcMonthBounds(now);
  return { entry, limit: { kind: "month", adds: estimateMicrousd, from: start, to: end } };
}

export async function reserveJob(
  store: NeuronpoolStore,
  buyer: string | Account,
  jobId: string,
  estimateMicrousd: number,
  now: number,
): Promise<boolean> {
  const accountId = typeof buyer === "string" ? buyer : buyer.id;
  const account = typeof buyer === "string" ? await store.getAccountById(accountId) : buyer;
  const { entry, limit } = holdFor(accountId, account, jobId, estimateMicrousd, now);
  return limit.kind === "month" ? store.insertLedgerIfMonthlyCap(entry, limit.adds, limit.from, limit.to) : store.insertLedgerIfBalance(entry, limit.least, limit.reasons);
}

export async function releaseReserve(store: NeuronpoolStore, accountId: string, jobId: string, now: number): Promise<boolean> {
  const reserved = await store.getLedgerByKey(`job:${jobId}:reserve`);
  if (!reserved) return false;
  return creditAccount(store, accountId, -reserved.amount_microusd, "release", `job:${jobId}:release`, now, jobId);
}

export type AbandonNotify = { env?: NotifyEnv | null; kv?: NotifyKv | null; fetch?: typeof fetch };

export async function abandonJob(store: NeuronpoolStore, jobId: string, reason: string, now: number, notify?: AbandonNotify): Promise<boolean> {
  const failed = await store.failJobIfOpen(jobId, reason, now);
  if (!failed || (failed.billable ?? 1) === 1) await store.releaseFailedHold(jobId, now);
  if (!failed) return false;
  if (failed.host_id) {
    const { failShadowProbe } = await import("../jobs/shadow");
    await failShadowProbe({ store, job: failed, now, notify }).catch(() => null);
  }
  return true;
}

export const HOLD_GRACE_MS = 2 * 60_000;
export const HOLD_SWEEP_LIMIT = 200;

export async function releaseStrandedHolds(store: NeuronpoolStore, now: number): Promise<number> {
  const ids = await store.listFailedJobsHolding(now - HOLD_GRACE_MS, HOLD_SWEEP_LIMIT);
  const failed = await eachAlone("release_holds", ids.map((id) => ({ id })), ({ id }) => store.releaseFailedHold(id, now));
  return ids.length - failed;
}

function settleGross(listed: CatalogModel | null, job: Job): number {
  const model = listed ? pricedAsAsked(listed, job.ask_price) : null;
  if (job.kind === "image" || job.kind === "stt") {
    const units = job.media_units ?? (job.kind === "image" ? (job.completion_tokens ?? 1) : (job.prompt_tokens ?? 0));
    if (model) {
      return job.kind === "image" ? priceForImages(model, units) : priceForAudioSeconds(model, units);
    }
  }
  const earlier = earlierParts(job).reduce((sum, part) => sum + part.completion_tokens, 0);
  const asked = Math.max(0, (job.prompt_tokens ?? 0) - earlier);
  const written = (job.completion_tokens ?? 0) + earlier;
  if (model) return priceForModel(model, asked, written);
  return priceJob(asked, written);
}

export async function settleJob(
  store: NeuronpoolStore,
  job: Job,
  now: number,
  answeredBy?: Host | null,
  again = false,
  undoing: LedgerEntry[] = [],
): Promise<{ charged: boolean; gross: number; host: number }> {
  if (job.status !== "completed") {
    return { charged: false, gross: 0, host: 0 };
  }
  if ((job.billable ?? 1) === 0) {
    const counted = await store.insertPoolUsage({
      id: job.id,
      pool_id: job.pool_id ?? null,
      account_id: job.buyer_account_id,
      host_id: job.host_id,
      model: job.model,
      prompt_tokens: job.prompt_tokens ?? 0,
      completion_tokens: job.completion_tokens ?? 0,
      created_at: now,
    });
    if (counted) {
      await Promise.all([
        job.pool_id ? countPoolAnswer({ store, poolId: job.pool_id, accountId: job.buyer_account_id, completionTokens: job.completion_tokens ?? 0, now }) : null,
        job.host_id ? store.notePoolWork(job.host_id, utcDay(now)) : null,
      ]);
    }
    return { charged: false, gross: 0, host: 0 };
  }
  const [listed, before, reservedRow, charged, hostRow] = await Promise.all([
    store.getModel(job.model),
    job.host_id ? store.poolWorkShares(job.host_id, utcDay(now) - POOL_WORK_DAYS + 1) : [],
    store.getLedgerByKey(`job:${job.id}:reserve`),
    again ? store.getLedgerByKey(`job:${job.id}:buyer`) : null,
    !job.host_id ? null : answeredBy?.id === job.host_id ? answeredBy : store.getHost(job.host_id),
  ]);
  const gross = settleGross(listed, job);
  const reserved = reservedRow ? Math.abs(reservedRow.amount_microusd) : gross;
  const debit = charged ? Math.abs(charged.amount_microusd) : Math.min(gross, reserved);
  const row = (accountId: string, amount: number, reason: string, part: string): LedgerEntry => ({
    id: randomId(),
    account_id: accountId,
    amount_microusd: amount,
    reason,
    job_id: job.id,
    idempotency_key: `job:${job.id}:${part}${undoing.length > 0 && part !== "release" ? ":recount" : ""}`,
    created_at: now,
    note: null,
  });
  const fresh = undoing.length === 0 && job.gross_microusd == null;
  const parts = earlierParts(job);
  const written = (job.completion_tokens ?? 0) + parts.reduce((sum, part) => sum + part.completion_tokens, 0);
  const earlier = await Promise.all(parts.map((part) => store.getHost(part.host_id)));
  const shares = parts.map((part, index) => (earlier[index] && written > 0 ? Math.floor((debit * part.completion_tokens) / written) : 0));
  const finisher = debit - shares.reduce((sum, share) => sum + share, 0);
  const pooled = hostRow && !charged ? poolShares(before, hostRow, finisher, fresh) : [];
  const own = finisher - pooled.reduce((sum, share) => sum + share.amount, 0);
  const earned = [
    ...shares.flatMap((share, index) => (share > 0 ? [row(earlier[index]!.account_id, share, HOST_EARN_HELD_REASON, `host:${index}`)] : [])),
    ...pooled.map((share) => row(share.account_id, share.amount, HOST_EARN_HELD_REASON, `pool:${share.account_id}`)),
    ...(hostRow ? [row(hostRow.account_id, own, HOST_EARN_HELD_REASON, "host")] : []),
  ];
  const toAsker = charged ? 0 : earned.reduce((sum, entry) => sum + (entry.account_id === job.buyer_account_id ? entry.amount_microusd : 0), 0);
  const paid = debit - toAsker;
  await store.settleLedger(
    job.id,
    [
      ...undoing,
      ...(reservedRow ? [row(job.buyer_account_id, -reservedRow.amount_microusd, "release", "release")] : []),
      row(job.buyer_account_id, 0 - paid, "inference", "buyer"),
      ...earned.filter((entry) => entry.account_id !== job.buyer_account_id),
    ],
    paid,
    now,
    fresh && hostRow ? { host_id: hostRow.id, day: utcDay(now) } : null,
  );
  return { charged: true, gross: paid, host: job.host_id ? paid : 0 };
}

export const POOL_WORK_DAYS = 7;

function utcDay(now: number): number {
  return Math.floor(now / 86_400_000);
}

function poolShares(before: { account_id: string; answers: number }[], host: Host, amount: number, fresh: boolean): { account_id: string; amount: number }[] {
  const owners = before.map((owner) => (fresh && owner.account_id === host.account_id ? { ...owner, answers: owner.answers + 1 } : owner));
  const answers = owners.reduce((sum, owner) => sum + owner.answers, 0);
  if (answers <= 0 || amount <= 0) return [];
  return owners
    .filter((owner) => owner.account_id !== host.account_id)
    .map((owner) => ({ account_id: owner.account_id, amount: Math.floor((amount * owner.answers) / answers) }))
    .filter((share) => share.amount > 0);
}

export const SETTLE_RETRY_AFTER_MS = 60_000;
export const SETTLE_RETRY_LIMIT = 200;

export async function settleMissedJobs(store: NeuronpoolStore, now: number): Promise<number> {
  const jobs = await store.listUnsettledJobs(now - SETTLE_RETRY_AFTER_MS, SETTLE_RETRY_LIMIT);
  return jobs.length - (await eachAlone("settle_jobs", jobs, (job) => settleJob(store, job, now, null, true)));
}

export function cashoutKey(cashoutId: string): string {
  return `cashout:${cashoutId}`;
}

export async function cashOut(
  store: NeuronpoolStore,
  accountId: string,
  amountMicrousd: number,
  minMicrousd: number,
  now: number,
  cashoutId: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (amountMicrousd < minMicrousd) return { ok: false, error: "below_minimum" };
  const inserted = await store.insertLedgerIfBalance(
    {
      id: randomId(),
      account_id: accountId,
      amount_microusd: -amountMicrousd,
      reason: "cashout",
      job_id: null,
      idempotency_key: cashoutKey(cashoutId),
      created_at: now,
    },
    amountMicrousd,
    HOST_CASHABLE_LEDGER_REASONS,
  );
  if (inserted) return { ok: true };
  const existing = await store.getLedgerByKey(cashoutKey(cashoutId));
  return { ok: false, error: existing ? "already_processed" : "insufficient_balance" };
}
