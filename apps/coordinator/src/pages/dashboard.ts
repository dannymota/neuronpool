import { computerName } from "../hosts/name";
import { POOL_USAGE_WINDOW_DAYS } from "../pools/pool-quota";
import { pauseCopy } from "../hosts/pause";
import { keyHint } from "../http";
import { DEFAULT_API_KEY_RPM, DEFAULT_API_KEY_TPM } from "../rate-limit";
import { APP_URL, CASHOUT_MIN_MICROUSD, CREDIT_PACKS, CREDIT_TAKEN_REASON, USDC_LEDGER_REASON, EARNINGS_HOLDBACK_MS, hostOnline, percentCopy, splitPayout } from "@neuronpool/shared";
import { payableCents, payoutCountry, payoutCountryChoices } from "../billing/stripe";
import Cashout from "@/pages/cashout";
import Computers, { type ComputerList, type ComputerView } from "@/pages/computers";
import Connect from "@/pages/connect";
import Earnings from "@/pages/earnings";
import Overview, { type SetupStep } from "@/pages/overview";
import Pools from "@/pages/pools";
import SettingsPage, { type SettingsProps } from "@/pages/settings";
import Usage, { type DayUse, type ModelUse } from "@/pages/usage";
import type { ModelRecommendation } from "../jobs/demand";
import { canBePaid } from "../accounts/account-deletion";
import { KEY_SCOPE_MANAGE, poolIdFromScope, type KeyUse } from "../accounts/policy";
import { reputationBand } from "../hosts/reputation";
import type { Account, ApiKey, Host, HostToken, Invoice, QuestionLine, LedgerEntry, Pool, ReferralStats, DayUsage, PoolSize } from "../types";
import { isInvoiceAccount } from "../types";
import { roleCopy, spentCopy, usdCopy } from "./html";
import { hasPassword, type SignIn } from "../accounts/sign-ins";
import { PASSWORD_MIN_LENGTH } from "../crypto";
import { appPage, countCopy, flashView, hostAbout, hostModels, modelCopy, modelNames, seenCopy } from "./view";
import { dayCopy, timeCopy } from "../time-zone";

export type DashboardPage = "overview" | "machines" | "earnings" | "cashout" | "connect" | "pools" | "usage" | "settings";
export type SharedIn = Map<string, { name: string; answers: number }[]>;
export type DashboardScopePool = { id: string; name: string };
export type HeldEarningRow = { created_at: number; amount_microusd: number; job_id: string | null };

export type DashboardOpts = {
  account: Account;
  balance: number;
  hostBalance: number;
  keys: ApiKey[];
  tokens: HostToken[];
  hosts: Host[];
  find?: ComputerFind;
  sharedIn?: SharedIn;
  setup?: SetupStep[] | null;
  now: number;
  flash?: string;
  plaintextKey?: string;
  plaintextToken?: string;
  appUrl: string;
  stripeMode?: "test" | "live";
  invoices?: Invoice[];
  olderInvoices?: string | null;
  olderJobs?: string | null;
  latestJobs?: boolean;
  recommendations?: ModelRecommendation[];
  referral?: ReferralStats;
  usdcOnramp?: boolean;
  stripePayoutsConfigured?: boolean;
  stripeSecretReady?: boolean;
  stripeWebhookReady?: boolean;
  purchaseRoom?: number;
  usdcPayoutsConfigured?: boolean;
  country?: string;
  notifyEmail?: boolean | null;
  signIns?: SignIn[];
  scopePools?: DashboardScopePool[];
  manageScopeOrgIds?: string[];
  keyOrgs?: { id: string; name: string }[];
  page?: DashboardPage;
  hostHeldBalance?: number;
  paidOut?: number;
  purchases?: LedgerEntry[];
  monthUsage?: number | null;
  payoutFeeBps?: number;
  heldEntries?: HeldEarningRow[];
  canceledEntries?: HeldEarningRow[];
  cashouts?: LedgerEntry[];
  unconfirmed?: LedgerEntry[];
  pools?: (Pick<Pool, "id" | "name"> & { role?: string; size?: PoolSize })[];
  days?: DayUsage[];
  offset?: number;
  trainedNames?: ReadonlyMap<string, string>;
  jobs?: QuestionLine[];
};

function cashoutCopy(released: number, feeBps: number): Pick<Parameters<typeof Cashout>[0], "amount" | "net" | "fee"> {
  const amount = payableCents(released).microusd;
  const split = splitPayout(amount, feeBps, CENT_MICROUSD);
  return {
    amount: usdCopy(amount),
    net: usdCopy(split.owner),
    fee: split.platform > 0 ? { percent: percentCopy(feeBps), amount: usdCopy(split.platform) } : null,
  };
}

const CENT_MICROUSD = 10_000;

const INVOICE_STATUS: Record<string, string> = {
  draft: "Draft",
  open: "Waiting for payment",
  sent: "Sent",
  paid: "Paid",
  void: "Canceled",
  uncollectible: "Unpaid",
};

export const USAGE_DAYS = 30;

const JOB_STATUS: Record<string, string> = {
  queued: "Waiting",
  leased: "Starting",
  running: "Answering",
  completed: "Answered",
  failed: "Failed",
  expired: "Timed out",
};

function hostState(host: Host, now: number): ComputerView["state"] {
  if (host.revoked_at) return { tone: "off", text: "Removed" };
  if (!hostOnline(host.last_heartbeat_at, now)) return { tone: "off", text: "Offline" };
  return host.paused_at == null ? { tone: "on", text: "Online" } : { tone: "off", text: pauseCopy(host, now) };
}

function standingCopy(host: Host): string | null {
  const band = reputationBand(host);
  if (band.kind === "bad") return "Removed after failed checks";
  if (host.revoked_at != null || host.sell_idle !== 1) return null;
  if (band.label.startsWith("Probation")) return "New. Requests start slowly";
  if (band.label.startsWith("Watch")) return "Fewer requests after a failed check";
  return null;
}

function computerView(host: Host, now: number, sharedIn?: SharedIn): ComputerView {
  return {
    id: host.id,
    name: computerName(host),
    about: hostAbout(host),
    os: host.os,
    models: modelNames(hostModels(host)),
    seen: host.revoked_at ? `Removed ${dayCopy(host.revoked_at)}` : seenCopy(host.last_heartbeat_at, now),
    state: hostState(host, now),
    standing: standingCopy(host),
    pools: host.revoked_at != null ? [] : (sharedIn?.get(host.id) ?? []).map((pool) => (pool.answers > 0 ? `${pool.name} (${countCopy(pool.answers, "answer")} in ${POOL_USAGE_WINDOW_DAYS} days)` : pool.name)),
    selling: host.sell_idle === 1,
    paused: host.unverifiable === 1,
    removed: Boolean(host.revoked_at),
  };
}

export const COMPUTERS_A_PAGE = 24;
export const HOME_COMPUTERS = 8;
export const COMPUTER_STATES = ["online", "offline", "paused", "removed"] as const;

export type ComputerFind = { q?: string; show?: string; page?: number };

function stateOf(host: Host, now: number): (typeof COMPUTER_STATES)[number] {
  if (host.revoked_at) return "removed";
  if (!hostOnline(host.last_heartbeat_at, now)) return "offline";
  return host.paused_at == null ? "online" : "paused";
}

function computerList(hosts: Host[], find: ComputerFind, now: number, sharedIn?: SharedIn): { computers: ComputerView[]; list: ComputerList | null } {
  const order = new Map<string, number>(COMPUTER_STATES.map((state, at) => [state, at]));
  const states = new Map(hosts.map((host) => [host.id, stateOf(host, now)]));
  const all = [...hosts].sort((a, b) => order.get(states.get(a.id)!)! - order.get(states.get(b.id)!)! || computerName(a).localeCompare(computerName(b)) || (a.id < b.id ? -1 : 1));
  if (all.length <= COMPUTERS_A_PAGE) return { computers: all.map((host) => computerView(host, now, sharedIn)), list: null };
  const q = (find.q ?? "").trim().slice(0, 80);
  const words = q.toLowerCase();
  const show = COMPUTER_STATES.find((state) => state === find.show) ?? "";
  const matching = all.filter((host) => (!show || states.get(host.id) === show) && (!words || computerName(host).toLowerCase().includes(words) || hostModels(host).some((model) => model.toLowerCase().includes(words))));
  const pages = Math.max(1, Math.ceil(matching.length / COMPUTERS_A_PAGE));
  const page = Math.min(pages, Math.max(1, Number.isInteger(find.page) ? find.page! : 1));
  const href = (at: number) => {
    const query = new URLSearchParams();
    if (q) query.set("q", q);
    if (show) query.set("show", show);
    if (at > 1) query.set("page", String(at));
    const text = query.toString();
    return `/dashboard/machines${text ? `?${text}` : ""}`;
  };
  return {
    computers: matching.slice((page - 1) * COMPUTERS_A_PAGE, page * COMPUTERS_A_PAGE).map((host) => computerView(host, now, sharedIn)),
    list: {
      q,
      show,
      place: pages > 1 ? `Page ${page.toLocaleString("en-US")} of ${pages.toLocaleString("en-US")}` : "",
      previous: page > 1 ? href(page - 1) : null,
      next: page < pages ? href(page + 1) : null,
    },
  };
}

function onlineCopy(hosts: Host[], now: number): string {
  const kept = hosts.filter((host) => !host.revoked_at);
  const online = kept.filter((host) => stateOf(host, now) === "online").length;
  return kept.length === 0 ? "" : `${online.toLocaleString("en-US")} of ${countCopy(kept.length, "computer")} online.`;
}

const KEY_USE_NAMES: Record<KeyUse, string> = { chat: "questions", embeddings: "document search", pictures: "pictures", speech: "speech", transcription: "transcription", video: "videos" };

function keyUses(key: ApiKey, pools: Map<string, string>, orgs: Map<string, string>): string {
  const where = key.pool_id ? (pools.get(key.pool_id) ?? "Pool") : key.org_id ? (orgs.get(key.org_id) ?? "Organization") : "Your computers free, network with credits";
  if ((key.scopes ?? []).includes(KEY_SCOPE_MANAGE)) return "Manages keys and computers, asks questions";
  const limits = (key.scopes ?? []).map((scope) => {
    const poolId = poolIdFromScope(scope);
    if (poolId) return pools.get(poolId) ?? "a pool";
    return KEY_USE_NAMES[scope as KeyUse] ?? "questions";
  });
  return limits.length > 0 ? `${where}, only ${limits.join(" and ")}` : where;
}

function costCopy(job: Pick<QuestionLine, "gross_microusd" | "refunded_microusd">): string {
  const charged = job.gross_microusd ?? 0;
  const kept = charged - (job.refunded_microusd ?? 0);
  if (charged === 0) return "Free";
  return kept > 0 ? spentCopy(kept) : "Refunded";
}

function amountCopy(job: QuestionLine): string {
  const units = Math.ceil(job.media_units ?? 0);
  switch (job.kind) {
    case "image":
      return countCopy(units, "picture");
    case "speech":
      return countCopy(units, "character");
    case "stt":
      return `${units.toLocaleString("en-US")} s of sound`;
    case "video":
      return `${units.toLocaleString("en-US")} s of video`;
    default:
      return countCopy((job.prompt_tokens ?? 0) + (job.completion_tokens ?? 0), "token");
  }
}

function purchaseCopy(row: LedgerEntry): string {
  if (row.reason !== CREDIT_TAKEN_REASON) return row.reason === USDC_LEDGER_REASON ? "Credits added with USDC" : "Credits added";
  return row.amount_microusd < 0 ? "Payment returned" : "Payment kept";
}

const DAY_MS = 86_400_000;

type Totals = { jobs: number; tokens: number; spend: number };

function addUp(rows: DayUsage[]): Totals {
  return rows.reduce((sum, row) => ({ jobs: sum.jobs + row.jobs, tokens: sum.tokens + row.prompt_tokens + row.completion_tokens, spend: sum.spend + row.spend_microusd }), { jobs: 0, tokens: 0, spend: 0 });
}

function grouped<K>(rows: DayUsage[], keyOf: (row: DayUsage) => K): Map<K, DayUsage[]> {
  const groups = new Map<K, DayUsage[]>();
  for (const row of rows) {
    const group = groups.get(keyOf(row));
    if (group) group.push(row);
    else groups.set(keyOf(row), [row]);
  }
  return groups;
}

const ROUGHLY = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });
const MODELS_NAMED = 8;

const plainModel = (id: string): string => modelCopy(id.replace(/\.gguf$/i, "").replace(/-(?:q\d(?:_[a-z\d]+)*|\d+bit)$/i, ""));

function modelUse(rows: DayUsage[], named: ReadonlyMap<string, string>): ModelUse[] {
  const models = [...grouped(rows, (row) => named.get(row.model) ?? plainModel(row.model))].map(([model, days]) => ({ model, ...addUp(days) }));
  models.sort((a, b) => b.spend - a.spend || b.jobs - a.jobs || (a.model < b.model ? -1 : 1));
  if (models.length > MODELS_NAMED) {
    const rest = models.splice(MODELS_NAMED - 1);
    const sum = (pick: (row: Totals) => number) => rest.reduce((all, row) => all + pick(row), 0);
    models.push({ model: countCopy(rest.length, "other model"), jobs: sum((row) => row.jobs), tokens: sum((row) => row.tokens), spend: sum((row) => row.spend) });
  }
  const paid = models.some((row) => row.spend > 0);
  const weight = (row: Totals) => (paid ? row.spend : row.jobs);
  const most = Math.max(1, ...models.map(weight));
  return models.map((row) => ({
    model: row.model,
    jobs: countCopy(row.jobs, "request"),
    cost: row.spend > 0 ? spentCopy(row.spend) : "Free",
    share: Math.round((weight(row) / most) * 100),
  }));
}

function dayUse(rows: DayUsage[], now: number, offset: number): DayUse[] {
  const today = Math.floor((now + offset) / DAY_MS);
  const byDay = grouped(rows, (row) => row.day);
  return Array.from({ length: USAGE_DAYS + 1 }, (_, at) => {
    const day = today - USAGE_DAYS + at;
    const { jobs, spend } = addUp(byDay.get(day) ?? []);
    return { day: dayCopy(day * DAY_MS - offset + DAY_MS / 2), jobs, about: `${countCopy(jobs, "request")}, ${spend > 0 ? spentCopy(spend) : "free"}` };
  });
}

function poolAbout(size: PoolSize | undefined): string {
  if (!size) return "";
  return `${countCopy(size.people, "person", "people")}, ${size.computers === 0 ? "no computers" : `${size.online.toLocaleString("en-US")} of ${countCopy(size.computers, "computer")} online`}`;
}

function installText(appUrl: string) {
  const clone = "git clone https://github.com/dannymota/neuronpool.git && cd neuronpool && npm ci";
  const agent = "npx tsx packages/host-agent/src/cli.ts";
  return {
    unix: `curl -fsSL ${appUrl}/install.sh | sh`,
    windows: `irm ${appUrl}/install.ps1 | iex`,
    source: `${clone}\nexport NEURONPOOL_API_URL=${appUrl}\n${agent} login\n${agent} serve`,
  };
}

function earnedByDay(rows: HeldEarningRow[]): { date: string; at: number; answers: string; amount: string }[] {
  const days = new Map<string, { at: number; answers: number; amount: number }>();
  for (const row of rows) {
    const date = dayCopy(row.created_at);
    const day = days.get(date) ?? { at: row.created_at, answers: 0, amount: 0 };
    days.set(date, { at: Math.max(day.at, row.created_at), answers: day.answers + 1, amount: day.amount + row.amount_microusd });
  }
  return [...days].sort((a, b) => b[1].at - a[1].at).map(([date, day]) => ({ date, at: day.at, answers: day.answers.toLocaleString("en-US"), amount: usdCopy(day.amount) }));
}

export function dashboardHtml(opts: DashboardOpts): string {
  const { account, now, hosts, keys } = opts;
  const stripeReady = opts.stripeSecretReady !== false;
  const page = opts.page === "connect" && !stripeReady ? "earnings" : (opts.page ?? "overview");
  const user = { email: account.email };
  const flash = flashView(opts.flash);
  const released = opts.hostBalance;
  const held = opts.hostHeldBalance ?? 0;
  const earnings = released > 0 ? usdCopy(released) : undefined;
  const shell = { user, flash };
  const testMode = opts.stripeMode !== "live";
  const started = Boolean(account.stripe_connect_id);
  const connected = started && account.connect_payouts_ready === 1;
  const packs = CREDIT_PACKS.filter((pack) => pack.microusd <= (opts.purchaseRoom ?? Infinity)).map((pack) => pack.usd);
  const canBuy = stripeReady && opts.stripeWebhookReady !== false && packs.length > 0;
  const orgs = opts.keyOrgs ?? [];
  const cap = account.monthly_cap_microusd ?? 0;
  const credits = {
    show: canBuy || opts.balance !== 0 || opts.usdcOnramp === true || isInvoiceAccount(account) || (opts.invoices ?? []).length > 0 || (opts.purchases ?? []).length > 0,
    microusd: opts.monthUsage == null ? opts.balance : Math.max(0, opts.balance),
    balance: opts.monthUsage == null ? usdCopy(opts.balance) : null,
    month: opts.monthUsage == null ? null : { used: spentCopy(opts.monthUsage), limit: cap > 0 ? usdCopy(cap) : null },
    purchases: (opts.purchases ?? []).map((row) => ({ id: row.id, amount: usdCopy(row.amount_microusd), what: purchaseCopy(row), date: dayCopy(row.created_at) })),
    canBuy,
    packs,
    testMode,
    usdc: opts.usdcOnramp === true,
  };
  const pools = (opts.pools ?? []).map((pool) => ({ id: pool.id, name: pool.name, role: roleCopy(pool.role ?? "member"), about: poolAbout(pool.size) }));

  switch (page) {
    case "machines":
      return appPage(
        "computers",
        Computers,
        {
          ...shell,
          secret: opts.plaintextToken ? { kind: "token", value: opts.plaintextToken } : null,
          sells: opts.appUrl === APP_URL || stripeReady || opts.usdcPayoutsConfigured !== false,
          ...computerList(hosts, opts.find ?? {}, now, opts.sharedIn),
          summary: onlineCopy(hosts, now),
          tokens: opts.tokens.filter((token) => !token.revoked_at).map((token) => ({
            id: token.id,
            prefix: token.name ?? keyHint(token),
            created: dayCopy(token.created_at),
            computers: hosts.filter((host) => host.token_id === token.id && !host.revoked_at).map(computerName),
          })),
          orgs,
          needs: (opts.recommendations ?? []).map((need) => ({ model: need.model, missed: need.unmet, ram: need.min_ram_gb ?? null })),
          install: installText(opts.appUrl.replace(/\/$/, "")),
        },
        "Computers",
      );
    case "earnings":
      return appPage(
        "earnings",
        Earnings,
        {
          ...shell,
          ready: usdCopy(released),
          held: usdCopy(held),
          sent: usdCopy(opts.paidOut ?? 0),
          canCashOut: released >= CASHOUT_MIN_MICROUSD,
          stripe: {
            available: stripeReady,
            connected,
            started,
            weekly: account.auto_payout === 1,
            testMode,
          },
          usdc: {
            available: opts.usdcPayoutsConfigured !== false || account.usdc_payout === 1,
            weekly: account.usdc_payout === 1,
            wallet: account.usdc_wallet ?? "",
          },
          holding: earnedByDay((opts.heldEntries ?? []).filter((row) => row.created_at + EARNINGS_HOLDBACK_MS > now)).map(({ date, at, answers, amount }) => ({
            id: date,
            earned: date,
            answers,
            releases: dayCopy(at + EARNINGS_HOLDBACK_MS),
            amount,
          })),
          canceled: earnedByDay(opts.canceledEntries ?? []).map(({ date, answers, amount }) => ({ id: date, date, answers, amount })),
          payouts: [...(opts.unconfirmed ?? []).map((row) => ({ row, state: "Being confirmed" })), ...(opts.cashouts ?? []).map((row) => ({ row, state: "Sent" }))]
            .sort((a, b) => b.row.created_at - a.row.created_at)
            .map(({ row, state }) => ({
              id: row.id,
              date: dayCopy(row.created_at),
              method: row.reason === "payout_usdc" ? "USDC wallet" : "Bank, through Stripe",
              state,
              amount: usdCopy(Math.abs(row.amount_microusd)),
            })),
          fee: (opts.payoutFeeBps ?? 0) > 0 ? percentCopy(opts.payoutFeeBps ?? 0) : null,
          min: usdCopy(CASHOUT_MIN_MICROUSD).replace(/\.00$/, ""),
        },
        "Earnings",
      );
    case "connect":
      return appPage("connect", Connect, { user, flash, testMode, held: usdCopy(held), connected: started, countries: payoutCountryChoices(), country: payoutCountry(opts.country) ?? "" }, "Set Up Payouts");
    case "cashout":
      return appPage("cashout", Cashout, { user, ...cashoutCopy(released, opts.payoutFeeBps ?? 0), held: usdCopy(held) }, "Cash Out");
    case "pools":
      return appPage("pools", Pools, { ...shell, pools, orgs }, "Pools");
    case "usage": {
      const days = opts.days ?? [];
      const usage = addUp(days);
      const jobs = opts.jobs ?? [];
      const named = opts.trainedNames ?? new Map<string, string>();
      return appPage(
        "usage",
        Usage,
        {
          ...shell,
          totals: {
            jobs: usage.jobs.toLocaleString("en-US"),
            tokens: usage.tokens < 1_000_000 ? usage.tokens.toLocaleString("en-US") : ROUGHLY.format(usage.tokens),
            spend: spentCopy(usage.spend),
          },
          older: opts.olderJobs ?? null,
          paged: opts.latestJobs === true,
          days: dayUse(days, now, opts.offset ?? 0),
          models: modelUse(days, named),
          jobs: jobs.map((job) => ({
            id: job.id,
            model: named.get(job.model) ?? plainModel(job.model),
            state: JOB_STATUS[job.status] ?? job.status,
            amount: amountCopy(job),
            cost: costCopy(job),
            when: timeCopy(job.created_at),
          })),
          credits,
          invoices: (opts.invoices ?? []).map((invoice) => ({
            id: invoice.id,
            amount: usdCopy(invoice.amount_microusd),
            status: INVOICE_STATUS[invoice.status] ?? invoice.status,
            date: dayCopy(invoice.paid_at ?? invoice.created_at),
            url: invoice.hosted_invoice_url,
          })),
          olderInvoices: opts.olderInvoices ?? null,
          invoice: isInvoiceAccount(account) ? { cap: cap > 0 ? usdCopy(cap) : null } : null,
        },
        "Usage",
      );
    }
    case "settings": {
      const referral = opts.referral;
      return appPage(
        "settings",
        SettingsPage,
        {
          ...shell,
          since: dayCopy(account.created_at),
          emails: opts.notifyEmail ?? null,
          passwordMin: hasPassword(account) ? PASSWORD_MIN_LENGTH : null,
          signIns: (opts.signIns ?? []).map((signIn) => ({ id: signIn.id, name: signIn.browser ?? "Unknown browser", used: seenCopy(signIn.last_used_at, now).replace(/^(?:Last seen|Seen)/, "Used"), current: signIn.current })),
          referral:
            referral && (stripeReady || referral.code)
              ? { code: referral.code, used: referral.applied_code, joined: referral.referrals, earned: usdCopy(referral.credits_earned_microusd) }
              : null,
          leaving: {
            ready: released > 0 ? usdCopy(released) : null,
            held: held > 0 ? usdCopy(held) : null,
            mustCashOut: released >= CASHOUT_MIN_MICROUSD && canBePaid(account, { stripe: stripeReady, usdc: opts.usdcPayoutsConfigured === true }),
            small: released < CASHOUT_MIN_MICROUSD,
            credits: opts.balance > 0 ? usdCopy(opts.balance) : null,
          },
        },
        "Settings",
      );
    }
    default: {
      const scopePools = opts.scopePools ?? [];
      const poolNames = new Map(scopePools.map((pool) => [pool.id, pool.name]));
      const orgNames = new Map(orgs.map((org) => [org.id, org.name]));
      return appPage(
        "overview",
        Overview,
        {
          ...shell,
          secret: opts.plaintextKey ? { kind: "key", value: opts.plaintextKey } : null,
          setup: opts.setup ?? null,
          pools,
          computers: hosts
            .filter((host) => !host.revoked_at)
            .sort((a, b) => COMPUTER_STATES.indexOf(stateOf(a, now)) - COMPUTER_STATES.indexOf(stateOf(b, now)) || computerName(a).localeCompare(computerName(b)))
            .slice(0, HOME_COMPUTERS)
            .map((host) => ({ id: host.id, name: computerName(host), about: hostAbout(host), models: modelNames(hostModels(host)), state: hostState(host, now) })),
          moreComputers: hosts.filter((host) => !host.revoked_at).length > HOME_COMPUTERS,
          keys: keys
            .filter((key) => !key.revoked_at)
            .map((key) => ({
              id: key.id,
              name: key.name || "Unnamed key",
              prefix: keyHint(key),
              created: dayCopy(key.created_at),
              uses: keyUses(key, poolNames, orgNames),
              orgId: key.org_id ?? null,
              scopes: key.scopes ?? [],
              rpm: key.rpm ?? DEFAULT_API_KEY_RPM,
              tpm: key.tpm ?? DEFAULT_API_KEY_TPM,
              canLimit: Boolean(key.org_id) && (opts.manageScopeOrgIds ?? []).includes(key.org_id ?? ""),
            })),
          scopePools,
          orgs,
          baseUrl: `${opts.appUrl.replace(/\/$/, "")}/v1`,
          money: {
            credits: credits.show ? { amount: credits.month ? credits.month.used : credits.balance!, month: credits.month !== null } : null,
            earned: earnings ?? null,
          },
        },
        "Home",
      );
    }
  }
}
