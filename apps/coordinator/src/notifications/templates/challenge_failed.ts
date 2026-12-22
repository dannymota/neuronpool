import { hostNotifyCopy } from "./host-copy";
import { letter, siteOf, timeOf } from "./letter";
import type { NotifyTemplate } from "./types";

export function challengeFailedTemplate(data: { host_id: string; hostname?: string | null; at: number; unsubscribe_url: string }): NotifyTemplate {
  return letter({
    subject: "NeuronPool: Computer Failed 3 Checks",
    lead: "One of your computers failed three checks in a row. It gets no network requests until it passes one.",
    facts: [["Computer", hostNotifyCopy(data.hostname, data.host_id)], ["When", timeOf(data.at)]],
    next: "Restart NeuronPool on that computer. If it fails again, run neuronpool doctor there.",
    open: { label: "Open computers", url: `${siteOf(data.unsubscribe_url)}/dashboard/machines` },
    unsubscribe_url: data.unsubscribe_url,
  });
}
