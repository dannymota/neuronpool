import { setupSteps } from "./setup";
import { usdcPayoutsConfigured } from "../billing/chain/payouts";
import { signInsOf } from "../accounts/sign-ins";
import { HOST_EARN_HELD_REASON, HOST_FORFEIT_REASON, PURCHASE_LEDGER_REASONS, readPayoutFeeBps } from "@neuronpool/shared";
import { payoutFees, payoutSentKey } from "../billing/payouts";
import type { Context } from "hono";
import { recommendForHost } from "../jobs/demand";
import { NEW_ACCOUNT_CAP_MICROUSD, underNewAccountCap, type Vars } from "../http";
import { clearCookieHeader, parseCookie, sessionCookieHeader } from "../crypto";
import { buyerBalance, hostBalance, hostHeldBalance, utcMonthBounds } from "../billing/metering";
import { poolIdFromScope } from "../accounts/policy";
import { resolveStripeMode, stripeModeKeyError, stripeSecretConfigured } from "../billing/stripe";
import { isInvoiceAccount, type Account, type Bindings, type LedgerEntry, type OrgRole, type Pool, type PoolRole, type PoolSize } from "../types";
import { buildOnrampUrl } from "../billing/usdc";
import type { NeuronpoolStore } from "../storage/store";
import { POOL_USAGE_WINDOW_DAYS } from "../pools/pool-quota";
import { dashboardHtml, USAGE_DAYS, type SharedIn, type ComputerFind, type DashboardPage, type HeldEarningRow } from "./dashboard";
import { isAirGapped } from "../env";
import { originOf } from "./view";
import { offsetNow } from "../time-zone";
import { namesApart } from "../models/names";
import { TRAINED } from "../training/private";
import { emailTransport } from "../notifications/notify";

const USAGE_WINDOW_MS = USAGE_DAYS * 24 * 60 * 60 * 1000;
const USAGE_JOB_LIMIT = 50;

const PAYOUT_REASONS: Record<string, string> = {
  cashout: "cashout_reverse",
  payout_usdc: "payout_usdc_reverse",
};

const PURCHASE_ROWS = 20;
const PAYOUT_ROWS = 2_000;
const PAYOUT_LEDGER_REASONS = ["cashout", "cashout_reverse", "cashout_sent", "payout_usdc", "payout_usdc_reverse"];

export function settledPayouts(ledger: LedgerEntry[]): LedgerEntry[] {
  const reverses = new Map<string, Array<{ amount: number; created_at: number; used: boolean }>>();
  for (const e of ledger) {
    if (e.reason !== "cashout_reverse" && e.reason !== "payout_usdc_reverse") continue;
    const list = reverses.get(e.reason) ?? [];
    list.push({ amount: e.amount_microusd, created_at: e.created_at, used: false });
    reverses.set(e.reason, list);
  }
  return ledger.filter((e) => {
    const reverseReason = PAYOUT_REASONS[e.reason];
    if (!reverseReason) return false;
    const abs = Math.abs(e.amount_microusd);
    const list = reverses.get(reverseReason) ?? [];
    const match = list.find((r) => !r.used && r.amount === abs && r.created_at >= e.created_at);
    if (!match) return true;
    match.used = true;
    return false;
  });
}

export function payoutsByState(ledger: LedgerEntry[]): { sent: LedgerEntry[]; unconfirmed: LedgerEntry[] } {
  const confirmed = new Set(ledger.filter((e) => e.reason === "cashout_sent").map((e) => e.idempotency_key));
  const sent: LedgerEntry[] = [];
  const unconfirmed: LedgerEntry[] = [];
  for (const e of settledPayouts(ledger)) {
    const arrived = e.idempotency_key != null && confirmed.has(payoutSentKey(e.idempotency_key));
    (arrived ? sent : unconfirmed).push(e);
  }
  return { sent, unconfirmed };
}

type DashboardCtx = Context<{ Bindings: Bindings; Variables: Vars }>;

export const NEW_SECRET_COOKIE = "np_new_secret";
const NEW_SECRET_TTL_SEC = 120;
type NewSecretKind = "key" | "token" | "scim";
const NEW_SECRET_PAGE: Record<NewSecretKind, DashboardPage | "scim"> = { key: "overview", token: "machines", scim: "scim" };

function secureCookies(c: DashboardCtx): boolean {
  return (c.env.APP_URL ?? "").startsWith("https://");
}

export function stashNewSecret(c: DashboardCtx, kind: NewSecretKind, accountId: string, secret: string): void {
  c.header("Set-Cookie", sessionCookieHeader(NEW_SECRET_COOKIE, `${kind}.${accountId}.${secret}`, NEW_SECRET_TTL_SEC, secureCookies(c)), { append: true });
}

export function takeNewSecret(c: DashboardCtx, accountId: string, page: DashboardPage | "scim"): { kind: NewSecretKind; secret: string } | null {
  const raw = parseCookie(c.req.header("Cookie") ?? null, NEW_SECRET_COOKIE);
  if (!raw) return null;
  const [kind, owner, ...rest] = raw.split(".");
  const secret = rest.join(".");
  if ((kind !== "key" && kind !== "token" && kind !== "scim") || !secret) return null;
  if (owner !== accountId) {
    c.header("Set-Cookie", clearCookieHeader(NEW_SECRET_COOKIE, secureCookies(c)), { append: true });
    return null;
  }
  if (NEW_SECRET_PAGE[kind] !== page) return null;
  c.header("Set-Cookie", clearCookieHeader(NEW_SECRET_COOKIE, secureCookies(c)), { append: true });
  return { kind, secret };
}

const INVOICE_ROWS = 50;

async function poolsOfHosts(store: NeuronpoolStore, pools: Pool[], now: number): Promise<SharedIn> {
  const [shared, counts] = await Promise.all([
    store.hostsOfPools(pools.map((pool) => pool.id)),
    store.countPoolAnswers(pools.map((pool) => pool.id), now - POOL_USAGE_WINDOW_DAYS * 86_400_000),
  ]);
  const answers = new Map(counts.map((row) => [`${row.pool_id} ${row.host_id}`, row.jobs]));
  const byHost: SharedIn = new Map();
  pools.forEach((pool) => {
    for (const id of shared.get(pool.id)!) byHost.set(id, [...(byHost.get(id) ?? []), { name: pool.name, answers: answers.get(`${pool.id} ${id}`) ?? 0 }]);
  });
  return byHost;
}

export async function renderDashboard(
  c: DashboardCtx,
  account: Account,
  now: number,
  extra: {
    page?: DashboardPage;
    flash?: string;
    find?: ComputerFind;
    plaintextKey?: string;
    plaintextToken?: string;
  } = {},
): Promise<string> {
  const store = c.get("store");
  const page = extra.page ?? "overview";
  const once = takeNewSecret(c, account.id, page);
  if (once || extra.plaintextKey || extra.plaintextToken) c.header("Cache-Control", "no-store");
  const on = (...pages: DashboardPage[]) => pages.includes(page);
  const usageSince = now - USAGE_WINDOW_MS;
  const offset = offsetNow(now);
  const lastShown = on("usage") ? c.req.query("invoices_after") : undefined;
  const lastAsked = on("usage") ? c.req.query("after") : undefined;
  const afterJob = lastAsked ? await store.getJob(lastAsked) : null;
  const askedBefore = afterJob?.buyer_account_id === account.id ? { at: afterJob.created_at, id: afterJob.id } : undefined;
  const afterInvoice = lastShown ? await store.getInvoice(lastShown) : null;
  const { start, end } = utcMonthBounds(now);
  const [balance, hostEarnings, held, keys, tokens, hosts, referral, payouts, unpaid, pools, roles, orgs, orgRoles, invoicePage, days, sizes, jobPage, bought, monthUsage, signIns] = await Promise.all([
    on("overview", "usage", "settings") ? buyerBalance(store, account.id) : 0,
    on("overview", "earnings", "connect", "cashout", "settings") ? hostBalance(store, account.id) : 0,
    on("earnings", "connect", "cashout", "settings") ? hostHeldBalance(store, account.id) : 0,
    on("overview") ? store.listApiKeys(account.id) : [],
    on("machines") ? store.listHostTokens(account.id) : [],
    on("overview", "machines") ? store.listHosts(account.id) : [],
    on("settings") ? store.referralStats(account.id) : undefined,
    on("earnings", "connect") ? store.listLedger(account.id, PAYOUT_ROWS, PAYOUT_LEDGER_REASONS) : [],
    on("earnings", "connect") ? store.listLedger(account.id, 200, [HOST_EARN_HELD_REASON, HOST_FORFEIT_REASON]) : [],
    on("overview", "machines", "pools") ? store.listPoolsForAccount(account.id) : [],
    on("overview", "pools") ? store.poolRolesOf(account.id) : new Map<string, PoolRole>(),
    on("overview", "machines", "pools") ? store.listOrgsForAccount(account.id) : [],
    on("overview", "machines", "pools") ? store.orgRolesOf(account.id) : new Map<string, OrgRole>(),
    on("usage") ? store.listInvoices(account.id, INVOICE_ROWS + 1, afterInvoice?.account_id === account.id ? { at: afterInvoice.created_at, id: afterInvoice.id } : undefined) : [],
    on("usage") ? store.usageByDay(account.id, usageSince, offset) : [],
    on("overview", "pools") ? store.poolSizesFor(account.id, now) : new Map<string, PoolSize>(),
    on("usage", "overview") ? store.listJobsForAccount(account.id, usageSince, on("usage") ? USAGE_JOB_LIMIT + 1 : 1, askedBefore) : [],
    on("usage") ? store.listLedger(account.id, PURCHASE_ROWS, PURCHASE_LEDGER_REASONS) : [],
    on("overview", "usage") && isInvoiceAccount(account) ? store.monthInvoiceUsage(account.id, start, end) : null,
    on("settings") ? signInsOf(store, account.id, c.req.header("Cookie"), now) : [],
  ]);
  const jobs = jobPage.slice(0, USAGE_JOB_LIMIT);
  const trained = [...days, ...jobs].some((row) => row.model.startsWith(TRAINED)) ? await store.listOwnTrainings(account.id) : [];
  const trainedNames = namesApart(trained.flatMap((row) => (row.model_id ? [{ id: row.model_id, name: row.name, at: row.finished_at ?? row.created_at }] : [])));
  const invoices = invoicePage.slice(0, INVOICE_ROWS);
  const poolRoles = pools.map((pool) => ({ id: pool.id, name: pool.name, role: roles.get(pool.id), size: sizes.get(pool.id) }));
  const scopePoolNames = new Map(pools.map((p) => [p.id, p.name]));
  const extraPoolIds = new Set<string>();
  for (const key of keys) {
    if (key.pool_id && !scopePoolNames.has(key.pool_id)) extraPoolIds.add(key.pool_id);
    for (const scope of key.scopes ?? []) {
      const poolId = poolIdFromScope(scope);
      if (poolId && !scopePoolNames.has(poolId)) extraPoolIds.add(poolId);
    }
  }
  for (const pool of await Promise.all([...extraPoolIds].map((poolId) => store.getPool(poolId)))) {
    if (pool) scopePoolNames.set(pool.id, pool.name);
  }
  const keyOrgs = orgs.filter((org) => orgRoles.has(org.id) && orgRoles.get(org.id) !== "auditor").map(({ id, name }) => ({ id, name }));
  const hintHost = on("machines")
    ? hosts.filter((h) => h.revoked_at == null).sort((a, b) => (b.last_heartbeat_at ?? 0) - (a.last_heartbeat_at ?? 0))[0]
    : undefined;
  const fresh = on("usage") && underNewAccountCap(account, now);
  const [setup, sharedIn, recommendations, boughtSoFar, underway] = await Promise.all([
    on("overview") ? setupSteps(store, { pools: poolRoles, hosts, asked: jobs.length > 0 }) : null,
    on("machines") ? poolsOfHosts(store, pools, now) : undefined,
    hintHost ? recommendForHost(store, hintHost, now) : undefined,
    fresh ? store.getBalance(account.id, ["credit_pack"]) : 0,
    fresh ? store.purchasesUnderway(account.id, now) : 0,
  ]);
  const manageScopeOrgIds = [...orgRoles].filter(([, role]) => role === "owner" || role === "admin").map(([id]) => id);
  const canceled = unpaid.filter((e) => e.reason === HOST_FORFEIT_REASON && e.amount_microusd < 0);
  const gone = new Set(unpaid.filter((e) => e.reason === HOST_FORFEIT_REASON).map((e) => e.idempotency_key));
  const heldEntries: HeldEarningRow[] = unpaid
    .filter((e) => e.reason === HOST_EARN_HELD_REASON && e.amount_microusd > 0 && !gone.has(`held:${e.id}:earn`))
    .map((e) => ({ created_at: e.created_at, amount_microusd: e.amount_microusd, job_id: e.job_id }));
  const { sent: sentOut, unconfirmed } = payoutsByState(payouts);
  const fees = await payoutFees(store, [...sentOut, ...unconfirmed].map((e) => e.idempotency_key));
  const afterFee = (e: LedgerEntry): LedgerEntry => ({ ...e, amount_microusd: -(Math.abs(e.amount_microusd) - fees.get(e.idempotency_key)!) });
  const [cashouts, awaited] = [sentOut.map(afterFee), unconfirmed.map(afterFee)];
  const paidOut = cashouts.reduce((sum, e) => sum + Math.abs(e.amount_microusd), 0);
  return dashboardHtml({
    account,
    balance,
    hostBalance: hostEarnings,
    hostHeldBalance: held,
    paidOut,
    payoutFeeBps: readPayoutFeeBps(c.env),
    heldEntries,
    canceledEntries: canceled.map((e) => ({ created_at: e.created_at, amount_microusd: -e.amount_microusd, job_id: e.job_id })),
    cashouts,
    keys,
    tokens,
    hosts,
    setup,
    trainedNames,
    find: extra.find,
    now,
    flash: extra.flash ?? c.req.query("flash") ?? undefined,
    plaintextKey: extra.plaintextKey ?? (once?.kind === "key" ? once.secret : undefined),
    plaintextToken: extra.plaintextToken ?? (once?.kind === "token" ? once.secret : undefined),
    appUrl: originOf(c),
    stripeMode: resolveStripeMode(c.env.STRIPE_MODE, c.env.STRIPE_SECRET_KEY),
    invoices,
    purchases: bought.filter((row) => row.amount_microusd !== 0 && !row.idempotency_key.startsWith("invoice:")),
    monthUsage,
    olderJobs: jobPage.length > USAGE_JOB_LIMIT ? `/dashboard/usage?after=${jobs.at(-1)!.id}` : null,
    latestJobs: askedBefore !== undefined,
    olderInvoices: invoicePage.length > INVOICE_ROWS ? `/dashboard/usage?invoices_after=${invoices.at(-1)!.id}` : null,
    recommendations,
    referral,
    usdcOnramp: Boolean(buildOnrampUrl(c.env, account.id)),
    stripeWebhookReady: Boolean(c.env.STRIPE_WEBHOOK_SECRET),
    purchaseRoom: fresh ? NEW_ACCOUNT_CAP_MICROUSD - boughtSoFar - underway : undefined,
    unconfirmed: awaited,
    stripeSecretReady: !isAirGapped(c.env) && stripeSecretConfigured(resolveStripeMode(c.env.STRIPE_MODE, c.env.STRIPE_SECRET_KEY), c.env.STRIPE_SECRET_KEY),
    stripePayoutsConfigured: Boolean(
      c.env.STRIPE_SECRET_KEY &&
        String(account.stripe_connect_id ?? "").trim() &&
        !stripeModeKeyError(resolveStripeMode(c.env.STRIPE_MODE, c.env.STRIPE_SECRET_KEY), c.env.STRIPE_SECRET_KEY),
    ),
    usdcPayoutsConfigured: usdcPayoutsConfigured(c.env),
    country: c.req.header("CF-IPCountry") ?? undefined,
    signIns,
    notifyEmail: emailTransport(c.env) && !isAirGapped(c.env) ? account.notify_email !== 0 : null,
    scopePools: [...scopePoolNames.entries()].map(([id, name]) => ({ id, name })),
    manageScopeOrgIds,
    keyOrgs,
    page,
    pools: poolRoles,
    sharedIn,
    days,
    offset,
    jobs,
  });
}
