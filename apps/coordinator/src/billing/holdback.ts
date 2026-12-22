import { eachAlone } from "../cron";
import {
  BUYER_REFUND_REASON,
  EARNINGS_HOLDBACK_MS,
  HOST_EARN_RELEASE_REASON,
  HOST_FORFEIT_REASON,
  HOST_HELD_LEDGER_REASONS,
} from "@neuronpool/shared";
import { randomId } from "../crypto";
import { recountPoolAnswer } from "../pools/pool-quota";
import { creditAccount, hostHeldBalance, settleJob } from "./metering";
import type { Counts } from "./token-count";
import type { NeuronpoolStore } from "../storage/store";
import type { Host, LedgerEntry } from "../types";

export const EARNINGS_RELEASE_LIMIT = 500;

export const FORFEIT_NOTE = "This computer failed two answer checks by two different checkers, so its earnings on hold were canceled.";
export const SHARED_FORFEIT_NOTE = "The computer that finished this answer failed its answer checks, so your part of the earning was canceled.";
export const REFUND_NOTE = "The computer that answered this question failed its answer checks, so the charge was returned.";
const RELEASE_ALONE_LIMIT = 50;
const FORFEIT_ROUNDS = 20;

export function refundKey(jobId: string): string {
  return `job:${jobId}:refund`;
}

function releaseDebitKey(heldId: string): string {
  return `held:${heldId}:release`;
}

function releaseCreditKey(heldId: string): string {
  return `held:${heldId}:earn`;
}

export type ReleaseMaturedDeps = {
  store: NeuronpoolStore;
  now: number;
  holdbackMs?: number;
  limit?: number;
};

export async function releaseMaturedEarnings(deps: ReleaseMaturedDeps): Promise<number> {
  const holdbackMs = deps.holdbackMs ?? EARNINGS_HOLDBACK_MS;
  const limit = deps.limit ?? EARNINGS_RELEASE_LIMIT;
  const cutoff = deps.now - holdbackMs;
  const rows = await deps.store.listHeldEarnings(cutoff, limit);
  const entry = (row: LedgerEntry, amount: number, reason: string, key: string): LedgerEntry => ({ id: randomId(), account_id: row.account_id, amount_microusd: amount, reason, job_id: row.job_id, idempotency_key: key, created_at: deps.now, note: null });
  const done = await deps.store.releaseEarnings(
    rows.map((row) => ({ held_id: row.id, out: entry(row, -row.amount_microusd, HOST_EARN_RELEASE_REASON, releaseDebitKey(row.id)), into: entry(row, row.amount_microusd, "host_earn", releaseCreditKey(row.id)) })),
  );
  let released = done.size;
  await eachAlone("release_earnings", rows.filter((one) => !done.has(one.id)).slice(0, RELEASE_ALONE_LIMIT), async (row) => {
    if (await releaseOneHeld(deps.store, row.id, row.account_id, row.amount_microusd, row.job_id, deps.now)) released++;
  });
  return released;
}

async function releaseOneHeld(
  store: NeuronpoolStore,
  heldId: string,
  accountId: string,
  amount: number,
  jobId: string | null,
  now: number,
): Promise<boolean> {
  if (amount <= 0) return false;
  const debitKey = releaseDebitKey(heldId);
  const creditKey = releaseCreditKey(heldId);
  if (await store.getLedgerByKey(creditKey)) return false;
  let debitRow = await store.getLedgerByKey(debitKey);
  if (!debitRow) {
    const remaining = await hostHeldBalance(store, accountId);
    if (remaining <= 0) {
      await store.insertLedger({ id: randomId(), account_id: accountId, amount_microusd: 0, reason: HOST_FORFEIT_REASON, job_id: jobId, idempotency_key: creditKey, created_at: now });
      return false;
    }
    const debitAmount = Math.min(amount, remaining);
    const inserted = await store.insertLedgerIfBalance(
      {
        id: randomId(),
        account_id: accountId,
        amount_microusd: -debitAmount,
        reason: HOST_EARN_RELEASE_REASON,
        job_id: jobId,
        idempotency_key: debitKey,
        created_at: now,
      },
      debitAmount,
      HOST_HELD_LEDGER_REASONS,
    );
    if (!inserted) return false;
    debitRow = await store.getLedgerByKey(debitKey);
  }
  if (!debitRow) return false;
  await creditAccount(store, accountId, Math.abs(debitRow.amount_microusd), "host_earn", creditKey, now, jobId);
  return true;
}

export type ForfeitResult = { forfeited: number; own: number; refunded: number; note: string };

type Taken = { forfeited: number; own: number; refunded: number };

async function takeBack(store: NeuronpoolStore, rows: LedgerEntry[], ownerId: string | null, now: number, notes: { owner: string; others: string; buyer: string }): Promise<Taken> {
  const taken: Taken = { forfeited: 0, own: 0, refunded: 0 };
  const buyers = new Map((await store.listJobsByIds(rows.flatMap((row) => row.job_id ?? []))).map((job) => [job.id, job.buyer_account_id]));
  const entries = rows.map((row) => {
    const buyer = row.job_id ? buyers.get(row.job_id) : undefined;
    const entry = (accountId: string, amount: number, reason: string, key: string, note: string): LedgerEntry => ({ id: randomId(), account_id: accountId, amount_microusd: amount, reason, job_id: row.job_id, idempotency_key: key, created_at: now, note });
    const returned = row.job_id && row.idempotency_key !== `job:${row.job_id}:host` ? `${refundKey(row.job_id)}:${row.id}` : refundKey(row.job_id ?? row.id);
    return {
      held_id: row.id,
      forfeit: entry(row.account_id, -row.amount_microusd, HOST_FORFEIT_REASON, releaseCreditKey(row.id), row.account_id === ownerId ? notes.owner : notes.others),
      refund: buyer ? entry(buyer, row.amount_microusd, BUYER_REFUND_REASON, returned, notes.buyer) : null,
    };
  });
  const done = await store.takeBackEarnings(entries);
  for (const row of rows) {
    if (done.refunded.has(row.id)) taken.refunded += row.amount_microusd;
    if (!done.taken.has(row.id)) continue;
    taken.forfeited += row.amount_microusd;
    if (row.account_id === ownerId) taken.own += row.amount_microusd;
  }
  return taken;
}

export async function forfeitHeldEarnings(
  store: NeuronpoolStore,
  host: Pick<Host, "id" | "account_id">,
  now: number,
  note: string = FORFEIT_NOTE,
): Promise<ForfeitResult> {
  const sum: Taken = { forfeited: 0, own: 0, refunded: 0 };
  for (let round = 0; round < FORFEIT_ROUNDS; round++) {
    const rows = await store.listHeldEarningsForHost(host.id, EARNINGS_RELEASE_LIMIT);
    if (rows.length === 0) break;
    const taken = await takeBack(store, rows, host.account_id, now, { owner: note, others: SHARED_FORFEIT_NOTE, buyer: REFUND_NOTE });
    if (taken.forfeited === 0) break;
    sum.forfeited += taken.forfeited;
    sum.own += taken.own;
    sum.refunded += taken.refunded;
  }
  return { ...sum, note };
}

export const UNREADABLE_NOTE = "This answer reached the site in a form it could not open, so it was not paid.";
export const UNREADABLE_REFUND_NOTE = "This answer could not be shown to you, so the charge was returned.";

export async function returnUnreadableAnswer(store: NeuronpoolStore, jobId: string, now: number): Promise<number> {
  const job = await store.getJob(jobId);
  if (job?.status === "completed" && job.billable !== 0 && job.gross_microusd == null) await settleJob(store, job, now, null, true);
  const rows = await store.listHeldEarningsForJob(jobId);
  if (rows.length === 0) return 0;
  return (await takeBack(store, rows, null, now, { owner: UNREADABLE_NOTE, others: UNREADABLE_NOTE, buyer: UNREADABLE_REFUND_NOTE })).refunded;
}

export const RECOUNT_NOTE = "The word count reported for this answer did not match its words, so it was counted again.";

export async function recountAnswer(store: NeuronpoolStore, jobId: string, counts: Counts, now: number, used: Counts = counts): Promise<void> {
  const before = await store.getJob(jobId);
  if (before?.status !== "completed") return;
  if (before.billable === 0) {
    await recountPoolAnswer(store, jobId, used.prompt, used.completion);
    await store.updateJob(jobId, { prompt_tokens: used.prompt, completion_tokens: used.completion }, now);
    return;
  }
  const fair = { prompt_tokens: Math.min(before.prompt_tokens ?? 0, counts.prompt), completion_tokens: Math.min(before.completion_tokens ?? 0, counts.completion) };
  if (fair.prompt_tokens === before.prompt_tokens && fair.completion_tokens === before.completion_tokens) return;
  const held = await store.listHeldEarningsForJob(jobId);
  const again = `${refundKey(jobId)}:recount`;
  const [charged, done] = await Promise.all([store.getLedgerByKey(`job:${jobId}:buyer`), store.getLedgerByKey(again)]);
  if (done) return;
  if (charged) {
    const undo = (accountId: string, amount: number, reason: string, key: string): LedgerEntry => ({ id: randomId(), account_id: accountId, amount_microusd: amount, reason, job_id: jobId, idempotency_key: key, created_at: now, note: RECOUNT_NOTE });
    await settleJob(store, { ...before, ...fair }, now, null, false, [
      undo(charged.account_id, Math.abs(charged.amount_microusd), BUYER_REFUND_REASON, again),
      ...held.map((earned) => undo(earned.account_id, -earned.amount_microusd, HOST_FORFEIT_REASON, releaseCreditKey(earned.id))),
    ]);
  }
  await store.updateJob(jobId, fair, now);
}
