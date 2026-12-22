import { hostNotifyCopy } from "./host-copy";
import { type Fact, dollarsOf, letter, siteOf, timeOf } from "./letter";
import type { NotifyTemplate } from "./types";

export function quarantineTemplate(data: {
  host_id: string;
  hostname?: string | null;
  model?: string;
  canceled_microusd?: number;
  at: number;
  unsubscribe_url: string;
}): NotifyTemplate {
  const held = data.canceled_microusd ?? 0;
  const model: Fact[] = data.model ? [["Model", data.model]] : [];
  return letter({
    subject: "NeuronPool: Computer Removed From Network",
    lead: "One of your computers failed two answer checks and was removed from the network.",
    facts: [["Computer", hostNotifyCopy(data.hostname, data.host_id)], ...model, ["When", timeOf(data.at)]],
    next: `${held > 0 ? `Its ${dollarsOf(held)} in earnings on hold was canceled.` : "Its earnings on hold were canceled."} It still answers your pools. Your other computers are not affected.`,
    open: { label: "How answer checks work", url: `${siteOf(data.unsubscribe_url)}/docs/verifiable-inference` },
    unsubscribe_url: data.unsubscribe_url,
  });
}
