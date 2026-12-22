import { readPayoutFeeBps } from "@neuronpool/shared";

import { AccountLock } from "./accounts/account-lock";
import { createApp, expireStale } from "./app";
import { type GateName, gatesDue, withinTime } from "./cron";
import { isAirGapped } from "./env";
import { filesFor, r2Files, sweepOlder } from "./files";
import { ComputerLink } from "./jobs/computer-link";
import { JobBridge } from "./jobs/job-bridge";
import { durableRing } from "./jobs/ring";
import { log } from "./log";
import { countedDatabase, onQueryBudget, queriesSpent } from "./query-budget";
import { MEDIA_KEPT_MS } from "./routes/media";
import { DRAFT_KEPT_MS, forgetTrainings, stopForgottenTrainings } from "./training/cleanup";
import { trainingHubFor } from "./training/keeper";
import { TrainingRoom } from "./training/training-room";
import type { Bindings } from "./types";

const app = createApp();

export { AccountLock, ComputerLink, JobBridge, TrainingRoom };

export default {
  fetch(request: Request, env: Parameters<typeof app.fetch>[1], ctx: ExecutionContext) {
    return app.fetch(request, env, ctx);
  },
  scheduled(controller: ScheduledController, env: Bindings, _ctx: ExecutionContext) {
    return onQueryBudget(() => tick(controller, env));
  },
};

async function tick(controller: ScheduledController, env: Bindings): Promise<void> {
  const { D1Store } = await import("./storage/d1-store");
  const store = new D1Store(countedDatabase(env.DB), durableRing(env.COMPUTER_LINK));
  const began = Date.now();
  const now = Math.min(began, controller.scheduledTime ?? began);
  const due = await gatesDue(store, now);
  const stripeSecret = isAirGapped(env) ? undefined : env.STRIPE_SECRET_KEY;
  const kv = env.STATS_KV;
  const accountLock = env.ACCOUNT_LOCK;
  let failed = 0;

  const step = async (name: string, run: () => Promise<unknown>, gate: GateName = "tick") => {
    if (!due.has(gate)) return;
    try {
      await withinTime(run);
    } catch (err) {
      failed += 1;
      log("error", "cron.step_failed", { step: name, error: err instanceof Error ? err.message : String(err) });
    }
  };

  let expired = 0;
  await step("move_videos", async () => {
    if (env.FILES) await (await import("./jobs/videos")).moveStrandedVideos({ store, files: r2Files(env.FILES), ring: durableRing(env.COMPUTER_LINK), now });
  });
  await step("expire_jobs", async () => {
    expired = await expireStale(store, now, { env, kv });
  });
  await step("shadow_sampler", async () => (await import("./jobs/shadow")).runShadowSampler({ store, kv: env.CANARY_KV, now }));
  await step("release_earnings", async () => (await import("./billing/holdback")).releaseMaturedEarnings({ store, now }));
  await step(
    "settle_jobs",
    async () => (await import("./billing/metering")).settleMissedJobs(store, now),
    "settlement",
  );
  await step("finish_payouts", async () => (await import("./billing/payouts")).finishPayouts({ store, now, stripeSecret, accountLock, env, kv, feeBps: readPayoutFeeBps(env) }), "settlement");
  await step("finish_usdc_payouts", async () => (await import("./billing/chain/payouts")).finishUsdcPayouts({ store, now, accountLock, env, notices: { env, kv } }), "settlement");
  await step("siem", async () => (await import("./accounts/audit")).pushSiemBatch({ store, env, now }));
  await step("distribution", async () => (await import("./integrations/distribution")).runDistributionMonitor({ store, now, kv: env.CANARY_KV }), "distribution");
  await step("demand", async () => (await import("./jobs/demand")).runDemandRollup({ store, now }), "demand");
  await step("pricing", async () => (await import("./billing/pricing-policy")).runPricingPolicyTick({ store, env, now }));
  await step(
    "auto_payouts",
    async () => (await import("./billing/auto-payout")).runWeeklyAutoPayouts({ store, now, stripeSecret, accountLock, env, kv, feeBps: readPayoutFeeBps(env) }),
    "payouts",
  );
  await step("alerts", async () =>
    (await import("./notifications/alerts")).runAlertTick({ store, now, kv, webhookUrl: env.ALERT_WEBHOOK_URL, alertEmail: env.ALERT_EMAIL, env }),
  );
  await step(
    "old_files",
    async () => {
      if (!env.FILES) return;
      const files = r2Files(env.FILES);
      await sweepOlder(files, kv, "media/", now - MEDIA_KEPT_MS);
      await sweepOlder(files, kv, "training-drafts/", now - DRAFT_KEPT_MS);
      await stopForgottenTrainings({ store, files, rooms: env.TRAINING_ROOM, now });
    },
    "mediaFiles",
  );
  await step("network_stats", async () => (await import("./network/public-stats")).recordNetworkStatsSample(store, kv, now));
  await step("account_deletion", async () => (await import("./accounts/account-deletion")).runAccountDeletionTick({ store, now, rooms: trainingHubFor(store, filesFor({}, env), env.TRAINING_ROOM), forget: env.FILES ? (id) => forgetTrainings({ store, files: r2Files(env.FILES!), rooms: env.TRAINING_ROOM, now }, id) : undefined }));
  await step("receipts", async () => (await import("./billing/chain/receipts")).runDailyReceipts({ store, now, env }), "receipts");
  await step("usdc_payouts", async () => (await import("./billing/chain/payouts")).runWeeklyUsdcPayouts({ store, now, accountLock, env, feeBps: readPayoutFeeBps(env), notices: { env, kv } }), "payouts");
  await step("host_offline", async () => (await import("./notifications/notify")).runHostOfflineNotifyTick({ store, now, env, kv }), "hostOffline");
  await step("training_ended", async () => (await import("./notifications/notify")).runTrainingEndedNotifyTick({ store, now, env, kv }), "hostOffline");
  await step("retention", async () => (await import("./accounts/retention")).runRetentionPurge({ store, now, hourly: due.has("retention") }));
  await step("federation", async () => (await import("./integrations/federation/peers")).refreshFederationPeers({ store, env, now }));
  await step("invoices", async () => (await import("./billing/invoicing")).runMonthlyInvoices({ store, now, stripeSecret, accountLock }), "invoices");

  log("info", "cron.tick", { count: expired, failed, queries: queriesSpent(), latency_ms: Date.now() - began });
}
