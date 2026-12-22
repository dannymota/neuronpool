import { hostNotifyCopy } from "./host-copy";
import { type Fact, letter, siteOf, timeOf } from "./letter";
import type { NotifyTemplate } from "./types";

const NAMED = 10;

export type SilentComputer = { host_id: string; hostname?: string | null; last_heartbeat_at: number };

export function hostOfflineTemplate({ computers, unsubscribe_url }: { computers: readonly SilentComputer[]; unsubscribe_url: string }): NotifyTemplate {
  const one = computers.length === 1;
  const named: Fact[] = computers.slice(0, NAMED).map((computer) => [hostNotifyCopy(computer.hostname, computer.host_id), `last online ${timeOf(computer.last_heartbeat_at)}`]);
  const more: Fact[] = computers.length > NAMED ? [["More", String(computers.length - NAMED)]] : [];
  return letter({
    subject: one ? "NeuronPool: Computer Offline Over 1 Hour" : `NeuronPool: ${computers.length} Computers Offline Over 1 Hour`,
    lead: one ? "One of your computers has been offline for more than an hour." : `${computers.length} of your computers have been offline for more than an hour.`,
    facts: [...named, ...more],
    next: `To share again, turn ${one ? "it" : "them"} on and open NeuronPool, or run neuronpool serve. Turned off on purpose? Nothing to do.`,
    open: { label: "Open computers", url: `${siteOf(unsubscribe_url)}/dashboard/machines` },
    unsubscribe_url,
  });
}
