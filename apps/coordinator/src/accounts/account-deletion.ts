import { eachAlone } from "../cron";
import {
  CASHOUT_MIN_MICROUSD,
  HOST_CASHABLE_LEDGER_REASONS,
  HOST_EARN_FORFEIT_REASON,
} from "@neuronpool/shared";
import { randomId } from "../crypto";
import { filesFor } from "../files";
import { leaveForGood } from "../pools/leaving";
import { trainingHubFor, type TrainingHub } from "../training/keeper";
import { INVOICE_MIN_MICROUSD, unbilledMicrousd } from "../billing/invoicing";
import { hostBalance, isInvoiceAccount } from "../billing/metering";
import { resolveStripeMode, stripeSecretConfigured } from "../billing/stripe";
import type { NeuronpoolStore } from "../storage/store";
import type { Account, LedgerPage, Place } from "../types";

export const ACCOUNT_DELETION_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
export const DELETED_UNUSABLE_PASSWORD = "deleted$unusable";
export const EXPORT_PAGE = 1_000;
export const ACCOUNT_DELETION_CRON_LIMIT = 100;
export const ACCOUNT_DELETION_FORFEIT_NOTE = "Account deleted. Earnings that were not cashed out were given up.";
export const ACCOUNT_DELETION_HELD_FORFEIT_NOTE = "Account deleted. Earnings still on hold were given up.";

export function anonymizedAccountEmail(accountId: string): string {
  return `deleted-${accountId}@invalid.invalid`;
}

export function deletionForfeitKey(accountId: string): string {
  return `account_deletion_forfeit:${accountId}`;
}

export type DeletionEarningsCheck = { released_microusd: number; cashable: boolean };

export type PayoutRails = { stripe: boolean; usdc: boolean };

export function payoutRails(env: { STRIPE_MODE?: string; STRIPE_SECRET_KEY?: string; CHAIN_RPC_URL?: string; USDC_CONTRACT_ADDRESS?: string; AIR_GAPPED?: string }): PayoutRails {
  if (env.AIR_GAPPED === "1") return { stripe: false, usdc: false };
  return {
    stripe: stripeSecretConfigured(resolveStripeMode(env.STRIPE_MODE, env.STRIPE_SECRET_KEY), env.STRIPE_SECRET_KEY),
    usdc: Boolean(env.CHAIN_RPC_URL?.trim() && env.USDC_CONTRACT_ADDRESS?.trim()),
  };
}

type Payee = Pick<Account, "stripe_connect_id" | "connect_payouts_ready" | "usdc_wallet">;

export function canBePaid(account: Payee, rails: PayoutRails): boolean {
  return (rails.stripe && Boolean(account.stripe_connect_id) && account.connect_payouts_ready === 1) || (rails.usdc && Boolean(account.usdc_wallet));
}

export async function deletionEarningsCheck(store: NeuronpoolStore, account: Payee & Pick<Account, "id">, rails: PayoutRails): Promise<DeletionEarningsCheck> {
  const released = await hostBalance(store, account.id);
  return { released_microusd: released, cashable: released >= CASHOUT_MIN_MICROUSD && canBePaid(account, rails) };
}

async function forfeitRemaining(
  store: NeuronpoolStore,
  accountId: string,
  balance: number,
  reason: string,
  key: string,
  note: string,
  reasons: readonly string[],
  now: number,
): Promise<number> {
  const existing = await store.getLedgerByKey(key);
  if (existing) return Math.abs(existing.amount_microusd);
  if (balance <= 0) return 0;
  const inserted = await store.insertLedgerIfBalance(
    {
      id: randomId(),
      account_id: accountId,
      amount_microusd: -balance,
      reason,
      job_id: null,
      idempotency_key: key,
      created_at: now,
      note,
    },
    balance,
    reasons,
  );
  return inserted ? balance : 0;
}

export async function forfeitDeletedAccountEarnings(
  store: NeuronpoolStore,
  accountId: string,
  now: number,
): Promise<{ released_forfeited: number; held_forfeited: number }> {
  const released = await hostBalance(store, accountId);
  const released_forfeited = await forfeitRemaining(
    store,
    accountId,
    released,
    HOST_EARN_FORFEIT_REASON,
    deletionForfeitKey(accountId),
    ACCOUNT_DELETION_FORFEIT_NOTE,
    HOST_CASHABLE_LEDGER_REASONS,
    now,
  );
  const held_forfeited = await store.forfeitHeld(accountId, ACCOUNT_DELETION_HELD_FORFEIT_NOTE, now);
  return { released_forfeited, held_forfeited };
}

export async function revokeAccountAccess(store: NeuronpoolStore, accountId: string, now: number): Promise<void> {
  const [keys, tokens, hosts] = await Promise.all([
    store.listApiKeys(accountId),
    store.listHostTokens(accountId),
    store.listHosts(accountId),
  ]);
  for (const key of keys) {
    if (key.revoked_at == null) await store.revokeApiKey(key.id, accountId, now);
  }
  for (const token of tokens) {
    if (token.revoked_at == null) await store.revokeHostToken(token.id, accountId, now);
  }
  for (const host of hosts) {
    if ((host.revoked_at ?? null) == null) await store.revokeHost(host.id, accountId, now);
  }
  await store.deleteSessionsForAccount(accountId);
}

export async function scheduleAccountDeletion(
  store: NeuronpoolStore,
  accountId: string,
  now: number,
  graceMs = ACCOUNT_DELETION_GRACE_MS,
): Promise<Account | null> {
  const current = await store.getAccountById(accountId);
  if (!current) return null;
  if (current.deletion_requested_at == null) {
    await store.updateAccount(
      accountId,
      {
        email: anonymizedAccountEmail(accountId),
        password_hash: DELETED_UNUSABLE_PASSWORD,
        google_sub: null,
        deletion_requested_at: now,
        deletion_finalize_at: now + graceMs,
      },
      now,
    );
  }
  await revokeAccountAccess(store, accountId, now);
  return store.getAccountById(accountId);
}

export type Forget = (accountId: string) => Promise<void>;

export async function finalizeAccountDeletion(store: NeuronpoolStore, accountId: string, now: number, rooms: TrainingHub = trainingHubFor(store, filesFor({}, undefined), undefined), forget?: Forget): Promise<boolean> {
  const current = await store.getAccountById(accountId);
  if (!current || current.deletion_requested_at == null) return false;
  if (current.deletion_finalized_at != null) return true;
  if ((current.deletion_finalize_at ?? Number.POSITIVE_INFINITY) > now) return false;

  await revokeAccountAccess(store, accountId, now);
  for (const pool of await store.listPoolsForAccount(accountId)) await leaveForGood(store, rooms, pool, accountId, now);
  await forget?.(accountId);
  await forfeitDeletedAccountEarnings(store, accountId, now);
  await store.updateAccount(
    accountId,
    {
      email: anonymizedAccountEmail(accountId),
      password_hash: DELETED_UNUSABLE_PASSWORD,
      google_sub: null,
      stripe_customer_id: isInvoiceAccount(current) && (await unbilledMicrousd(store, accountId)) >= INVOICE_MIN_MICROUSD ? current.stripe_customer_id : null,
      stripe_connect_id: null,
      deletion_finalized_at: now,
    },
    now,
  );
  return true;
}

export async function runAccountDeletionTick(opts: {
  store: NeuronpoolStore;
  now: number;
  limit?: number;
  rooms?: TrainingHub;
  forget?: Forget;
}): Promise<number> {
  const pending = await opts.store.listAccountsPendingDeletion(opts.now, opts.limit ?? ACCOUNT_DELETION_CRON_LIMIT);
  let finalized = 0;
  await eachAlone("account_deletion", pending, async (account) => {
    if (await finalizeAccountDeletion(opts.store, account.id, opts.now, opts.rooms, opts.forget)) finalized += 1;
  });
  return finalized;
}

async function* questionsOf(store: NeuronpoolStore, accountId: string) {
  let before: Place | undefined;
  for (;;) {
    const page = await store.listJobsForAccount(accountId, 0, EXPORT_PAGE, before);
    yield* page.map(({ host_id: _host, ...line }) => ({ ...line, pool_id: line.pool_id ?? null }));
    if (page.length < EXPORT_PAGE) return;
    before = { at: page.at(-1)!.created_at, id: page.at(-1)!.id };
  }
}

async function* moneyOf(store: NeuronpoolStore, accountId: string) {
  let before: number | null = null;
  do {
    const page: LedgerPage = await store.ledgerPage(accountId, before, EXPORT_PAGE);
    yield* page.rows.map(({ id, amount_microusd, reason, job_id, created_at }) => ({ id, amount_microusd, reason, job_id, created_at }));
    before = page.next;
  } while (before !== null);
}

async function* listText(name: string, rows: AsyncIterable<unknown>): AsyncGenerator<string> {
  yield `,${JSON.stringify(name)}:[`;
  let text = "";
  let first = true;
  for await (const row of rows) {
    text += `${first ? "" : ","}${JSON.stringify(row)}`;
    first = false;
    if (text.length < 65_536) continue;
    yield text;
    text = "";
  }
  yield `${text}]`;
}

async function* exportText(store: NeuronpoolStore, account: Account, now: number): AsyncGenerator<string> {
  const [keys, tokens, hosts, pools, usage, trainings] = await Promise.all([
    store.listApiKeys(account.id),
    store.listHostTokens(account.id),
    store.listHosts(account.id),
    store.listPoolsForAccount(account.id),
    store.usageForAccount(account.id, 0),
    store.listOwnTrainings(account.id),
  ]);
  const roles = await Promise.all(pools.map(async ({ id, name }) => ({ id, name, role: (await store.getPoolMembership(id, account.id))?.role ?? null })));
  const facts = {
    exported_at: now,
    account: {
      id: account.id,
      email: account.email,
      created_at: account.created_at,
      billing_mode: account.billing_mode,
      stripe_customer_id: account.stripe_customer_id,
      stripe_connect_id: account.stripe_connect_id,
      connect_payouts_ready: account.connect_payouts_ready === 1,
      auto_payout: account.auto_payout === 1,
    },
    keys: keys.map(({ id, created_at, revoked_at }) => ({ id, created_at, revoked_at })),
    host_tokens: tokens.map(({ id, created_at, revoked_at }) => ({ id, created_at, revoked_at })),
    hosts: hosts.map(({ id, os, hostname, created_at, revoked_at }) => ({ id, os, hostname, created_at, revoked_at: revoked_at ?? null })),
    pools: roles,
    usage,
    trainings: trainings.map((t) => ({ id: t.id, name: t.name, method: t.method, base: t.base_name, status: t.status, created_at: t.created_at, finished_at: t.finished_at })),
  };
  yield JSON.stringify(facts).slice(0, -1);
  yield* listText("jobs", questionsOf(store, account.id));
  yield* listText("ledger", moneyOf(store, account.id));
  yield "}";
}

export function accountExport(store: NeuronpoolStore, account: Account, now: number): ReadableStream<Uint8Array> {
  const text = exportText(store, account, now);
  const encoder = new TextEncoder();
  return new ReadableStream({
    async pull(controller) {
      const { value, done } = await text.next();
      if (done) controller.close();
      else controller.enqueue(encoder.encode(value));
    },
    async cancel() {
      await text.return(undefined);
    },
  });
}
