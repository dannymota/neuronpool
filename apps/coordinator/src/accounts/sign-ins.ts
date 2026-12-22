import { SESSION_COOKIE } from "@neuronpool/shared";
import { hashPassword, parseCookie, PASSWORD_MIN_LENGTH, sha256Hex, verifyPassword } from "../crypto";
import { isAirGapped } from "../env";
import { deliverEmail, emailTransport, type NotifyEnv } from "../notifications/notify";
import { passwordResetTemplate } from "../notifications/templates/password_reset";
import type { NeuronpoolStore } from "../storage/store";
import type { Account, Session } from "../types";
import { emailDomain, orgEnforcesSso, randomUrlSafe, SSO_UNUSABLE_PASSWORD } from "./sso";

const DAY_MS = 24 * 60 * 60 * 1000;
export const SESSION_TTL_MS = 30 * DAY_MS;
export const SESSION_LONGEST_MS = 365 * DAY_MS;
export const RESET_TTL_MS = 60 * 60 * 1000;
const SIGN_INS_SHOWN = 20;

const BROWSERS: ReadonlyArray<[RegExp, string]> = [
  [/\bEdgA?\//, "Edge"],
  [/\bOPR\//, "Opera"],
  [/\b(?:Firefox|FxiOS)\//, "Firefox"],
  [/\b(?:Chrome|CriOS)\//, "Chrome"],
  [/\bSafari\//, "Safari"],
];
const DEVICES: ReadonlyArray<[RegExp, string]> = [
  [/\biPhone\b/, "iPhone"],
  [/\biPad\b/, "iPad"],
  [/\bAndroid\b/, "Android"],
  [/\bWindows\b/, "Windows"],
  [/\bCrOS\b/, "ChromeOS"],
  [/\bMacintosh\b/, "Mac"],
  [/\bLinux\b/, "Linux"],
];

export function browserName(agent: string | undefined): string | null {
  const named = (list: ReadonlyArray<[RegExp, string]>) => list.find(([pattern]) => pattern.test(agent ?? ""))?.[1];
  const [browser, device] = [named(BROWSERS), named(DEVICES)];
  return browser && device ? `${browser} on ${device}` : (browser ?? device ?? null);
}

export function renewal(session: Session, now: number): number | null {
  if (now - (session.used_at ?? session.created_at) < DAY_MS) return null;
  return session.renews === 1 ? Math.max(session.expires_at, Math.min(now + SESSION_TTL_MS, session.created_at + SESSION_LONGEST_MS)) : session.expires_at;
}

export const hasPassword = (account: Pick<Account, "password_hash">): boolean => !account.password_hash.endsWith("$unusable");

export async function mustUseCompanySignIn(store: NeuronpoolStore, email: string, account: Account | null): Promise<boolean> {
  if (account?.password_hash === SSO_UNUSABLE_PASSWORD) return true;
  const domain = emailDomain(email);
  const company = domain ? await store.getOrgSsoConfigByDomain(domain) : null;
  return company?.enforced === 1;
}

export type SignIn = { id: string; browser: string | null; created_at: number; last_used_at: number; current: boolean };

export async function signInsOf(store: NeuronpoolStore, accountId: string, cookie: string | undefined, now: number): Promise<SignIn[]> {
  const token = parseCookie(cookie ?? null, SESSION_COOKIE);
  const [rows, mine] = await Promise.all([store.listSessions(accountId, now, SIGN_INS_SHOWN), token ? sha256Hex(token) : null]);
  return rows
    .map((row) => ({ id: row.id, browser: row.browser ?? null, created_at: row.created_at, last_used_at: row.used_at ?? row.created_at, current: row.id === mine }))
    .sort((a, b) => Number(b.current) - Number(a.current));
}

export type PasswordProblem = "password_short" | "wrong_password" | "no_password" | "sso_required";

export async function changePassword(store: NeuronpoolStore, account: Account, given: { current: string; next: string }, token: string | null, now: number): Promise<PasswordProblem | null> {
  if (await orgEnforcesSso(store, account)) return "sso_required";
  if (!hasPassword(account)) return "no_password";
  if (!(await verifyPassword(given.current, account.password_hash))) return "wrong_password";
  return setPassword(store, account.id, given.next, token, now);
}

async function setPassword(store: NeuronpoolStore, accountId: string, password: string, keep: string | null, now: number): Promise<PasswordProblem | null> {
  if (password.length < PASSWORD_MIN_LENGTH) return "password_short";
  await store.updateAccount(accountId, { password_hash: await hashPassword(password) }, now);
  await Promise.all([store.endOtherSessions(accountId, keep), store.endPasswordResets(accountId)]);
  return null;
}

export const resetsByEmail = (env: NotifyEnv): boolean => emailTransport(env) !== null && !isAirGapped(env);

export async function sendReset(store: NeuronpoolStore, env: NotifyEnv, email: string, now: number, fetchFn?: typeof fetch): Promise<void> {
  const account = await store.getAccountByEmail(email);
  if (!account || account.deletion_requested_at != null || (await orgEnforcesSso(store, account))) return;
  const token = randomUrlSafe(32);
  await store.putPasswordReset({ id: token, account_id: account.id, expires_at: now + RESET_TTL_MS, created_at: now });
  const link = `${(env.APP_URL ?? "").replace(/\/+$/, "")}/reset?token=${token}`;
  await deliverEmail(env, { to: account.email, ...passwordResetTemplate({ link }) }, fetchFn);
}

export async function finishReset(store: NeuronpoolStore, token: string, password: string, now: number): Promise<"password_short" | "reset_expired" | null> {
  if (password.length < PASSWORD_MIN_LENGTH) return "password_short";
  const reset = await store.takePasswordReset(token, now);
  const account = reset ? await store.getAccountById(reset.account_id) : null;
  if (!account || account.deletion_requested_at != null || (await orgEnforcesSso(store, account))) return "reset_expired";
  await setPassword(store, account.id, password, null, now);
  return null;
}
