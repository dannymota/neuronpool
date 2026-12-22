import { type App, type AppDeps } from "../http";
import { DAY_MS, detectAnomalies, metricsFromRow, rollMetrics } from "../integrations/distribution";
import { bearerMatches } from "../ops-auth";

const DEFAULT_DISTRIBUTION_WINDOW_MS = 7 * DAY_MS;

function intParam(raw: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export function registerDistributionRoutes(app: App, deps: AppDeps) {
  app.get("/v1/hosts/:id/distribution", async (c) => {
    const opsKey = c.env.OPS_KEY;
    if (!opsKey) return c.json({ error: "ops_unconfigured" }, 503);
    if (!bearerMatches(c.req.header("Authorization"), opsKey)) return c.json({ error: "unauthorized" }, 401);

    const hostId = c.req.param("id");
    const host = await c.get("store").getHost(hostId);
    if (!host) return c.json({ error: "not_found" }, 404);

    const now = deps.now?.() ?? Date.now();
    const since = intParam(c.req.query("since"), now - DEFAULT_DISTRIBUTION_WINDOW_MS);
    const days = await c.get("store").listHostStatsDailyForHost(hostId, since);
    const byModel = new Map<string, typeof days>();
    for (const row of days) {
      const list = byModel.get(row.model) ?? [];
      list.push(row);
      byModel.set(row.model, list);
    }
    const fleet: typeof days = [];
    for (const model of byModel.keys()) {
      fleet.push(...(await c.get("store").listHostStatsDailyForModel(model, since)));
    }
    const anomalies = detectAnomalies(fleet).filter((a) => a.host_id === hostId);
    const rolling = rollMetrics(days);

    return c.json({
      host_id: hostId,
      window: { since, until: now },
      days: days.map((row) => {
        const m = metricsFromRow(row);
        return {
          host_id: row.host_id,
          model: row.model,
          day: row.day,
          n_jobs: m.n_jobs,
          length_mean: m.length_mean,
          length_variance: m.length_variance,
          refusal_rate: m.refusal_rate,
          json_fail_rate: m.json_fail_rate,
          json_checked_n: m.json_checked_n,
          canary_n: m.canary_n,
          canary_disagreement_rate: m.canary_disagreement_rate,
          mean_logprob: m.mean_logprob,
          extra_tests: row.penalized,
          anomalies: anomalies.filter((a) => a.model === row.model && a.day === row.day).map((a) => a.kind),
        };
      }),
      rolling: {
        n_jobs: rolling.n_jobs,
        length_mean: rolling.length_mean,
        length_variance: rolling.length_variance,
        refusal_rate: rolling.refusal_rate,
        json_fail_rate: rolling.json_fail_rate,
        canary_n: rolling.canary_n,
        canary_disagreement_rate: rolling.canary_disagreement_rate,
        mean_logprob: rolling.mean_logprob,
      },
    });
  });
}
