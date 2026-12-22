import { invitesSearchEngines, isHostedAddress } from "../env";
import { MARK_PATH } from "@/components/brand";
import { originOf } from "../pages/view";
import { APP_NAME, APP_URL, COORDINATOR_ID, PROTOCOL_VERSION, SERVICE_ID, publicOrigin } from "@neuronpool/shared";
import { coordinatorPubkeyB64 } from "../hosts/coordinator-key";
import { landingHtml } from "../pages/landing";
import { cliHtml } from "../pages/cli";
import { pricingHtml } from "../pages/pricing";
import { docsHtml } from "../pages/docs";
import { listEnabledModels } from "../catalog";
import { signingKeyState } from "../hosts/coordinator-key";
import { engineReleases } from "../models/engines";
import { GUIDES, GUIDE_PATHS, guidePageHtml } from "../pages/guides";
import { LEGAL_CACHE_CONTROL, LEGAL_PAGES } from "../pages/legal";
import { computeNetworkReadiness } from "../network/readiness";
import { computeNetworkSlo } from "../network/slo";
import { accountFromCookie, type App, type AppDeps } from "../http";
import {
  LEADERBOARD_DEFAULT_LIMIT,
  loadLeaderboard,
  loadMarketplaceStats,
  loadNetworkStats,
  loadNetworkTotals,
  loadProviderAttestation,
  attestationPage,
  readStatsSeries,
  recordStatsSample,
} from "../network/public-stats";

export const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="15" fill="#f5a300"/><path d="${MARK_PATH}" fill="#121213"/></svg>`;

const ICON_PATH = "/_app/media/icon-180.png";
const SECURITY_CONTACT_MS = 180 * 24 * 60 * 60 * 1000;

const SITEMAP_PATHS = [
  "/", "/docs", "/status", "/verify", "/benchmarks", "/playground", "/cli", "/pricing", "/privacy", "/terms", "/retention", "/signup", "/login",
  ...GUIDES.map((g) => g.path),
];

export function registerPublicRoutes(app: App, deps: AppDeps) {
  app.get("/v1/engines/:product", async (c) => {
    const product = c.req.param("product");
    if (product !== "text" && product !== "pictures") return c.json({ error: "not_found" }, 404);
    const releases = await engineReleases({ kv: c.env.STATS_KV, fetch: deps.engineFetch, token: c.env.GITHUB_TOKEN, now: deps.now?.() ?? Date.now() }, product);
    if (!releases) return c.json({ error: "engine_list_unavailable" }, 502);
    c.header("Cache-Control", "public, max-age=300");
    return c.json({ releases });
  });

  app.get("/health", async (c) => {
    const server = (await c.env.SERVER_STATE?.fetch("http://server/").then((res) => res.json()).catch(() => null)) as { ok?: boolean; problem?: string } | null | undefined;
    const well = server?.ok !== false;
    return c.json({ ok: well, ...(well ? {} : { problem: server?.problem }), service: SERVICE_ID, name: c.env.APP_NAME ?? APP_NAME, signing_key: signingKeyState(c.env) }, well ? 200 : 503);
  });

  app.get("/favicon.svg", (c) => {
    c.header("Content-Type", "image/svg+xml");
    c.header("Cache-Control", "public, max-age=86400");
    return c.body(FAVICON_SVG);
  });
  app.get("/favicon.ico", (c) => c.redirect(ICON_PATH, 301));
  app.get("/apple-touch-icon.png", (c) => c.redirect(ICON_PATH, 301));

  app.get("/.well-known/security.txt", (c) => {
    const now = deps.now?.() ?? Date.now();
    c.header("Cache-Control", "public, max-age=3600");
    return c.text(`Contact: https://github.com/dannymota/neuronpool/security/advisories/new\nExpires: ${new Date(now + SECURITY_CONTACT_MS).toISOString()}\nPreferred-Languages: en\nCanonical: ${originOf(c)}/.well-known/security.txt\n`);
  });

  app.get("/robots.txt", (c) => {
    const origin = originOf(c);
    c.header("Cache-Control", "public, max-age=3600");
    if (!invitesSearchEngines(c.env)) return c.text("User-agent: *\nDisallow: /\n");
    return c.text(
      [
        "User-agent: *",
        "Disallow: /dashboard",
        "Disallow: /org",
        "Disallow: /pools/",
        "Disallow: /join/",
        "Disallow: /device",
        "Disallow: /sso/",
        "Disallow: /ops/",
        "Disallow: /v1/",
        "Disallow: /scim/",
        `Sitemap: ${origin}/sitemap.xml`,
        "",
      ].join("\n"),
    );
  });

  app.get("/llms.txt", (c) => {
    const origin = originOf(c);
    const guides = GUIDES.map((guide) => `- [${guide.title}](${origin}${guide.path}): ${guide.description}`);
    c.header("Cache-Control", "public, max-age=3600");
    return c.text(
      [
        `# ${c.env.APP_NAME ?? APP_NAME}`,
        "",
        "> Pool your compute. Members combine their computers into one pool and run open AI models on all of them. Each request goes to a free computer in the pool and the answer comes back.",
        "",
        "Any app that works with an OpenAI key works with a pool. Set the address to " + `${origin}/v1` + " and use a key made on the pool's page.",
        "",
        "## Pages",
        "",
        `- [Add Computer](${origin}/cli): install on Mac, Windows or Linux`,
        `- [Pricing](${origin}/pricing): limits, network compute and fees`,
        `- [API](${origin}/docs): addresses, keys and examples`,
        `- [Status](${origin}/status): network computers, models and incidents`,
        "",
        "## Guides",
        "",
        ...guides,
        "",
      ].join("\n"),
    );
  });

  app.get("/sitemap.xml", (c) => {
    const origin = originOf(c);
    const hosted = isHostedAddress(c.env.APP_URL);
    const urls = SITEMAP_PATHS.filter((path) => hosted || !LEGAL_PAGES.some((page) => page.path === path)).map((p) => `  <url><loc>${origin}${p === "/" ? "/" : p}</loc></url>`).join("\n");
    c.header("Content-Type", "application/xml; charset=utf-8");
    c.header("Cache-Control", "public, max-age=3600");
    return c.body(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`);
  });

  app.get("/.well-known/neuronpool.json", (c) => {
    const origin = originOf(c);
    c.header("Cache-Control", "public, max-age=300");
    return c.json({
      protocol_version: PROTOCOL_VERSION,
      coordinator_id: COORDINATOR_ID,
      name: c.env.APP_NAME ?? APP_NAME,
      url: origin,
      pubkey: coordinatorPubkeyB64(c.env),
      pubkey_alg: "ed25519" as const,
      endpoints: {
        register: "/v1/host/register",
        heartbeat: "/v1/host/heartbeat",
        challenge: "/v1/host/challenge",
        rotate_keys: "/v1/host/keys/rotate",
        lease: "/v1/host/lease",
        job_start: "/v1/host/jobs/:id/start",
        job_push: "/v1/host/jobs/:id/push",
        job_complete: "/v1/host/jobs/:id/complete",
        job_fail: "/v1/host/jobs/:id/fail",
        models: "/v1/models",
        chat_completions: "/v1/chat/completions",
        completions: "/v1/completions",
        messages: "/v1/messages",
        responses: "/v1/responses",
        embeddings: "/v1/embeddings",
        image_generations: "/v1/images/generations",
        audio_transcriptions: "/v1/audio/transcriptions",
        docs: "/docs",
      },
    });
  });

  app.get("/public/stats", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const stats = await loadMarketplaceStats(c.get("store"), now);
    c.header("Cache-Control", "public, max-age=60");
    return c.json(stats);
  });

  app.get("/v1/stats", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const stats = await loadNetworkStats(c.get("store"), now);
    await recordStatsSample(c.env.STATS_KV, now, {
      online_hosts: stats.online_hosts,
      gpu_count: stats.hardware.gpu_count,
    });
    stats.series = await readStatsSeries(c.env.STATS_KV, now);
    c.header("Cache-Control", "public, max-age=60");
    return c.json(stats);
  });

  app.get("/v1/leaderboard", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const parsed = Number.parseInt(c.req.query("limit") ?? "", 10);
    const limit = Number.isNaN(parsed) ? LEADERBOARD_DEFAULT_LIMIT : parsed;
    const board = await loadLeaderboard(c.get("store"), now, limit);
    c.header("Cache-Control", "public, max-age=300");
    return c.json(board);
  });

  app.get("/v1/network/totals", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const totals = await loadNetworkTotals(c.get("store"), now);
    c.header("Cache-Control", "public, max-age=60");
    return c.json(totals);
  });

  app.get("/v1/network/readiness", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const readiness = await computeNetworkReadiness(c.get("store"), now);
    c.header("Cache-Control", "public, max-age=60");
    return c.json(readiness);
  });

  app.get("/v1/slo", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const slo = await computeNetworkSlo(c.get("store"), now);
    c.header("Cache-Control", "public, max-age=60");
    return c.json(slo);
  });

  app.get("/v1/providers/attestation", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const all = await loadProviderAttestation(c.get("store"), now);
    const limit = Number(c.req.query("limit"));
    const { rows, next } = attestationPage(all, c.req.query("after"), Number.isInteger(limit) ? limit : undefined);
    c.header("Cache-Control", "public, max-age=60");
    c.header("X-Total-Count", String(all.length));
    if (next) c.header("Link", `</v1/providers/attestation?after=${encodeURIComponent(next)}${Number.isInteger(limit) ? `&limit=${limit}` : ""}>; rel="next"`);
    return c.json(rows);
  });

  app.get("/", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const account = await accountFromCookie(c, now);
    if (account) return c.redirect("/dashboard");
    const origin = originOf(c);
    return c.html(landingHtml(origin));
  });

  app.get("/pricing", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const account = await accountFromCookie(c, now);
    const models = await listEnabledModels(c.get("store"));
    c.header("Cache-Control", "private, no-store");
    return c.html(pricingHtml({ env: c.env, origin: originOf(c), account, models, now }));
  });

  app.get("/cli", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const account = await accountFromCookie(c, now);
    const origin = originOf(c);
    return c.html(cliHtml(origin, account ? { email: account.email } : null));
  });

  app.get("/docs", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const account = await accountFromCookie(c, now);
    const origin = originOf(c);
    return c.html(docsHtml(origin, account ? { email: account.email } : null));
  });

  app.get("/security", (c) => c.redirect(GUIDE_PATHS.trustLevels, 301));
  app.get("/security/trust-levels", (c) => {
    c.header("Cache-Control", LEGAL_CACHE_CONTROL);
    return c.html(guidePageHtml("trust-levels", originOf(c))!);
  });
}
