import { kindOf, listEnabledModels, servedContext } from "../catalog";
import { accountFromApiKey, accountFromCookie, hostFromToken, type App, type AppDeps } from "../http";
import { buyerBalance, hostBalance, hostHeldBalance, utcMonthBounds } from "../billing/metering";
import type { NeuronpoolStore } from "../storage/store";
import { isInvoiceAccount, type Place } from "../types";

const DEFAULT_USAGE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;
const USAGE_LIST_DEFAULT_LIMIT = 50;
const USAGE_LIST_MAX_LIMIT = 200;

async function authAccount(
  c: Parameters<typeof accountFromCookie>[0] & { req: { header: (n: string) => string | undefined } },
  store: NeuronpoolStore,
  now: number,
) {
  return (
    (await accountFromCookie(c, now)) ??
    (await accountFromApiKey(store, c.req.header("Authorization"))) ??
    (await hostFromToken(store, c.req.header("Authorization")))
  );
}

function intParam(raw: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

async function placeOf(store: NeuronpoolStore, accountId: string, id: string | undefined, side: "asked" | "answered"): Promise<Place | undefined | null> {
  if (!id) return undefined;
  const job = await store.getJob(id);
  if (!job) return null;
  if (side === "asked") return job.buyer_account_id === accountId ? { at: job.created_at, id: job.id } : null;
  const host = job.host_id ? await store.getHost(job.host_id) : null;
  return host?.account_id === accountId && job.completed_at !== null ? { at: job.completed_at, id: job.id } : null;
}

export function registerUsageRoutes(app: App, deps: AppDeps) {
  app.get("/v1/pricing", async (c) => {
    const store = c.get("store");
    const models = await listEnabledModels(store);
    const data = models.map((m) => ({
      id: m.id,
      family: m.family,
      context_length: servedContext(m),
      kind: kindOf(m),
      modalities: JSON.parse(m.modalities_json) as string[],
      pricing: {
        input_microusd_per_token: m.input_microusd_per_token,
        output_microusd_per_token: m.output_microusd_per_token,
        input_microusd_per_million_tokens: m.input_microusd_per_token,
        output_microusd_per_million_tokens: m.output_microusd_per_token,
        ...(m.image_microusd != null ? { image_microusd: m.image_microusd } : {}),
        ...(m.audio_microusd_per_second != null ? { audio_microusd_per_second: m.audio_microusd_per_second } : {}),
      },
    }));
    c.header("Cache-Control", "public, max-age=300");
    return c.json({ object: "list", data });
  });

  app.get("/v1/balance", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = await authAccount(c, store, now);
    if (!account) return c.json({ error: "unauthorized" }, 401);
    const [credits, earnings, held] = await Promise.all([
      buyerBalance(store, account.id),
      hostBalance(store, account.id),
      hostHeldBalance(store, account.id),
    ]);
    const invoiced = isInvoiceAccount(account) ? await store.monthInvoiceUsage(account.id, utcMonthBounds(now).start, utcMonthBounds(now).end) : null;
    return c.json({
      credits_microusd: invoiced === null ? credits : Math.max(0, credits),
      ...(invoiced === null ? {} : { month_usage_microusd: invoiced, month_limit_microusd: account.monthly_cap_microusd || null }),
      host_earnings_microusd: earnings,
      host_held_microusd: held,
    });
  });

  app.get("/v1/usage", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = (await accountFromCookie(c, now)) ?? (await accountFromApiKey(store, c.req.header("Authorization")));
    if (!account) return c.json({ error: "unauthorized" }, 401);

    const since = intParam(c.req.query("since"), now - DEFAULT_USAGE_WINDOW_MS);
    const limit = Math.min(USAGE_LIST_MAX_LIMIT, Math.max(1, intParam(c.req.query("limit"), USAGE_LIST_DEFAULT_LIMIT)));

    const before = await placeOf(store, account.id, c.req.query("starting_after"), "asked");
    if (before === null) return c.json({ error: "unknown_starting_after" }, 400);
    const [summary, page] = await Promise.all([
      store.usageForAccount(account.id, since),
      store.listJobsForAccount(account.id, since, limit + 1, before),
    ]);
    const jobs = page.slice(0, limit);

    return c.json({
      window: { since, until: now },
      totals: {
        jobs: summary.jobs,
        prompt_tokens: summary.prompt_tokens,
        completion_tokens: summary.completion_tokens,
        total_tokens: summary.prompt_tokens + summary.completion_tokens,
        spend_microusd: summary.spend_microusd,
      },
      jobs: jobs.map((j) => ({
        id: j.id,
        model: j.model,
        status: j.status,
        kind: j.kind ?? "chat",
        media_units: j.media_units ?? null,
        prompt_tokens: j.prompt_tokens,
        completion_tokens: j.completion_tokens,
        gross_microusd: j.gross_microusd,
        refunded_microusd: j.refunded_microusd ?? 0,
        created_at: j.created_at,
        completed_at: j.completed_at,
      })),
      has_more: page.length > limit,
    });
  });

  app.get("/v1/host/earnings", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = await authAccount(c, store, now);
    if (!account) return c.json({ error: "unauthorized" }, 401);
    const since = intParam(c.req.query("since"), now - DEFAULT_USAGE_WINDOW_MS);
    const limit = Math.min(USAGE_LIST_MAX_LIMIT, intParam(c.req.query("limit"), USAGE_LIST_DEFAULT_LIMIT));
    const before = await placeOf(store, account.id, c.req.query("starting_after"), "answered");
    if (before === null) return c.json({ error: "unknown_starting_after" }, 400);
    const { totals, jobs } = await store.hostEarningsForAccount(account.id, since, limit === 0 ? 0 : limit + 1, before);
    return c.json({ window: { since, until: now }, totals, jobs: jobs.slice(0, limit), has_more: limit > 0 && jobs.length > limit });
  });
}
