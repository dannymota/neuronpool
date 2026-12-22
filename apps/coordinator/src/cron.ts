import { log } from "./log";
import { queryShare } from "./query-budget";

export const LONGEST_STEP_MS = 60_000;

export async function withinTime(run: () => Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("step_took_too_long")), LONGEST_STEP_MS);
  });
  try {
    await Promise.race([run(), late]);
  } finally {
    clearTimeout(timer);
  }
}

export async function eachAlone<T extends { id: string }>(step: string, items: readonly T[], run: (item: T) => Promise<unknown>, putBack?: (left: readonly T[]) => Promise<unknown>): Promise<number> {
  let failed = 0;
  const shareSpent = queryShare();
  for (const [at, item] of items.entries()) {
    if (at > 0 && shareSpent()) {
      const left = items.slice(at);
      log("info", "cron.items_left", { step, count: left.length });
      await putBack?.(left);
      break;
    }
    try {
      await run(item);
    } catch (error) {
      failed += 1;
      log("error", "cron.item_failed", { step, item: item.id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return failed;
}

export type CronGate = { every: number; at: number };

export const CRON_GATES = {
  tick: { every: 1, at: 0 },
  distribution: { every: 10, at: 9 },
  demand: { every: 5, at: 4 },
  hostOffline: { every: 5, at: 3 },
  settlement: { every: 5, at: 2 },
  mediaFiles: { every: 10, at: 6 },
  retention: { every: 60, at: 7 },
  payouts: { every: 60, at: 11 },
  receipts: { every: 60, at: 31 },
  invoices: { every: 60, at: 41 },
} as const satisfies Record<string, CronGate>;

export type GateName = keyof typeof CRON_GATES;

const MINUTE_MS = 60_000;

export function periodOf(gate: CronGate, now: number): number {
  return Math.floor((Math.floor(now / MINUTE_MS) - gate.at) / gate.every);
}

export async function gatesDue(store: { claimUpkeep(due: readonly { name: string; period: number }[]): Promise<Set<string>> }, now: number): Promise<ReadonlySet<GateName>> {
  const claimed = await store.claimUpkeep(Object.entries(CRON_GATES).map(([name, gate]) => ({ name, period: periodOf(gate, now) })));
  return claimed as Set<GateName>;
}
