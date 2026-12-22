import { formatUsd } from "@neuronpool/shared";
import type { Context } from "hono";
import { parseCookie, sessionCookieHeader } from "../crypto";
import { accountFromCookie, readBody, textOf, type App, type AppDeps, type Vars } from "../http";
import { loginRedirect } from "./account";
import type { OrgView } from "@/pages/org";
import { usdCopy } from "./html";
import { orgNotFoundHtml, orgPage, orgPath } from "./org";
import {
  DEFAULT_CLOUD_USD_PER_MTOK,
  encodeCloudPrices,
  parseCloudPrices,
  parseUsdPerMtok,
  rollupOrgPilot,
  type CloudPriceMap,
  type OrgPilotRollup,
} from "../network/stats-rollup";
import type { NeuronpoolStore } from "../storage/store";
import type { Account, Bindings, Org, OrgRole } from "../types";
import { countCopy } from "./view";

const PILOT_PRICE_COOKIE = "np_pilot_cloud";
const PILOT_PRICE_TTL_SEC = 30 * 24 * 60 * 60;

type PilotContext = Context<{ Bindings: Bindings; Variables: Vars }>;

function priceCookie(header: string | undefined): CloudPriceMap {
  return parseCloudPrices(parseCookie(header ?? null, PILOT_PRICE_COOKIE));
}

function setPriceCookie(c: PilotContext, prices: CloudPriceMap): void {
  const secure = (c.env.APP_URL ?? "").startsWith("https://");
  c.header("Set-Cookie", sessionCookieHeader(PILOT_PRICE_COOKIE, encodeCloudPrices(prices), PILOT_PRICE_TTL_SEC, secure));
}

async function resolveOrg(
  store: NeuronpoolStore,
  account: Account,
  orgParam: string | undefined,
): Promise<{ org: Org; role: OrgRole } | { org: null; role: null } | "forbidden"> {
  if (orgParam) {
    const org = (await store.getOrg(orgParam)) ?? (await store.getOrgBySlug(orgParam));
    const membership = org ? await store.getOrgMembership(org.id, account.id) : null;
    if (!org || !membership) return "forbidden";
    return { org, role: membership.role };
  }
  const orgs = await store.listOrgsForAccount(account.id);
  if (orgs.length === 0) return { org: null, role: null };
  const org = orgs[0]!;
  const membership = await store.getOrgMembership(org.id, account.id);
  if (!membership) return { org: null, role: null };
  return { org, role: membership.role };
}


function signedUsd(microusd: number): string {
  return Math.abs(microusd) < 10_000 ? "$0.00" : formatUsd(microusd);
}

function pilotView(rollup: OrgPilotRollup, prices: CloudPriceMap): OrgView {
  const { endpoints, savings_30d: savings } = rollup;
  const week = (count: number) => `${count.toLocaleString("en-US")} in the last 7 days`;
  return {
    kind: "pilot",
    computers: endpoints.enrolled.toLocaleString("en-US"),
    computersNote: `${endpoints.online} online now`,
    tokens: rollup.in_tenant_30d.total_tokens.toLocaleString("en-US"),
    tokensNote: week(rollup.in_tenant_7d.total_tokens),
    inside: rollup.zero_egress_jobs_30d.toLocaleString("en-US"),
    insideNote: week(rollup.zero_egress_jobs_7d),
    saved: signedUsd(savings.saved_microusd),
    savedNote: `${usdCopy(savings.cloud_microusd)} in the cloud, ${usdCopy(savings.spend_microusd)} here, over 30 days`,
    prices:
      savings.models.length === 0
        ? [{ field: "price_default", label: "Any model", note: "Dollars for each million tokens.", value: (prices["*"] ?? DEFAULT_CLOUD_USD_PER_MTOK).toFixed(2) }]
        : savings.models.map((model) => ({
            field: `price_${model.model}`,
            label: model.model,
            note: `Dollars for each million tokens. You used ${countCopy(model.total_tokens, "token")}.`,
            value: (prices[model.model] ?? model.cloud_usd_per_mtok).toFixed(2),
          })),
  };
}

function pricesFromBody(body: Record<string, unknown>, existing: CloudPriceMap): CloudPriceMap {
  const next: CloudPriceMap = { ...existing };
  for (const [key, value] of Object.entries(body)) {
    if (key === "price_default") {
      next["*"] = parseUsdPerMtok(value);
      continue;
    }
    if (!key.startsWith("price_")) continue;
    const model = key.slice("price_".length);
    if (!model) continue;
    next[model] = parseUsdPerMtok(value, existing[model] ?? DEFAULT_CLOUD_USD_PER_MTOK);
  }
  return next;
}

export function registerPilotPage(app: App, deps: AppDeps) {
  app.get("/org/pilot", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const account = await accountFromCookie(c, now);
    const next = encodeURIComponent(c.req.query("org") ? `/org/pilot?org=${c.req.query("org")}` : "/org/pilot");
    if (!account) return c.redirect(`/login?next=${next}`);
    const resolved = await resolveOrg(c.get("store"), account, c.req.query("org") ?? undefined);
    const user = { email: account.email };
    if (resolved === "forbidden") return c.html(orgNotFoundHtml(user), 404);
    const base = { title: "Savings", page: "pilot" as const, user, org: resolved.org, role: resolved.role, flash: c.req.query("flash") ?? undefined };
    if (!resolved.org) return c.html(orgPage(c, { ...base, readonly: false, view: { kind: "none" } }));
    const prices = priceCookie(c.req.header("Cookie"));
    const rollup = await rollupOrgPilot(c.get("store"), resolved.org.id, now, prices);
    return c.html(orgPage(c, { ...base, readonly: resolved.role !== "owner" && resolved.role !== "admin", view: pilotView(rollup, prices) }));
  });

  app.post("/org/pilot", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const account = await accountFromCookie(c, now);
    if (!account) return c.redirect(loginRedirect("/org/pilot"));
    const body = await readBody(c);
    const orgParam = (textOf(body, "org") || (c.req.query("org") ?? "")).trim() || undefined;
    const resolved = await resolveOrg(c.get("store"), account, orgParam);
    if (resolved === "forbidden" || !resolved.org) {
      return c.redirect("/org/settings");
    }
    const prices = pricesFromBody(body, priceCookie(c.req.header("Cookie")));
    setPriceCookie(c, prices);
    return c.redirect(orgPath("/org/pilot", resolved.org.id, { flash: "saved" }));
  });
}
