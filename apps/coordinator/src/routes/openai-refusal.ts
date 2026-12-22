import { formatUsd, OVERLOAD_RETRY_AFTER_SEC, type TrustLevel } from "@neuronpool/shared";
import type { ChatJobError } from "../http";
import type { Refusal } from "../jobs/route-question";
import { applyPoolQuotaHeaders, poolQuotaErrorBody } from "../pools/pool-quota";

export const NO_COUNTRY = "No computer in the countries your organization allows can answer right now.";

export const noTrust = (minTrust: TrustLevel) => `No computer online passes the "${minTrust}" check. Try again later, or lower the check.`;

export const noPoolComputer = (paused: boolean) => (paused ? "pool_paused" : "no_pool_hosts");

export const LOADING_RETRY_AFTER_SEC = 60;

export const stillLoading = (percent: number) => `That model is still downloading to the computer (${percent}%). Try again in a few minutes.`;

type Said = { status: number; type: string; message: string; code?: string };

export const JOB_REFUSALS: Record<ChatJobError, Said> = {
  no_messages: { status: 400, type: "invalid_request_error", message: "messages_required" },
  model_not_found: { status: 404, type: "invalid_request_error", message: "model_not_found" },
  no_sight: { status: 400, type: "invalid_request_error", message: "no_sight" },
  insufficient_credits: { status: 402, type: "insufficient_quota", message: "insufficient_credits" },
  invoice_cap: { status: 402, type: "insufficient_quota", message: "invoice_cap" },
  no_hosts: { status: 503, type: "server_error", message: "No computer online has this model. Try again later, or pick another.", code: "no_hosts" },
  pool_busy: { status: 429, type: "server_error", message: "pool_busy" },
  overloaded: { status: 429, type: "server_error", message: "overloaded" },
};

export function overloadedWait(refusal: { retryAfterSec?: number }): { seconds: number; message: string } {
  const seconds = refusal.retryAfterSec ?? OVERLOAD_RETRY_AFTER_SEC;
  return { seconds, message: `Every computer is busy. Try again in ${seconds === 1 ? "1 second" : `${seconds} seconds`}.` };
}

function error({ status, type, message, code }: Said, more: Record<string, unknown> = {}, headers: Record<string, string> = {}): Response {
  return Response.json({ error: { message, type, ...(code ? { code } : {}), ...more } }, { status, headers });
}

export function creditsShort(refusal: Extract<Refusal, { kind: "job" }>, appUrl: string): string {
  if (!refusal.short) return JOB_REFUSALS.insufficient_credits.message;
  const { needs, has, onSale } = refusal.short;
  const next = onSale ? `Add credits at ${appUrl}/dashboard/usage#credits, or use a pool, which is free.` : "Use a pool, which is free.";
  return `Not enough credits. This request can cost up to ${smallUsd(needs)}, and ${smallUsd(Math.max(0, has))} is left. ${next}`;
}

const smallUsd = (microusd: number): string => (microusd > 0 && microusd < 1_000_000 ? `$${(microusd / 1_000_000).toFixed(6).replace(/0{1,4}$/, "")}` : formatUsd(microusd));

const NOBODY_RETRY_AFTER_SEC = 60;

export function openaiRefusal(refusal: Refusal, appUrl: string, reseller = false): Response {
  if (reseller && refusal.kind === "job" && refusal.error === "no_hosts") return error({ ...JOB_REFUSALS.no_hosts, status: 429, type: "rate_limit_exceeded" }, {}, { "Retry-After": String(NOBODY_RETRY_AFTER_SEC) });
  switch (refusal.kind) {
    case "request":
      return error({ status: refusal.status, type: "invalid_request_error", message: refusal.message }, refusal.param ? { param: refusal.param } : {});
    case "too_many":
      return error({ status: 429, type: "rate_limit_exceeded", message: "rate_limit_exceeded" }, {}, { "Retry-After": String(refusal.retryAfterSec) });
    case "trust":
      return error({ status: 503, type: "server_error", message: noTrust(refusal.minTrust), code: "no_checked_hosts" });
    case "country":
      return error({ status: 503, type: "server_error", message: NO_COUNTRY, code: "no_country_hosts" });
    case "own_computers":
      return error({ status: 503, type: "server_error", message: refusal.paused ?? "no_self_hosts", ...(refusal.paused ? { code: "self_paused" } : {}) });
    case "loading":
      return error({ status: 503, type: "server_error", message: stillLoading(refusal.percent), code: "model_loading" }, {}, { "Retry-After": String(LOADING_RETRY_AFTER_SEC) });
    case "pool_computers":
      return error({ status: 503, type: "server_error", message: noPoolComputer(refusal.paused) }, { pool_hosts_online: 0 });
    case "pool_limit": {
      const headers = new Headers({ "Retry-After": String(refusal.quota.retryAfterSec) });
      applyPoolQuotaHeaders(headers, refusal.quota);
      return Response.json(poolQuotaErrorBody(refusal.quota.code, refusal.quota.resetAt), { status: 429, headers });
    }
    case "policy":
      return error({ status: 403, type: "invalid_request_error", message: refusal.error === "model_not_allowed" ? "model_not_allowed" : "policy_denied" }, { reason: refusal.reason });
    case "job":
      if (refusal.error === "overloaded") {
        const { seconds, message } = overloadedWait(refusal);
        return error({ ...JOB_REFUSALS.overloaded, message }, { code: "overloaded" }, { "Retry-After": String(seconds) });
      }
      if (refusal.error !== "insufficient_credits") return error(JOB_REFUSALS[refusal.error]);
      return error(
        { ...JOB_REFUSALS.insufficient_credits, message: creditsShort(refusal, appUrl), code: "insufficient_credits" },
        { ...(refusal.short?.onSale === false ? {} : { checkout_url: `${appUrl}/dashboard/usage#credits` }), ...(refusal.tried === "pool_then_network" ? { pool_hosts_online: 0 } : {}) },
      );
  }
}
