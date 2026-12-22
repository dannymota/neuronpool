import { computerName } from "../hosts/name";
import { eachAlone } from "../cron";
import { OUTSIDE_WAIT_MS } from "../outside";
import { hmacSha256Hex, timingSafeEqualHex } from "../crypto";
import { parseMailbox } from "./email";
import { isAirGapped, isEgressAllowed } from "../env";
import { log } from "../log";
import { challengeFailedTemplate } from "./templates/challenge_failed";
import { type SilentComputer, hostOfflineTemplate } from "./templates/host_offline";
import { orgAddedTemplate } from "./templates/org_added";
import { payoutReturnedTemplate } from "./templates/payout_returned";
import { payoutSentTemplate } from "./templates/payout_sent";
import { quarantineTemplate } from "./templates/quarantine";
import { type EndedTraining, trainingEndedTemplate } from "./templates/training_ended";
import type { NotifyTemplate } from "./templates/types";
import type { NeuronpoolStore } from "../storage/store";
import type { Account, Bindings, Host, HostChallenge } from "../types";
import { messagePage } from "../pages/view";

export const NOTIFY_EMAIL_PATH = "/v1/account/notify-email";

export { parseMailbox } from "./email";

export const RESEND_API_URL = "https://api.resend.com/emails";
export const HOST_OFFLINE_SILENT_MS = 60 * 60 * 1000;
export const HOST_OFFLINE_LOOKBACK_MS = 24 * 60 * 60 * 1000;
export const HOST_OFFLINE_QUIET_MS = 7 * 24 * 60 * 60 * 1000;
const OFFLINE_NOTICES_AT_ONCE = 500;
const TRAINING_NOTICE_WINDOW_MS = 60 * 60 * 1000;
const TRAINING_NOTICES_AT_ONCE = 100;
export const CHALLENGE_FAIL_NOTIFY_STREAK = 3;

export type NotifyKind = "quarantine" | "challenge_failed" | "host_offline" | "payout_sent" | "payout_returned" | "training_done" | "training_failed" | "org_added";

export type NotifyKv = {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
};

export type NotifyEnv = Pick<
  Bindings,
  | "AIR_GAPPED"
  | "APP_URL"
  | "EMAIL"
  | "RESEND_API_KEY"
  | "NOTIFY_UNSUBSCRIBE_SECRET"
  | "NOTIFY_FROM"
  | "COORDINATOR_SIGNING_KEY"
>;

export type EmailTransport = "cloudflare" | "resend";

export function emailTransport(env: Pick<NotifyEnv, "EMAIL" | "RESEND_API_KEY" | "NOTIFY_FROM">): EmailTransport | null {
  if (!env.NOTIFY_FROM?.trim()) return null;
  if (env.RESEND_API_KEY?.trim()) return "resend";
  if (env.EMAIL) return "cloudflare";
  return null;
}

export type NotifyData = {
  host_id?: string;
  hostname?: string | null;
  model?: string;
  amount_microusd?: number;
  at?: number;
  computers?: readonly SilentComputer[];
  dedupe_id?: string;
  earnings_url?: string;
  training?: EndedTraining;
  org?: { id: string; name: string };
  by?: string;
};

export type SendEmailDeps = {
  env: NotifyEnv;
  now: number;
  kv?: NotifyKv | null;
  fetch?: typeof fetch;
};

export type SendEmailResult = {
  sent: boolean;
  skipped?: "disabled" | "air_gapped" | "unconfigured" | "deduped" | "no_template" | "http_error";
};

export type NotifyTickDeps = {
  store: NeuronpoolStore;
  now: number;
  env: NotifyEnv;
  kv?: NotifyKv | null;
  fetch?: typeof fetch;
};

function firstModel(modelsJson?: string | null): string | undefined {
  try {
    const parsed = JSON.parse(modelsJson ?? "[]");
    return Array.isArray(parsed) && typeof parsed[0] === "string" ? parsed[0] : undefined;
  } catch {
    return undefined;
  }
}

function unsubscribeSecret(env: NotifyEnv): string | null {
  const explicit = env.NOTIFY_UNSUBSCRIBE_SECRET?.trim();
  if (explicit) return explicit;
  const seed = env.COORDINATOR_SIGNING_KEY?.trim();
  return seed ? `neuronpool-notify-unsub:${seed}` : null;
}

export async function signUnsubscribeToken(accountId: string, env: NotifyEnv): Promise<string | null> {
  const secret = unsubscribeSecret(env);
  if (!secret) return null;
  const mac = await hmacSha256Hex(secret, `notify-unsub:${accountId}`);
  return `${accountId}.${mac}`;
}

export async function verifyUnsubscribeToken(
  token: string,
  env: NotifyEnv,
): Promise<{ ok: true; accountId: string } | { ok: false }> {
  const trimmed = token.trim();
  const dot = trimmed.lastIndexOf(".");
  if (dot <= 0 || dot === trimmed.length - 1) return { ok: false };
  const accountId = trimmed.slice(0, dot);
  const mac = trimmed.slice(dot + 1).toLowerCase();
  if (!accountId || !/^[0-9a-f]+$/i.test(mac)) return { ok: false };
  const secret = unsubscribeSecret(env);
  if (!secret) return { ok: false };
  const expected = await hmacSha256Hex(secret, `notify-unsub:${accountId}`);
  if (!timingSafeEqualHex(mac, expected)) return { ok: false };
  return { ok: true, accountId };
}

export function unsubscribeUrl(token: string | null, env: NotifyEnv): string {
  const origin = (env.APP_URL ?? "").replace(/\/$/, "");
  return token ? `${origin}/notify/unsubscribe?token=${encodeURIComponent(token)}` : `${origin}/dashboard/settings`;
}

function oneClick(token: string, env: NotifyEnv): Record<string, string> {
  return { "List-Unsubscribe": `<${unsubscribeUrl(token, env)}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" };
}

export function notifyDedupeKey(kind: Exclude<NotifyKind, "host_offline">, accountId: string, data: NotifyData): string {
  if (kind === "payout_sent" || kind === "payout_returned" || kind === "training_done" || kind === "training_failed" || kind === "org_added") return `notify:${kind}:${data.dedupe_id ?? accountId}`;
  const host = data.host_id ?? accountId;
  if (kind === "challenge_failed") return `notify:challenge_failed:${host}:${data.dedupe_id ?? "streak"}`;
  return `notify:${kind}:${host}`;
}

export function renderNotifyTemplate(
  kind: NotifyKind,
  data: NotifyData,
  unsubscribe: string,
): NotifyTemplate | null {
  const at = data.at ?? 0;
  if (kind === "quarantine" && data.host_id) {
    return quarantineTemplate({
      host_id: data.host_id,
      hostname: data.hostname,
      model: data.model,
      canceled_microusd: data.amount_microusd,
      at,
      unsubscribe_url: unsubscribe,
    });
  }
  if (kind === "challenge_failed" && data.host_id) {
    return challengeFailedTemplate({
      host_id: data.host_id,
      hostname: data.hostname,
      at,
      unsubscribe_url: unsubscribe,
    });
  }
  if (kind === "host_offline" && data.computers?.length) return hostOfflineTemplate({ computers: data.computers, unsubscribe_url: unsubscribe });
  if (kind === "payout_sent" && data.amount_microusd != null) {
    return payoutSentTemplate({ amount_microusd: data.amount_microusd, at, unsubscribe_url: unsubscribe });
  }
  if (kind === "payout_returned" && data.amount_microusd != null) {
    return payoutReturnedTemplate({ amount_microusd: data.amount_microusd, earnings_url: data.earnings_url ?? "", unsubscribe_url: unsubscribe });
  }
  if ((kind === "training_done" || kind === "training_failed") && data.training) return trainingEndedTemplate({ training: data.training, done: kind === "training_done", unsubscribe_url: unsubscribe });
  if (kind === "org_added" && data.org && data.by) return orgAddedTemplate({ org: data.org, by: data.by, unsubscribe_url: unsubscribe });
  return null;
}

export type OutboundEmail = { to: string; subject: string; text: string; html?: string; headers?: Record<string, string> };

export type DeliverEmailResult =
  | { ok: true; transport: EmailTransport }
  | { ok: false; transport: EmailTransport | null; error: string };

export async function deliverEmail(
  env: NotifyEnv,
  message: OutboundEmail,
  fetchFn?: typeof fetch,
): Promise<DeliverEmailResult> {
  if (isAirGapped(env)) return { ok: false, transport: null, error: "air_gapped" };
  const transport = emailTransport(env);
  if (!transport) return { ok: false, transport: null, error: "unconfigured" };
  if (transport === "resend" && !isEgressAllowed(env, RESEND_API_URL)) {
    return { ok: false, transport, error: "air_gapped" };
  }
  const from = env.NOTIFY_FROM!.trim();
  const more = { ...(message.html ? { html: message.html } : {}), ...(message.headers ? { headers: message.headers } : {}) };
  try {
    if (transport === "cloudflare") {
      await env.EMAIL!.send({
        from: parseMailbox(from),
        to: message.to,
        subject: message.subject,
        text: message.text,
        ...more,
      });
    } else {
      const res = await (fetchFn ?? (globalThis.fetch as typeof fetch))(RESEND_API_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.RESEND_API_KEY!.trim()}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ from, to: [message.to], subject: message.subject, text: message.text, ...more }),
        signal: AbortSignal.timeout(OUTSIDE_WAIT_MS),
      });
      if (!res.ok) return { ok: false, transport, error: `resend_http_${res.status}` };
    }
    return { ok: true, transport };
  } catch (err) {
    const detail = err instanceof Error && err.message ? err.message : "send_failed";
    return { ok: false, transport, error: detail.slice(0, 200) };
  }
}

export async function sendEmail(
  kind: NotifyKind,
  account: Account,
  data: NotifyData,
  deps: SendEmailDeps,
): Promise<SendEmailResult> {
  if ((account.notify_email ?? 1) === 0 || account.deletion_requested_at != null) return { sent: false, skipped: "disabled" };
  if (isAirGapped(deps.env)) return { sent: false, skipped: "air_gapped" };
  const transport = emailTransport(deps.env);
  if (!transport) return { sent: false, skipped: "unconfigured" };
  if (transport === "resend" && !isEgressAllowed(deps.env, RESEND_API_URL)) {
    return { sent: false, skipped: "air_gapped" };
  }

  const key = kind === "host_offline" ? null : notifyDedupeKey(kind, account.id, data);
  if (key && deps.kv && (await deps.kv.get(key))) return { sent: false, skipped: "deduped" };

  const token = await signUnsubscribeToken(account.id, deps.env);
  const tpl = renderNotifyTemplate(kind, { ...data, at: data.at ?? deps.now }, unsubscribeUrl(token, deps.env));
  if (!tpl) {
    log("warn", "notify.send", { account_id: account.id, host_id: data.host_id, condition: kind, status: "failed", error: "no_template" });
    return { sent: false, skipped: "no_template" };
  }

  const result = await deliverEmail(
    deps.env,
    { to: account.email, subject: tpl.subject, text: tpl.text, html: tpl.html, ...(token ? { headers: oneClick(token, deps.env) } : {}) },
    deps.fetch,
  );
  if (!result.ok) {
    log("warn", "notify.send", {
      account_id: account.id,
      host_id: data.host_id,
      condition: kind,
      status: "failed",
      transport,
      error: result.error,
    });
    return { sent: false, skipped: "http_error" };
  }

  if (key && deps.kv) await deps.kv.put(key, String(deps.now));
  log("info", "notify.send", {
    account_id: account.id,
    host_id: data.host_id,
    condition: kind,
    status: "sent",
    transport,
  });
  return { sent: true };
}

export function justQuarantined(prev: { quarantined?: number }, next: { quarantined?: number }): boolean {
  return (prev.quarantined ?? 0) !== 1 && next.quarantined === 1;
}

export async function notifyIfQuarantined(opts: {
  prev: { quarantined?: number };
  next: { quarantined?: number };
  host: Pick<Host, "id" | "account_id" | "hostname" | "models_json">;
  store: NeuronpoolStore;
  now: number;
  env?: NotifyEnv | null;
  kv?: NotifyKv | null;
  fetch?: typeof fetch;
  canceled_microusd?: number;
}): Promise<SendEmailResult | null> {
  if (!justQuarantined(opts.prev, opts.next) || !opts.env) return null;
  const account = await opts.store.getAccountById(opts.host.account_id);
  if (!account) return null;
  return sendEmail(
    "quarantine",
    account,
    { host_id: opts.host.id, hostname: computerName(opts.host), model: firstModel(opts.host.models_json), at: opts.now, amount_microusd: opts.canceled_microusd },
    { env: opts.env, now: opts.now, kv: opts.kv, fetch: opts.fetch },
  );
}

export function consecutiveChallengeFailures(challenges: HostChallenge[]): number {
  let n = 0;
  for (const c of challenges) {
    if (c.answered_at == null || c.ok == null) continue;
    if (c.ok === 0) n += 1;
    else break;
  }
  return n;
}

export async function notifyIfChallengeStreak(opts: {
  host: Pick<Host, "id" | "account_id" | "hostname">;
  store: NeuronpoolStore;
  now: number;
  env?: NotifyEnv | null;
  kv?: NotifyKv | null;
  fetch?: typeof fetch;
}): Promise<SendEmailResult | null> {
  if (!opts.env) return null;
  const recent = await opts.store.listRecentHostChallenges(opts.host.id, 10);
  const streak = consecutiveChallengeFailures(recent);
  if (streak !== CHALLENGE_FAIL_NOTIFY_STREAK) return null;
  const account = await opts.store.getAccountById(opts.host.account_id);
  if (!account) return null;
  const anchor = recent.find((c) => c.answered_at != null && c.ok === 0);
  return sendEmail(
    "challenge_failed",
    account,
    { host_id: opts.host.id, hostname: computerName(opts.host), at: opts.now, dedupe_id: anchor?.id },
    { env: opts.env, now: opts.now, kv: opts.kv, fetch: opts.fetch },
  );
}

export async function runHostOfflineNotifyTick(deps: NotifyTickDeps): Promise<{ considered: number; sent: number }> {
  if (!emailTransport(deps.env) || isAirGapped(deps.env)) return { considered: 0, sent: 0 };
  const silent = await deps.store.claimOfflineNotices({
    silentSince: deps.now - HOST_OFFLINE_SILENT_MS,
    seenSince: deps.now - HOST_OFFLINE_LOOKBACK_MS,
    toldBefore: deps.now - HOST_OFFLINE_QUIET_MS,
    now: deps.now,
    limit: OFFLINE_NOTICES_AT_ONCE,
  });
  const byOwner = new Map<string, Host[]>();
  for (const host of silent) byOwner.set(host.account_id, [...(byOwner.get(host.account_id) ?? []), host]);
  let sent = 0;
  await eachAlone("host_offline", [...byOwner].map(([id, hosts]) => ({ id, hosts })), async ({ id, hosts }) => {
    const told = await tellOwner(deps, id, hosts).catch(() => false);
    if (told) sent += 1;
    else await deps.store.releaseOfflineNotices(hosts.map((host) => host.id));
  }, (left) => deps.store.releaseOfflineNotices(left.flatMap(({ hosts }) => hosts.map((host) => host.id))));
  return { considered: silent.length, sent };
}

async function tellOwner(deps: NotifyTickDeps, accountId: string, hosts: Host[]): Promise<boolean> {
  const account = await deps.store.getAccountById(accountId);
  if (!account) return true;
  const computers = hosts.map((host) => ({ host_id: host.id, hostname: computerName(host), last_heartbeat_at: host.last_heartbeat_at ?? deps.now }));
  const result = await sendEmail("host_offline", account, { computers, at: deps.now }, { env: deps.env, now: deps.now, fetch: deps.fetch });
  return result.sent || result.skipped === "disabled";
}

export async function runTrainingEndedNotifyTick(deps: NotifyTickDeps): Promise<{ considered: number; sent: number }> {
  if (!emailTransport(deps.env) || isAirGapped(deps.env)) return { considered: 0, sent: 0 };
  const ended = await deps.store.listTrainingsEnded(deps.now - TRAINING_NOTICE_WINDOW_MS, TRAINING_NOTICES_AT_ONCE);
  let sent = 0;
  await eachAlone("training_ended", ended, async (training) => {
    const account = await deps.store.getAccountById(training.account_id);
    if (!account) return;
    const kind = training.status === "done" ? "training_done" : "training_failed";
    const result = await sendEmail(kind, account, { training: { name: training.name, error: training.error }, at: deps.now, dedupe_id: training.id }, { env: deps.env, now: deps.now, kv: deps.kv, fetch: deps.fetch });
    if (result.sent) sent += 1;
  });
  return { considered: ended.length, sent };
}

export async function notifyOrgAdded(opts: { account: Account; org: { id: string; name: string }; by: string; now: number; env: NotifyEnv; kv?: NotifyKv | null; fetch?: typeof fetch }): Promise<SendEmailResult> {
  return sendEmail(
    "org_added",
    opts.account,
    { org: opts.org, by: opts.by, at: opts.now, dedupe_id: `${opts.org.id}:${opts.account.id}:${opts.now}` },
    { env: opts.env, now: opts.now, kv: opts.kv, fetch: opts.fetch },
  );
}

export async function notifyPayoutSent(opts: {
  account: Account;
  amount_microusd: number;
  now: number;
  env?: NotifyEnv | null;
  kv?: NotifyKv | null;
  fetch?: typeof fetch;
  dedupe_id?: string;
}): Promise<SendEmailResult | null> {
  if (!opts.env) return null;
  return sendEmail(
    "payout_sent",
    opts.account,
    { amount_microusd: opts.amount_microusd, at: opts.now, dedupe_id: opts.dedupe_id },
    { env: opts.env, now: opts.now, kv: opts.kv, fetch: opts.fetch },
  );
}

export async function notifyPayoutReturned(opts: {
  account: Account;
  amount_microusd: number;
  now: number;
  env?: NotifyEnv | null;
  kv?: NotifyKv | null;
  fetch?: typeof fetch;
  dedupe_id?: string;
}): Promise<SendEmailResult | null> {
  if (!opts.env) return null;
  return sendEmail(
    "payout_returned",
    opts.account,
    { amount_microusd: opts.amount_microusd, at: opts.now, dedupe_id: opts.dedupe_id, earnings_url: `${(opts.env.APP_URL ?? "").replace(/\/$/, "")}/dashboard/earnings` },
    { env: opts.env, now: opts.now, kv: opts.kv, fetch: opts.fetch },
  );
}

export function askUnsubscribeHtml(token: string, owner: { email: string } | null = null): string {
  return messagePage({
    title: "Turn Emails Off",
    text: "Stops emails about computers, trainings, organizations and payouts.",
    href: "/",
    label: "Keep emails",
    user: owner,
    form: { action: `/notify/unsubscribe?token=${encodeURIComponent(token)}`, fields: {}, label: "Turn emails off" },
  });
}

export function unsubscribeHtml(ok: boolean, owner: { email: string } | null = null): string {
  if (!ok) {
    return messagePage({ title: "Link Not Working", text: "Use a newer email’s link, or turn emails off in Settings.", href: "/dashboard/settings", label: "Open settings" });
  }
  return messagePage({
    title: "Emails Off",
    text: "No more emails about computers or payouts.",
    href: owner ? "/dashboard/settings" : "/",
    label: owner ? "Open settings" : "Home",
    user: owner,
    form: owner ? { action: NOTIFY_EMAIL_PATH, fields: { enabled: "1" }, label: "Turn emails on" } : null,
  });
}
