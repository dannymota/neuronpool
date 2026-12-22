import { isAirGapped } from "../env";
import type { Context } from "hono";
import { recordAudit } from "../accounts/audit";
import { keepSecret, readSecret } from "../accounts/kept-secret";
import { log } from "../log";
import { outsideAddress, outsideFetch } from "../outside";
import { normalizeEmail } from "../crypto";
import {
  accountFromManagingKey,
  accountFromCookie,
  overHttps,
  prefersHtml,
  readBody,
  startSession,
  type App,
  type AppDeps,
  type Vars,
  textOf,
} from "../http";
import { loginRedirect, safeAuthNext, ssoStartPath } from "../pages/account";
import { messagePage } from "../pages/view";
import { rateLimit, resolveRateLimit } from "../rate-limit";
import {
  buildSamlAuthnRequest,
  defaultOidcHttp,
  type OidcHttp,
  defaultOidcVerifier,
  defaultDnsTxt,
  defaultSamlVerifier,
  decodeSamlResponseB64,
  emailDomain,
  emailFromClaims,
  idpSsoUrl,
  importRsaPublicKey,
  jitProvision,
  JitProvisionError,
  newSsoState,
  newSsoTicket,
  normalizeSsoDomain,
  pkceChallengeS256,
  randomUrlSafe,
  samlAcsUrl,
  samlSpEntityId,
  samlSpMetadataXml,
  SSO_LOGIN_ACTION,
  SSO_PROOF_WINDOW_MS,
  ssoAttemptCookie,
  ssoAttempts,
  ssoDomainToken,
} from "../accounts/sso";
import type { NeuronpoolStore } from "../storage/store";
import { bearerMatches } from "../ops-auth";
import {
  isSsoType,
  ssoDomainVerifyName,
  ssoDomainVerifyValue,
  toPublicSsoConfig,
  type Account,
  type Bindings,
  type OrgSsoConfig,
  type OrgRole,
} from "../types";

async function authAccount(
  c: Parameters<typeof accountFromCookie>[0] & { req: { header: (n: string) => string | undefined } },
  store: NeuronpoolStore,
  now: number,
): Promise<Account | null> {
  return (await accountFromCookie(c, now)) ?? (await accountFromManagingKey(store, c.req.header("Authorization")));
}

function redirectUri(appUrl: string): string {
  return `${appUrl.replace(/\/+$/, "")}/sso/callback`;
}

async function resolveOrg(store: NeuronpoolStore, orgParam: string) {
  return (await store.getOrgBySlug(orgParam)) ?? (await store.getOrg(orgParam));
}

type SsoCtx = Context<{ Bindings: Bindings; Variables: Vars }>;

const AGAIN = "Sign in again.";
const ASK_ADMIN = "Ask your sign-in admin to check its settings.";

const SSO_COPY: Record<string, string> = {
  sso_not_configured: ASK_ADMIN,
  sso_secret_unreadable: `Company sign-in key unreadable. ${ASK_ADMIN}`,
  idp_unreachable: "Company sign-in didn’t answer. Try again.",
  invalid_state: `Sign-in expired, already used, or started in another browser. ${AGAIN}`,
  invalid_request: AGAIN,
  rate_limited: "Too many tries. Retry in a minute.",
  replayed: `Sign-in link already used. ${AGAIN}`,
  bad_nonce: AGAIN,
  expired: `Sign-in expired. ${AGAIN}`,
  domain_not_verified: "Email outside your company’s verified domain. Use your password, or ask your admin to verify the domain.",
  email_required: `Company sign-in sent no email address. ${ASK_ADMIN}`,
};

const SSO_SETUP_ERRORS = new Set([
  "bad_signature",
  "unsigned",
  "malformed",
  "bad_alg",
  "no_key",
  "bad_iss",
  "bad_aud",
  "bad_audience",
  "bad_digest",
  "bad_reference",
  "token_exchange_failed",
]);

function ssoErrorCopy(code: string): string {
  return SSO_COPY[code] ?? (SSO_SETUP_ERRORS.has(code) ? `Company sign-in reply not confirmed. ${ASK_ADMIN}` : AGAIN);
}

function ssoFailPage(code: string, nextRaw?: string | null): string {
  return messagePage({ title: "Company Sign-In Failed", text: ssoErrorCopy(code), href: loginRedirect(nextRaw), label: "Sign in" });
}

function ssoError(c: SsoCtx, error: string, status: 400 | 401 | 403 | 404 | 429 | 502, nextRaw?: string | null) {
  if (prefersHtml(c)) {
    c.header("Cache-Control", "no-store");
    return c.html(ssoFailPage(error, nextRaw), status);
  }
  return c.json({ error }, status);
}

function packOidcState(id: string, next: string | null): string {
  return next ? `${id}.${encodeURIComponent(next)}` : id;
}

function unpackOidcState(raw: string): { id: string; next: string | null } {
  const sep = raw.indexOf(".");
  if (sep <= 0) return { id: raw, next: null };
  let decoded = raw.slice(sep + 1);
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    return { id: raw.slice(0, sep), next: null };
  }
  return { id: raw.slice(0, sep), next: safeAuthNext(decoded) };
}

function ssoReturnTo(next: string | null): string {
  return next ?? "/dashboard";
}

export function registerSsoRoutes(app: App, deps: AppDeps) {
  const oidcHttp = (env: Bindings): OidcHttp => deps.oidcHttp ?? defaultOidcHttp(outsideFetch(env, deps.outsideFetch));
  const oidcVerifier = deps.oidcVerifier ?? defaultOidcVerifier;
  const samlVerifier = deps.samlVerifier ?? defaultSamlVerifier;
  const dnsTxt = deps.dnsTxt ?? defaultDnsTxt();

  async function ssoLogin(c: SsoCtx, attempt: string, orgId: string, email: string, now: number, next: string | null) {
    const store = c.get("store");
    let account;
    try {
      account = await jitProvision(store, orgId, email, now);
    } catch (err) {
      if (err instanceof JitProvisionError) return ssoError(c, err.code, 403, next);
      throw err;
    }
    const [named, linked] = await Promise.all([store.getScimUserByUserName(orgId, email), store.listScimUsersByAccount(account.id)]);
    if ([named, ...linked].some((user) => user?.org_id === orgId && user.active === 0)) return ssoError(c, "inactive", 401, next);
    c.set("company_id", orgId);
    await startSession(c, account.id, now, false);
    await recordAudit(store, { org_id: orgId, actor_id: account.id, action: SSO_LOGIN_ACTION, target_type: "org", target_id: orgId, ts: now });
    c.header("Set-Cookie", ssoAttemptCookie(attempt, null, overHttps(c)), { append: true });
    return c.redirect(ssoReturnTo(next));
  }

  app.get("/sso/discover", async (c) => {
    const next = c.req.query("next");
    const parsed = normalizeEmail(String(c.req.query("email") ?? ""));
    if (!parsed.ok) return ssoError(c, parsed.error, 400, next);
    const domain = emailDomain(parsed.email);
    if (!domain) return ssoError(c, "email_invalid", 400, next);
    const cfg = await c.get("store").getOrgSsoConfigByDomain(domain);
    if (!cfg) return ssoError(c, "sso_not_configured", 404, next);
    const org = await c.get("store").getOrg(cfg.org_id);
    if (!org) return ssoError(c, "sso_not_configured", 404, next);
    return c.redirect(ssoStartPath(org.slug, next));
  });

  app.get("/sso/:org/start", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const next = safeAuthNext(c.req.query("next"));
    const { binding, windowSec } = resolveRateLimit(deps, c.env, "RL_API");
    const limited = await rateLimit(binding, `sso:${c.req.header("CF-Connecting-IP") ?? "anon"}`, windowSec);
    if (!limited.allowed) {
      c.header("Retry-After", String(limited.retryAfterSec));
      return ssoError(c, "rate_limited", 429, next);
    }
    const again = c.req.query("again") === "1";
    if (again && [...ssoAttempts(c.req.header("Cookie")).values()].includes("again")) return ssoError(c, "invalid_request", 401, next);
    const begin = (id: string) => c.header("Set-Cookie", ssoAttemptCookie(id, again ? "again" : "first", overHttps(c)), { append: true });
    const org = await resolveOrg(store, c.req.param("org"));
    if (!org) return ssoError(c, "not_found", 404, next);
    const cfg = await store.getOrgSsoConfig(org.id);
    if (!cfg) return ssoError(c, "sso_not_configured", 404, next);

    if (cfg.type === "saml") {
      if (!cfg.idp_cert) return ssoError(c, "sso_not_configured", 404, next);
      const destination = idpSsoUrl(cfg);
      if (!destination) return ssoError(c, "sso_not_configured", 404, next);
      const entity = samlSpEntityId(c.env.APP_URL, org.slug);
      const acs = samlAcsUrl(c.env.APP_URL, org.slug);
      const id = `_${randomUrlSafe(16)}`;
      const request = await buildSamlAuthnRequest({
        id,
        now,
        destination,
        acs,
        issuer: entity,
      });
      const url = new URL(destination);
      url.searchParams.set("SAMLRequest", request);
      url.searchParams.set("RelayState", next ?? org.slug);
      begin(id);
      return c.redirect(url.toString());
    }

    if (cfg.type !== "oidc" || !cfg.issuer || !cfg.client_id) {
      return ssoError(c, "sso_not_configured", 404, next);
    }

    let discovery;
    try {
      discovery = await oidcHttp(c.env).fetchDiscovery(cfg.issuer);
    } catch {
      return ssoError(c, "idp_unreachable", 502, next);
    }

    const state = newSsoState(org.id, now);
    await store.putSsoState(state);
    begin(state.id);
    const challenge = await pkceChallengeS256(state.code_verifier);
    if (!URL.canParse(discovery.authorization_endpoint)) return ssoError(c, "idp_unreachable", 502, next);
    const destination = new URL(discovery.authorization_endpoint);
    const params = new URLSearchParams({
      client_id: cfg.client_id,
      response_type: "code",
      scope: "openid email profile",
      redirect_uri: redirectUri(c.env.APP_URL),
      state: packOidcState(state.id, next),
      nonce: state.nonce,
      code_challenge: challenge,
      code_challenge_method: "S256",
    });
    for (const [name, value] of params) destination.searchParams.set(name, value);
    return c.redirect(destination.toString());
  });

  app.get("/sso/callback", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const packed = unpackOidcState(String(c.req.query("state") ?? ""));
    const next = packed.next;
    if (c.req.query("error")) return ssoError(c, "unauthorized", 401, next);
    const code = c.req.query("code");
    const stateId = c.req.query("state");
    if (!code || !stateId) return ssoError(c, "invalid_request", 400, next);
    if (!ssoAttempts(c.req.header("Cookie")).has(packed.id)) return ssoError(c, "invalid_state", 401, next);

    const saved = await store.consumeSsoState(packed.id, now);
    if (!saved) return ssoError(c, "invalid_state", 401, next);

    const cfg = await store.getOrgSsoConfig(saved.org_id);
    if (!cfg || cfg.type !== "oidc" || !cfg.issuer || !cfg.client_id) {
      return ssoError(c, "sso_not_configured", 404, next);
    }

    let discovery;
    try {
      discovery = await oidcHttp(c.env).fetchDiscovery(cfg.issuer);
    } catch {
      return ssoError(c, "idp_unreachable", 502, next);
    }

    const tokenBody = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri(c.env.APP_URL),
      client_id: cfg.client_id,
      code_verifier: saved.code_verifier,
    });
    if (cfg.client_secret) {
      const secret = await readSecret(cfg.client_secret, cfg.org_id, c.env);
      if (secret === null) {
        log("error", "sso.secret_unreadable", { org_id: cfg.org_id });
        return ssoError(c, "sso_secret_unreadable", 502, next);
      }
      tokenBody.set("client_secret", secret);
    }

    let token;
    try {
      token = await oidcHttp(c.env).exchangeCode(discovery.token_endpoint, tokenBody);
    } catch {
      return ssoError(c, "idp_unreachable", 502, next);
    }
    if (!token.id_token) return ssoError(c, "token_exchange_failed", 401, next);

    let jwks;
    try {
      jwks = await oidcHttp(c.env).fetchJwks(discovery.jwks_uri);
    } catch {
      return ssoError(c, "idp_unreachable", 502, next);
    }

    const verified = await oidcVerifier.verifyIdToken({
      idToken: token.id_token,
      issuer: cfg.issuer,
      audience: cfg.client_id,
      nonce: saved.nonce,
      jwks,
      now,
    });
    if (!verified.ok) return ssoError(c, verified.error, 401, next);

    const email = emailFromClaims(verified.claims);
    if (!email) return ssoError(c, "email_required", 401, next);

    return ssoLogin(c, saved.id, saved.org_id, email, now, next);
  });

  app.get("/sso/:org/saml/metadata", async (c) => {
    const store = c.get("store");
    const org = await resolveOrg(store, c.req.param("org"));
    if (!org) return c.json({ error: "not_found" }, 404);
    c.header("Content-Type", "application/samlmetadata+xml; charset=utf-8");
    return c.body(samlSpMetadataXml(c.env.APP_URL, org.slug));
  });

  app.post("/sso/:org/saml/acs", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const org = await resolveOrg(store, c.req.param("org"));
    if (!org) return ssoError(c, "not_found", 404);
    const cfg = await store.getOrgSsoConfig(org.id);
    if (!cfg || cfg.type !== "saml" || !cfg.idp_cert) return ssoError(c, "sso_not_configured", 404);

    const body = await readBody(c);
    const next = safeAuthNext(String(body.RelayState ?? body.relayState ?? ""));
    const raw = String(body.SAMLResponse ?? body.samlResponse ?? "");
    const xml = decodeSamlResponseB64(raw);
    if (!xml) return ssoError(c, "invalid_request", 400, next);

    const verified = await samlVerifier.verifyAssertion({
      xml,
      idpCertPem: cfg.idp_cert,
      audience: samlSpEntityId(c.env.APP_URL, org.slug),
      now,
    });
    if (!verified.ok) return ssoError(c, verified.error, 401, next);

    if (!verified.requestId) {
      const start = ssoStartPath(org.slug, next);
      return c.redirect(`${start}${start.includes("?") ? "&" : "?"}again=1`);
    }

    const fresh = await store.rememberSamlAssertion(verified.assertionId, org.id, now);
    if (!fresh) return ssoError(c, "replayed", 401, next);

    const ticket = await store.putSsoTicket(newSsoTicket(org.id, verified.requestId, verified.email, next, now));
    return c.redirect(`/sso/finish?ticket=${ticket.id}`);
  });

  app.get("/sso/finish", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const ticket = await c.get("store").consumeSsoTicket(String(c.req.query("ticket") ?? ""), now);
    if (!ticket) return ssoError(c, "invalid_state", 401);
    if (!ssoAttempts(c.req.header("Cookie")).has(ticket.request_id)) return ssoError(c, "invalid_state", 401, ticket.next);
    return ssoLogin(c, ticket.request_id, ticket.org_id, ticket.email, now, ticket.next);
  });

  app.get("/v1/orgs/:id/sso", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = await authAccount(c, store, now);
    if (!account) return c.json({ error: "unauthorized" }, 401);
    const org = await store.getOrg(c.req.param("id"));
    const membership = org ? await store.getOrgMembership(org.id, account.id) : null;
    if (!org || !membership) return c.json({ error: "not_found" }, 404);
    const cfg = await store.getOrgSsoConfig(org.id);
    return c.json({ sso: cfg ? toPublicSsoConfig(cfg) : null });
  });

  app.put("/v1/orgs/:id/sso", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = await authAccount(c, store, now);
    if (!account) return c.json({ error: "unauthorized" }, 401);
    const org = await store.getOrg(c.req.param("id"));
    const membership = org ? await store.getOrgMembership(org.id, account.id) : null;
    if (!org || !membership) return c.json({ error: "not_found" }, 404);
    if (membership.role !== "owner") return c.json({ error: "owner_only" }, 403);

    const body = await readBody(c);
    if (!isSsoType(body.type)) return c.json({ error: "invalid_type" }, 400);
    if (body.type === "oidc") {
      if (!textOf(body, "issuer").trim() || !textOf(body, "client_id").trim()) {
        return c.json({ error: "invalid_oidc" }, 400);
      }
    }
    if (body.type === "saml") {
      const cert =
        body.idp_cert === undefined ? undefined : body.idp_cert === null ? "" : textOf(body, "idp_cert").trim();
      const hasCert = cert === undefined ? Boolean((await store.getOrgSsoConfig(org.id))?.idp_cert) : Boolean(cert);
      if (!hasCert) return c.json({ error: "invalid_saml" }, 400);
      if (cert && !(await importRsaPublicKey(cert).catch(() => null))) return c.json({ error: "saml_certificate_unreadable" }, 400);
      const metadata = textOf(body, "idp_metadata_xml").trim();
      if (metadata && !idpSsoUrl({ idp_metadata_xml: metadata, issuer: null })) return c.json({ error: "saml_metadata_unreadable" }, 400);
    }

    const existing = await store.getOrgSsoConfig(org.id);
    let domain = existing?.domain ?? null;
    let pendingDomain = existing?.pending_domain ?? null;
    let domainToken = existing?.domain_token ?? null;
    let domainVerifiedAt = existing?.domain_verified_at ?? null;
    if (body.domain !== undefined) {
      const raw = body.domain === null ? "" : textOf(body, "domain").trim();
      const requested = raw === "" ? null : normalizeSsoDomain(raw);
      if (raw !== "" && !requested) return c.json({ error: "invalid_domain" }, 400);
      if (requested === null) {
        domain = null;
        pendingDomain = null;
        domainToken = null;
        domainVerifiedAt = null;
      } else if (requested === domain) {
        pendingDomain = null;
        domainToken = null;
      } else {
        pendingDomain = requested;
        domainToken = ssoDomainToken(org.id, requested);
      }
    }

    let clientSecret = existing?.client_secret ?? null;
    if (body.client_secret !== undefined) {
      clientSecret =
        body.client_secret === null || textOf(body, "client_secret").trim() === ""
          ? null
          : await keepSecret(textOf(body, "client_secret"), org.id, c.env);
    }

    const enforced =
      body.enforced === undefined ? (existing?.enforced ?? 0) : body.enforced === true || body.enforced === 1 ? 1 : 0;
    if (enforced === 1 && existing?.enforced !== 1) {
      const proof = await store.listAuditLog({ orgId: org.id, action: SSO_LOGIN_ACTION, actorId: account.id, afterTs: now - SSO_PROOF_WINDOW_MS, limit: 1 });
      if (proof.length === 0) return c.json({ error: "sso_untested" }, 409);
    }

    let issuer = body.issuer === undefined ? (existing?.issuer ?? null) : textOf(body, "issuer").trim() || null;
    if (body.type === "oidc" && issuer && (issuer !== existing?.issuer || existing.type !== "oidc")) {
      if (!outsideAddress(issuer, c.env)) return c.json({ error: "address_refused" }, 400);
      try {
        issuer = (await oidcHttp(c.env).fetchDiscovery(issuer)).issuer;
      } catch (err) {
        return c.json({ error: (err as { code?: string }).code === "issuer_mismatch" ? "issuer_mismatch" : "issuer_unreachable" }, 400);
      }
    }

    const row: OrgSsoConfig = {
      org_id: org.id,
      type: body.type,
      issuer,
      client_id: body.client_id === undefined ? (existing?.client_id ?? null) : textOf(body, "client_id").trim() || null,
      client_secret: clientSecret,
      domain,
      pending_domain: pendingDomain,
      domain_token: domainToken,
      domain_verified_at: domainVerifiedAt,
      enforced,
      idp_metadata_xml:
        body.idp_metadata_xml === undefined
          ? (existing?.idp_metadata_xml ?? null)
          : body.idp_metadata_xml === null
            ? null
            : textOf(body, "idp_metadata_xml"),
      idp_cert:
        body.idp_cert === undefined
          ? (existing?.idp_cert ?? null)
          : body.idp_cert === null || textOf(body, "idp_cert").trim() === ""
            ? null
            : textOf(body, "idp_cert"),
      created_at: existing?.created_at ?? now,
      updated_at: now,
    };

    try {
      const saved = await store.upsertOrgSsoConfig(row);
      return c.json({ sso: toPublicSsoConfig(saved) });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes("UNIQUE")) return c.json({ error: "domain_taken" }, 409);
      throw err;
    }
  });

  app.post("/v1/orgs/:id/sso/verify-domain", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const org = await store.getOrg(c.req.param("id"));
    const ops = bearerMatches(c.req.header("Authorization"), c.env.OPS_KEY);
    if (!ops) {
      const account = await authAccount(c, store, now);
      if (!account) return c.json({ error: "unauthorized" }, 401);
      const membership = org ? await store.getOrgMembership(org.id, account.id) : null;
      if (!org || !membership) return c.json({ error: "not_found" }, 404);
      if (membership.role !== "owner") return c.json({ error: "owner_only" }, 403);
    }
    if (!org) return c.json({ error: "not_found" }, 404);
    const cfg = await store.getOrgSsoConfig(org.id);
    if (!cfg) return c.json({ error: "sso_not_configured" }, 404);
    if (!cfg.pending_domain || !cfg.domain_token) {
      return cfg.domain ? c.json({ sso: toPublicSsoConfig(cfg) }) : c.json({ error: "no_pending_domain" }, 409);
    }
    const record = { name: ssoDomainVerifyName(cfg.pending_domain), value: ssoDomainVerifyValue(cfg.domain_token) };
    const body = await readBody(c).catch(() => ({}) as Record<string, unknown>);
    const force = ops && (body.force === true || body.force === 1 || body.force === "1");
    if (!force) {
      if (isAirGapped(c.env)) return c.json({ error: "domain_check_offline", record }, 409);
      let values: string[];
      try {
        values = await dnsTxt(record.name);
      } catch {
        return c.json({ error: "dns_unavailable", record }, 502);
      }
      if (!values.some((v) => v.trim() === record.value)) {
        return c.json({ error: "domain_unverified", record }, 422);
      }
    }
    try {
      const saved = await store.upsertOrgSsoConfig({
        ...cfg,
        domain: cfg.pending_domain,
        pending_domain: null,
        domain_token: null,
        domain_verified_at: now,
        updated_at: now,
      });
      return c.json({ sso: toPublicSsoConfig(saved) });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes("UNIQUE")) return c.json({ error: "domain_taken" }, 409);
      throw err;
    }
  });
}
