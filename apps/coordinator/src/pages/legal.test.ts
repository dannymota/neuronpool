import { describe, expect, it } from "vitest";
import { createApp } from "../app";
import { MemoryJobHub } from "../jobs/job-hub";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import { makeApp, testEnv } from "../test-helpers";
import { APP_URL } from "@neuronpool/shared";
import { LEGAL_CACHE_CONTROL, LEGAL_PAGES, renderLegalMarkdown } from "./legal";

describe("renderLegalMarkdown", () => {
  it("renders headings, emphasis, links, lists, and tables", () => {
    const html = renderLegalMarkdown(`# Title

A **sealed** [link](/terms) and \`code\`.

- one
- two

| Tier | Hosts see plaintext? |
| --- | --- |
| software | Yes on Linux/Windows |
`);
    expect(html).toContain("<h1>Title</h1>");
    expect(html).toContain("<strong>sealed</strong>");
    expect(html).toContain('<a href="/terms">link</a>');
    expect(html).toContain("<code>code</code>");
    expect(html).toContain("<li>one</li>");
    expect(html).toContain('<th role="columnheader">Tier</th>');
    expect(html).toContain('<td role="cell" data-label="Hosts see plaintext?"><span>Yes on Linux/Windows</span></td>');
    expect(html).not.toContain("<script>");
  });

  it("joins wrapped list-item continuation lines", () => {
    const html = renderLegalMarkdown(`- first line
  continues here
- second
`);
    expect(html).toContain("<li>first line continues here</li>");
    expect(html).toContain("<li>second</li>");
    expect(html).not.toContain("<p>continues here</p>");
  });

  it("escapes raw HTML in markdown source", () => {
    const html = renderLegalMarkdown(`# Alert

<script>alert(1)</script>
`);
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain("<script>alert(1)</script>");
  });
});

describe("GET /privacy /terms /retention", () => {
  it.each(LEGAL_PAGES)("$path is public: 200 HTML with no auth, cache-friendly", async ({ path, title }) => {
    const { app, env } = makeApp();
    env.APP_URL = APP_URL;
    const res = await app.request(path, {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type") ?? "").toMatch(/text\/html/);
    expect(res.headers.get("cache-control")).toBe(LEGAL_CACHE_CONTROL);
    const html = await res.text();
    expect(html).toContain("<!doctype html>");
    expect(html).toContain(title);
  });

  it("does not require a session", async () => {
    const store = new MemoryNeuronpoolStore();
    const jobs = new MemoryJobHub();
    const app = createApp({ store, jobs });
    const env = { ...testEnv(), APP_URL };
    for (const { path } of LEGAL_PAGES) {
      const res = await app.request(path, {}, env);
      expect(res.status).toBe(200);
      expect(res.headers.get("location")).toBeNull();
    }
  });

  it("says who can read a question, how long things are kept, and how to leave", async () => {
    const { app, env } = makeApp();
    env.APP_URL = APP_URL;
    const page = async (path: string) => (await app.request(path, {}, env)).text();
    const [privacy, terms, retention] = await Promise.all([page("/privacy"), page("/terms"), page("/retention")]);
    expect(privacy).toMatch(/we don.{1,6}t train models on them/);
    expect(privacy).toContain("Could its owner read the question?");
    for (const company of ["Cloudflare", "Stripe"]) expect(privacy).toContain(company);
    expect(privacy).toContain("Delete account");
    expect(terms).toMatch(/cash.?out|withdraw/i);
    for (const period of ["7 days", "30 days", "7 years"]) expect(retention).toContain(period);
  });
});
