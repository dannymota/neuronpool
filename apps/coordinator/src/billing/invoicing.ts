import { eachAlone } from "../cron";
import { BUYER_LEDGER_REASONS } from "@neuronpool/shared";
import { randomId } from "../crypto";
import {
  defaultStripeHttp,
  ensureStripeCustomer,
  issueInvoice,
  type StripeHttp,
} from "./stripe";
import type { NeuronpoolStore } from "../storage/store";
import type { Account, InvoiceRun, InvoiceRunStatus } from "../types";
import { withAccountLock } from "../accounts/account-lock-client";

export const INVOICE_CRON_LIMIT = 500;
export const INVOICE_DAYS_UNTIL_DUE = 30;
export const INVOICE_MIN_MICROUSD = 500_000;
const CENT_MICROUSD = 10_000;
const CARRIED_MONTHS_MAX = 36;
const SETTLED_BUYER_REASONS = BUYER_LEDGER_REASONS.filter((reason) => reason !== "reserve" && reason !== "release");

export type MonthlyInvoiceDeps = {
  store: NeuronpoolStore;
  now: number;
  stripeHttp?: StripeHttp;
  stripeSecret?: string;
  accountLock?: DurableObjectNamespace;
  limit?: number;
};

export type MonthlyInvoiceOutcome = "issued" | "skipped" | "failed";

export type MonthlyInvoiceResult = {
  considered: number;
  issued: number;
  skipped: number;
  failed: number;
};

export function previousUtcMonth(now: number): { start: number; end: number; key: string } {
  const d = new Date(now);
  const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 1);
  const end = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  const month = new Date(start);
  const key = `${month.getUTCFullYear()}-${String(month.getUTCMonth() + 1).padStart(2, "0")}`;
  return { start, end, key };
}

export function invoiceRunIdempotencyKey(accountId: string, monthKey: string, path: string): string {
  return `invoice:${accountId}:${monthKey}:${path}`;
}

export async function unbilledMicrousd(store: NeuronpoolStore, accountId: string): Promise<number> {
  const [position, invoiced] = await Promise.all([store.getBalance(accountId, SETTLED_BUYER_REASONS), store.invoicedTotal(accountId)]);
  return Math.max(0, -position - invoiced);
}

export function billableMicrousd(usageMicrousd: number): number {
  if (!Number.isFinite(usageMicrousd) || usageMicrousd <= 0) return 0;
  return Math.round(usageMicrousd / CENT_MICROUSD) * CENT_MICROUSD;
}

async function unbilledSince(store: NeuronpoolStore, accountId: string, monthStart: number): Promise<number> {
  let start = monthStart;
  for (let carried = 0; carried < CARRIED_MONTHS_MAX; carried++) {
    const before = previousUtcMonth(start);
    if ((await store.getInvoiceRun(accountId, before.key))?.status !== "skipped_zero") break;
    start = before.start;
  }
  return start;
}

function resolveHttp(deps: MonthlyInvoiceDeps): StripeHttp | null {
  if (deps.stripeHttp) return deps.stripeHttp;
  if (deps.stripeSecret) return defaultStripeHttp(deps.stripeSecret);
  return null;
}

export function withStripeIdempotency(http: StripeHttp, accountId: string, monthKey: string): StripeHttp {
  return (path, init) => {
    const headers = new Headers(init.headers);
    if (!headers.has("Idempotency-Key")) {
      headers.set("Idempotency-Key", invoiceRunIdempotencyKey(accountId, monthKey, path));
    }
    return http(path, { ...init, headers });
  };
}

function claimRow(
  accountId: string,
  monthKey: string,
  now: number,
  status: InvoiceRunStatus,
  amountMicrousd: number,
  stripeInvoiceId: string | null,
): InvoiceRun {
  return {
    account_id: accountId,
    month_key: monthKey,
    amount_microusd: amountMicrousd,
    stripe_invoice_id: stripeInvoiceId,
    status,
    created_at: now,
  };
}

export async function runMonthlyInvoices(deps: MonthlyInvoiceDeps): Promise<MonthlyInvoiceResult> {
  const month = previousUtcMonth(deps.now);
  const limit = deps.limit ?? INVOICE_CRON_LIMIT;
  const accounts = await deps.store.listPendingInvoiceAccounts(month.key, limit);
  const result: MonthlyInvoiceResult = { considered: accounts.length, issued: 0, skipped: 0, failed: 0 };
  const http = resolveHttp(deps);
  const broken = await eachAlone("invoices", accounts, async (account) => {
    const outcome = await withAccountLock(deps.accountLock, account.id, () =>
      invoiceOneAccount({
        store: deps.store,
        account,
        now: deps.now,
        month,
        http,
      }),
    );
    if (outcome === "issued") result.issued += 1;
    else if (outcome === "failed") result.failed += 1;
    else result.skipped += 1;
  });
  result.failed += broken;
  return result;
}

async function invoiceOneAccount(opts: {
  store: NeuronpoolStore;
  account: Account;
  now: number;
  month: { start: number; end: number; key: string };
  http: StripeHttp | null;
}): Promise<MonthlyInvoiceOutcome> {
  const { store, account, now, month, http } = opts;
  if (await store.getInvoiceRun(account.id, month.key)) return "skipped";

  const since = await unbilledSince(store, account.id, month.start);
  const [usage, later, position, invoiced] = await Promise.all([
    store.monthInferenceDebits(account.id, since, month.end),
    store.monthInferenceDebits(account.id, month.end, now + 1),
    store.getBalance(account.id, SETTLED_BUYER_REASONS),
    store.invoicedTotal(account.id),
  ]);
  const uncovered = Math.max(0, -(position + later) - invoiced);
  const billed = billableMicrousd(Math.min(usage, uncovered));
  if (billed < INVOICE_MIN_MICROUSD) {
    await store.claimInvoiceMonth(claimRow(account.id, month.key, now, "skipped_zero", 0, null));
    return "skipped";
  }

  if (!http) return "skipped";

  let customerId = account.stripe_customer_id;
  const httpIdem = withStripeIdempotency(http, account.id, month.key);
  if (!customerId) {
    const customer = await ensureStripeCustomer({
      http: httpIdem,
      email: account.email,
      accountId: account.id,
    });
    if ("error" in customer) return "failed";
    customerId = customer.id;
    await store.updateAccount(account.id, { stripe_customer_id: customerId }, now);
  }

  const description = `NeuronPool usage ${month.key}`;
  const issued = await issueInvoice({
    http: httpIdem,
    customerId,
    accountId: account.id,
    microusd: billed,
    currency: "usd",
    daysUntilDue: INVOICE_DAYS_UNTIL_DUE,
    description,
    kind: "usage",
  });
  if ("error" in issued) return "failed";

  const already = await store.getInvoiceByStripeId(issued.stripeInvoiceId);
  if (!already) {
    await store.createInvoice({
      id: randomId(),
      account_id: account.id,
      stripe_invoice_id: issued.stripeInvoiceId,
      amount_microusd: billed,
      currency: "usd",
      status: issued.status,
      description,
      hosted_invoice_url: issued.hostedInvoiceUrl,
      created_at: now,
      updated_at: now,
      paid_at: null,
    });
  }

  await store.claimInvoiceMonth(
    claimRow(account.id, month.key, now, "issued", billed, issued.stripeInvoiceId),
  );
  if (account.deletion_finalized_at != null && later <= 0) await store.updateAccount(account.id, { stripe_customer_id: null }, now);
  return (await store.getInvoiceRun(account.id, month.key)) ? "issued" : "failed";
}
