import { packById, type CreditPackId } from "@neuronpool/shared";
import { creditReferralOnDeposit } from "./referral";
import type { NeuronpoolStore } from "../storage/store";
import { creditAccount } from "./metering";
import { giveCreditsBack, notePayment, takeCreditsBack } from "./taken-back";
import { isAirGapped } from "../env";
import { log } from "../log";
import type { Bindings } from "../types";

export type StripeHttp = (path: string, init: RequestInit) => Promise<Response>;

export const STRIPE_WAIT_MS = 10_000;
const CONNECT_VERSION = "2026-07-29.preview";

async function readJson<T extends object>(res: Response): Promise<T> {
  try {
    const json = (await res.json()) as unknown;
    return (json && typeof json === "object" ? json : {}) as T;
  } catch {
    return {} as T;
  }
}

export function defaultStripeHttp(secret: string): StripeHttp {
  return (path, init) => {
    const headers = new Headers(init.headers ?? {});
    if (!headers.has("Authorization")) headers.set("Authorization", `Bearer ${secret}`);
    return fetch(`https://api.stripe.com${path}`, { ...init, headers, signal: init.signal ?? AbortSignal.timeout(STRIPE_WAIT_MS) }).catch(
      () => new Response(JSON.stringify({ error: { message: "stripe_unreachable" } }), { status: 504, headers: { "Content-Type": "application/json" } }),
    );
  };
}

export type StripeMode = "test" | "live";

export function resolveStripeMode(mode: string | undefined, secret?: string): StripeMode {
  if (mode === "live" || mode === "test") return mode;
  return secret && keyIsLive(secret) ? "live" : "test";
}

function keyIsLive(secret: string): boolean {
  return secret.startsWith("sk_live_") || secret.startsWith("rk_live_") || secret.startsWith("pk_live_");
}

export function stripeModeKeyError(mode: StripeMode, secret: string | undefined): string | null {
  if (!secret) return null;
  if (mode === "live" && !keyIsLive(secret)) return "stripe_live_key_required";
  if (mode === "test" && keyIsLive(secret)) return "stripe_test_key_required";
  return null;
}

export function stripeSecretConfigured(mode: StripeMode, secret: string | undefined): boolean {
  return Boolean(secret) && stripeModeKeyError(mode, secret) === null;
}

export async function createCheckoutSession(opts: {
  http: StripeHttp;
  appUrl: string;
  accountId: string;
  email: string;
  packId: CreditPackId;
  integrationSuffix: string;
  referralCode?: string;
  holdId?: string;
  expiresAt?: number;
}): Promise<{ url: string } | { error: string; status: number }> {
  const pack = packById(opts.packId);
  if (!pack) return { error: "unknown_pack", status: 400 };
  const body = new URLSearchParams();
  body.set("mode", "payment");
  body.set("success_url", `${opts.appUrl}/dashboard/usage?flash=checkout_success#credits`);
  body.set("cancel_url", `${opts.appUrl}/dashboard/usage?flash=checkout_cancel`);
  body.set("client_reference_id", opts.accountId);
  body.set("customer_email", opts.email);
  body.set("payment_intent_data[receipt_email]", opts.email);
  body.set("metadata[account_id]", opts.accountId);
  body.set("metadata[pack_id]", pack.id);
  body.set("metadata[microusd]", String(pack.microusd));
  if (opts.referralCode) body.set("metadata[referral_code]", opts.referralCode);
  if (opts.holdId) body.set("metadata[hold_id]", opts.holdId);
  if (opts.expiresAt) body.set("expires_at", String(Math.ceil(opts.expiresAt / 1000)));
  body.set("line_items[0][quantity]", "1");
  body.set("line_items[0][price_data][currency]", "usd");
  body.set("line_items[0][price_data][unit_amount]", String(pack.usd * 100));
  body.set("line_items[0][price_data][product_data][name]", pack.label);
  body.set("integration_identifier", `neuronpool_credits_${opts.integrationSuffix}`);
  const res = await opts.http("/v1/checkout/sessions", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  const json = await readJson<{ url?: string; error?: { message?: string } }>(res);
  if (!res.ok || !json.url) {
    return { error: json.error?.message ?? "stripe_checkout_failed", status: 502 };
  }
  return { url: json.url };
}

export const PAYOUT_COUNTRIES = [
  "US", "CA", "GB", "CH", "AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU", "IE", "IT", "LV", "LT", "LI", "LU", "MT", "NL", "NO", "PL", "PT", "RO", "SK", "SI", "ES", "SE",
] as const;

export function payoutCountry(value: unknown): string | null {
  const code = typeof value === "string" ? value.trim().toUpperCase() : "";
  return (PAYOUT_COUNTRIES as readonly string[]).includes(code) ? code : null;
}

export function payoutCountryChoices(): Array<{ code: string; name: string }> {
  const names = new Intl.DisplayNames(["en"], { type: "region" });
  return PAYOUT_COUNTRIES.map((code) => ({ code, name: names.of(code) ?? code })).sort((x, y) => x.name.localeCompare(y.name));
}

export async function createConnectAccount(opts: {
  http: StripeHttp;
  email: string;
  country: string;
  idempotencyKey?: string;
}): Promise<{ id: string } | { error: string }> {
  const res = await opts.http("/v2/core/accounts", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Stripe-Version": CONNECT_VERSION,
      ...(opts.idempotencyKey ? { "Idempotency-Key": opts.idempotencyKey } : {}),
    },
    body: JSON.stringify({
      contact_email: opts.email,
      display_name: opts.email,
      dashboard: "express",
      defaults: {
        responsibilities: {
          fees_collector: "application",
          losses_collector: "application",
        },
      },
      identity: { country: opts.country.toLowerCase() },
      configuration: {
        recipient: {
          capabilities: {
            stripe_balance: { stripe_transfers: { requested: true } },
          },
        },
      },
      include: ["configuration.recipient", "identity", "requirements"],
    }),
  });
  const json = await readJson<{ id?: string; error?: { message?: string } }>(res);
  if (!res.ok || !json.id) return { error: json.error?.message ?? "connect_create_failed" };
  return { id: json.id };
}

export async function connectTransfersActive(opts: { http: StripeHttp; accountId: string }): Promise<boolean | null> {
  const res = await opts.http(`/v2/core/accounts/${encodeURIComponent(opts.accountId)}?include[0]=configuration.recipient`, {
    method: "GET",
    headers: { "Stripe-Version": CONNECT_VERSION },
  });
  if (!res.ok) return null;
  const json = await readJson<{ configuration?: { recipient?: { capabilities?: { stripe_balance?: { stripe_transfers?: { status?: unknown } } } } } }>(res);
  const status = json.configuration?.recipient?.capabilities?.stripe_balance?.stripe_transfers?.status;
  return typeof status === "string" ? status === "active" : null;
}

export async function createAccountLink(opts: {
  http: StripeHttp;
  accountId: string;
  appUrl: string;
}): Promise<{ url: string } | { error: string }> {
  const body = new URLSearchParams();
  body.set("account", opts.accountId);
  body.set("refresh_url", `${opts.appUrl}/dashboard/earnings/connect?flash=connect_refresh`);
  body.set("return_url", `${opts.appUrl}/dashboard/earnings?flash=connect_return`);
  body.set("type", "account_onboarding");
  const res = await opts.http("/v1/account_links", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  const json = await readJson<{ url?: string; error?: { message?: string } }>(res);
  if (!res.ok || !json.url) return { error: json.error?.message ?? "account_link_failed" };
  return { url: json.url };
}

export type TransferResult = { id: string } | { error: string; refused: boolean };

export async function transferExists(opts: { http: StripeHttp; destination: string; group: string }): Promise<boolean | null> {
  const query = new URLSearchParams({ transfer_group: opts.group, destination: opts.destination, limit: "1" });
  const res = await opts.http(`/v1/transfers?${query}`, { method: "GET" });
  if (!res.ok) return null;
  const json = await readJson<{ data?: unknown }>(res);
  return Array.isArray(json.data) ? json.data.length > 0 : null;
}

const TRANSFER_WAITS_MS = [500, 1500];

export async function transferToConnect(opts: {
  http: StripeHttp;
  destination: string;
  amountCents: number;
  idempotencyKey: string;
}): Promise<TransferResult> {
  const body = new URLSearchParams();
  body.set("amount", String(opts.amountCents));
  body.set("currency", "usd");
  body.set("destination", opts.destination);
  body.set("transfer_group", opts.idempotencyKey);
  const res = await opts.http("/v1/transfers", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "Idempotency-Key": opts.idempotencyKey,
    },
    body,
  });
  const json = await readJson<{ id?: string; error?: { message?: string; type?: string } }>(res);
  if (res.ok && json.id) return { id: json.id };
  const refused = res.status >= 400 && res.status < 500 && res.status !== 409 && res.status !== 429 && json.error?.type !== "idempotency_error";
  return { error: json.error?.message ?? "transfer_failed", refused };
}

export async function transferToConnectWithRetry(
  opts: Parameters<typeof transferToConnect>[0],
  waits: readonly number[] = TRANSFER_WAITS_MS,
): Promise<TransferResult> {
  let last: TransferResult = { error: "transfer_failed", refused: false };
  for (let attempt = 0; attempt <= waits.length; attempt++) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, waits[attempt - 1]));
    try {
      last = await transferToConnect(opts);
    } catch (err) {
      last = { error: err instanceof Error ? err.message : "transfer_failed", refused: false };
    }
    if ("id" in last || last.refused) return last;
  }
  return last;
}

export function payableCents(microusd: number): { cents: number; microusd: number } {
  const cents = Math.max(0, Math.floor(microusd / 10_000));
  return { cents, microusd: cents * 10_000 };
}

function microusdToCents(microusd: number): number {
  return Math.round(microusd / 10_000);
}

export async function ensureStripeCustomer(opts: {
  http: StripeHttp;
  email: string;
  accountId: string;
}): Promise<{ id: string } | { error: string }> {
  const body = new URLSearchParams();
  body.set("email", opts.email);
  body.set("metadata[account_id]", opts.accountId);
  const res = await opts.http("/v1/customers", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  const json = await readJson<{ id?: string; error?: { message?: string } }>(res);
  if (!res.ok || !json.id) return { error: json.error?.message ?? "customer_create_failed" };
  return { id: json.id };
}

type StripeInvoiceResponse = {
  id?: string;
  status?: string;
  hosted_invoice_url?: string;
  error?: { message?: string };
};

export type StripeInvoiceOk = {
  id: string;
  status: string;
  hostedInvoiceUrl: string | null;
};

function normalizeInvoice(json: StripeInvoiceResponse): StripeInvoiceOk {
  return {
    id: json.id!,
    status: json.status ?? "open",
    hostedInvoiceUrl: json.hosted_invoice_url ?? null,
  };
}

export async function createInvoiceItem(opts: {
  http: StripeHttp;
  customerId: string;
  invoiceId: string;
  amountMicrousd: number;
  currency: string;
  description?: string;
}): Promise<{ id: string } | { error: string }> {
  const body = new URLSearchParams();
  body.set("customer", opts.customerId);
  body.set("invoice", opts.invoiceId);
  body.set("amount", String(microusdToCents(opts.amountMicrousd)));
  body.set("currency", opts.currency);
  if (opts.description) body.set("description", opts.description);
  const res = await opts.http("/v1/invoiceitems", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  const json = await readJson<{ id?: string; error?: { message?: string } }>(res);
  if (!res.ok || !json.id) return { error: json.error?.message ?? "invoice_item_failed" };
  return { id: json.id };
}

export async function createInvoice(opts: {
  http: StripeHttp;
  customerId: string;
  accountId: string;
  microusd: number;
  daysUntilDue: number;
  description?: string;
  kind?: InvoiceKind;
}): Promise<StripeInvoiceOk | { error: string }> {
  const body = new URLSearchParams();
  body.set("customer", opts.customerId);
  body.set("collection_method", "send_invoice");
  body.set("days_until_due", String(opts.daysUntilDue));
  body.set("auto_advance", "false");
  body.set("pending_invoice_items_behavior", "exclude");
  body.set("metadata[account_id]", opts.accountId);
  body.set("metadata[microusd]", String(opts.microusd));
  body.set("metadata[np_kind]", opts.kind ?? "prepay");
  if (opts.description) body.set("description", opts.description);
  const res = await opts.http("/v1/invoices", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  const json = await readJson<StripeInvoiceResponse>(res);
  if (!res.ok || !json.id) return { error: json.error?.message ?? "invoice_create_failed" };
  return normalizeInvoice(json);
}

export async function finalizeInvoice(opts: {
  http: StripeHttp;
  invoiceId: string;
}): Promise<StripeInvoiceOk | { error: string }> {
  const res = await opts.http(`/v1/invoices/${opts.invoiceId}/finalize`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
  });
  const json = await readJson<StripeInvoiceResponse>(res);
  if (!res.ok || !json.id) return { error: json.error?.message ?? "invoice_finalize_failed" };
  return normalizeInvoice(json);
}

export async function sendInvoice(opts: {
  http: StripeHttp;
  invoiceId: string;
}): Promise<StripeInvoiceOk | { error: string }> {
  const res = await opts.http(`/v1/invoices/${opts.invoiceId}/send`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
  });
  const json = await readJson<StripeInvoiceResponse>(res);
  if (!res.ok || !json.id) return { error: json.error?.message ?? "invoice_send_failed" };
  return normalizeInvoice(json);
}

export type InvoiceKind = "prepay" | "usage";

export type IssuedInvoice = {
  stripeInvoiceId: string;
  status: string;
  hostedInvoiceUrl: string | null;
};

export async function issueInvoice(opts: {
  http: StripeHttp;
  customerId: string;
  accountId: string;
  microusd: number;
  currency: string;
  daysUntilDue: number;
  description?: string;
  kind?: InvoiceKind;
  dropDraftOnFailure?: boolean;
}): Promise<IssuedInvoice | { error: string }> {
  const invoice = await createInvoice({
    http: opts.http,
    customerId: opts.customerId,
    accountId: opts.accountId,
    microusd: opts.microusd,
    daysUntilDue: opts.daysUntilDue,
    description: opts.description,
    kind: opts.kind,
  });
  if ("error" in invoice) return { error: invoice.error };
  const dropDraft = async (error: string): Promise<{ error: string }> => {
    if (opts.dropDraftOnFailure) await opts.http(`/v1/invoices/${invoice.id}`, { method: "DELETE" }).catch(() => null);
    return { error };
  };
  const item = await createInvoiceItem({
    http: opts.http,
    customerId: opts.customerId,
    invoiceId: invoice.id,
    amountMicrousd: opts.microusd,
    currency: opts.currency,
    description: opts.description,
  });
  if ("error" in item) return dropDraft(item.error);
  const finalized = await finalizeInvoice({ http: opts.http, invoiceId: invoice.id });
  if ("error" in finalized) return dropDraft(finalized.error);
  const sent = await sendInvoice({ http: opts.http, invoiceId: invoice.id });
  if ("error" in sent) return { error: sent.error };
  return {
    stripeInvoiceId: sent.id,
    status: sent.status,
    hostedInvoiceUrl: sent.hostedInvoiceUrl ?? finalized.hostedInvoiceUrl,
  };
}

export type StripeEvent = {
  id: string;
  type: string;
  livemode?: boolean;
  data: { object: Record<string, unknown> };
};

type StripeResult = { applied: boolean; reason: string };

export type StripeNotices = {
  orphanPayment(eventId: string, accountId: string, microusd: number): Promise<void>;
  paymentFailed(accountId: string, microusd: number): Promise<void>;
  unclearRefund(eventId: string, amount: string): Promise<void>;
};

type Notice = (notices: StripeNotices) => Promise<void>;
type Applied = StripeResult & { notice?: Notice };

function unknownAccount(event: StripeEvent, accountId: string, microusd: number): Applied {
  return { applied: false, reason: "unknown_account", notice: (notices) => notices.orphanPayment(event.id, accountId, microusd) };
}

const BANK_PAYMENT_WAIT_MS = 14 * 24 * 60 * 60 * 1000;

async function applyCheckoutEnded(store: NeuronpoolStore, event: StripeEvent): Promise<Applied> {
  const obj = event.data.object as { metadata?: { account_id?: string; microusd?: string; hold_id?: string }; client_reference_id?: string };
  if (obj.metadata?.hold_id) await store.releasePurchaseHold(obj.metadata.hold_id);
  if (event.type === "checkout.session.expired") return { applied: false, reason: "checkout_expired" };
  const accountId = obj.metadata?.account_id ?? obj.client_reference_id;
  const microusd = Number(obj.metadata?.microusd ?? 0);
  if (!accountId || !microusd) return { applied: false, reason: "missing_metadata" };
  return { applied: false, reason: "payment_failed", notice: (notices) => notices.paymentFailed(accountId, microusd) };
}

async function applyCheckoutSession(
  store: NeuronpoolStore,
  event: StripeEvent,
  now: number,
): Promise<{ applied: boolean; reason: string }> {
  const obj = event.data.object as {
    id?: string;
    payment_status?: string;
    metadata?: { account_id?: string; pack_id?: string; microusd?: string; referral_code?: string; hold_id?: string };
    client_reference_id?: string;
    payment_intent?: unknown;
  };
  const holdId = obj.metadata?.hold_id;
  if (obj.payment_status && obj.payment_status !== "paid") {
    if (holdId) await store.extendPurchaseHold(holdId, now + BANK_PAYMENT_WAIT_MS);
    return { applied: false, reason: "not_paid" };
  }
  const accountId = obj.metadata?.account_id ?? obj.client_reference_id;
  const microusd = Number(obj.metadata?.microusd ?? 0);
  if (!accountId || !microusd) return { applied: false, reason: "missing_metadata" };
  if (!(await store.getAccountById(accountId))) return unknownAccount(event, accountId, microusd);
  const payment = idOf(obj.payment_intent);
  if (payment) await notePayment(store, accountId, payment, now);
  const key = obj.id ? `stripe:checkout:${obj.id}:credit` : `stripe:${event.id}:credit`;
  const first = await creditAccount(store, accountId, microusd, "credit_pack", key, now);
  if (holdId) await store.releasePurchaseHold(holdId);
  if (!first) return { applied: false, reason: "already_credited" };
  await creditReferralOnDeposit(store, accountId, microusd, now, obj.metadata?.referral_code);
  return { applied: true, reason: "credited" };
}

async function applyInvoicePaid(
  store: NeuronpoolStore,
  event: StripeEvent,
  now: number,
): Promise<{ applied: boolean; reason: string }> {
  const obj = event.data.object as {
    id?: string;
    status?: string;
    amount_paid?: number;
    amount_due?: number;
    hosted_invoice_url?: string;
    billing_reason?: string | null;
    payment_intent?: unknown;
    metadata?: { account_id?: string; microusd?: string; np_kind?: string };
  };
  if (obj.billing_reason?.startsWith("subscription")) return { applied: false, reason: "ignored_type" };
  const stripeInvoiceId = obj.id;
  const accountId = obj.metadata?.account_id;
  const usage =
    obj.metadata?.np_kind === "usage" ||
    (stripeInvoiceId ? (await store.getInvoiceRunByStripeId(stripeInvoiceId)) != null : false);
  if (usage) {
    if (stripeInvoiceId) await markInvoicePaid(store, stripeInvoiceId, obj.hosted_invoice_url, now);
    return { applied: true, reason: "usage_settled" };
  }
  const paidCents = obj.amount_paid ?? 0;
  const asked = obj.amount_due === 0 ? 0 : ((stripeInvoiceId ? (await store.getInvoiceByStripeId(stripeInvoiceId))?.amount_microusd : undefined) ?? Number(obj.metadata?.microusd ?? 0));
  const microusd = paidCents > 0 ? paidCents * 10_000 : asked;
  if (!accountId || !microusd) return { applied: false, reason: "missing_metadata" };
  if (!(await store.getAccountById(accountId))) return unknownAccount(event, accountId, microusd);
  const payment = idOf(obj.payment_intent);
  if (payment) await notePayment(store, accountId, payment, now);
  const key = stripeInvoiceId ? `invoice:${stripeInvoiceId}:credit` : `invoice:${event.id}:credit`;
  const first = await creditAccount(store, accountId, microusd, "credit_pack", key, now);
  if (first) await creditReferralOnDeposit(store, accountId, microusd, now);
  if (stripeInvoiceId) await markInvoicePaid(store, stripeInvoiceId, obj.hosted_invoice_url, now);
  return first ? { applied: true, reason: "credited" } : { applied: false, reason: "already_credited" };
}

async function markInvoicePaid(
  store: NeuronpoolStore,
  stripeInvoiceId: string,
  hostedUrl: string | undefined,
  now: number,
): Promise<void> {
  const record = await store.getInvoiceByStripeId(stripeInvoiceId);
  if (!record || record.status === "paid") return;
  await store.updateInvoice(
    record.id,
    { status: "paid", paid_at: now, hosted_invoice_url: hostedUrl ?? record.hosted_invoice_url },
    now,
  );
}

const INVOICE_ENDINGS: Record<string, string> = { "invoice.voided": "void", "invoice.marked_uncollectible": "uncollectible" };

async function applyInvoiceEnded(store: NeuronpoolStore, event: StripeEvent, now: number): Promise<StripeResult> {
  const stripeInvoiceId = (event.data.object as { id?: string }).id;
  const record = stripeInvoiceId ? await store.getInvoiceByStripeId(stripeInvoiceId) : null;
  if (!record || record.status === "paid") return { applied: false, reason: "no_open_invoice" };
  await store.updateInvoice(record.id, { status: INVOICE_ENDINGS[event.type]! }, now);
  return { applied: true, reason: "invoice_closed" };
}

const idOf = (value: unknown): string | null => {
  const id = value && typeof value === "object" ? (value as { id?: unknown }).id : value;
  return typeof id === "string" && id ? id : null;
};

async function applyInvoicePayment(store: NeuronpoolStore, event: StripeEvent, now: number): Promise<StripeResult> {
  const obj = event.data.object as { invoice?: unknown; payment?: { payment_intent?: unknown } };
  const [invoiceId, payment] = [idOf(obj.invoice), idOf(obj.payment?.payment_intent)];
  const invoice = invoiceId ? await store.getInvoiceByStripeId(invoiceId) : null;
  if (!invoice || !payment || (await store.getInvoiceRunByStripeId(invoiceId!))) return { applied: false, reason: "ignored_type" };
  await notePayment(store, invoice.account_id, payment, now);
  return { applied: true, reason: "payment_noted" };
}

const MONEY_EVENTS: Record<string, "taken" | "returned" | "by_status"> = {
  "refund.created": "by_status",
  "refund.updated": "by_status",
  "refund.failed": "returned",
  "charge.dispute.funds_withdrawn": "taken",
  "charge.dispute.funds_reinstated": "returned",
};

async function applyMoneyBack(store: NeuronpoolStore, event: StripeEvent, now: number): Promise<Applied> {
  const obj = event.data.object as { id?: string; payment_intent?: unknown; amount?: number; currency?: string; status?: string };
  const payment = idOf(obj.payment_intent);
  if (!obj.id || !payment) return { applied: false, reason: "missing_metadata" };
  const undone = obj.status === "failed" || obj.status === "canceled";
  const way = MONEY_EVENTS[event.type] === "by_status" ? (undone ? "returned" : "taken") : MONEY_EVENTS[event.type];
  if (way === "returned") {
    const reason = await giveCreditsBack(store, { id: obj.id, payment }, now);
    return { applied: reason === "returned", reason };
  }
  const cents = obj.amount ?? 0;
  if (!Number.isSafeInteger(cents) || cents <= 0) return { applied: false, reason: "missing_metadata" };
  if (obj.currency !== "usd") {
    const known = (await store.getLedgerByKey(`stripe:payment:${payment}`)) !== null;
    return { applied: false, reason: "other_currency", ...(known ? { notice: (notices: StripeNotices) => notices.unclearRefund(event.id, `${cents} ${obj.currency ?? ""}`.trim()) } : {}) };
  }
  const reason = await takeCreditsBack(store, { id: obj.id, payment, cents }, now);
  return { applied: reason === "taken", reason };
}

export async function applyStripeEvent(
  store: NeuronpoolStore,
  event: StripeEvent,
  now: number,
  opts: { mode?: StripeMode; notices?: StripeNotices } = {},
): Promise<{ applied: boolean; reason: string }> {
  const mode = opts.mode ?? "test";
  if (typeof event.livemode === "boolean" && event.livemode !== (mode === "live")) {
    return { applied: false, reason: "mode_mismatch" };
  }
  let result: Applied;
  if (event.type === "checkout.session.async_payment_failed" || event.type === "checkout.session.expired") result = await applyCheckoutEnded(store, event);
  else if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") result = await applyCheckoutSession(store, event, now);
  else if (event.type === "invoice.payment_succeeded" || event.type === "invoice.paid") result = await applyInvoicePaid(store, event, now);
  else if (event.type === "invoice_payment.paid") result = await applyInvoicePayment(store, event, now);
  else if (Object.hasOwn(MONEY_EVENTS, event.type)) result = await applyMoneyBack(store, event, now);
  else if (event.type in INVOICE_ENDINGS) result = await applyInvoiceEnded(store, event, now);
  else result = { applied: false, reason: "ignored_type" };
  const first = await store.recordStripeEvent(event.id, event.type, JSON.stringify(event), now);
  if (!first) return { applied: false, reason: "duplicate_event" };
  if (result.notice && opts.notices) await result.notice(opts.notices).catch((err) => log("error", "stripe.notice_failed", { event_id: event.id, error: err instanceof Error ? err.message : String(err) }));
  return { applied: result.applied, reason: result.reason };
}

export const creditsOnSale = (env: Pick<Bindings, "STRIPE_SECRET_KEY" | "STRIPE_WEBHOOK_SECRET" | "STRIPE_MODE" | "AIR_GAPPED">): boolean =>
  !isAirGapped(env) && Boolean(env.STRIPE_WEBHOOK_SECRET) && stripeSecretConfigured(resolveStripeMode(env.STRIPE_MODE, env.STRIPE_SECRET_KEY), env.STRIPE_SECRET_KEY);
