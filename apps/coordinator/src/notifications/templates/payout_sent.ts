import { dollarsOf, letter, siteOf, timeOf } from "./letter";
import type { NotifyTemplate } from "./types";

export function payoutSentTemplate(data: { amount_microusd: number; at: number; unsubscribe_url: string }): NotifyTemplate {
  return letter({
    subject: "NeuronPool: Payout Sent",
    lead: `Your ${dollarsOf(data.amount_microusd)} payout is on its way.`,
    facts: [["Sent", timeOf(data.at)]],
    open: { label: "Open earnings", url: `${siteOf(data.unsubscribe_url)}/dashboard/earnings` },
    unsubscribe_url: data.unsubscribe_url,
  });
}
