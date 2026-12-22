import type { App, AppDeps } from "../http";
import { bearerMatches } from "../ops-auth";
import type { NeuronpoolStore } from "../storage/store";
import type { Job } from "../types";

export const HF_BILLING_MAX_IDS = 10_000;

export const MICROUSD_TO_NANOUSD = 1_000;

export type HfBillingRow = { requestId: string; costNanoUsd: number };

export function costNanoUsdForJob(job: Job): number | null {
  if (job.status !== "completed") return null;
  if ((job.billable ?? 1) === 0) return 0;
  if (job.gross_microusd == null) return null;
  return job.gross_microusd * MICROUSD_TO_NANOUSD;
}

export async function lookupHfBilling(store: NeuronpoolStore, requestIds: readonly string[]): Promise<HfBillingRow[]> {
  const unique = [...new Set(requestIds)];
  if (unique.length === 0) return [];
  const jobs = await store.listJobsByIds(unique);
  const byId = new Map(jobs.map((job) => [job.id, job]));
  const out: HfBillingRow[] = [];
  for (const id of unique) {
    const job = byId.get(id);
    if (!job) continue;
    const cost = costNanoUsdForJob(job);
    if (cost == null) continue;
    out.push({ requestId: id, costNanoUsd: cost });
  }
  return out;
}

export function registerHfBillingRoutes(app: App, _deps: AppDeps) {
  app.post("/partners/hf/billing", async (c) => {
    const configured = c.env.HF_BILLING_TOKEN;
    if (!configured) return c.json({ error: "hf_billing_unconfigured" }, 503);
    if (!bearerMatches(c.req.header("Authorization"), configured)) return c.json({ error: "unauthorized" }, 401);

    const body = (await c.req.json().catch(() => null)) as { requestIds?: unknown } | null;
    const ids = body?.requestIds;
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string")) {
      return c.json({ error: "invalid_request" }, 400);
    }
    if (ids.length > HF_BILLING_MAX_IDS) return c.json({ error: "too_many_ids" }, 400);

    const requests = await lookupHfBilling(c.get("store"), ids);
    return c.json({ requests });
  });
}
