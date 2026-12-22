import { SESSION_COOKIE } from "@neuronpool/shared";
import type { Context } from "hono";
import { PAGE_ACCOUNT_FIELD, PAGE_ACCOUNT_HEADER } from "@/lib/page-account";
import { parseCookie } from "../crypto";
import { accountFromCookie, prefersHtml, type Vars } from "../http";
import { messagePage } from "../pages/view";
import type { Bindings } from "../types";

type PageContext = Context<{ Bindings: Bindings; Variables: Vars }>;

const READS = new Set(["GET", "HEAD", "OPTIONS"]);

async function drawnFor(c: PageContext): Promise<string> {
  const header = c.req.header(PAGE_ACCOUNT_HEADER);
  if (header !== undefined) {
    try {
      return decodeURIComponent(header);
    } catch {
      return header;
    }
  }
  if (!(c.req.header("Content-Type") ?? "").includes("application/x-www-form-urlencoded")) return "";
  const field = (await c.req.parseBody())[PAGE_ACCOUNT_FIELD];
  return typeof field === "string" ? field : "";
}

function pageBehind(c: PageContext): string {
  try {
    const from = new URL(c.req.header("Referer") ?? "");
    return from.host === new URL(c.req.url).host || from.host === c.req.header("Host") ? `${from.pathname}${from.search}` : "/dashboard";
  } catch {
    return "/dashboard";
  }
}

export async function refuseOtherAccount(c: PageContext, now: number): Promise<Response | null> {
  if (READS.has(c.req.method) || !parseCookie(c.req.header("Cookie") ?? null, SESSION_COOKIE)) return null;
  const email = await drawnFor(c);
  if (!email) return null;
  const account = await accountFromCookie(c, now);
  if (!account || account.email === email) return null;
  if (!prefersHtml(c)) return c.json({ error: "account_changed" }, 409);
  return c.html(
    messagePage({
      title: "You Switched Accounts",
      text: "This page was open for another account, so nothing was changed.",
      href: pageBehind(c),
      label: "Open it again",
      user: { email: account.email },
    }),
    409,
  );
}
