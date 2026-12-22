import { isAirGapped } from "../env";
import { log } from "../log";
import { deliverEmail, type NotifyEnv } from "../notifications/notify";
import type { NeuronpoolStore } from "../storage/store";
import type { Bindings } from "../types";
import type { StripeNotices } from "./stripe";

type NoticeEnv = NotifyEnv & Pick<Bindings, "ALERT_WEBHOOK_URL" | "ALERT_EMAIL" | "APP_URL">;

const ALERT_WAIT_MS = 5_000;

export async function alertOperator(env: NoticeEnv, text: string, fetchFn: typeof fetch = fetch): Promise<void> {
  if (isAirGapped(env)) return;
  const url = env.ALERT_WEBHOOK_URL?.trim();
  const mailbox = env.ALERT_EMAIL?.trim();
  await Promise.all([
    url
      ? fetchFn(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text }), signal: AbortSignal.timeout(ALERT_WAIT_MS) }).catch(() => null)
      : null,
    mailbox ? deliverEmail(env, { to: mailbox, subject: text, text }, fetchFn) : null,
  ]);
}

export function stripeNotices(store: NeuronpoolStore, env: NoticeEnv, fetchFn?: typeof fetch): StripeNotices {
  return {
    async orphanPayment(eventId, accountId, microusd) {
      log("error", "stripe.payment_without_account", { event_id: eventId, account_id: accountId, amount_microusd: microusd });
      await alertOperator(env, `A payment of $${(microusd / 1_000_000).toFixed(2)} arrived for an account that no longer exists. Refund it in Stripe: event ${eventId}.`, fetchFn);
    },
    async unclearRefund(eventId, amount) {
      log("error", "stripe.refund_unclear", { event_id: eventId });
      await alertOperator(env, `Money went back in another currency (${amount}), so no credits were taken. Look at event ${eventId} in Stripe.`, fetchFn);
    },
    async paymentFailed(accountId, microusd) {
      const account = await store.getAccountById(accountId);
      if (!account) return;
      const amount = `$${(microusd / 1_000_000).toFixed(2)}`;
      const home = `${(env.APP_URL ?? "").replace(/\/$/, "")}/dashboard`;
      await deliverEmail(
        env,
        {
          to: account.email,
          subject: "NeuronPool: Your Bank Payment Failed",
          text: [`Your bank turned down the ${amount} payment for credits, so no credits were added and nothing was charged.`, "", `Try again with a card or another bank account: ${home}`].join("\n"),
        },
        fetchFn,
      );
    },
  };
}
