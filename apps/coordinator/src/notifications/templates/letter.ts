import type { NotifyTemplate } from "./types";

const MOMENT = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });

export type Fact = readonly [name: string, value: string];

export type Letter = {
  subject: string;
  lead: string;
  facts?: readonly Fact[];
  next?: string;
  open?: { label: string; url: string };
  unsubscribe_url: string;
};

export const timeOf = (at: number) => `${MOMENT.format(at)} UTC`;

export const dollarsOf = (microusd: number) => `$${(microusd / 1_000_000).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export const siteOf = (unsubscribe: string) => (URL.canParse(unsubscribe) ? new URL(unsubscribe).origin : "");

const MARKS: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };

const safe = (value: string) => value.replace(/[&<>"]/g, (mark) => MARKS[mark]!);

export function letter({ subject, lead, facts = [], next, open, unsubscribe_url }: Letter): NotifyTemplate {
  const text = [lead, facts.map(([name, value]) => `${name}: ${value}`).join("\n"), next, open && `${open.label}: ${open.url}`, `Turn emails off: ${unsubscribe_url}`];
  const html = [
    `<p>${safe(lead)}</p>`,
    facts.length > 0 && `<p>${facts.map(([name, value]) => `${safe(name)}: <b>${safe(value)}</b>`).join("<br>")}</p>`,
    next && `<p>${safe(next)}</p>`,
    open && `<p><a href="${safe(open.url)}">${safe(open.label)}</a></p>`,
    `<p><a href="${safe(unsubscribe_url)}">Turn emails off</a></p>`,
  ];
  return { subject, text: text.filter(Boolean).join("\n\n"), html: html.filter(Boolean).join("\n") };
}
