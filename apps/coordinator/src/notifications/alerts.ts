import { OUTSIDE_WAIT_MS } from "../outside";
import { hostOnline, modelsMatch } from "@neuronpool/shared";
import { deliverEmail, emailTransport, type NotifyEnv } from "./notify";
import { isAirGapped, isEgressAllowed } from "../env";
import { log } from "../log";
import { SLO_SUCCESS_TARGET } from "../network/slo";
import type { NeuronpoolStore } from "../storage/store";
import type { Bindings, Host, JobReliability } from "../types";

export const ALERT_INTERVAL_MS = 5 * 60 * 1000;
export const ALERT_DEDUPE_MS = 24 * 60 * 60 * 1000;
export const ALERT_ANSWERS_LEAST = 20;
export const ALERT_SUCCESS_TARGET = SLO_SUCCESS_TARGET;
export const ALERT_KV_TICK_KEY = "alert:last_tick";

const DAY_MS = 24 * 60 * 60 * 1000;

export type AlertCondition = "success_rate" | "zero_hosts";
export type AlertStateName = "firing" | "resolved";

export type ModelDailyStat = {
  model: string;
  day: number;
  completed: number;
  failed: number;
  settled_jobs: number;
  success_rate: number | null;
  online_hosts: number;
};

export type AlertDecision = {
  model: string;
  condition: AlertCondition;
  firing: boolean;
  cleared: boolean;
  success_rate: number | null;
  online_hosts: number;
  settled_jobs: number;
};

export type AlertPayload = {
  text: string;
  alert: {
    model: string;
    condition: AlertCondition;
    state: AlertStateName;
    success_rate: number | null;
    online_hosts: number;
    settled_jobs: number;
  };
};

export type AlertKv = {
  get(key: string): Promise<string | null>;
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>;
};

export type AlertTickDeps = {
  store: NeuronpoolStore;
  now: number;
  kv?: AlertKv | null;
  webhookUrl?: string | null;
  alertEmail?: string | null;
  env?: Pick<Bindings, "AIR_GAPPED" | "EMAIL" | "NOTIFY_FROM" | "RESEND_API_KEY">;
  fetch?: typeof fetch;
  force?: boolean;
};

export type AlertTickResult = {
  skipped?: string;
  posted: AlertPayload[];
  decisions: AlertDecision[];
};

export type StoredAlert = {
  firing: boolean;
  last_alert_at: number;
};

function parseModels(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((m): m is string => typeof m === "string") : [];
  } catch {
    return [];
  }
}

export function utcDayStart(ts: number): number {
  return Math.floor(ts / DAY_MS) * DAY_MS;
}

export function alertKvKey(condition: AlertCondition, model: string): string {
  return `alert:${condition}:${model}`;
}

export function parseStoredAlert(raw: string | null | undefined): StoredAlert | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredAlert>;
    if (typeof parsed.firing !== "boolean") return null;
    const last = Number(parsed.last_alert_at);
    return { firing: parsed.firing, last_alert_at: Number.isFinite(last) ? last : 0 };
  } catch {
    return null;
  }
}

export function modelDailyStats(input: {
  catalog: { id: string }[];
  hosts: Host[];
  reliability: JobReliability[];
  now: number;
}): ModelDailyStat[] {
  const day = utcDayStart(input.now);
  const online = input.hosts.filter((h) => hostOnline(h.last_heartbeat_at, input.now));
  const advertised = online.map((h) => parseModels(h.models_json));
  const rel = new Map(input.reliability.map((r) => [r.model, r]));
  return input.catalog.map((m) => {
    const row = rel.get(m.id);
    const completed = row?.completed ?? 0;
    const failed = row?.failed ?? 0;
    const settled = completed + failed;
    return {
      model: m.id,
      day,
      completed,
      failed,
      settled_jobs: settled,
      success_rate: settled > 0 ? completed / settled : null,
      online_hosts: advertised.filter((list) => modelsMatch(list, m.id)).length,
    };
  });
}

export function evaluateAlerts(stats: ModelDailyStat[]): AlertDecision[] {
  const out: AlertDecision[] = [];
  for (const s of stats) {
    out.push({
      model: s.model,
      condition: "zero_hosts",
      firing: s.online_hosts === 0 && s.settled_jobs > 0,
      cleared: s.online_hosts > 0,
      success_rate: s.success_rate,
      online_hosts: s.online_hosts,
      settled_jobs: s.settled_jobs,
    });
    const judged = s.success_rate !== null && s.settled_jobs >= ALERT_ANSWERS_LEAST;
    const low = judged && s.success_rate! < ALERT_SUCCESS_TARGET;
    out.push({
      model: s.model,
      condition: "success_rate",
      firing: low,
      cleared: judged && !low,
      success_rate: s.success_rate,
      online_hosts: s.online_hosts,
      settled_jobs: s.settled_jobs,
    });
  }
  return out;
}

export function formatAlert(decision: AlertDecision, state: AlertStateName): AlertPayload {
  const asked = `${decision.settled_jobs} ${decision.settled_jobs === 1 ? "request" : "requests"} today`;
  const share = `${((decision.success_rate ?? 0) * 100).toFixed(1)}% of ${asked} answered`;
  const text =
    decision.condition === "zero_hosts"
      ? `NeuronPool: ${state === "firing" ? `No computer online for ${decision.model}, ${asked}` : `${decision.model} is back, ${decision.online_hosts} online`}`
      : `NeuronPool: ${decision.model} ${state === "firing" ? "is failing" : "is answering again"}, ${share}`;
  return {
    text,
    alert: {
      model: decision.model,
      condition: decision.condition,
      state,
      success_rate: decision.success_rate,
      online_hosts: decision.online_hosts,
      settled_jobs: decision.settled_jobs,
    },
  };
}

function shouldPostFire(prev: StoredAlert | null, now: number): boolean {
  if (!prev || !prev.firing) return true;
  return now - prev.last_alert_at >= ALERT_DEDUPE_MS;
}

export async function loadModelDailyStats(store: NeuronpoolStore, now: number): Promise<ModelDailyStat[]> {
  const day = utcDayStart(now);
  const [catalog, hosts, reliability] = await Promise.all([
    store.listEnabledModels(),
    store.listHosts(),
    store.reliabilityByModel(day),
  ]);
  return modelDailyStats({ catalog, hosts, reliability, now });
}

async function postWebhook(
  url: string,
  payload: AlertPayload,
  fetchFn: typeof fetch,
): Promise<boolean> {
  try {
    const res = await fetchFn(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(OUTSIDE_WAIT_MS),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function sendAlertEmail(env: NotifyEnv, to: string, payload: AlertPayload, fetchFn: typeof fetch): Promise<boolean> {
  const sent = await deliverEmail(env, { to, subject: payload.text, text: payload.text }, fetchFn);
  return sent.ok;
}

export async function runAlertTick(deps: AlertTickDeps): Promise<AlertTickResult> {
  const kv = deps.kv ?? null;
  if (!deps.force && kv) {
    const lastRaw = await kv.get(ALERT_KV_TICK_KEY);
    const last = lastRaw ? Number(lastRaw) : 0;
    if (Number.isFinite(last) && last > 0 && deps.now - last < ALERT_INTERVAL_MS) {
      return { skipped: "interval", posted: [], decisions: [] };
    }
  }

  const stats = await loadModelDailyStats(deps.store, deps.now);
  const decisions = evaluateAlerts(stats);
  const url = deps.webhookUrl?.trim() ?? "";
  const mailbox = deps.alertEmail?.trim() ?? "";
  const mailEnv = { APP_URL: "", ...deps.env } as NotifyEnv;
  const sender = emailTransport(mailEnv);
  const posted: AlertPayload[] = [];

  if (kv) await kv.put(ALERT_KV_TICK_KEY, String(deps.now));

  const configured = url !== "" || (mailbox !== "" && sender != null);
  const canPost = url !== "" && isEgressAllowed(deps.env ?? {}, url);
  const canMail = mailbox !== "" && sender != null && !isAirGapped(deps.env);
  const fetchFn = deps.fetch ?? (globalThis.fetch as typeof fetch);

  const deliver = async (payload: AlertPayload): Promise<boolean> => {
    let attempted = false;
    let ok = false;
    if (canPost) {
      attempted = true;
      if (await postWebhook(url, payload, fetchFn)) ok = true;
    }
    if (canMail) {
      attempted = true;
      if (await sendAlertEmail(mailEnv, mailbox, payload, fetchFn)) ok = true;
    }
    return attempted ? ok : true;
  };

  for (const decision of decisions) {
    const key = alertKvKey(decision.condition, decision.model);
    const prev = kv ? parseStoredAlert(await kv.get(key)) : null;
    if (decision.firing) {
      if (!shouldPostFire(prev, deps.now)) continue;
      const payload = formatAlert(decision, "firing");
      if (!configured || !(await deliver(payload))) continue;
      posted.push(payload);
      if (kv) await kv.put(key, JSON.stringify({ firing: true, last_alert_at: deps.now } satisfies StoredAlert));
      log("warn", "alert.fire", {
        model: decision.model,
        condition: decision.condition,
        status: "firing",
        online_hosts: decision.online_hosts,
        success_rate: decision.success_rate,
        settled_jobs: decision.settled_jobs,
      });
      continue;
    }
    if (prev?.firing && decision.cleared) {
      const payload = formatAlert(decision, "resolved");
      if (!configured || !(await deliver(payload))) continue;
      posted.push(payload);
      if (kv) await kv.put(key, JSON.stringify({ firing: false, last_alert_at: deps.now } satisfies StoredAlert));
      log("info", "alert.resolve", {
        model: decision.model,
        condition: decision.condition,
        status: "resolved",
        online_hosts: decision.online_hosts,
        success_rate: decision.success_rate,
        settled_jobs: decision.settled_jobs,
      });
    }
  }

  return { posted, decisions };
}
