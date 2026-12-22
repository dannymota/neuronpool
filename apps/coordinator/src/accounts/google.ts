import { normalizeEmail, randomId, timingSafeEqual } from "../crypto";
import { isAirGapped } from "../env";
import type { NeuronpoolStore } from "../storage/store";
import type { Account, AuthKind, Bindings, OAuthState } from "../types";
import { emailDomain, orgEnforcesSso, pkceChallengeS256, randomUrlSafe, type OidcClaims } from "./sso";

export const GOOGLE_AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
export const GOOGLE_JWKS_URI = "https://www.googleapis.com/oauth2/v3/certs";
export const GOOGLE_ISSUERS = ["https://accounts.google.com", "accounts.google.com"] as const;
export const GOOGLE_UNUSABLE_PASSWORD = "google$unusable";
export const GOOGLE_STATE_COOKIE = "neuronpool_google_oauth";
export const GOOGLE_STATE_TTL_MS = 10 * 60 * 1000;

const encoder = new TextEncoder();

export type GoogleAuthEnv = Pick<Bindings, "AIR_GAPPED" | "GOOGLE_CLIENT_ID" | "GOOGLE_CLIENT_SECRET">;

export function googleAuthConfigured(env: GoogleAuthEnv | undefined | null): boolean {
  if (!env || isAirGapped(env)) return false;
  return Boolean(env.GOOGLE_CLIENT_ID?.trim()) && Boolean(env.GOOGLE_CLIENT_SECRET?.trim());
}

export function googleRedirectUri(appUrl: string): string {
  return `${appUrl.replace(/\/+$/, "")}/auth/google/callback`;
}

export function normalizeAuthKind(raw: unknown): AuthKind {
  return raw === "signup" ? "signup" : "login";
}

export function newGoogleOAuthState(kind: AuthKind, next: string | null, now: number): OAuthState {
  return {
    id: randomId(),
    kind,
    nonce: randomUrlSafe(16),
    code_verifier: randomUrlSafe(32),
    next,
    expires_at: now + GOOGLE_STATE_TTL_MS,
    created_at: now,
  };
}

export async function googleAuthorizeUrl(opts: {
  clientId: string;
  appUrl: string;
  state: OAuthState;
}): Promise<string> {
  const challenge = await pkceChallengeS256(opts.state.code_verifier);
  const params = new URLSearchParams({
    client_id: opts.clientId.trim(),
    redirect_uri: googleRedirectUri(opts.appUrl),
    response_type: "code",
    scope: "openid email profile",
    state: opts.state.id,
    nonce: opts.state.nonce,
    code_challenge: challenge,
    code_challenge_method: "S256",
    prompt: "select_account",
  });
  return `${GOOGLE_AUTH_ENDPOINT}?${params.toString()}`;
}

export function googleStateCookieHeader(value: string, maxAgeSec: number, secure: boolean): string {
  const bits = [
    `${GOOGLE_STATE_COOKIE}=${value}`,
    "Path=/auth/google/callback",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAgeSec}`,
  ];
  if (secure) bits.push("Secure");
  return bits.join("; ");
}

export function clearGoogleStateCookieHeader(secure: boolean): string {
  const bits = [`${GOOGLE_STATE_COOKIE}=`, "Path=/auth/google/callback", "HttpOnly", "SameSite=Lax", "Max-Age=0"];
  if (secure) bits.push("Secure");
  return bits.join("; ");
}

export function googleStateCookieMatches(cookieValue: string | null, expectedId: string): boolean {
  if (!cookieValue || !expectedId) return false;
  return timingSafeEqual(encoder.encode(cookieValue), encoder.encode(expectedId));
}

export type VerifiedGoogleIdentity =
  | { ok: true; sub: string; email: string }
  | { ok: false; error: "google_unverified" | "google_failed"; status: 401 | 403 };

export function verifiedGoogleIdentity(claims: OidcClaims): VerifiedGoogleIdentity {
  const sub = typeof claims.sub === "string" ? claims.sub.trim() : "";
  if (!sub) return { ok: false, error: "google_failed", status: 401 };
  const verified = claims.email_verified === true || claims.email_verified === "true";
  if (!verified) return { ok: false, error: "google_unverified", status: 403 };
  const parsed = normalizeEmail(typeof claims.email === "string" ? claims.email : "");
  if (!parsed.ok) return { ok: false, error: "google_failed", status: 401 };
  return { ok: true, sub, email: parsed.email };
}

export type GoogleAccountResult =
  | { ok: true; account: Account }
  | { ok: false; error: string; status: 401 | 403 | 429; email?: string; retryAfterSec?: number };

export async function resolveGoogleAccount(opts: {
  store: NeuronpoolStore;
  sub: string;
  email: string;
  now: number;
  termsVersion?: string | null;
  checkSignupLimit?: () => Promise<number | null>;
}): Promise<GoogleAccountResult> {
  const { store, sub, email, now } = opts;
  const domain = emailDomain(email);
  if (domain) {
    const domainSso = await store.getOrgSsoConfigByDomain(domain);
    if (domainSso && domainSso.enforced === 1) {
      return { ok: false, error: "sso_required", status: 403, email };
    }
  }

  const bySub = await store.getAccountByGoogleSub(sub);
  if (bySub) {
    if (bySub.deletion_requested_at != null) return { ok: false, error: "inactive", status: 403 };
    if (await orgEnforcesSso(store, bySub)) return { ok: false, error: "sso_required", status: 403, email: bySub.email };
    const scim = await store.listScimUsersByAccount(bySub.id);
    if (scim.some((u) => u.active === 0)) return { ok: false, error: "inactive", status: 403 };
    return { ok: true, account: bySub };
  }

  const byEmail = await store.getAccountByEmail(email);
  if (byEmail) {
    if (byEmail.deletion_requested_at != null) return { ok: false, error: "inactive", status: 403 };
    if (byEmail.google_sub && byEmail.google_sub !== sub) return { ok: false, error: "google_mismatch", status: 403 };
    if (await orgEnforcesSso(store, byEmail)) return { ok: false, error: "sso_required", status: 403, email: byEmail.email };
    const scim = await store.listScimUsersByAccount(byEmail.id);
    if (scim.some((u) => u.active === 0)) return { ok: false, error: "inactive", status: 403 };
    const linked = (await store.updateAccount(byEmail.id, { google_sub: sub }, now)) ?? byEmail;
    return { ok: true, account: linked };
  }

  if (opts.termsVersion === undefined) return { ok: false, error: "terms_required", status: 403, email };

  if (opts.checkSignupLimit) {
    const retryAfterSec = await opts.checkSignupLimit();
    if (retryAfterSec !== null) return { ok: false, error: "rate_limited", status: 429, retryAfterSec };
  }

  try {
    const created = await store.createAccount(email, GOOGLE_UNUSABLE_PASSWORD, now, opts.termsVersion);
    const linked = (await store.updateAccount(created.id, { google_sub: sub }, now)) ?? created;
    return { ok: true, account: linked };
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "email_taken" || code === "google_taken") {
      const raced = await store.getAccountByGoogleSub(sub);
      if (raced && raced.deletion_requested_at == null) return { ok: true, account: raced };
      return { ok: false, error: "google_mismatch", status: 403 };
    }
    throw err;
  }
}
