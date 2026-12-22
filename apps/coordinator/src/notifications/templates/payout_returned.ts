import { dollarsOf, letter } from "./letter";
import type { NotifyTemplate } from "./types";

export function payoutReturnedTemplate(data: { amount_microusd: number; earnings_url: string; unsubscribe_url: string }): NotifyTemplate {
  return letter({
    subject: "NeuronPool: Payout Returned",
    lead: `Your ${dollarsOf(data.amount_microusd)} payout came back, and the money is in your balance again.`,
    next: "Check your payout details in Earnings, then cash out again.",
    open: { label: "Open earnings", url: data.earnings_url },
    unsubscribe_url: data.unsubscribe_url,
  });
}
