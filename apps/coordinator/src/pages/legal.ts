import { isHostedAddress } from "../env";
import type { App, AppDeps } from "../http";
import type { TocItem } from "@/components/docs";
import Article from "@/pages/article";
import { escapeHtml } from "./html";
import { originOf, sitePage } from "./view";

import privacyMarkdown from "../../content/privacy.md";
import termsMarkdown from "../../content/terms.md";
import retentionMarkdown from "../../content/retention.md";

export const TERMS_VERSION = /^Last updated (.+?)\.$/m.exec(termsMarkdown)?.[1] ?? "undated";

export const LEGAL_CACHE_CONTROL = "public, max-age=3600";

export const LEGAL_PAGES = [
  {
    slug: "privacy",
    path: "/privacy",
    title: "Privacy Policy",
    description: "What NeuronPool keeps, who can read a question, and how to export or delete your account.",
    markdown: privacyMarkdown,
    points: [
      "Your question is locked until it reaches the computer that answers it. That computer’s owner could read it.",
      "We keep the locked copy for 7 days, and the record that you asked something, without the words, for 30 days.",
      "Nobody trains a model on what you ask or what comes back.",
      "We keep your email, your keys in scrambled form, and billing records.",
      "You can download or delete your account in Settings.",
    ],
  },
  {
    slug: "terms",
    path: "/terms",
    title: "Terms of Service",
    description: "The rules for using NeuronPool, sharing a computer, and payouts.",
    markdown: termsMarkdown,
    points: [
      "Keep your keys secret. Requests made with them are yours to answer for.",
      "Don’t use NeuronPool to break the law, attack anything, or get around its limits.",
      "If you share a computer, don’t read, keep or sell other people’s requests.",
      "Earnings are held for 7 days. Payouts start at $25 and carry a payout fee.",
      "Answers can be wrong, and nobody promises a computer is always available.",
    ],
  },
  {
    slug: "retention",
    path: "/retention",
    title: "Data Retention",
    description: "How long NeuronPool keeps questions, records, logs and billing history.",
    markdown: retentionMarkdown,
    points: [
      "Questions and answers: erased after 7 days.",
      "The record that a question was asked, without the words: 30 days.",
      "Billing and payments: 7 years, because tax law asks for it.",
      "Your account: until you delete it.",
    ],
  },
] as const;

export type LegalSlug = (typeof LEGAL_PAGES)[number]["slug"];

function inlineMd(text: string): string {
  const escaped = escapeHtml(text);
  const codes: string[] = [];
  const withCodes = escaped.replace(/`([^`]+)`/g, (_m, code: string) => {
    const i = codes.length;
    codes.push(`<code>${code}</code>`);
    return `\u0000C${i}\u0000`;
  });
  const linked = withCodes.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, '<a href="$2">$1</a>');
  const bold = linked.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  const italic = bold.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");
  return italic.replace(/\u0000C(\d+)\u0000/g, (_m, i: string) => codes[Number(i)] ?? "");
}

function splitCells(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((c) => c.trim());
}

function isTableSep(line: string): boolean {
  const cells = splitCells(line);
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

function isTableRow(line: string): boolean {
  const t = line.trim();
  return t.includes("|") && !t.startsWith("```");
}

export function renderLegalMarkdown(source: string): string {
  const inline = (text: string) => inlineMd(text);
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let i = 0;
  let list: "ul" | "ol" | null = null;

  const closeList = () => {
    if (list) {
      out.push(`</${list}>`);
      list = null;
    }
  };

  const consumeWrappedItem = (first: string): string => {
    const parts = [first];
    i += 1;
    while (i < lines.length) {
      const next = lines[i]!;
      if (next.trim() === "") break;
      if (/^(#{1,4})\s+/.test(next.trim()) || next.trim().startsWith("```")) break;
      if (/^[-*]\s+/.test(next.trim())) break;
      if (/^\d+\.\s+/.test(next.trim())) break;
      if (next.trim().startsWith("> ")) break;
      if (/^---+$/.test(next.trim())) break;
      if (!/^\s+/.test(next)) break;
      parts.push(next.trim());
      i += 1;
    }
    return parts.join(" ");
  };

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (trimmed === "") {
      closeList();
      i += 1;
      continue;
    }

    if (trimmed.startsWith("<!--")) {
      while (i < lines.length && !lines[i]!.includes("-->")) i += 1;
      i += 1;
      continue;
    }

    if (trimmed.startsWith("```")) {
      closeList();
      const code: string[] = [];
      i += 1;
      while (i < lines.length && !lines[i]!.trim().startsWith("```")) {
        code.push(lines[i]!);
        i += 1;
      }
      i += 1;
      const indent = Math.min(...code.filter((l) => l.trim()).map((l) => l.match(/^\s*/)![0].length), 99);
      out.push(`<pre><code>${escapeHtml(code.map((l) => l.slice(indent === 99 ? 0 : indent)).join("\n"))}</code></pre>`);
      continue;
    }

    const heading = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (heading) {
      closeList();
      const level = heading[1]!.length;
      out.push(`<h${level}>${inline(heading[2]!)}</h${level}>`);
      i += 1;
      continue;
    }

    if (/^---+$/.test(trimmed)) {
      closeList();
      out.push("<hr />");
      i += 1;
      continue;
    }

    if (trimmed.startsWith("> ")) {
      closeList();
      const quote: string[] = [];
      while (i < lines.length && lines[i]!.trim().startsWith("> ")) {
        quote.push(lines[i]!.trim().replace(/^>\s?/, ""));
        i += 1;
      }
      out.push(`<blockquote><p>${inline(quote.join(" "))}</p></blockquote>`);
      continue;
    }

    const ul = trimmed.match(/^[-*]\s+(.+)$/);
    if (ul) {
      if (list !== "ul") {
        closeList();
        list = "ul";
        out.push("<ul>");
      }
      out.push(`<li>${inline(consumeWrappedItem(ul[1]!))}</li>`);
      continue;
    }

    const ol = trimmed.match(/^\d+\.\s+(.+)$/);
    if (ol) {
      if (list !== "ol") {
        closeList();
        list = "ol";
        out.push("<ol>");
      }
      out.push(`<li>${inline(consumeWrappedItem(ol[1]!))}</li>`);
      continue;
    }

    if (
      isTableRow(trimmed) &&
      i + 1 < lines.length &&
      isTableSep(lines[i + 1]!.trim())
    ) {
      closeList();
      const headers = splitCells(trimmed);
      i += 2;
      const rows: string[][] = [];
      while (i < lines.length && isTableRow(lines[i]!.trim()) && !isTableSep(lines[i]!.trim())) {
        rows.push(splitCells(lines[i]!));
        i += 1;
      }
      const thead = `<thead role="rowgroup"><tr role="row">${headers.map((h) => `<th role="columnheader">${inline(h)}</th>`).join("")}</tr></thead>`;
      const tbody = `<tbody role="rowgroup">${rows
        .map((cells) => `<tr role="row">${cells.map((c, i) => (i === 0 ? `<td role="cell">${inline(c)}</td>` : `<td role="cell" data-label="${escapeHtml((headers[i] ?? "").replace(/[*`]/g, ""))}"><span>${inline(c)}</span></td>`)).join("")}</tr>`)
        .join("")}</tbody>`;
      out.push(`<div class="stack"><table role="table">${thead}${tbody}</table></div>`);
      continue;
    }

    closeList();
    const para: string[] = [trimmed];
    i += 1;
    while (
      i < lines.length &&
      lines[i]!.trim() !== "" &&
      !/^(#{1,4})\s+/.test(lines[i]!.trim()) &&
      !lines[i]!.trim().startsWith("```") &&
      !/^[-*]\s+/.test(lines[i]!.trim()) &&
      !/^\d+\.\s+/.test(lines[i]!.trim()) &&
      !lines[i]!.trim().startsWith("> ") &&
      !/^---+$/.test(lines[i]!.trim()) &&
      !(isTableRow(lines[i]!.trim()) && i + 1 < lines.length && isTableSep(lines[i + 1]!.trim()))
    ) {
      para.push(lines[i]!.trim());
      i += 1;
    }
    out.push(`<p>${inline(para.join(" "))}</p>`);
  }

  closeList();
  return out.join("\n");
}

const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" };

function headingSlug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N} -]/gu, "")
    .trim()
    .replace(/ /g, "-");
}

export function articleBody(markdown: string): { html: string; toc: TocItem[] } {
  const seen = new Map<string, number>();
  const toc: TocItem[] = [];
  const html = renderLegalMarkdown(markdown.replace(/^#\s+.+\n+/, "")).replace(/<h([1-4])>(.*?)<\/h\1>/g, (match, level: string, inner: string) => {
    const label = inner.replace(/<[^>]+>/g, "").replace(/&(?:amp|lt|gt|quot|#39);/g, (entity) => ENTITIES[entity]!);
    const slug = headingSlug(label);
    if (!slug) return match;
    const count = seen.get(slug) ?? 0;
    seen.set(slug, count + 1);
    const id = count === 0 ? slug : `${slug}-${count}`;
    if (level === "2") toc.push({ id, label });
    return `<h${level} id="${id}">${inner}</h${level}>`;
  });
  return { html, toc };
}

export function legalPageHtml(slug: LegalSlug, origin: string): string {
  const page = LEGAL_PAGES.find((item) => item.slug === slug)!;
  return sitePage("article", Article, { path: page.path, title: page.title, points: [...page.points], ...articleBody(page.markdown) }, {
    title: page.title,
    description: page.description,
    path: page.path,
    origin,
  });
}

export function registerLegalPages(app: App, _deps: AppDeps = {}) {
  for (const page of LEGAL_PAGES) {
    app.get(page.path, (c) => {
      if (!isHostedAddress(c.env.APP_URL)) return c.notFound();
      c.header("Cache-Control", LEGAL_CACHE_CONTROL);
      return c.html(legalPageHtml(page.slug, originOf(c)));
    });
  }
}
