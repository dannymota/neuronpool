import { BUYER_RATE_LIMIT_HEADERS } from "./rate-limit";
import { eachAlone } from "./cron";
import { SHARED_PATHS, sharedAnswers } from "./shared-cache";
import { atAddress } from "./site-address";
import { inZoneOf } from "./time-zone";
import { CLOCK_SLACK_MS, JOB_WAIT_MS, PROTOCOL_VERSION, SESSION_COOKIE } from "@neuronpool/shared";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { auditAfterRequest, auditBeforeRequest } from "./accounts/audit";
import { D1Store } from "./storage/d1-store";
import { accountFromCookie, setSession, UnreadableForm, WrongType, type AppDeps, type Vars } from "./http";
import { invitesSearchEngines } from "./env";
import { applySecurityHeaders, rejectHardenedRequest } from "./hardening";
import { jobIdFromPath, log } from "./log";
import { abandonJob, releaseStrandedHolds, type AbandonNotify } from "./billing/metering";
import { AccountLockBusyError } from "./accounts/account-lock-client";
import { parseCookie, randomId } from "./crypto";
import { DurableJobHub } from "./jobs/job-hub";
import { durableRing } from "./jobs/ring";
import { registerAuditRoutes } from "./routes/audit";
import { registerAuthRoutes } from "./routes/auth";
import { registerSignInRoutes } from "./routes/sign-ins";
import { registerBillingRoutes } from "./routes/billing";
import { registerBuildsRoutes } from "./routes/builds";
import { registerCatalogRoutes } from "./routes/catalog";
import { registerChannelsRoutes } from "./routes/channels";
import { registerDistributionRoutes } from "./routes/distribution";
import { registerGatewayRoutes } from "./routes/gateway";
import { registerHostsRoutes } from "./routes/hosts";
import { registerAccountRoutes } from "./routes/account";
import { registerTelemetryRoutes } from "./routes/telemetry";
import { messagePage, movedAddress, notFoundPage, secureSignInAddress } from "./pages/view";
import { registerReceiptProofRoutes } from "./billing/chain/receipts";
import { registerUsdcPayoutRoutes } from "./billing/chain/payouts";
import { registerNotifyRoutes } from "./routes/notify";
import { registerFederationRoutes } from "./integrations/federation";
import { registerDeviceRoutes } from "./routes/device";
import { registerInstallRoutes } from "./routes/install";
import { registerJobsRoutes } from "./routes/jobs";
import { registerKeysRoutes } from "./routes/keys";
import { registerLegacyRoutes } from "./routes/legacy";
import { registerLibraryRoutes } from "./routes/library";
import { registerTrainingRoutes } from "./routes/training";
import { registerMediaRoutes } from "./routes/media";
import { registerMessagesRoutes } from "./routes/messages";
import { registerResponsesRoutes } from "./routes/responses";
import { registerOpenRouterRoutes } from "./routes/openrouter";
import { registerOrgsRoutes } from "./routes/orgs";
import { registerPoeRoutes } from "./routes/poe";
import { registerPoolsRoutes } from "./routes/pools";
import { registerPublicRoutes } from "./routes/public";
import { refuseOtherAccount } from "./accounts/page-account";
import { registerSsoRoutes } from "./routes/sso";
import { registerScimRoutes, scimError } from "./routes/scim";
import { registerVerifyRoutes } from "./pages/verify";
import { registerOrgPages } from "./pages/org";
import { registerVerifyOpsRoutes } from "./pages/verify-ops";
import { registerPricingOpsRoutes } from "./routes/pricing-ops";
import { registerPoeOpsRoutes } from "./routes/poe-ops";
import { registerNotifyOpsRoutes } from "./routes/notify-ops";
import { registerVerifyControlRoutes } from "./jobs/verify";
import { registerHfBillingRoutes } from "./billing/hf-billing";
import { registerPilotPage } from "./pages/pilot";
import { registerUsageRoutes } from "./routes/usage";
import { registerRecommendationsRoutes } from "./routes/recommendations";
import { registerReferralRoutes } from "./routes/referral";
import { registerUsdcRoutes } from "./billing/usdc";
import { speaksToPrograms, spokenResponse } from "./api-errors";
import { registerLegalPages } from "./pages/legal";
import { registerGuidePages } from "./pages/guides";
import { registerModelsPage } from "./pages/models";
import { loginRedirect } from "./pages/account";
import { registerPlaygroundPage } from "./pages/playground";
import { registerDiscordRoutes } from "./integrations/discord";
import { registerVerificationReceiptRoutes } from "./routes/verification";
import { registerStatusPage } from "./pages/status";
import { registerBenchmarksPage } from "./pages/benchmarks";
import type { NeuronpoolStore } from "./storage/store";
import type { Bindings } from "./types";

export type { AppDeps } from "./http";

const LOOKING = "X-NeuronPool-Looking";

const SHORT_ADDRESSES = {
  "/ask": "/playground",
  "/computers": "/dashboard/machines",
  "/earnings": "/dashboard/earnings",
  "/models": "/dashboard/models",
  "/org": "/org/settings",
  "/pools": "/dashboard/pools",
  "/register": "/signup",
  "/settings": "/dashboard/settings",
  "/signin": "/login",
  "/usage": "/dashboard/usage",
};

export function createApp(deps: AppDeps = {}) {
  const app = new Hono<{ Bindings: Bindings; Variables: Vars }>();

  app.use("*", (c, next) => atAddress(c.env?.APP_URL, next));

  app.use("*", async (c, next) => {
    const moved = movedAddress(c.req.raw, c.env?.APP_URL);
    if (moved) return c.redirect(moved, 301);
    const secure = secureSignInAddress(c.req.raw, c.env?.APP_URL);
    if (secure) {
      return c.html(messagePage({ title: "HTTPS Required", text: `Signing in works only at ${new URL(secure).origin}. This address is not encrypted.`, href: secure, label: "Go there" }), 400);
    }
    await next();
  });

  app.use("*", async (c, next) => {
    await next();
    if (c.res.status === 101) return;
    if (c.res.status >= 400 && speaksToPrograms(c.req.path)) {
      const said = await spokenResponse(c.res, c.req.path);
      c.res = undefined;
      c.res = said;
    }
    if (c.req.path.startsWith("/v1/") && c.get("request_id")) c.header(c.req.path === "/v1/messages" ? "request-id" : "x-request-id", c.get("request_id"));
    const page = (c.res.headers.get("Content-Type") ?? "").startsWith("text/html");
    if (page && !c.res.headers.has("Cache-Control") && parseCookie(c.req.header("Cookie") ?? null, SESSION_COOKIE)) c.header("Cache-Control", "private, no-store");
    if (page && !invitesSearchEngines(c.env)) c.header("X-Robots-Tag", "noindex");
    const res = applySecurityHeaders(c.res, c.env?.APP_URL);
    if (res !== c.res) c.res = res;
  });

  app.use("*", async (c, next) => {
    const started = deps.now?.() ?? Date.now();
    const requestId = c.req.header("cf-ray") ?? c.req.header("x-request-id") ?? randomId();
    const ring = deps.ring ?? durableRing(c.env.COMPUTER_LINK);
    const store = deps.store ?? new D1Store(c.env.DB, ring);
    const jobs = deps.jobs ?? new DurableJobHub(c.env.JOB_BRIDGE);
    c.set("store", store);
    c.set("jobs", jobs);
    c.set("ring", ring);
    c.set("account", null);
    c.set("host", null);
    c.set("request_id", requestId);
    const hardened = await rejectHardenedRequest(c);
    if (hardened) return hardened;
    const switched = await refuseOtherAccount(c, started);
    if (switched) return switched;
    const before = await auditBeforeRequest(c, started).catch(() => null);
    await next();
    const renewed = c.get("renewed");
    if (renewed && c.res.status !== 101 && !/\bpublic\b/.test(c.res.headers.get("Cache-Control") ?? "") && !c.res.headers.getSetCookie().some((cookie) => cookie.startsWith(`${SESSION_COOKIE}=`))) {
      setSession(c, renewed.token, renewed.until - started);
    }
    try {
      await auditAfterRequest(c, deps, c.get("company_id"), before);
    } catch {
    }
    try {
      const status_code = c.res.status;
      const job_id = jobIdFromPath(c.req.path);
      if (job_id || status_code >= 500 || status_code === 429) {
        log(status_code >= 500 ? "error" : status_code === 429 ? "warn" : "info", "request", {
          request_id: requestId,
          method: c.req.method,
          path: c.req.path.replace(/^\/join\/.+/, "/join/:code"),
          status_code,
          latency_ms: Math.max(0, (deps.now?.() ?? Date.now()) - started),
          account_id: c.get("account")?.id,
          host_id: c.get("host")?.id,
          job_id,
        });
      }
    } catch {
    }
  });

  app.use("*", sharedAnswers(deps));
  app.use("*", (c, next) => (SHARED_PATHS.has(c.req.path) ? next() : inZoneOf(c.req.raw, c.env?.TIME_ZONE, next)));

  app.use(
    "/v1/*",
    cors({
      exposeHeaders: [
        "Inference-Id",
        "x-request-id",
        "request-id",
        "X-NeuronPool-Pool",
        "X-NeuronPool-Host",
        "X-NeuronPool-Trust",
        "X-NeuronPool-Coordinator",
        "X-NeuronPool-Attestation",
        "X-NeuronPool-Verified",
        "Retry-After",
        ...Object.values(BUYER_RATE_LIMIT_HEADERS),
      ],
    }),
  );

  app.use("/v1/host/*", async (c, next) => {
    const declared = c.req.header("X-NeuronPool-Protocol");
    if (declared !== undefined && declared.trim() !== "") {
      const major = Number.parseInt(declared, 10);
      if (!Number.isInteger(major) || major !== PROTOCOL_VERSION) {
        c.header("X-NeuronPool-Protocol", String(PROTOCOL_VERSION));
        return c.json(
          {
            error: "upgrade_required",
            protocol_version: PROTOCOL_VERSION,
            message: `This coordinator speaks protocol v${PROTOCOL_VERSION}; the client requested "${declared}".`,
          },
          426,
        );
      }
    }
    await next();
    c.header("X-NeuronPool-Protocol", String(PROTOCOL_VERSION));
  });

  registerPublicRoutes(app, deps);
  registerAuthRoutes(app, deps);
  registerSignInRoutes(app, deps);
  registerKeysRoutes(app, deps);
  registerHostsRoutes(app, deps);
  registerDistributionRoutes(app, deps);
  registerBuildsRoutes(app, deps);
  registerVerifyRoutes(app, deps);
  registerJobsRoutes(app, deps);
  registerGatewayRoutes(app, deps);
  registerCatalogRoutes(app, deps);
  registerOpenRouterRoutes(app, deps);
  registerPoeRoutes(app, deps);
  registerUsageRoutes(app, deps);
  registerChannelsRoutes(app, deps);
  registerMessagesRoutes(app, deps);
  registerResponsesRoutes(app, deps);
  registerBillingRoutes(app, deps);
  registerPoolsRoutes(app, deps);
  registerOrgsRoutes(app, deps);
  registerSsoRoutes(app, deps);
  registerScimRoutes(app, deps);
  registerAuditRoutes(app, deps);
  registerOrgPages(app, deps);
  registerVerifyControlRoutes(app, deps);
  registerVerifyOpsRoutes(app, deps);
  registerPricingOpsRoutes(app, deps);
  registerPoeOpsRoutes(app, deps);
  registerNotifyOpsRoutes(app);
  registerHfBillingRoutes(app, deps);
  registerPilotPage(app, deps);
  registerLegacyRoutes(app, deps);
  registerRecommendationsRoutes(app, deps);
  registerVerificationReceiptRoutes(app, deps);
  registerStatusPage(app, deps);
  registerReferralRoutes(app, deps);
  registerBenchmarksPage(app, deps);
  registerLibraryRoutes(app, deps);
  registerTrainingRoutes(app, deps);
  registerMediaRoutes(app, deps);
  registerUsdcRoutes(app, deps);
  registerLegalPages(app, deps);
  registerGuidePages(app, deps);
  registerPlaygroundPage(app, deps);
  registerModelsPage(app, deps);
  registerDiscordRoutes(app, deps);
  registerInstallRoutes(app, deps);
  registerDeviceRoutes(app, deps);
  registerAccountRoutes(app, deps);
  registerNotifyRoutes(app, deps);
  registerFederationRoutes(app, deps);
  registerReceiptProofRoutes(app, deps);
  registerUsdcPayoutRoutes(app, deps);
  registerTelemetryRoutes(app, deps);

  app.onError((err, c) => {
    if (err instanceof SyntaxError) {
      return c.json({ error: { message: "invalid_json", type: "invalid_request_error" } }, 400);
    }
    if (err instanceof WrongType && c.req.path.startsWith("/scim/")) return c.json(scimError(400, "invalidValue"), 400);
    if (err instanceof WrongType) return c.json({ error: { message: `${err.field} must be text.`, type: "invalid_request_error", param: err.field, code: "invalid_type" } }, 400);
    if (err instanceof UnreadableForm) return c.json({ error: { message: "invalid_form", type: "invalid_request_error" } }, 400);
    if (err instanceof AccountLockBusyError) {
      c.header("Retry-After", "5");
      return c.json({ error: { message: "account_busy", type: "server_error" } }, 503);
    }
    try {
      log("error", "request.unhandled", {
        request_id: c.get("request_id"),
        method: c.req.method,
        path: c.req.path,
        status_code: 500,
        condition: err instanceof Error ? err.name : "unknown",
      });
    } catch {
    }
    return c.json({ error: { message: "internal_error", type: "server_error" } }, 500);
  });

  for (const [from, to] of Object.entries(SHORT_ADDRESSES)) app.get(from, async (c) => {
    if (to === "/playground") return c.redirect(to, 301);
    const signedIn = (await accountFromCookie(c, deps.now?.() ?? Date.now())) !== null;
    c.header("Cache-Control", "no-store");
    if (to === "/signup" || to === "/login") return c.redirect(signedIn ? "/dashboard" : to, 302);
    return c.redirect(signedIn ? to : loginRedirect(to), 302);
  });

  app.notFound(async (c) => {
    const path = new URL(c.req.url).pathname;
    const api =
      path.startsWith("/v1/") ||
      path.startsWith("/poe/") ||
      path.startsWith("/openrouter/") ||
      path.startsWith("/partners/") ||
      path.startsWith("/scim/") ||
      path.startsWith("/ops/") ||
      path.startsWith("/.well-known/");
    const reading = c.req.method === "GET" || c.req.method === "HEAD";
    if (api || c.req.header(LOOKING)) return reading && !api ? c.body(null, 404) : c.json({ error: { message: `Nothing is at ${c.req.method} ${path.slice(0, 200)}. Check the address.`, type: "invalid_request_error", param: null, code: "unknown_url" } }, 404);
    const look = async (at: string): Promise<Response> => {
      const url = new URL(c.req.url);
      url.pathname = at;
      let ctx: ExecutionContext | undefined;
      try {
        ctx = c.executionCtx as ExecutionContext;
      } catch {
      }
      return app.fetch(new Request(url, { headers: { Cookie: c.req.header("Cookie") ?? "", [LOOKING]: "1" } }), c.env, ctx);
    };
    if (!reading) {
      if ((await look(path)).status === 404) return c.json({ message: "Not Found" }, 404);
      c.header("Allow", "GET, HEAD");
      return c.json({ message: "Method Not Allowed" }, 405);
    }
    const trimmed = path.replace(/\/index\.html$/i, "/").replace(/\/+$/, "") || "/";
    const [, first = "", ...rest] = trimmed.split("/");
    const spellings = [trimmed, ["", first.toLowerCase(), ...rest].join("/"), trimmed.toLowerCase()].filter((at, index, all) => at !== path && all.indexOf(at) === index);
    for (const at of spellings) {
      const found = await look(at);
      if (found.status === 404) continue;
      const onward = at in SHORT_ADDRESSES ? found.headers.get("Location") : null;
      if (onward) {
        c.header("Cache-Control", found.headers.get("Cache-Control") ?? undefined);
        return c.redirect(onward, found.status === 301 ? 301 : 302);
      }
      return c.redirect(`${at}${new URL(c.req.url).search}`, 301);
    }
    const now = deps.now?.() ?? Date.now();
    const account = await accountFromCookie(c, now);
    return c.html(notFoundPage(account ? { email: account.email } : null), 404);
  });

  return app;
}

export const MAX_JOB_MS = 30 * 60 * 1000;
const ABANDON_SWEEP_LIMIT = 500;

const MEDIA_QUEUE_MS = 60 * 60_000;
const LEASE_GRACE_MS = JOB_WAIT_MS;
const MAX_MEDIA_MS = 2 * 60 * 60_000;

export async function expireStale(store: NeuronpoolStore, now: number, notify?: AbandonNotify): Promise<number> {
  let abandoned = 0;
  await store.pullBackHeartbeats(now, now + CLOCK_SLACK_MS);
  const cuts = { now, silent: now - LEASE_GRACE_MS, waited: now - JOB_WAIT_MS, mediaQueued: now - MEDIA_QUEUE_MS, tooOld: now - MAX_JOB_MS, mediaTooOld: now - MAX_MEDIA_MS };
  await eachAlone("expire_jobs", await store.listStaleJobs(cuts, ABANDON_SWEEP_LIMIT), async (job) => {
    const leaseLapsed = job.lease_expires_at != null && job.lease_expires_at < (job.status === "running" ? cuts.silent : now);
    const media = job.kind === "image" || job.kind === "speech" || job.kind === "video" || job.kind === "stt";
    if (media && job.status === "queued" && job.created_at > now - MEDIA_QUEUE_MS) return;
    const tooOld = job.created_at < now - (media ? MAX_MEDIA_MS : MAX_JOB_MS);
    if (job.status !== "queued" && !leaseLapsed && !tooOld) return;
    const reason = job.status === "queued" ? "abandoned" : tooOld ? "job_timeout" : "lease_expired";
    if (await abandonJob(store, job.id, reason, now, notify)) abandoned++;
  });
  await releaseStrandedHolds(store, now);
  return abandoned + (await store.expireStaleJobs(now));
}
