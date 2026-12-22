import { CASHOUT_MIN_MICROUSD, readPayoutFeeBps, USD_MICRO } from "@neuronpool/shared";
import { randomId, verifyStripeSignature } from "../crypto";
import { isAirGapped } from "../env";
import { accountFromCookie, accountFromManagingKey, following, holdNewAccountPurchase, readBody, startCheckout, textOf, type App, type AppDeps } from "../http";

const INVOICE_MIN_CENTS = 500;
const INVOICE_MAX_CENTS = 100_000_000;
const INVOICE_ISSUE_MS = 5 * 60 * 1000;
import { loginRedirect } from "../pages/account";
import { rateLimit, resolveRateLimit } from "../rate-limit";
import type { Account, Bindings } from "../types";
import { cashOut, cashoutKey, creditAccount, hostBalance } from "../billing/metering";
import { refreshPayoutReady, sendPayout } from "../billing/payouts";
import { stripeNotices } from "../billing/payment-notices";
import {
  applyStripeEvent,
  createAccountLink,
  createConnectAccount,
  payoutCountry,
  defaultStripeHttp,
  ensureStripeCustomer,
  issueInvoice,
  resolveStripeMode,
  stripeModeKeyError,
  payableCents,
  type StripeEvent,
  type StripeHttp,
} from "../billing/stripe";
import { log } from "../log";
import { withAccountLock } from "../accounts/account-lock-client";

const SETTINGS = "/dashboard/settings";

const INVOICES_A_PAGE = 50;

export function registerBillingRoutes(app: App, deps: AppDeps) {
  async function checkoutLimited(c: { env: Bindings }, account: Account): Promise<number | null> {
    const { binding, windowSec } = resolveRateLimit(deps, c.env, "RL_CHECKOUT");
    const rl = await rateLimit(binding, account.id, windowSec);
    return rl.allowed ? null : rl.retryAfterSec;
  }

  function stripeSecret(c: { env: Bindings }): string | undefined {
    return isAirGapped(c.env) ? undefined : c.env.STRIPE_SECRET_KEY;
  }

  function stripeModeGuard(c: { env: Bindings }): string | null {
    if (isAirGapped(c.env)) return "stripe_unconfigured";
    return stripeModeKeyError(resolveStripeMode(c.env.STRIPE_MODE, c.env.STRIPE_SECRET_KEY), c.env.STRIPE_SECRET_KEY);
  }

  function stripeHttp(c: { env: Bindings }): StripeHttp {
    return deps.stripeHttp ?? defaultStripeHttp(c.env.STRIPE_SECRET_KEY!);
  }

  app.post("/checkout", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const account = await accountFromCookie(c, now);
    if (!account) return c.redirect(loginRedirect("/dashboard"));
    const retryAfter = await checkoutLimited(c, account);
    if (retryAfter !== null) {
      c.header("Retry-After", String(retryAfter));
      return c.redirect("/dashboard/usage?flash=checkout_rate_limited");
    }
    const modeErr = stripeModeGuard(c);
    if (modeErr) return c.redirect(`/dashboard/usage?flash=${modeErr}`);
    const body = await readBody(c);
    const referralCode = typeof body.referral_code === "string" ? body.referral_code : undefined;
    return startCheckout(c, account, (textOf(body, "pack_id") || "pack_10"), "html", now, deps.stripeHttp, referralCode);
  });

  app.post("/v1/checkout", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const account = await accountFromCookie(c, now);
    if (!account) return c.json({ error: "unauthorized" }, 401);
    const retryAfter = await checkoutLimited(c, account);
    if (retryAfter !== null) {
      c.header("Retry-After", String(retryAfter));
      return c.json({ error: "rate_limited" }, 429);
    }
    const modeErr = stripeModeGuard(c);
    if (modeErr) return c.json({ error: modeErr }, 503);
    const body = await readBody(c);
    const referralCode = typeof body.referral_code === "string" ? body.referral_code : undefined;
    return startCheckout(c, account, (textOf(body, "pack_id") || "pack_10"), "json", now, deps.stripeHttp, referralCode);
  });

  app.post("/connect/onboard", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const account = await accountFromCookie(c, now);
    if (!account) return c.redirect(loginRedirect("/dashboard/earnings"));
    const secret = stripeSecret(c);
    if (!secret) return c.redirect("/dashboard/earnings?flash=cashout_unconfigured");
    const modeErr = stripeModeGuard(c);
    if (modeErr) return c.redirect(`/dashboard/earnings?flash=${modeErr}`);
    const http = deps.stripeHttp ?? defaultStripeHttp(secret);
    const store = c.get("store");
    const country = payoutCountry((await readBody(c).catch(() => ({}) as Record<string, unknown>)).country);
    const opened = await withAccountLock(c.env.ACCOUNT_LOCK, account.id, async (): Promise<{ id: string } | { flash: string }> => {
      const existing = (await store.getAccountById(account.id))?.stripe_connect_id;
      if (existing) return { id: existing };
      if (!country) return { flash: "/dashboard/earnings/connect?flash=country_required" };
      const created = await createConnectAccount({ http, email: account.email, country, idempotencyKey: `connect:${account.id}:${country}` });
      if ("error" in created) return { flash: "/dashboard/earnings?flash=connect_failed" };
      await store.updateAccount(account.id, { stripe_connect_id: created.id }, now);
      return { id: created.id };
    });
    if ("flash" in opened) return c.redirect(opened.flash);
    const connectId = opened.id;
    const link = await createAccountLink({ http, accountId: connectId, appUrl: c.env.APP_URL });
    if ("error" in link) return c.redirect("/dashboard/earnings?flash=connect_failed");
    return c.redirect(link.url);
  });

  app.post("/cashout", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const account = await accountFromCookie(c, now);
    if (!account) return c.redirect(loginRedirect("/dashboard/earnings"));
    const store = c.get("store");
    return withAccountLock(c.env.ACCOUNT_LOCK, account.id, async () => {
      const secret = stripeSecret(c);
      if (!secret) return c.redirect("/dashboard/earnings?flash=cashout_unconfigured");
      if (!account.stripe_connect_id) return c.redirect("/dashboard/earnings?flash=connect_required");
      const payee = await refreshPayoutReady(store, account, now, deps.stripeHttp ?? defaultStripeHttp(secret));
      if (payee.connect_payouts_ready !== 1) return c.redirect("/dashboard/earnings?flash=connect_unfinished");
      const { microusd: amount } = payableCents(await hostBalance(store, account.id));
      const cashoutId = randomId();
      const local = await cashOut(store, account.id, amount, CASHOUT_MIN_MICROUSD, now, cashoutId);
      if (!local.ok) return c.redirect(`/dashboard/earnings?flash=${local.error}`);
      const outcome = await sendPayout({
        store,
        http: deps.stripeHttp ?? defaultStripeHttp(secret),
        account: payee,
        key: cashoutKey(cashoutId),
        amount,
        feeBps: readPayoutFeeBps(c.env),
        now,
        env: c.env,
        kv: c.env.STATS_KV,
        keep: following(c).keep,
      });
      if (outcome === "returned") return c.redirect("/dashboard/earnings?flash=cashout_failed");
      return c.redirect("/dashboard/earnings?flash=cashout_submitted");
    });
  });

  app.post("/v1/billing/invoice", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = (await accountFromCookie(c, now)) ?? (await accountFromManagingKey(store, c.req.header("Authorization")));
    if (!account) return c.json({ error: "unauthorized" }, 401);

    const secret = stripeSecret(c);
    if (!secret) return c.json({ error: "stripe_unconfigured" }, 503);
    const modeErr = stripeModeGuard(c);
    if (modeErr) return c.json({ error: modeErr }, 503);

    const retryAfter = await checkoutLimited(c, account);
    if (retryAfter !== null) {
      c.header("Retry-After", String(retryAfter));
      return c.json({ error: "rate_limited" }, 429);
    }
    const body = await readBody(c);
    const amountUsd = Number(body.amount_usd);
    const cents = Number.isFinite(amountUsd) ? Math.round(amountUsd * 100) : 0;
    if (cents < INVOICE_MIN_CENTS || cents > INVOICE_MAX_CENTS) {
      return c.json({ error: "invalid_amount" }, 400);
    }
    const microusd = cents * (USD_MICRO / 100);
    const hold = await holdNewAccountPurchase(store, account, microusd, now, INVOICE_ISSUE_MS);
    if (hold === false) return c.json({ error: "new_account_cap" }, 403);
    const done = async <T>(value: T): Promise<T> => {
      if (hold) await store.releasePurchaseHold(hold);
      return value;
    };
    const description = body.description ? textOf(body, "description") : undefined;
    const daysUntilDueRaw = Number(body.days_until_due);
    const daysUntilDue = Number.isFinite(daysUntilDueRaw) && daysUntilDueRaw > 0 ? Math.min(365, Math.max(1, Math.floor(daysUntilDueRaw))) : 30;

    const http = deps.stripeHttp ?? defaultStripeHttp(secret);

    let customerId = account.stripe_customer_id;
    if (!customerId) {
      const customer = await ensureStripeCustomer({ http, email: account.email, accountId: account.id });
      if ("error" in customer) return done(c.json({ error: customer.error }, 502));
      customerId = customer.id;
      await store.updateAccount(account.id, { stripe_customer_id: customerId }, now);
    }

    const issued = await issueInvoice({
      http,
      customerId,
      accountId: account.id,
      microusd,
      currency: "usd",
      daysUntilDue,
      description,
      dropDraftOnFailure: true,
    });
    if ("error" in issued) return done(c.json({ error: issued.error }, 502));

    const record = await store.createInvoice({
      id: randomId(),
      account_id: account.id,
      stripe_invoice_id: issued.stripeInvoiceId,
      amount_microusd: microusd,
      currency: "usd",
      status: issued.status,
      description: description ?? null,
      hosted_invoice_url: issued.hostedInvoiceUrl,
      created_at: now,
      updated_at: now,
      paid_at: null,
    });
    await done(null);

    return c.json({
      invoice: {
        id: record.id,
        stripe_invoice_id: record.stripe_invoice_id,
        amount_microusd: record.amount_microusd,
        currency: record.currency,
        status: record.status,
        hosted_invoice_url: record.hosted_invoice_url,
        created_at: record.created_at,
      },
    });
  });

  app.get("/v1/billing/invoices", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = (await accountFromCookie(c, now)) ?? (await accountFromManagingKey(store, c.req.header("Authorization")));
    if (!account) return c.json({ error: "unauthorized" }, 401);
    const after = c.req.query("starting_after");
    const last = after ? await store.getInvoice(after) : null;
    if (after && last?.account_id !== account.id) return c.json({ error: "unknown_starting_after" }, 400);
    const page = await store.listInvoices(account.id, INVOICES_A_PAGE + 1, last ? { at: last.created_at, id: last.id } : undefined);
    const invoices = page.slice(0, INVOICES_A_PAGE);
    return c.json({
      invoices: invoices.map((i) => ({
        id: i.id,
        stripe_invoice_id: i.stripe_invoice_id,
        amount_microusd: i.amount_microusd,
        currency: i.currency,
        status: i.status,
        hosted_invoice_url: i.hosted_invoice_url,
        created_at: i.created_at,
        paid_at: i.paid_at,
      })),
      has_more: page.length > INVOICES_A_PAGE,
    });
  });

  app.post("/v1/stripe/webhook", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const payload = await c.req.text();
    const secret = c.env.STRIPE_WEBHOOK_SECRET;
    if (!secret) return c.json({ error: "webhook_unconfigured" }, 503);
    const header = c.req.header("Stripe-Signature") ?? "";
    if (!(await verifyStripeSignature(payload, header, secret, now))) {
      return c.json({ error: "invalid_signature" }, 400);
    }
    const event = JSON.parse(payload) as StripeEvent;
    const store = c.get("store");
    const result = await applyStripeEvent(store, event, now, { mode: resolveStripeMode(c.env.STRIPE_MODE, c.env.STRIPE_SECRET_KEY), notices: stripeNotices(store, c.env, deps.noticeFetch) });
    return c.json(result);
  });

  app.post("/auto-payout", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const account = await accountFromCookie(c, now);
    if (!account) return c.redirect(loginRedirect("/dashboard/earnings"));
    const body = await readBody(c);
    const enabled = body.enabled === "1" || body.enabled === 1 || body.enabled === true;
    if (enabled) {
      if (!stripeSecret(c)) return c.redirect("/dashboard/earnings?flash=cashout_unconfigured");
      const modeErr = stripeModeGuard(c);
      if (modeErr) return c.redirect(`/dashboard/earnings?flash=${modeErr}`);
      if (!String(account.stripe_connect_id ?? "").trim()) return c.redirect("/dashboard/earnings?flash=connect_required");
    }
    await c.get("store").updateAccount(account.id, { auto_payout: enabled ? 1 : 0, ...(enabled ? { usdc_payout: 0 } : {}) }, now);
    return c.redirect(`/dashboard/earnings?flash=${!enabled ? "auto_payout_off" : account.usdc_payout === 1 ? "auto_payout_instead" : "auto_payout_on"}`);
  });
}
