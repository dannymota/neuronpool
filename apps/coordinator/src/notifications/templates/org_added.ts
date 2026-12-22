import { letter, siteOf } from "./letter";
import type { NotifyTemplate } from "./types";

export function orgAddedTemplate(data: { org: { id: string; name: string }; by: string; unsubscribe_url: string }): NotifyTemplate {
  return letter({
    subject: "NeuronPool: Added to an Organization",
    lead: `${data.by} added you to ${data.org.name}.`,
    next: "Its rules apply to the keys you make there. Leave any time on its People page.",
    open: { label: "Open organization", url: `${siteOf(data.unsubscribe_url)}/org/members?org=${encodeURIComponent(data.org.id)}` },
    unsubscribe_url: data.unsubscribe_url,
  });
}
