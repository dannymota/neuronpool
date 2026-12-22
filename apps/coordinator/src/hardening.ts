import { MAX_EXAMPLE_BYTES } from "@neuronpool/shared";
import { APP_URL, SESSION_COOKIE } from "@neuronpool/shared";
import { parseCookie } from "./crypto";
import { messagePage } from "./pages/view";

export const MAX_REQUEST_BYTES = 512 * 1024;
export const MAX_UPLOAD_BYTES = 95 * 1024 * 1024;
export const MAX_SOUND_BYTES = 50 * 1024 * 1024;
export const MAX_ANSWER_BYTES = 24 * 1024 * 1024;
const ANSWER_PATH = /^\/v1\/host\/jobs\/[^/]+\/(push|complete)$/;
export const MAX_QUESTION_BYTES = 1_250_000;
export const MAX_MESSAGES = 2_048;

export function bodyLimit(method: string, path: string): number {
  const p = normalizePath(path);
  if (method.toUpperCase() === "PUT" && p.startsWith("/v1/host/")) return MAX_UPLOAD_BYTES;
  if (ANSWER_PATH.test(p)) return MAX_ANSWER_BYTES;
  if (p === "/v1/audio/transcriptions") return MAX_SOUND_BYTES;
  if (p === "/v1/trainings/examples") return MAX_EXAMPLE_BYTES + 1024;
  return isChatPath(p) ? MAX_QUESTION_BYTES : MAX_REQUEST_BYTES;
}

const MUTATING = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export type HardeningReject = {
  status: 413 | 403;
  body: { error: { message: string; type: string } };
};

export type HardeningInput = {
  method: string;
  path: string;
  url: string;
  appUrl: string;
  contentLength: string | undefined;
  origin: string | undefined;
  secFetchSite: string | undefined;
  cookie: string | undefined;
  host?: string;
};

export function messageCount(body: unknown): number {
  if (!body || typeof body !== "object") return 0;
  const rec = body as { messages?: unknown; input?: unknown };
  if (Array.isArray(rec.messages)) return rec.messages.length;
  if (Array.isArray(rec.input)) return rec.input.length;
  return 0;
}

export function isChatPath(path: string): boolean {
  const p = normalizePath(path);
  return p === "/v1/chat/completions" || p === "/v1/messages" || p === "/v1/completions" || p === "/v1/responses";
}

const SIGN_IN_PATHS = new Set(["/login", "/signup", "/auth/google", "/v1/auth/login", "/v1/auth/signup", "/forgot", "/reset"]);

export function isCookieMutationPath(method: string, path: string): boolean {
  if (!MUTATING.has(method.toUpperCase())) return false;
  const p = normalizePath(path);
  if (p === "/cashout" || p === "/api-keys" || p === "/host-tokens") return true;
  if (p === "/logout" || p === "/v1/auth/logout") return true;
  if (SIGN_IN_PATHS.has(p)) return true;
  if (p === "/checkout" || p === "/v1/checkout" || p === "/connect/onboard") return true;
  if (p === "/v1/billing/invoice") return true;
  if (p === "/device/approve" || p === "/device/deny") return true;
  if (p === "/v1/api-keys" || p.startsWith("/v1/api-keys/")) return true;
  if (p === "/v1/host-tokens" || p.startsWith("/v1/host-tokens/")) return true;
  if (p === "/v1/account/delete" || p.startsWith("/v1/account/")) return true;
  if (p === "/v1/pools" || p.startsWith("/v1/pools/")) return true;
  if (p === "/pools" || p.startsWith("/pools/")) return true;
  if (p === "/usdc-payout" || p === "/auto-payout") return true;
  if (p.startsWith("/join/")) return true;
  if (p === "/org" || p.startsWith("/org/")) return true;
  if (p === "/v1/orgs" || p.startsWith("/v1/orgs/")) return true;
  if (p.startsWith("/v1/referral/")) return true;
  if (p.startsWith("/v1/hosts/")) return true;
  if (p === "/v1/trainings" || p.startsWith("/v1/trainings/")) return true;
  return false;
}

export function hasSessionCookie(cookieHeader: string | undefined): boolean {
  return Boolean(parseCookie(cookieHeader ?? null, SESSION_COOKIE));
}

export function originOf(value: string): string | null {
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

export function isCrossSiteRequest(input: Pick<HardeningInput, "url" | "appUrl" | "origin" | "secFetchSite"> & { host?: string }): boolean {
  const site = (input.secFetchSite ?? "").trim().toLowerCase();
  if (site === "cross-site") return true;
  if (site === "same-origin" || site === "none") return false;
  const origin = (input.origin ?? "").trim();
  if (!origin) return false;
  if (origin === "null") return true;
  const incoming = originOf(origin);
  if (!incoming) return true;
  const allowed = new Set<string>();
  const reqOrigin = originOf(input.url);
  const appOrigin = originOf(input.appUrl);
  if (reqOrigin) allowed.add(reqOrigin);
  if (appOrigin) allowed.add(appOrigin);
  if (allowed.has(incoming)) return false;
  const host = (input.host ?? "").trim().toLowerCase();
  return site === "same-site" || !host || new URL(incoming).host.toLowerCase() !== host;
}

export function inspectRequest(input: HardeningInput, body?: unknown): HardeningReject | null {
  const length = parseContentLength(input.contentLength);
  if (length != null && length > bodyLimit(input.method, input.path)) {
    return { status: 413, body: { error: { message: "payload_too_large", type: "invalid_request_error" } } };
  }
  if (input.method.toUpperCase() === "POST" && isChatPath(input.path) && messageCount(body) > MAX_MESSAGES) {
    return { status: 413, body: { error: { message: "too_many_messages", type: "invalid_request_error" } } };
  }
  if (
    (hasSessionCookie(input.cookie) || SIGN_IN_PATHS.has(normalizePath(input.path))) &&
    isCookieMutationPath(input.method, input.path) &&
    isCrossSiteRequest(input)
  ) {
    return { status: 403, body: { error: { message: "forbidden_origin", type: "invalid_request_error" } } };
  }
  return null;
}

async function bodyUpTo(body: ReadableStream<Uint8Array>, most: number): Promise<Uint8Array<ArrayBuffer> | null> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    size += chunk.byteLength;
    if (size > most) return null;
    chunks.push(chunk);
  }
  return new Uint8Array(await new Blob(chunks as BlobPart[]).arrayBuffer());
}

export async function rejectHardenedRequest(c: {
  env: { APP_URL?: string };
  req: {
    method: string;
    path: string;
    url: string;
    header: (name: string) => string | undefined;
    raw: Request;
  };
  json: (body: unknown, status: 403 | 413) => Response;
}): Promise<Response | null> {
  const input: HardeningInput = {
    method: c.req.method,
    path: c.req.path,
    url: c.req.url,
    appUrl: c.env.APP_URL ?? "",
    contentLength: c.req.header("content-length"),
    origin: c.req.header("origin"),
    secFetchSite: c.req.header("sec-fetch-site"),
    cookie: c.req.header("cookie"),
    host: c.req.header("host"),
  };
  const early = inspectRequest(input);
  if (early?.body.error.message === "forbidden_origin" && (c.req.header("accept") ?? "").includes("text/html")) {
    return new Response(
      messagePage({
        title: "Wrong Address",
        text: `This site is set up for ${c.env.APP_URL || "another address"}. Open it there, or set APP_URL to the address you are using.`,
        href: c.env.APP_URL || "/",
        label: "Go there",
      }),
      { status: 403, headers: { "Content-Type": "text/html; charset=utf-8" } },
    );
  }
  if (early) return c.json(early.body, early.status);

  const tooLarge = () => c.json({ error: { message: "payload_too_large", type: "invalid_request_error" } }, 413);
  const uploads = input.method.toUpperCase() === "PUT" && normalizePath(input.path).startsWith("/v1/host/");
  if (c.req.raw.body && input.contentLength === undefined && !uploads) {
    const bytes = await bodyUpTo(c.req.raw.body, bodyLimit(input.method, input.path));
    if (!bytes) return tooLarge();
    c.req.raw = new Request(c.req.raw, { body: bytes });
  }

  let body: unknown;
  if (input.method.toUpperCase() === "POST" && isChatPath(input.path)) {
    body = await c.req.raw
      .clone()
      .json()
      .catch(() => undefined);
  }
  const late = inspectRequest(input, body);
  if (late) return c.json(late.body, late.status);
  return null;
}

export const HSTS_MAX_AGE_SECONDS = 365 * 24 * 60 * 60;

export const SECURITY_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "strict-origin-when-cross-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
});

export const HSTS_HEADER_VALUE = `max-age=${HSTS_MAX_AGE_SECONDS}`;

export function isHttpsAppUrl(appUrl: string | undefined): boolean {
  return (appUrl ?? "").trim().toLowerCase().startsWith("https://");
}

export function securityHeaders(appUrl: string | undefined): Record<string, string> {
  const headers: Record<string, string> = { ...SECURITY_HEADERS };
  if (isHttpsAppUrl(appUrl)) headers["Strict-Transport-Security"] = appUrl!.trim().replace(/\/$/, "") === APP_URL ? `${HSTS_HEADER_VALUE}; includeSubDomains` : HSTS_HEADER_VALUE;
  return headers;
}

export function applySecurityHeaders(res: Response, appUrl: string | undefined): Response {
  const headers = securityHeaders(appUrl);
  try {
    for (const [name, value] of Object.entries(headers)) res.headers.set(name, value);
    return res;
  } catch {
    const copy = new Response(res.body, res);
    for (const [name, value] of Object.entries(headers)) copy.headers.set(name, value);
    return copy;
  }
}

function normalizePath(path: string): string {
  if (path.length > 1 && path.endsWith("/")) return path.slice(0, -1);
  return path || "/";
}

function parseContentLength(header: string | undefined): number | null {
  if (header == null || header === "") return null;
  const n = Number(header);
  if (!Number.isFinite(n) || n < 0) return null;
  return n;
}
