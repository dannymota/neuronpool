import type { ComponentType } from "react";
import { renderToString } from "react-dom/server";
import { APP_URL } from "@neuronpool/shared";

import files from "../dist/_app/files.json";
import { HostedContext } from "@/lib/hosted";
import type { Question } from "@/lib/questions";

export type PageMeta = {
  title: string;
  description?: string;
  path?: string;
  origin?: string;
  index?: boolean;
  hosted?: boolean;
  structured?: object[];
};

export function questionsData(questions: Question[]): object {
  return {
    "@type": "FAQPage",
    mainEntity: questions.map(({ q, a }) => ({ "@type": "Question", name: q, acceptedAnswer: { "@type": "Answer", text: a } })),
  };
}

const SITE = "NeuronPool";
const PAGE_FILES: Partial<Record<string, string[]>> = files.pages;

export const BUILD_NAME: string = files.entry;

export function escapeText(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

const LINE_BREAKS = new RegExp(`[<${String.fromCharCode(0x2028, 0x2029)}]`, "g");

function scriptJson(value: unknown): string {
  return JSON.stringify(value).replace(LINE_BREAKS, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

export function renderPage<P extends object>(name: string, Page: ComponentType<P>, props: P, meta: PageMeta): string {
  const hosted = meta.hosted ?? (!meta.origin || meta.origin.replace(/\/$/, "") === APP_URL);
  const body = renderToString(
    <HostedContext.Provider value={hosted}>
      <Page {...props} />
    </HostedContext.Provider>,
  );
  const title = meta.title === SITE ? SITE : `${meta.title} | ${SITE}`;
  const url = meta.origin && meta.path ? `${meta.origin.replace(/\/$/, "")}${meta.path}` : null;
  const head = [
    `<meta charset="utf-8">`,
    `<meta name="viewport" content="width=device-width, initial-scale=1">`,
    `<meta name="color-scheme" content="light dark">`,
    `<title>${escapeText(title)}</title>`,
    meta.description ? `<meta name="description" content="${escapeText(meta.description)}">` : "",
    meta.index ? "" : `<meta name="robots" content="noindex">`,
    url && meta.index ? `<link rel="canonical" href="${escapeText(url)}">` : "",
    `<meta property="og:site_name" content="${SITE}">`,
    `<meta property="og:type" content="website">`,
    `<meta property="og:title" content="${escapeText(title)}">`,
    meta.description ? `<meta property="og:description" content="${escapeText(meta.description)}">` : "",
    url ? `<meta property="og:url" content="${escapeText(url)}">` : "",
    meta.origin ? `<meta property="og:image" content="${escapeText(meta.origin.replace(/\/$/, ""))}/_app/media/share.jpg"><meta property="og:image:alt" content="NeuronPool. Pool your Compute">` : "",
    `<meta name="twitter:card" content="summary_large_image">`,
    `<link rel="icon" href="/favicon.svg" type="image/svg+xml">`,
    `<link rel="apple-touch-icon" href="/_app/media/icon-180.png">`,
    `<link rel="stylesheet" href="/_app/${files.style}">`,
    ...(PAGE_FILES[name] ?? []).map((file) => `<link rel="modulepreload" href="/_app/${file}">`),
    meta.structured?.length ? `<script type="application/ld+json">${scriptJson({ "@context": "https://schema.org", "@graph": meta.structured })}</script>` : "",
  ].filter(Boolean);
  return `<!doctype html><html lang="en"><head>${head.join("")}</head><body><div id="app">${body}</div><script type="application/json" id="page">${scriptJson({ name, props, hosted })}</script><script type="module" src="/_app/${files.entry}"></script></body></html>`;
}
