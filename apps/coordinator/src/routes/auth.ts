import { CASHOUT_MIN_MICROUSD, SESSION_COOKIE } from "@neuronpool/shared";
import {
  clearCookieHeader,
  hashPassword,
  needsRehash,
  normalizeEmail,
  parseCookie,
  PASSWORD_MIN_LENGTH,
  randomId,
  verifyPassword,
} from "../crypto";
import { authForm, loginRedirect, safeAuthNext, ssoStartPath } from "../pages/account";
import { renderDashboard } from "../pages/dashboard-data";
import { accountFromCookie, apiKeyFromHeader, hostTokenRowFromHeader, prefersHtml, readBody, startSession, textOf, type App, type AppDeps } from "../http";
import { hostBalance } from "../billing/metering";
import { TERMS_VERSION } from "../pages/legal";
import { rateLimit, resolveRateLimit } from "../rate-limit";
import {
  clearGoogleStateCookieHeader,
  GOOGLE_ISSUERS,
  GOOGLE_JWKS_URI,
  GOOGLE_STATE_COOKIE,
  GOOGLE_STATE_TTL_MS,
  GOOGLE_TOKEN_ENDPOINT,
  googleAuthConfigured,
  googleAuthorizeUrl,
  googleRedirectUri,
  googleStateCookieHeader,
  googleStateCookieMatches,
  newGoogleOAuthState,
  normalizeAuthKind,
  resolveGoogleAccount,
  verifiedGoogleIdentity,
} from "../accounts/google";
import { mustUseCompanySignIn, resetsByEmail } from "../accounts/sign-ins";
import { defaultOidcHttp, defaultOidcVerifier, emailDomain, orgEnforcesSso } from "../accounts/sso";
import { assertEgressAllowed, isAirGapped, isHostedAddress } from "../env";
import { defaultStripeHttp, resolveStripeMode, stripeModeKeyError, stripeSecretConfigured } from "../billing/stripe";
import { refreshPayoutReady } from "../billing/payouts";
import type { NeuronpoolStore } from "../storage/store";
import { toPublicAccount, type Account, type AuthKind, type Bindings } from "../types";

function acceptedTerms(c: { env: Bindings }, body: Record<string, unknown>): boolean {
  if (!isHostedAddress(c.env.APP_URL)) return true;
  const value = body.accepted_terms;
  return value === true || value === 1 || value === "1" || value === "on" || value === "true";
}

function wantsSso(body: Record<string, unknown>): boolean {
  const value = body.sso;
  return value === true || value === 1 || value === "1" || value === "on" || value === "true";
}

function authNext(body: Record<string, unknown> | undefined, queryNext: string | undefined): string {
  const raw = typeof body?.next === "string" ? body.next : queryNext;
  return safeAuthNext(raw) ?? "/dashboard";
}

function authNextRaw(body: Record<string, unknown> | undefined, queryNext: string | undefined): string | undefined {
  return typeof body?.next === "string" ? body.next : queryNext;
}

const termsOf = (env: Bindings): string | null => (isHostedAddress(env.APP_URL) ? TERMS_VERSION : null);

async function signup(c: { env: Bindings }, store: NeuronpoolStore, emailRaw: string, password: string, now: number) {
  const email = normalizeEmail(emailRaw);
  if (!email.ok) return { error: email.error, status: 400 as const };
  if (!password || password.length < PASSWORD_MIN_LENGTH) return { error: "password_short", status: 400 as const };
  try {
    const account = await store.createAccount(email.email, await hashPassword(password), now, termsOf(c.env));
    return { account };
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "email_taken") return { error: "email_taken", status: 409 as const };
    throw err;
  }
}

let dummyHash: Promise<string> | null = null;
function timingDummyHash(): Promise<string> {
  dummyHash ??= hashPassword(randomId());
  return dummyHash;
}

async function login(store: NeuronpoolStore, emailRaw: string, password: string, now: number) {
  const email = normalizeEmail(emailRaw);
  if (!email.ok) return { error: email.error, status: 400 as const };
  const account = await store.getAccountByEmail(email.email);
  const matches = await verifyPassword(password, account?.password_hash ?? (await timingDummyHash()));
  if (!account || !matches) {
    return (await mustUseCompanySignIn(store, email.email, account)) ? { error: "sso_required", status: 403 as const } : { error: "invalid_credentials", status: 401 as const };
  }
  if (await orgEnforcesSso(store, account)) {
    return { error: "sso_required", status: 403 as const };
  }
  const scimUsers = await store.listScimUsersByAccount(account.id);
  if (scimUsers.some((u) => u.active === 0)) {
    return { error: "inactive", status: 403 as const };
  }
  if (needsRehash(account.password_hash)) {
    await store.updateAccount(account.id, { password_hash: await hashPassword(password) }, now);
  }
  return { account };
}

export function addressBlock(address: string | undefined): string {
  const given = (address ?? "").trim().toLowerCase();
  if (!given) return "anon";
  if (!given.includes(":")) return given.split(".").slice(0, 3).join(".");
  const [head = "", tail = ""] = given.split("::");
  const front = head ? head.split(":") : [];
  const back = tail ? tail.split(":") : [];
  const groups = given.includes("::") ? [...front, ...Array.from({ length: Math.max(0, 8 - front.length - back.length) }, () => "0"), ...back] : front;
  return groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, "")).join(":");
}

function signInForm(c: { env: Bindings }, kind: "signup" | "login", error?: string, next?: string, email?: string): string {
  return authForm(kind, error, next, email, { google: googleAuthConfigured(c.env), forgot: resetsByEmail(c.env), terms: isHostedAddress(c.env.APP_URL) });
}

export function registerAuthRoutes(app: App, deps: AppDeps) {
  const oidcHttp = deps.oidcHttp ?? defaultOidcHttp();
  const oidcVerifier = deps.oidcVerifier ?? defaultOidcVerifier;

  async function loginLimited(c: { env: Bindings; req: { header: (n: string) => string | undefined } }, emailRaw: string) {
    const { binding, windowSec } = resolveRateLimit(deps, c.env, "RL_LOGIN");
    const ip = await rateLimit(binding, `ip:${c.req.header("CF-Connecting-IP") ?? "anon"}`, windowSec);
    if (!ip.allowed) return ip.retryAfterSec;
    const email = normalizeEmail(emailRaw);
    if (!email.ok) return null;
    const byEmail = await rateLimit(binding, `email:${email.email}:${addressBlock(c.req.header("CF-Connecting-IP"))}`, windowSec);
    return byEmail.allowed ? null : byEmail.retryAfterSec;
  }

  app.get("/signup", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const account = await accountFromCookie(c, now);
    if (account) return c.redirect(safeAuthNext(c.req.query("next")) ?? "/dashboard");
    return c.html(signInForm(c, "signup", undefined, c.req.query("next"), undefined));
  });
  app.get("/login", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const account = await accountFromCookie(c, now);
    if (account) return c.redirect(safeAuthNext(c.req.query("next")) ?? "/dashboard");
    return c.html(signInForm(c, "login", undefined, c.req.query("next"), undefined));
  });

  app.post("/signup", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const queryNext = c.req.query("next");
    const { binding, windowSec } = resolveRateLimit(deps, c.env, "RL_SIGNUP");
    const rl = await rateLimit(binding, c.req.header("CF-Connecting-IP") ?? "anon", windowSec);
    if (!rl.allowed) {
      c.header("Retry-After", String(rl.retryAfterSec));
      return c.html(signInForm(c, "signup", "rate_limited", queryNext, undefined), 429);
    }
    const body = await readBody(c);
    const nextRaw = authNextRaw(body, queryNext);
    const emailRaw = textOf(body, "email");
    if (!acceptedTerms(c, body)) return c.html(signInForm(c, "signup", "terms_required", nextRaw, emailRaw), 400);
    const result = await signup(c, c.get("store"), emailRaw, textOf(body, "password"), now);
    if ("error" in result && result.error) return c.html(signInForm(c, "signup", result.error, nextRaw, emailRaw), result.status);
    await startSession(c, result.account!.id, now);
    return c.redirect(authNext(body, queryNext));
  });

  app.post("/login", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const queryNext = c.req.query("next");
    const body = await readBody(c);
    const nextRaw = authNextRaw(body, queryNext);
    const emailRaw = textOf(body, "email");
    if (wantsSso(body)) {
      const parsed = normalizeEmail(emailRaw);
      if (!parsed.ok) return c.html(signInForm(c, "login", parsed.error, nextRaw, emailRaw), 400);
      const domain = emailDomain(parsed.email);
      if (!domain) return c.html(signInForm(c, "login", "email_invalid", nextRaw, emailRaw), 400);
      const store = c.get("store");
      const cfg = await store.getOrgSsoConfigByDomain(domain);
      if (!cfg) return c.html(signInForm(c, "login", "sso_not_configured", nextRaw, parsed.email), 404);
      const org = await store.getOrg(cfg.org_id);
      if (!org) return c.html(signInForm(c, "login", "sso_not_configured", nextRaw, parsed.email), 404);
      return c.redirect(ssoStartPath(org.slug, nextRaw));
    }
    const retryAfter = await loginLimited(c, emailRaw);
    if (retryAfter !== null) {
      c.header("Retry-After", String(retryAfter));
      return c.html(signInForm(c, "login", "login_rate_limited", nextRaw, emailRaw), 429);
    }
    const result = await login(c.get("store"), emailRaw, textOf(body, "password"), now);
    if ("error" in result && result.error) return c.html(signInForm(c, "login", result.error, nextRaw, emailRaw), result.status);
    await startSession(c, result.account!.id, now);
    return c.redirect(authNext(body, queryNext));
  });

  app.get("/auth/google", async (c) => {
    c.header("Cache-Control", "no-store");
    if (!googleAuthConfigured(c.env)) return c.notFound();
    const kind: AuthKind = normalizeAuthKind(c.req.query("kind"));
    const nextRaw = c.req.query("next");
    const now = deps.now?.() ?? Date.now();
    const account = await accountFromCookie(c, now);
    if (account) return c.redirect(safeAuthNext(nextRaw) ?? "/dashboard");
    if (kind === "signup") return c.html(signInForm(c, "signup", undefined, nextRaw, undefined));
    const { binding, windowSec } = resolveRateLimit(deps, c.env, "RL_LOGIN");
    const ip = await rateLimit(binding, `ip:${c.req.header("CF-Connecting-IP") ?? "anon"}`, windowSec);
    if (!ip.allowed) {
      c.header("Retry-After", String(ip.retryAfterSec));
      return prefersHtml(c) ? c.html(signInForm(c, kind, "login_rate_limited", nextRaw, undefined), 429) : c.json({ error: "login_rate_limited" }, 429);
    }
    const state = newGoogleOAuthState(kind, safeAuthNext(nextRaw), now);
    await c.get("store").putOAuthState(state);
    const secure = (c.env.APP_URL ?? "").startsWith("https://");
    c.header("Set-Cookie", googleStateCookieHeader(state.id, GOOGLE_STATE_TTL_MS / 1000, secure));
    return c.redirect(await googleAuthorizeUrl({ clientId: c.env.GOOGLE_CLIENT_ID!, appUrl: c.env.APP_URL, state }));
  });

  app.post("/auth/google", async (c) => {
    c.header("Cache-Control", "no-store");
    if (!googleAuthConfigured(c.env)) return c.notFound();
    const body = await readBody(c);
    const kind: AuthKind = normalizeAuthKind(body.kind ?? c.req.query("kind"));
    const nextRaw = authNextRaw(body, c.req.query("next"));
    const now = deps.now?.() ?? Date.now();
    const account = await accountFromCookie(c, now);
    if (account) return c.redirect(safeAuthNext(nextRaw) ?? "/dashboard");
    if (kind === "signup" && !acceptedTerms(c, body)) return c.html(signInForm(c, "signup", "terms_required", nextRaw, textOf(body, "email")), 400);
    const { binding, windowSec } = resolveRateLimit(deps, c.env, "RL_LOGIN");
    const ip = await rateLimit(binding, `ip:${c.req.header("CF-Connecting-IP") ?? "anon"}`, windowSec);
    if (!ip.allowed) {
      c.header("Retry-After", String(ip.retryAfterSec));
      return prefersHtml(c) ? c.html(signInForm(c, kind, "login_rate_limited", nextRaw, undefined), 429) : c.json({ error: "login_rate_limited" }, 429);
    }
    const state = newGoogleOAuthState(kind, safeAuthNext(nextRaw), now);
    await c.get("store").putOAuthState(state);
    const secure = (c.env.APP_URL ?? "").startsWith("https://");
    c.header("Set-Cookie", googleStateCookieHeader(state.id, GOOGLE_STATE_TTL_MS / 1000, secure));
    return c.redirect(await googleAuthorizeUrl({ clientId: c.env.GOOGLE_CLIENT_ID!, appUrl: c.env.APP_URL, state }));
  });

  app.get("/auth/google/callback", async (c) => {
    c.header("Cache-Control", "no-store");
    if (!googleAuthConfigured(c.env)) return c.notFound();
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const secure = (c.env.APP_URL ?? "").startsWith("https://");
    const stateId = String(c.req.query("state") ?? "");
    const code = String(c.req.query("code") ?? "");
    const oauthError = String(c.req.query("error") ?? "");
    const cookieState = parseCookie(c.req.header("Cookie") ?? null, GOOGLE_STATE_COOKIE);
    const saved = stateId ? await store.consumeOAuthState(stateId, now) : null;
    const kind: AuthKind = saved?.kind ?? "login";
    const next = saved?.next ?? undefined;

    const fail = (error: string, status: 400 | 401 | 403 | 429 | 502, email?: string) => {
      c.header("Set-Cookie", clearGoogleStateCookieHeader(secure));
      if (prefersHtml(c)) return c.html(signInForm(c, error === "terms_required" ? "signup" : email ? "login" : kind, error, next, email), status);
      return c.json({ error }, status);
    };

    if (oauthError) return fail(oauthError === "access_denied" ? "google_cancelled" : "google_failed", 401);
    if (!code || !stateId) return fail("google_failed", 400);
    if (!saved || !googleStateCookieMatches(cookieState, saved.id)) return fail("google_expired", 401);

    const { binding, windowSec } = resolveRateLimit(deps, c.env, "RL_LOGIN");
    const ip = await rateLimit(binding, `ip:${c.req.header("CF-Connecting-IP") ?? "anon"}`, windowSec);
    if (!ip.allowed) {
      c.header("Retry-After", String(ip.retryAfterSec));
      return fail("login_rate_limited", 429);
    }

    const tokenBody = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: googleRedirectUri(c.env.APP_URL),
      client_id: c.env.GOOGLE_CLIENT_ID!.trim(),
      client_secret: c.env.GOOGLE_CLIENT_SECRET!.trim(),
      code_verifier: saved.code_verifier,
    });

    let token: { id_token?: string; error?: string };
    try {
      assertEgressAllowed(c.env, GOOGLE_TOKEN_ENDPOINT);
      token = await oidcHttp.exchangeCode(GOOGLE_TOKEN_ENDPOINT, tokenBody);
    } catch {
      return fail("unreachable", 502);
    }
    if (!token.id_token) return fail("google_failed", 401);

    let jwks;
    try {
      assertEgressAllowed(c.env, GOOGLE_JWKS_URI);
      jwks = await oidcHttp.fetchJwks(GOOGLE_JWKS_URI);
    } catch {
      return fail("unreachable", 502);
    }

    const verified = await oidcVerifier.verifyIdToken({
      idToken: token.id_token,
      issuer: GOOGLE_ISSUERS,
      audience: c.env.GOOGLE_CLIENT_ID!.trim(),
      nonce: saved.nonce,
      jwks,
      now,
    });
    if (!verified.ok) return fail("google_failed", 401);

    const identity = verifiedGoogleIdentity(verified.claims);
    if (!identity.ok) return fail(identity.error, identity.status);

    const resolved = await resolveGoogleAccount({
      store,
      sub: identity.sub,
      email: identity.email,
      now,
      ...(kind === "signup" || !isHostedAddress(c.env.APP_URL) ? { termsVersion: termsOf(c.env) } : {}),
      checkSignupLimit: async () => {
        const signupRl = resolveRateLimit(deps, c.env, "RL_SIGNUP");
        const check = await rateLimit(signupRl.binding, c.req.header("CF-Connecting-IP") ?? "anon", signupRl.windowSec);
        return check.allowed ? null : check.retryAfterSec;
      },
    });
    if (!resolved.ok) {
      if (resolved.retryAfterSec != null) c.header("Retry-After", String(resolved.retryAfterSec));
      return fail(resolved.error, resolved.status, resolved.email);
    }

    c.set("account", resolved.account);
    await startSession(c, resolved.account.id, now);
    c.header("Set-Cookie", clearGoogleStateCookieHeader(secure), { append: true });
    return c.redirect(saved.next ?? "/dashboard");
  });

  app.post("/logout", async (c) => {
    const token = parseCookie(c.req.header("Cookie") ?? null, SESSION_COOKIE);
    if (token) await c.get("store").deleteSession(token);
    const secure = (c.env.APP_URL ?? "").startsWith("https://");
    c.header("Set-Cookie", clearCookieHeader(SESSION_COOKIE, secure));
    const next = safeAuthNext(textOf(await readBody(c).catch(() => ({})), "next"));
    return c.redirect(next ? `/login?next=${encodeURIComponent(next)}` : "/");
  });

  app.post("/v1/auth/signup", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const { binding, windowSec } = resolveRateLimit(deps, c.env, "RL_SIGNUP");
    const rl = await rateLimit(binding, c.req.header("CF-Connecting-IP") ?? "anon", windowSec);
    if (!rl.allowed) {
      c.header("Retry-After", String(rl.retryAfterSec));
      return c.json({ error: "rate_limited" }, 429);
    }
    const body = await readBody(c);
    if (!acceptedTerms(c, body)) return c.json({ error: "terms_required", message: "Read the terms at /terms, then send accepted_terms: true." }, 400);
    const result = await signup(c, c.get("store"), textOf(body, "email"), textOf(body, "password"), now);
    if ("error" in result && result.error) return c.json({ error: result.error }, result.status);
    const session = await startSession(c, result.account!.id, now);
    return c.json({ account: toPublicAccount(result.account!), session_id: session.id });
  });

  app.post("/v1/auth/login", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const body = await readBody(c);
    const retryAfter = await loginLimited(c, textOf(body, "email"));
    if (retryAfter !== null) {
      c.header("Retry-After", String(retryAfter));
      return c.json({ error: "rate_limited" }, 429);
    }
    const result = await login(c.get("store"), textOf(body, "email"), textOf(body, "password"), now);
    if ("error" in result && result.error) return c.json({ error: result.error }, result.status);
    const session = await startSession(c, result.account!.id, now);
    return c.json({ account: toPublicAccount(result.account!), session_id: session.id });
  });

  app.post("/v1/auth/logout", async (c) => {
    const token = parseCookie(c.req.header("Cookie") ?? null, SESSION_COOKIE);
    if (token) await c.get("store").deleteSession(token);
    const secure = (c.env.APP_URL ?? "").startsWith("https://");
    c.header("Set-Cookie", clearCookieHeader(SESSION_COOKIE, secure));
    return c.json({ ok: true });
  });

  app.get("/v1/auth/me", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const bearer = c.req.header("Authorization");
    const signedIn = await accountFromCookie(c, now);
    const key = signedIn ? null : await apiKeyFromHeader(store, bearer);
    const token = signedIn || key ? null : await hostTokenRowFromHeader(store, bearer);
    const account = signedIn ?? (key || token ? await store.getAccountById((key ?? token)!.account_id) : null);
    if (!account && bearer) return c.json({ error: "invalid_key", message: "This key or sign-in is not known here. Make a new key on the Keys page, or run neuronpool login on this computer." }, 401);
    return c.json({ account: account ? toPublicAccount(account) : null, ...(account ? { signed_in_with: signedIn ? "browser" : key ? "key" : "computer" } : {}) });
  });

  app.post("/v1/auth/sso", async (c) => {
    const body = await readBody(c);
    const parsed = normalizeEmail(textOf(body, "email"));
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    const domain = emailDomain(parsed.email);
    if (!domain) return c.json({ error: "email_invalid" }, 400);
    const store = c.get("store");
    const cfg = await store.getOrgSsoConfigByDomain(domain);
    if (!cfg) return c.json({ error: "sso_not_configured" }, 404);
    const org = await store.getOrg(cfg.org_id);
    if (!org) return c.json({ error: "sso_not_configured" }, 404);
    return c.json({ redirect: `/sso/${org.slug}/start` });
  });

  app.get("/dashboard", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const account = await accountFromCookie(c, now);
    if (!account) return c.redirect(loginRedirect(c.req.path));
    const checkout = c.req.query("checkout") ?? "";
    if (checkout === "success") return c.redirect("/dashboard/usage?flash=checkout_success");
    if (checkout === "cancel") return c.redirect("/dashboard/usage?flash=checkout_cancel");
    const connect = c.req.query("connect") ?? "";
    if (connect === "return") return c.redirect("/dashboard/earnings?flash=connect_return");
    if (connect === "refresh") return c.redirect("/dashboard/earnings/connect?flash=connect_refresh");
    const flash = c.req.query("flash") ?? "";
    const earningsFlash =
      flash === "cashout_submitted" ||
      flash === "auto_payout_on" ||
      flash === "auto_payout_off" ||
      flash === "usdc_payout_on" ||
      flash === "usdc_payout_off" ||
      flash === "usdc_wallet_invalid" ||
      flash === "connect_required" ||
      flash === "cashout_unconfigured" ||
      flash === "cashout_failed" ||
      flash === "connect_failed" ||
      flash === "connect_return" ||
      flash === "connect_unfinished" ||
      flash === "below_minimum" ||
      flash === "insufficient_balance" ||
      flash === "already_processed"
        ? "/dashboard/earnings"
        : flash === "connect_refresh"
          ? "/dashboard/earnings/connect"
          : null;
    if (earningsFlash) {
      return c.redirect(`${earningsFlash}?flash=${encodeURIComponent(flash)}`);
    }
    return c.html(await renderDashboard(c, account, now, { page: "overview", flash: flash || undefined }));
  });

  app.get("/dashboard/machines", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const account = await accountFromCookie(c, now);
    if (!account) return c.redirect(loginRedirect(c.req.path));
    const page = Number(c.req.query("page"));
    return c.html(await renderDashboard(c, account, now, { page: "machines", find: { q: c.req.query("q"), show: c.req.query("show"), page: Number.isInteger(page) ? page : undefined } }));
  });

  const payee = async (c: { env: Bindings; get: (key: "store") => NeuronpoolStore }, account: Account, now: number): Promise<Account> => {
    const key = c.env.STRIPE_SECRET_KEY;
    if (isAirGapped(c.env) || !key || !stripeSecretConfigured(resolveStripeMode(c.env.STRIPE_MODE, key), key)) return account;
    return refreshPayoutReady(c.get("store"), account, now, deps.stripeHttp ?? defaultStripeHttp(key));
  };

  app.get("/dashboard/earnings", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const account = await accountFromCookie(c, now);
    if (!account) return c.redirect(loginRedirect(c.req.path));
    return c.html(await renderDashboard(c, await payee(c, account, now), now, { page: "earnings" }));
  });

  app.get("/dashboard/earnings/connect", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const account = await accountFromCookie(c, now);
    if (!account) return c.redirect(loginRedirect(c.req.path));
    return c.html(await renderDashboard(c, account, now, { page: "connect" }));
  });

  app.get("/dashboard/earnings/cashout", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const account = await accountFromCookie(c, now);
    if (!account) return c.redirect(loginRedirect(c.req.path));
    if (!account.stripe_connect_id) return c.redirect("/dashboard/earnings/connect");
    const released = await hostBalance(c.get("store"), account.id);
    if (released < CASHOUT_MIN_MICROUSD) {
      return c.redirect("/dashboard/earnings?flash=below_minimum");
    }
    const mode = resolveStripeMode(c.env.STRIPE_MODE, c.env.STRIPE_SECRET_KEY);
    if (!stripeSecretConfigured(mode, c.env.STRIPE_SECRET_KEY)) {
      const modeErr = stripeModeKeyError(mode, c.env.STRIPE_SECRET_KEY);
      return c.redirect(`/dashboard/earnings?flash=${modeErr ?? "cashout_unconfigured"}`);
    }
    const paid = await payee(c, account, now);
    if (paid.connect_payouts_ready !== 1) return c.redirect("/dashboard/earnings?flash=connect_unfinished");
    return c.html(await renderDashboard(c, paid, now, { page: "cashout" }));
  });

  app.get("/dashboard/pools", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const account = await accountFromCookie(c, now);
    if (!account) return c.redirect(loginRedirect(c.req.path));
    return c.html(await renderDashboard(c, account, now, { page: "pools" }));
  });

  app.get("/dashboard/usage", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const account = await accountFromCookie(c, now);
    if (!account) return c.redirect(loginRedirect(c.req.path));
    return c.html(await renderDashboard(c, account, now, { page: "usage" }));
  });

  app.get("/dashboard/settings", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const account = await accountFromCookie(c, now);
    if (!account) return c.redirect(loginRedirect(c.req.path));
    return c.html(await renderDashboard(c, account, now, { page: "settings" }));
  });
}
