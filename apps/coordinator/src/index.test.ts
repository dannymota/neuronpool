import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CRON_GATES, type GateName, LONGEST_STEP_MS, periodOf } from "./cron";
import worker, * as entry from "./index";
import { testEnv } from "./test-helpers";

const jobs = vi.hoisted(() => {
  const job = () => vi.fn(async () => undefined);
  return {
    expireStale: vi.fn(async () => 0),
    runShadowSampler: job(),
    releaseMaturedEarnings: job(),
    settleMissedJobs: job(),
    finishPayouts: job(),
    pushSiemBatch: job(),
    runDistributionMonitor: job(),
    runDemandRollup: job(),
    runPricingPolicyTick: job(),
    runWeeklyAutoPayouts: job(),
    runAlertTick: job(),
    recordNetworkStatsSample: job(),
    runAccountDeletionTick: job(),
    runDailyReceipts: job(),
    runWeeklyUsdcPayouts: job(),
    runHostOfflineNotifyTick: job(),
    runTrainingEndedNotifyTick: job(),
    runRetentionPurge: job(),
    refreshFederationPeers: job(),
    runMonthlyInvoices: job(),
  };
});

vi.mock("./accounts/account-lock", () => ({ AccountLock: class {} }));
vi.mock("./jobs/job-bridge", () => ({ JobBridge: class {} }));
vi.mock("./training/training-room", () => ({ TrainingRoom: class {} }));
vi.mock("./jobs/computer-link", () => ({ ComputerLink: class {} }));
vi.mock("./log", () => ({ log: vi.fn() }));
vi.mock("./storage/d1-store", () => ({
  D1Store: class {
    constructor(db: unknown) {
      return db as object;
    }
  },
}));
vi.mock("./app", () => ({
  createApp: () => ({ fetch: async () => new Response("ok") }),
  expireStale: jobs.expireStale,
}));
vi.mock("./jobs/shadow", () => ({ runShadowSampler: jobs.runShadowSampler }));
vi.mock("./billing/holdback", () => ({ releaseMaturedEarnings: jobs.releaseMaturedEarnings }));
vi.mock("./billing/metering", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./billing/metering")>()),
  settleMissedJobs: jobs.settleMissedJobs,
}));
vi.mock("./billing/payouts", () => ({ finishPayouts: jobs.finishPayouts }));
vi.mock("./accounts/audit", () => ({ pushSiemBatch: jobs.pushSiemBatch }));
vi.mock("./integrations/distribution", () => ({ runDistributionMonitor: jobs.runDistributionMonitor }));
vi.mock("./jobs/demand", () => ({ runDemandRollup: jobs.runDemandRollup }));
vi.mock("./billing/pricing-policy", () => ({ runPricingPolicyTick: jobs.runPricingPolicyTick }));
vi.mock("./billing/auto-payout", () => ({ runWeeklyAutoPayouts: jobs.runWeeklyAutoPayouts }));
vi.mock("./notifications/alerts", () => ({ runAlertTick: jobs.runAlertTick }));
vi.mock("./network/public-stats", () => ({ recordNetworkStatsSample: jobs.recordNetworkStatsSample }));
vi.mock("./accounts/account-deletion", () => ({ runAccountDeletionTick: jobs.runAccountDeletionTick }));
vi.mock("./billing/chain/receipts", () => ({ runDailyReceipts: jobs.runDailyReceipts }));
vi.mock("./billing/chain/payouts", () => ({ runWeeklyUsdcPayouts: jobs.runWeeklyUsdcPayouts }));
vi.mock("./notifications/notify", () => ({ runHostOfflineNotifyTick: jobs.runHostOfflineNotifyTick, runTrainingEndedNotifyTick: jobs.runTrainingEndedNotifyTick }));
vi.mock("./accounts/retention", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./accounts/retention")>()),
  runRetentionPurge: jobs.runRetentionPurge,
}));
vi.mock("./integrations/federation/peers", () => ({ refreshFederationPeers: jobs.refreshFederationPeers }));
vi.mock("./billing/invoicing", () => ({ runMonthlyInvoices: jobs.runMonthlyInvoices }));

type JobName = keyof typeof jobs;

const EVERY_TICK: readonly JobName[] = [
  "expireStale",
  "runShadowSampler",
  "releaseMaturedEarnings",
  "pushSiemBatch",
  "runPricingPolicyTick",
  "runAlertTick",
  "recordNetworkStatsSample",
  "runAccountDeletionTick",
  "runRetentionPurge",
  "refreshFederationPeers",
];

const GATED: Record<Exclude<GateName, "tick">, readonly JobName[]> = {
  distribution: ["runDistributionMonitor"],
  demand: ["runDemandRollup"],
  hostOffline: ["runHostOfflineNotifyTick", "runTrainingEndedNotifyTick"],
  payouts: ["runWeeklyAutoPayouts", "runWeeklyUsdcPayouts"],
  receipts: ["runDailyReceipts"],
  invoices: ["runMonthlyInvoices"],
  settlement: ["settleMissedJobs", "finishPayouts"],
  mediaFiles: [],
  retention: [],
};

const HOURLY: readonly JobName[] = ["runWeeklyAutoPayouts", "runDailyReceipts", "runMonthlyInvoices"];

const MINUTE_MS = 60_000;

const opens = (name: GateName, minute: number) => {
  const now = Date.UTC(2026, 9, 15, 10, minute);
  return periodOf(CRON_GATES[name], now) !== periodOf(CRON_GATES[name], now - MINUTE_MS);
};

const store = {
  backend: "sentinel",
  claimUpkeep: async (_due: unknown) => {
    const minute = new Date(Date.now()).getUTCMinutes();
    return new Set((Object.keys(CRON_GATES) as GateName[]).filter((name) => opens(name, minute)));
  },
};
const env = testEnv({ DB: store as unknown as D1Database, STRIPE_SECRET_KEY: "sk_test_x" });

async function tick(minute: number): Promise<{ ran: JobName[]; now: number }> {
  const now = Date.UTC(2026, 9, 15, 10, minute);
  vi.setSystemTime(now);
  await worker.scheduled({} as ScheduledController, env, {} as ExecutionContext);
  const ran = (Object.keys(jobs) as JobName[]).filter((name) => jobs[name].mock.calls.length > 0).sort();
  return { ran, now };
}

function sorted(names: Iterable<JobName>): JobName[] {
  return [...names].sort();
}

function ungatedMinute(): number {
  for (let minute = 0; minute < 60; minute++) {
    if ((Object.keys(GATED) as (keyof typeof GATED)[]).every((name) => !opens(name, minute))) return minute;
  }
  throw new Error("every minute opens a gate");
}

describe("the server's entry file", () => {
  it("exports only what the Cloudflare runtime accepts, so every copy can start", () => {
    const { default: handler, ...rest } = entry;
    expect(typeof handler.fetch).toBe("function");
    expect(Object.entries(rest).filter(([, value]) => typeof value !== "function")).toEqual([]);
  });
});

describe("scheduled() cron tick", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.clearAllMocks();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("the per-tick list and the gate table together name every job the tick dispatches", () => {
    const listed = sorted([...EVERY_TICK, ...Object.values(GATED).flat()]);
    expect(listed).toEqual(sorted(Object.keys(jobs) as JobName[]));
    expect(new Set(listed).size).toBe(listed.length);
  });

  it("runs only the per-tick jobs on an ungated minute, each with the store and the tick's clock", async () => {
    const { ran, now } = await tick(ungatedMinute());
    expect(ran).toEqual(sorted(EVERY_TICK));
    expect(jobs.expireStale).toHaveBeenCalledWith(store, now, expect.objectContaining({ env }));
    expect(jobs.runShadowSampler).toHaveBeenCalledWith({ store, kv: undefined, now });
    expect(jobs.releaseMaturedEarnings).toHaveBeenCalledWith({ store, now });
    expect(jobs.pushSiemBatch).toHaveBeenCalledWith({ store, env, now });
    expect(jobs.recordNetworkStatsSample).toHaveBeenCalledWith(store, undefined, now);
    expect(jobs.runRetentionPurge).toHaveBeenCalledWith({ store, now, hourly: false });
    expect(jobs.refreshFederationPeers).toHaveBeenCalledWith({ store, env, now });
  });

  it("adds exactly the gated jobs whose gate opens on that minute", async () => {
    for (const name of Object.keys(GATED) as (keyof typeof GATED)[]) {
      const gate = CRON_GATES[name];
      vi.clearAllMocks();
      const { ran } = await tick(gate.at);
      const expected = new Set<JobName>(EVERY_TICK);
      for (const other of Object.keys(GATED) as (keyof typeof GATED)[]) if (opens(other, gate.at)) for (const job of GATED[other]) expected.add(job);
      expect(ran, `minute :${String(gate.at).padStart(2, "0")} (${name})`).toEqual(sorted(expected));
    }
  });

  it("gives up on a step that never ends and still runs every later one", async () => {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    jobs.runShadowSampler.mockImplementationOnce(() => new Promise(() => {}));
    const done = tick(ungatedMinute());
    while (jobs.runShadowSampler.mock.calls.length === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    await vi.advanceTimersByTimeAsync(LONGEST_STEP_MS - 1);
    expect(jobs.releaseMaturedEarnings).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect((await done).ran).toEqual(sorted(EVERY_TICK));
  });

  it("over an hour: per-tick jobs run 60 times, hourly passes once each on a tick of their own, 5/10-minute passes 12/6 times", async () => {
    const minutesRun = new Map<JobName, number[]>();
    for (let minute = 0; minute < 60; minute++) {
      vi.clearAllMocks();
      const { ran } = await tick(minute);
      for (const name of ran) minutesRun.set(name, [...(minutesRun.get(name) ?? []), minute]);
    }
    for (const name of EVERY_TICK) expect(minutesRun.get(name), name).toHaveLength(60);
    for (const name of HOURLY) expect(minutesRun.get(name), name).toHaveLength(1);
    expect(minutesRun.get("runWeeklyUsdcPayouts")).toEqual(minutesRun.get("runWeeklyAutoPayouts"));
    expect(minutesRun.get("runHostOfflineNotifyTick")).toHaveLength(12);
    expect(minutesRun.get("runDemandRollup")).toHaveLength(12);
    expect(minutesRun.get("runDistributionMonitor")).toHaveLength(6);
    const hourlyMinutes = HOURLY.map((name) => minutesRun.get(name)![0]);
    expect(new Set(hourlyMinutes).size).toBe(hourlyMinutes.length);
    for (const minute of hourlyMinutes) {
      expect(minute).not.toBe(CRON_GATES.retention.at);
      for (const name of ["runHostOfflineNotifyTick", "runDemandRollup", "runDistributionMonitor"] as const) {
        expect(minutesRun.get(name), `${name} vs hourly minute :${minute}`).not.toContain(minute);
      }
    }
  });

  it("on the payouts minute runs Stripe auto-payout before USDC with the live Stripe secret", async () => {
    const { now } = await tick(CRON_GATES.payouts.at);
    expect(jobs.runWeeklyAutoPayouts).toHaveBeenCalledWith(
      expect.objectContaining({ store, now, stripeSecret: "sk_test_x", env, accountLock: undefined, kv: undefined }),
    );
    expect(jobs.runWeeklyUsdcPayouts).toHaveBeenCalledWith(expect.objectContaining({ store, now, env, accountLock: undefined }));
    expect(jobs.runWeeklyUsdcPayouts.mock.invocationCallOrder[0]).toBeGreaterThan(jobs.runWeeklyAutoPayouts.mock.invocationCallOrder[0]);
    expect(jobs.runMonthlyInvoices).not.toHaveBeenCalled();
  });

  it("on the invoices minute hands monthly invoicing the Stripe secret, and none at all when air-gapped", async () => {
    const { now } = await tick(CRON_GATES.invoices.at);
    expect(jobs.runMonthlyInvoices).toHaveBeenCalledWith({ store, now, stripeSecret: "sk_test_x", accountLock: undefined });
    expect(jobs.runWeeklyAutoPayouts).not.toHaveBeenCalled();

    vi.clearAllMocks();
    await worker.scheduled({} as ScheduledController, { ...env, AIR_GAPPED: "1" }, {} as ExecutionContext);
    expect(jobs.runMonthlyInvoices).toHaveBeenCalledWith(expect.objectContaining({ stripeSecret: undefined }));
  });

  it("keeps going when a job throws, whether per-tick or gated", async () => {
    jobs.expireStale.mockRejectedValueOnce(new Error("d1 unavailable"));
    jobs.runWeeklyAutoPayouts.mockRejectedValueOnce(new Error("stripe 500"));
    jobs.runRetentionPurge.mockRejectedValueOnce(new Error("busy"));

    const { ran } = await tick(CRON_GATES.payouts.at);
    expect(ran).toEqual(sorted([...EVERY_TICK, ...GATED.payouts]));
    expect(jobs.runShadowSampler.mock.invocationCallOrder[0]).toBeGreaterThan(jobs.expireStale.mock.invocationCallOrder[0]);
    expect(jobs.runWeeklyUsdcPayouts.mock.invocationCallOrder[0]).toBeGreaterThan(jobs.runWeeklyAutoPayouts.mock.invocationCallOrder[0]);
    expect(jobs.refreshFederationPeers.mock.invocationCallOrder[0]).toBeGreaterThan(jobs.runRetentionPurge.mock.invocationCallOrder[0]);
  });
});
