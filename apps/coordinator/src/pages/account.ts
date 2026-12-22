import { renderPage } from "@/document";
import Auth from "@/pages/auth";
import Password, { type PasswordProps } from "@/pages/password";
import { PASSWORD_MIN_LENGTH } from "../crypto";
import { onOurSite } from "../site-address";
import { flashCopy } from "./html";

const AUTH_NEXT_MAX = 200;

export function safeAuthNext(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const value = raw.trim();
  if (value.length < 2 || value.length > AUTH_NEXT_MAX) return null;
  if (!value.startsWith("/") || value.startsWith("//") || value.startsWith("/\\")) return null;
  if (value.includes("..") || value.includes("\\") || value.includes("://") || value.includes("//")) return null;
  if (value.includes("#") || /[\s\0\r\n]/.test(value)) return null;
  const [path = "", ...query] = value.split("?");
  if (/[^A-Za-z0-9/_.-]/.test(path) || query.length > 1) return null;
  if (!/^(?:[A-Za-z0-9/_=.&+-]|%[0-9A-Fa-f]{2})*$/.test(query[0] ?? "") || /%(?:0|1|5c|7f)/i.test(query[0] ?? "")) return null;
  const allowed =
    path === "/device" ||
    path === "/playground" ||
    path === "/cli" ||
    path === "/docs" ||
    path === "/pricing" ||
    path === "/models" ||
    path === "/security" ||
    path.startsWith("/docs/") ||
    path.startsWith("/security/") ||
    path === "/status" ||
    path === "/verify" ||
    path === "/benchmarks" ||
    path === "/privacy" ||
    path === "/terms" ||
    path === "/retention" ||
    path === "/usdc/onramp" ||
    path === "/org/pilot" ||
    path === "/org/settings" ||
    path === "/org/members" ||
    path === "/org/sso" ||
    path === "/org/scim" ||
    path === "/org/edr" ||
    path === "/org/policy" ||
    path === "/org/models" ||
    path === "/org/audit" ||
    path === "/dashboard" ||
    path.startsWith("/dashboard/") ||
    path.startsWith("/join/") ||
    path.startsWith("/pools/");
  if (!allowed) return null;
  if (path === "/join/" || path === "/pools/" || path === "/dashboard/") return null;
  if ((path.startsWith("/join/") || path.startsWith("/pools/")) && path.slice(path.indexOf("/", 1) + 1).includes("/")) {
    return null;
  }
  return value;
}

export function loginRedirect(next?: string | null): string {
  const dest = safeAuthNext(next);
  return dest ? `/login?next=${encodeURIComponent(dest)}` : "/login";
}

export function ssoStartPath(slug: string, nextRaw?: string | null): string {
  const base = `/sso/${encodeURIComponent(slug)}/start`;
  const next = safeAuthNext(nextRaw);
  return next ? `${base}?next=${encodeURIComponent(next)}` : base;
}

export function authForm(
  kind: "signup" | "login",
  error?: string,
  nextRaw?: string,
  emailRaw?: string,
  offers: { google?: boolean; forgot?: boolean; terms?: boolean } = {},
): string {
  const next = safeAuthNext(nextRaw) ?? undefined;
  const reason = next?.startsWith("/join/") ? "invite" : next === "/device" || next?.startsWith("/device?") ? "device" : undefined;
  return renderPage(
    "auth",
    Auth,
    { kind, error: error ? flashCopy(error) : undefined, email: emailRaw?.trim() || undefined, next, reason, passwordMin: PASSWORD_MIN_LENGTH, google: offers.google ?? false, forgot: offers.forgot ?? false, terms: offers.terms ?? true },
    {
      title: kind === "signup" ? "Create Account" : "Sign In",
      description: kind === "signup" ? "Create a NeuronPool account and start a pool." : "Sign in to NeuronPool.",
      index: true,
      hosted: onOurSite(),
    },
  );
}

export function passwordPage(props: Omit<PasswordProps, "passwordMin" | "error"> & { error?: string }): string {
  const title = props.kind === "forgot" ? "Reset Password" : "New Password";
  return renderPage("password", Password, { ...props, error: props.error ? flashCopy(props.error) : undefined, passwordMin: PASSWORD_MIN_LENGTH }, { title, hosted: onOurSite() });
}
