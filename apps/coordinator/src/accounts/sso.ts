import { OUTSIDE_WAIT_MS } from "../outside";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { attrOf, canonicalXml, childElements, everyElement, onlyChild, parseXml, textOf, type XmlElement } from "./xml";
import { normalizeEmail, randomId } from "../crypto";
import type { NeuronpoolStore } from "../storage/store";
import type { Account, OrgSsoConfig, SsoState, SsoTicket } from "../types";

export const SSO_UNUSABLE_PASSWORD = "sso$unusable";

export const SSO_STATE_TTL_MS = 10 * 60 * 1000;

export type OidcDiscovery = {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
};

export type OidcClaims = {
  sub: string;
  email?: string;
  email_verified?: boolean | string;
  preferred_username?: string;
  nonce?: string;
  iss: string;
  aud: string | string[];
  exp: number;
  iat?: number;
};

export type OidcJwk = {
  kty?: string;
  kid?: string;
  alg?: string;
  use?: string;
  n?: string;
  e?: string;
  crv?: string;
  x?: string;
  y?: string;
};

export type JsonWebKeySet = { keys: OidcJwk[] };

export type OidcHttp = {
  fetchDiscovery(issuer: string): Promise<OidcDiscovery>;
  fetchJwks(jwksUri: string): Promise<JsonWebKeySet>;
  exchangeCode(
    tokenEndpoint: string,
    body: URLSearchParams,
  ): Promise<{ id_token?: string; error?: string }>;
};

export type OidcVerifyInput = {
  idToken: string;
  issuer: string | readonly string[];
  audience: string;
  nonce: string;
  jwks: JsonWebKeySet;
  now: number;
};

export type OidcVerifyResult = { ok: true; claims: OidcClaims } | { ok: false; error: string };

export type OidcVerifier = {
  verifyIdToken(input: OidcVerifyInput): Promise<OidcVerifyResult>;
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function b64urlEncode(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64urlDecode(value: string): Uint8Array {
  const pad = "=".repeat((4 - (value.length % 4)) % 4);
  const b64 = (value + pad).replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function randomUrlSafe(bytes = 32): string {
  return b64urlEncode(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function pkceChallengeS256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(verifier));
  return b64urlEncode(new Uint8Array(digest));
}

export function emailDomain(email: string): string | null {
  const at = email.lastIndexOf("@");
  if (at < 0) return null;
  const domain = email.slice(at + 1).trim().toLowerCase();
  return domain || null;
}

export function emailFromClaims(claims: OidcClaims): string | null {
  if (claims.email && (claims.email_verified === false || claims.email_verified === "false")) return null;
  const raw = claims.email || claims.preferred_username || "";
  const parsed = normalizeEmail(raw);
  return parsed.ok ? parsed.email : null;
}

export type DnsTxtResolver = (name: string) => Promise<string[]>;

export function parseTxtData(data: string): string {
  const parts = [...data.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => (m[1] ?? "").replace(/\\(.)/g, "$1"));
  return parts.length > 0 ? parts.join("") : data.trim();
}

export function defaultDnsTxt(fetchImpl: typeof fetch = fetch): DnsTxtResolver {
  return async (name) => {
    const url = `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=TXT`;
    const res = await fetchImpl(url, { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(OUTSIDE_WAIT_MS) });
    if (!res.ok) throw new Error(`dns ${res.status}`);
    const body = (await res.json()) as { Answer?: Array<{ type?: number; data?: string }> };
    return (body.Answer ?? []).filter((a) => a.type === 16 && typeof a.data === "string").map((a) => parseTxtData(a.data!));
  };
}

const DOMAIN_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/;

export function normalizeSsoDomain(raw: string): string | null {
  const domain = raw.trim().toLowerCase().replace(/^@/, "").replace(/\.$/, "");
  return DOMAIN_RE.test(domain) ? domain : null;
}

export const IDP_WAIT_MS = 10_000;

function sameIssuer(a: string, b: string): boolean {
  return a.replace(/\/+$/, "") === b.replace(/\/+$/, "");
}

export function defaultOidcHttp(fetchImpl: typeof fetch = fetch, waitMs = IDP_WAIT_MS): OidcHttp {
  const unreachable = () => Object.assign(new Error("idp_unreachable"), { code: "idp_unreachable" });
  const reach = async (url: string, init: RequestInit = {}): Promise<Response> => {
    try {
      return await fetchImpl(url, { ...init, signal: AbortSignal.timeout(waitMs) });
    } catch {
      throw unreachable();
    }
  };
  return {
    async fetchDiscovery(issuer) {
      const url = `${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`;
      const res = await reach(url);
      if (!res.ok) throw unreachable();
      const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
      if (
        typeof body.authorization_endpoint !== "string" ||
        typeof body.token_endpoint !== "string" ||
        typeof body.jwks_uri !== "string"
      ) {
        throw Object.assign(new Error("idp_invalid_discovery"), { code: "idp_invalid_discovery" });
      }
      if (typeof body.issuer !== "string" || !sameIssuer(body.issuer, issuer)) {
        throw Object.assign(new Error("issuer_mismatch"), { code: "issuer_mismatch" });
      }
      return {
        issuer: body.issuer,
        authorization_endpoint: body.authorization_endpoint,
        token_endpoint: body.token_endpoint,
        jwks_uri: body.jwks_uri,
      };
    },
    async fetchJwks(jwksUri) {
      const res = await reach(jwksUri);
      if (!res.ok) throw unreachable();
      const body = (await res.json().catch(() => ({}))) as { keys?: OidcJwk[] };
      return { keys: Array.isArray(body.keys) ? body.keys : [] };
    },
    async exchangeCode(tokenEndpoint, body) {
      const res = await reach(tokenEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body,
      });
      const json = (await res.json().catch(() => ({}))) as { id_token?: string; error?: string };
      if (!res.ok) return { error: String(json.error ?? "token_exchange_failed") };
      return json;
    },
  };
}

async function verifyJwtSig(alg: string, jwk: OidcJwk, signed: Uint8Array, signature: Uint8Array): Promise<boolean> {
  try {
    if (alg === "RS256") {
      const key = await crypto.subtle.importKey(
        "jwk",
        { kty: "RSA", alg: "RS256", ext: true, n: jwk.n, e: jwk.e, kid: jwk.kid } as JsonWebKey,
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["verify"],
      );
      return crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, signature.buffer as ArrayBuffer, signed.buffer as ArrayBuffer);
    }
    if (alg === "ES256") {
      const key = await crypto.subtle.importKey(
        "jwk",
        { kty: "EC", crv: "P-256", alg: "ES256", ext: true, x: jwk.x, y: jwk.y, kid: jwk.kid } as JsonWebKey,
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["verify"],
      );
      return crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, signature.buffer as ArrayBuffer, signed.buffer as ArrayBuffer);
    }
  } catch {
    return false;
  }
  return false;
}

export async function verifyOidcIdToken(input: OidcVerifyInput): Promise<OidcVerifyResult> {
  const parts = input.idToken.split(".");
  if (parts.length < 2 || !parts[0] || !parts[1]) return { ok: false, error: "malformed" };
  let header: { alg?: string; kid?: string };
  let payload: OidcClaims;
  try {
    header = JSON.parse(decoder.decode(b64urlDecode(parts[0]))) as { alg?: string; kid?: string };
    payload = JSON.parse(decoder.decode(b64urlDecode(parts[1]))) as OidcClaims;
  } catch {
    return { ok: false, error: "malformed" };
  }
  const alg = header.alg ?? "";
  if (alg === "none" || alg === "HS256" || alg === "HS384" || alg === "HS512") {
    return { ok: false, error: "bad_alg" };
  }
  if (parts.length !== 3 || !parts[2]) return { ok: false, error: "malformed" };
  const key = input.jwks.keys.find((k) => (header.kid ? k.kid === header.kid : true));
  if (!key) return { ok: false, error: "no_key" };
  const signed = encoder.encode(`${parts[0]}.${parts[1]}`);
  const signature = b64urlDecode(parts[2]);
  if (!(await verifyJwtSig(alg, key, signed, signature))) return { ok: false, error: "bad_signature" };
  const issuers = typeof input.issuer === "string" ? [input.issuer] : input.issuer;
  if (!issuers.includes(payload.iss)) return { ok: false, error: "bad_iss" };
  const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
  if (!aud.includes(input.audience)) return { ok: false, error: "bad_aud" };
  if (payload.nonce !== input.nonce) return { ok: false, error: "bad_nonce" };
  if (typeof payload.exp !== "number" || payload.exp * 1000 <= input.now) return { ok: false, error: "expired" };
  return { ok: true, claims: payload };
}

export const defaultOidcVerifier: OidcVerifier = { verifyIdToken: verifyOidcIdToken };

export type JitRefusal = "email_invalid" | "domain_not_verified";

export class JitProvisionError extends Error {
  constructor(readonly code: JitRefusal) {
    super(code);
  }
}

export function emailInVerifiedDomain(cfg: Pick<OrgSsoConfig, "domain"> | null, email: string): boolean {
  const domain = cfg?.domain?.trim().toLowerCase();
  return Boolean(domain) && emailDomain(email) === domain;
}

export async function jitProvision(
  store: NeuronpoolStore,
  orgId: string,
  emailRaw: string,
  now: number,
): Promise<Account> {
  const parsed = normalizeEmail(emailRaw);
  if (!parsed.ok) throw new JitProvisionError("email_invalid");
  const cfg = await store.getOrgSsoConfig(orgId);
  if (!emailInVerifiedDomain(cfg, parsed.email)) throw new JitProvisionError("domain_not_verified");
  let account = await store.getAccountByEmail(parsed.email);
  if (!account) {
    account = await store.createAccount(parsed.email, SSO_UNUSABLE_PASSWORD, now);
  }
  const membership = await store.getOrgMembership(orgId, account.id);
  if (!membership) {
    if (!emailProven(account)) account = await endEarlierCredentials(store, account, now);
    await store.addOrgMember({ org_id: orgId, account_id: account.id, role: "member", created_at: now });
  }
  return account;
}

function emailProven(account: Pick<Account, "password_hash" | "google_sub">): boolean {
  return account.password_hash === SSO_UNUSABLE_PASSWORD || Boolean(account.google_sub);
}

export async function endEarlierCredentials(store: NeuronpoolStore, account: Account, now: number): Promise<Account> {
  const [keys, tokens] = await Promise.all([store.listApiKeys(account.id), store.listHostTokens(account.id)]);
  await Promise.all([
    store.deleteSessionsForAccount(account.id),
    ...keys.filter((key) => key.revoked_at == null).map((key) => store.revokeApiKey(key.id, account.id, now)),
    ...tokens.filter((token) => token.revoked_at == null).map((token) => store.revokeHostToken(token.id, account.id, now)),
  ]);
  return (await store.updateAccount(account.id, { password_hash: SSO_UNUSABLE_PASSWORD }, now)) ?? account;
}

export const SSO_LOGIN_ACTION = "org.sso.login";
export const SSO_PROOF_WINDOW_MS = 15 * 60 * 1000;

export function ssoDomainToken(orgId: string, domain: string): string {
  return bytesToHex(sha256(encoder.encode(`sso-domain:${orgId}:${domain}`))).slice(0, 32);
}

export async function orgEnforcesSso(
  store: NeuronpoolStore,
  account: Pick<Account, "id" | "email">,
): Promise<OrgSsoConfig | null> {
  const domain = emailDomain(account.email);
  const cfg = domain ? await store.getOrgSsoConfigByDomain(domain) : null;
  if (!cfg || cfg.enforced !== 1 || !emailInVerifiedDomain(cfg, account.email)) return null;
  return (await store.getOrgMembership(cfg.org_id, account.id))?.role === "owner" ? null : cfg;
}

export function newSsoState(orgId: string, now: number): SsoState {
  return {
    id: randomId(),
    org_id: orgId,
    nonce: randomUrlSafe(16),
    code_verifier: randomUrlSafe(32),
    expires_at: now + SSO_STATE_TTL_MS,
    created_at: now,
  };
}

export function newSsoTicket(orgId: string, requestId: string, email: string, next: string | null, now: number): SsoTicket {
  return { id: randomUrlSafe(24), org_id: orgId, request_id: requestId, email, next, expires_at: now + SSO_STATE_TTL_MS };
}

const SSO_ATTEMPT = "neuronpool_sso_";

export type SsoAttempt = "first" | "again";

export function ssoAttemptCookie(id: string, attempt: SsoAttempt | null, secure: boolean): string {
  const bits = [`${SSO_ATTEMPT}${id}=${attempt ?? ""}`, "Path=/sso", "HttpOnly", "SameSite=Lax", `Max-Age=${attempt ? SSO_STATE_TTL_MS / 1000 : 0}`];
  if (secure) bits.push("Secure");
  return bits.join("; ");
}

export function ssoAttempts(cookies: string | undefined): Map<string, SsoAttempt> {
  const found = new Map<string, SsoAttempt>();
  for (const part of (cookies ?? "").split(";")) {
    const [name = "", value = ""] = part.trim().split("=");
    if (name.startsWith(SSO_ATTEMPT) && (value === "first" || value === "again")) found.set(name.slice(SSO_ATTEMPT.length), value);
  }
  return found;
}

export type SamlVerifyInput = {
  xml: string;
  idpCertPem: string;
  audience: string;
  now: number;
};

export type SamlVerifyResult =
  | { ok: true; assertionId: string; requestId: string | null; email: string; nameId: string; notOnOrAfter: number | null }
  | { ok: false; error: string };

export type SamlVerifier = {
  verifyAssertion(input: SamlVerifyInput): Promise<SamlVerifyResult>;
};

function xmlUnescape(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function firstMatch(xml: string, re: RegExp): string | null {
  const m = xml.match(re);
  return m?.[1] ? xmlUnescape(m[1].trim()) : null;
}

function b64StdEncode(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function b64StdDecode(value: string): Uint8Array {
  const clean = value.replace(/\s+/g, "");
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function pemBodyDer(pem: string): Uint8Array {
  const body = pem.replace(/-----BEGIN [^-]+-----/g, "").replace(/-----END [^-]+-----/g, "").replace(/\s+/g, "");
  return b64StdDecode(body);
}

function derLen(buf: Uint8Array, i: number): { len: number; next: number } {
  const first = buf[i] ?? 0;
  if (first < 0x80) return { len: first, next: i + 1 };
  const n = first & 0x7f;
  let len = 0;
  for (let k = 1; k <= n; k++) len = (len << 8) | (buf[i + k] ?? 0);
  return { len, next: i + 1 + n };
}

function derTlv(buf: Uint8Array, i: number): { tag: number; start: number; end: number; valueStart: number } {
  const tag = buf[i] ?? 0;
  const { len, next } = derLen(buf, i + 1);
  return { tag, start: i, valueStart: next, end: next + len };
}

export function spkiFromCertificate(der: Uint8Array): Uint8Array {
  const cert = derTlv(der, 0);
  const tbs = derTlv(der, cert.valueStart);
  let offset = tbs.valueStart;
  if ((der[offset] ?? 0) === 0xa0) offset = derTlv(der, offset).end;
  for (let n = 0; n < 5; n++) offset = derTlv(der, offset).end;
  const spki = derTlv(der, offset);
  return der.subarray(spki.start, spki.end);
}

export type SamlHash = "SHA-256" | "SHA-384" | "SHA-512";

export async function importRsaPublicKey(pem: string, hash: SamlHash = "SHA-256"): Promise<CryptoKey> {
  let der = pemBodyDer(pem);
  if (/BEGIN CERTIFICATE/i.test(pem)) der = spkiFromCertificate(der);
  return crypto.subtle.importKey("spki", der.slice().buffer as ArrayBuffer, { name: "RSASSA-PKCS1-v1_5", hash }, false, ["verify"]);
}

const SAML_ASSERTION_NS = "urn:oasis:names:tc:SAML:2.0:assertion";
const SAML_PROTOCOL_NS = "urn:oasis:names:tc:SAML:2.0:protocol";
const SAML_SUCCESS = "urn:oasis:names:tc:SAML:2.0:status:Success";
const DSIG_NS = "http://www.w3.org/2000/09/xmldsig#";
const EXC_C14N = "http://www.w3.org/2001/10/xml-exc-c14n#";
const ENVELOPED = "http://www.w3.org/2000/09/xmldsig#enveloped-signature";
const SAML_CLOCK_SKEW_MS = 2 * 60 * 1000;
const SAML_DIGESTS: Record<string, SamlHash> = {
  "http://www.w3.org/2001/04/xmlenc#sha256": "SHA-256",
  "http://www.w3.org/2001/04/xmldsig-more#sha384": "SHA-384",
  "http://www.w3.org/2001/04/xmlenc#sha512": "SHA-512",
};
const SAML_SIGNATURES: Record<string, SamlHash> = {
  "http://www.w3.org/2001/04/xmldsig-more#rsa-sha256": "SHA-256",
  "http://www.w3.org/2001/04/xmldsig-more#rsa-sha384": "SHA-384",
  "http://www.w3.org/2001/04/xmldsig-more#rsa-sha512": "SHA-512",
};

function inclusivePrefixes(method: XmlElement | null): string[] {
  const list = attrOf(onlyChild(method, EXC_C14N, "InclusiveNamespaces"), "PrefixList") ?? "";
  return list.split(/\s+/).filter(Boolean);
}

export async function verifySamlAssertion(input: SamlVerifyInput): Promise<SamlVerifyResult> {
  const refuse = (error: string): SamlVerifyResult => ({ ok: false, error });
  const root = parseXml(input.xml);
  if (!root || root.ns !== SAML_PROTOCOL_NS || root.local !== "Response") return refuse("malformed");
  const all = everyElement(root);
  const assertions = all.filter((el) => el.ns === SAML_ASSERTION_NS && (el.local === "Assertion" || el.local === "EncryptedAssertion"));
  const assertion = assertions[0];
  if (assertions.length !== 1 || !assertion || assertion.local !== "Assertion" || assertion.parent !== root) return refuse("malformed");
  const signatures = all.filter((el) => el.ns === DSIG_NS && el.local === "Signature");
  if (signatures.length === 0) return refuse("unsigned");
  if (signatures.some((sig) => sig.parent !== root && sig.parent !== assertion)) return refuse("malformed");
  const signature = signatures.find((sig) => sig.parent === assertion) ?? signatures[0]!;
  const target = signature.parent!;
  if (signatures.filter((sig) => sig.parent === target).length !== 1) return refuse("malformed");
  const id = attrOf(target, "ID");
  const assertionId = attrOf(assertion, "ID");
  if (!id || !assertionId || all.filter((el) => attrOf(el, "ID") === id).length !== 1) return refuse("malformed");

  const signedInfo = onlyChild(signature, DSIG_NS, "SignedInfo");
  const signatureValue = textOf(onlyChild(signature, DSIG_NS, "SignatureValue")).replace(/\s+/g, "");
  if (!signedInfo || !signatureValue) return refuse("unsigned");
  const reference = onlyChild(signedInfo, DSIG_NS, "Reference");
  if (!reference) return refuse("malformed");
  if (attrOf(reference, "URI") !== `#${id}`) return refuse("bad_reference");
  const transforms = childElements(onlyChild(reference, DSIG_NS, "Transforms"), DSIG_NS, "Transform");
  if (transforms.some((transform) => attrOf(transform, "Algorithm") !== ENVELOPED && attrOf(transform, "Algorithm") !== EXC_C14N)) return refuse("bad_alg");
  const canonicalMethod = onlyChild(signedInfo, DSIG_NS, "CanonicalizationMethod");
  const digestHash = SAML_DIGESTS[attrOf(onlyChild(reference, DSIG_NS, "DigestMethod"), "Algorithm") ?? ""];
  const signatureHash = SAML_SIGNATURES[attrOf(onlyChild(signedInfo, DSIG_NS, "SignatureMethod"), "Algorithm") ?? ""];
  if (!digestHash || !signatureHash || attrOf(canonicalMethod, "Algorithm") !== EXC_C14N) return refuse("bad_alg");

  const covered = canonicalXml(target, { without: signature, inclusive: transforms.flatMap(inclusivePrefixes) });
  const digest = b64StdEncode(new Uint8Array(await crypto.subtle.digest(digestHash, encoder.encode(covered))));
  if (digest !== textOf(onlyChild(reference, DSIG_NS, "DigestValue")).replace(/\s+/g, "")) return refuse("bad_digest");
  try {
    const key = await importRsaPublicKey(input.idpCertPem, signatureHash);
    const signed = encoder.encode(canonicalXml(signedInfo, { inclusive: inclusivePrefixes(canonicalMethod) }));
    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64StdDecode(signatureValue).buffer as ArrayBuffer, signed.buffer as ArrayBuffer);
    if (!ok) return refuse("bad_signature");
  } catch {
    return refuse("bad_signature");
  }

  const status = onlyChild(onlyChild(root, SAML_PROTOCOL_NS, "Status"), SAML_PROTOCOL_NS, "StatusCode");
  if (status && attrOf(status, "Value") !== SAML_SUCCESS) return refuse("malformed");
  const subject = onlyChild(assertion, SAML_ASSERTION_NS, "Subject");
  const nameId = textOf(onlyChild(subject, SAML_ASSERTION_NS, "NameID")).trim();
  const conditions = onlyChild(assertion, SAML_ASSERTION_NS, "Conditions");
  if (!nameId || !conditions) return refuse("malformed");
  const audiences = childElements(conditions, SAML_ASSERTION_NS, "AudienceRestriction").flatMap((restriction) => childElements(restriction, SAML_ASSERTION_NS, "Audience").map((el) => textOf(el).trim()));
  if (!audiences.includes(input.audience)) return refuse("bad_audience");
  const confirmation = onlyChild(onlyChild(subject, SAML_ASSERTION_NS, "SubjectConfirmation"), SAML_ASSERTION_NS, "SubjectConfirmationData");
  const notOnOrAfter = Date.parse(attrOf(conditions, "NotOnOrAfter") ?? attrOf(confirmation, "NotOnOrAfter") ?? "");
  const notBefore = Date.parse(attrOf(conditions, "NotBefore") ?? "");
  if (!Number.isFinite(notOnOrAfter) || input.now >= notOnOrAfter) return refuse("expired");
  if (Number.isFinite(notBefore) && input.now + SAML_CLOCK_SKEW_MS < notBefore) return refuse("expired");

  const named = normalizeEmail(nameId);
  const attributes = childElements(assertion, SAML_ASSERTION_NS, "AttributeStatement").flatMap((statement) => childElements(statement, SAML_ASSERTION_NS, "Attribute"));
  const emailAttribute = attributes.find((attribute) => /^(email|mail)$|emailaddress$/i.test(attrOf(attribute, "Name") ?? ""));
  const listed = normalizeEmail(textOf(childElements(emailAttribute ?? null, SAML_ASSERTION_NS, "AttributeValue")[0] ?? null).trim());
  const email = named.ok ? named.email : listed.ok ? listed.email : null;
  if (!email) return refuse("email_required");
  const answers = [attrOf(confirmation, "InResponseTo"), attrOf(root, "InResponseTo")].filter((id): id is string => Boolean(id));
  if (new Set(answers).size > 1) return refuse("malformed");
  return { ok: true, assertionId, requestId: answers[0] ?? null, email, nameId, notOnOrAfter };
}

export const defaultSamlVerifier: SamlVerifier = { verifyAssertion: verifySamlAssertion };

export function samlSpEntityId(appUrl: string, orgSlug: string): string {
  return `${appUrl.replace(/\/+$/, "")}/sso/${orgSlug}/saml/metadata`;
}

export function samlAcsUrl(appUrl: string, orgSlug: string): string {
  return `${appUrl.replace(/\/+$/, "")}/sso/${orgSlug}/saml/acs`;
}

export function samlSpMetadataXml(appUrl: string, orgSlug: string): string {
  const entity = samlSpEntityId(appUrl, orgSlug);
  const acs = samlAcsUrl(appUrl, orgSlug);
  return `<?xml version="1.0" encoding="UTF-8"?>
<EntityDescriptor entityID="${entity}" xmlns="urn:oasis:names:tc:SAML:2.0:metadata">
  <SPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol" AuthnRequestsSigned="false" WantAssertionsSigned="true">
    <NameIDFormat>urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress</NameIDFormat>
    <AssertionConsumerService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="${acs}" index="0" isDefault="true"/>
  </SPSSODescriptor>
</EntityDescriptor>`;
}

export function idpSsoUrl(cfg: Pick<OrgSsoConfig, "idp_metadata_xml" | "issuer">): string | null {
  const meta = cfg.idp_metadata_xml ?? "";
  const fromMeta = firstMatch(
    meta,
    /<(?:[\w]+:)?SingleSignOnService\b[^>]*Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect"[^>]*Location="([^"]+)"/,
  ) ?? firstMatch(meta, /<(?:[\w]+:)?SingleSignOnService\b[^>]*Location="([^"]+)"[^>]*Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect"/);
  const address = fromMeta?.replaceAll("&amp;", "&") ?? cfg.issuer ?? "";
  return URL.canParse(address) && /^https?:$/.test(new URL(address).protocol) ? address : null;
}

export async function deflateRaw(data: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([new Uint8Array(data)]).stream().pipeThrough(new CompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function buildSamlAuthnRequest(opts: {
  id: string;
  now: number;
  destination: string;
  acs: string;
  issuer: string;
}): Promise<string> {
  const instant = new Date(opts.now).toISOString();
  const xml = `<samlp:AuthnRequest xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="${opts.id}" Version="2.0" IssueInstant="${instant}" Destination="${opts.destination}" AssertionConsumerServiceURL="${opts.acs}" ProtocolBinding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST"><saml:Issuer>${opts.issuer}</saml:Issuer></samlp:AuthnRequest>`;
  const deflated = await deflateRaw(encoder.encode(xml));
  return b64StdEncode(deflated);
}

export function decodeSamlResponseB64(raw: string): string | null {
  try {
    return decoder.decode(b64StdDecode(raw));
  } catch {
    return null;
  }
}
