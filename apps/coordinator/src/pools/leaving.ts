import { abandonJob } from "../billing/metering";
import { eachAlone } from "../cron";
import type { JobHub } from "../jobs/job-hub";
import type { NeuronpoolStore } from "../storage/store";
import type { TrainingHub } from "../training/keeper";
import type { Pool, PoolMember } from "../types";

export async function leavePoolTrainings(store: NeuronpoolStore, rooms: TrainingHub, poolId: string, leaving: string | "everyone", now: number): Promise<void> {
  for (const training of await store.listActiveTrainingsInPool(poolId)) {
    const everyoneElse = leaving === "everyone" || training.account_id === leaving;
    for (const row of await store.listTrainingComputers(training.id)) {
      if (everyoneElse ? row.account_id === training.account_id : row.account_id !== leaving) continue;
      await store.removeTrainingComputer(training.id, row.host_id);
      await rooms.leave(training.id, row.host_id, now);
      await store.bumpHostLibrary(row.host_id);
    }
  }
}

const MOST_WAITING = 200;
export const LEFT_POOL = "removed_from_pool";

export const KEY_DELETED = "key_deleted";

async function endAll(store: NeuronpoolStore, jobs: Pick<JobHub, "fail">, waiting: string[], reason: string, now: number): Promise<void> {
  await eachAlone("end_waiting", waiting.map((id) => ({ id })), async ({ id }) => {
    if (await abandonJob(store, id, reason, now)) await jobs.fail(id, reason, true);
  });
}

export async function endWaiting(store: NeuronpoolStore, jobs: Pick<JobHub, "fail">, poolId: string, accountId: string, now: number): Promise<void> {
  await endAll(store, jobs, await store.listWaitingInPool(poolId, accountId, MOST_WAITING), LEFT_POOL, now);
}

export async function endWaitingForKey(store: NeuronpoolStore, jobs: Pick<JobHub, "fail">, keyId: string, now: number): Promise<void> {
  await endAll(store, jobs, await store.listWaitingForKey(keyId, MOST_WAITING), KEY_DELETED, now);
}

export async function leavePool(store: NeuronpoolStore, rooms: TrainingHub, poolId: string, accountId: string, now: number): Promise<void> {
  await store.removePoolMember(poolId, accountId, now);
  await store.revokePoolApiKeys(poolId, accountId, now);
  await leavePoolTrainings(store, rooms, poolId, accountId, now);
}

const NEXT_IN_LINE: Record<PoolMember["role"], number> = { owner: 0, admin: 1, member: 2 };

async function nextOwner(store: NeuronpoolStore, pool: Pool, leaving: string): Promise<string | null> {
  if (pool.org_id) {
    const owners = (await store.listOrgMembers(pool.org_id)).filter((member) => member.role === "owner" && member.account_id !== leaving);
    owners.sort((a, b) => a.created_at - b.created_at || (a.account_id < b.account_id ? -1 : 1));
    if (owners[0]) return owners[0].account_id;
  }
  const others = (await store.listPoolMembers(pool.id)).filter((member) => member.account_id !== leaving);
  others.sort((a, b) => NEXT_IN_LINE[a.role] - NEXT_IN_LINE[b.role] || a.created_at - b.created_at || (a.account_id < b.account_id ? -1 : 1));
  return others[0]?.account_id ?? null;
}

export async function leaveForGood(store: NeuronpoolStore, rooms: TrainingHub, pool: Pool, accountId: string, now: number): Promise<void> {
  const owned = (await store.getPoolMembership(pool.id, accountId))?.role === "owner";
  const heir = owned ? await nextOwner(store, pool, accountId) : null;
  if (heir) await store.passPoolOn(pool.id, heir, now);
  await leavePool(store, rooms, pool.id, accountId, now);
  if (owned && !heir) await store.deletePool(pool.id, now);
}
