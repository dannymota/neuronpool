import { accountFromCookie, readBody, sentByPage, type App, type AppDeps } from "../http";
import { CASHOUT_MIN_MICROUSD } from "@neuronpool/shared";
import {
  ACCOUNT_DELETION_GRACE_MS,
  accountExport,
  deletionEarningsCheck,
  payoutRails,
  scheduleAccountDeletion,
} from "../accounts/account-deletion";
import { INVOICE_MIN_MICROUSD, unbilledMicrousd } from "../billing/invoicing";
import { isInvoiceAccount } from "../billing/metering";
import { defaultStripeHttp, ensureStripeCustomer } from "../billing/stripe";
import { loginRedirect } from "../pages/account";
import { messagePage } from "../pages/view";
import { dayCopy } from "../time-zone";

const SETTINGS = "/dashboard/settings";

function deletedHtml(finalizeAt: number | null | undefined, now: number): string {
  return messagePage({
    title: "Account Closing",
    text: `Signed out. Keys ended. On ${dayCopy(finalizeAt ?? now + ACCOUNT_DELETION_GRACE_MS)}, computers and pool memberships are removed. Billing records stay 7 years without your email.`,
    href: "/",
    label: "Home",
  });
}

export function registerAccountRoutes(app: App, deps: AppDeps) {
  app.get("/v1/account/export", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = await accountFromCookie(c, now);
    if (!account) {
      return sentByPage(c) ? c.redirect(loginRedirect(SETTINGS)) : c.json({ error: "unauthorized" }, 401);
    }
    c.header("Content-Disposition", 'attachment; filename="neuronpool-account-export.json"');
    c.header("Cache-Control", "no-store");
    c.header("Content-Type", "application/json; charset=utf-8");
    return c.body(accountExport(store, account, now));
  });

  app.post("/v1/account/delete", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = await accountFromCookie(c, now);
    const html = sentByPage(c);
    if (!account) {
      return html ? c.redirect(loginRedirect(SETTINGS)) : c.json({ error: "unauthorized" }, 401);
    }
    if (account.deletion_requested_at == null) {
      const earnings = await deletionEarningsCheck(store, account, payoutRails(c.env));
      const body = await readBody(c).catch(() => ({}) as Record<string, unknown>);
      const forfeit = body.forfeit === "1" || body.forfeit === true;
      if (earnings.cashable && !forfeit) {
        return html
          ? c.redirect(`${SETTINGS}?flash=earnings_pending`)
          : c.json(
              {
                error: "earnings_pending",
                released_microusd: earnings.released_microusd,
                cashout_min_microusd: CASHOUT_MIN_MICROUSD,
              },
              409,
            );
      }
    }
    const stripe = deps.stripeHttp ?? (c.env.STRIPE_SECRET_KEY ? defaultStripeHttp(c.env.STRIPE_SECRET_KEY) : null);
    if (stripe && account.deletion_requested_at == null && isInvoiceAccount(account) && !account.stripe_customer_id && (await unbilledMicrousd(store, account.id)) >= INVOICE_MIN_MICROUSD) {
      const customer = await ensureStripeCustomer({ http: stripe, email: account.email, accountId: account.id });
      if ("error" in customer) return html ? c.redirect(`${SETTINGS}?flash=last_invoice_unready`) : c.json({ error: "last_invoice_unready" }, 503);
      await store.updateAccount(account.id, { stripe_customer_id: customer.id }, now);
    }
    const updated = await scheduleAccountDeletion(store, account.id, now);
    if (!updated) {
      return html ? c.redirect(loginRedirect(SETTINGS)) : c.json({ error: "unauthorized" }, 401);
    }
    const body = {
      status: updated.deletion_finalized_at != null ? "deleted" : "scheduled",
      deletion_requested_at: updated.deletion_requested_at,
      deletion_finalize_at: updated.deletion_finalize_at,
      deletion_finalized_at: updated.deletion_finalized_at ?? null,
    };
    const ct = (c.req.header("content-type") ?? "").toLowerCase();
    if (ct.includes("www-form-urlencoded") || ct.includes("multipart/form-data")) {
      c.header("Cache-Control", "no-store");
      return c.html(
        deletedHtml(updated.deletion_finalize_at, now),
      );
    }
    return c.json(body);
  });
}
