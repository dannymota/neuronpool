import { leaveForGood } from "../pools/leaving";
import type { NeuronpoolStore } from "../storage/store";
import type { TrainingHub } from "../training/keeper";
import type { OrgRole } from "../types";

export async function closeOrgAccess(store: NeuronpoolStore, rooms: TrainingHub, orgId: string, accountId: string, now: number, was: OrgRole | undefined): Promise<void> {
  await Promise.all([store.revokeOrgApiKeys(orgId, accountId, now), store.handOverOrgHosts(orgId, accountId, now, was === "owner" || was === "admin")]);
  for (const pool of await store.listPoolsForAccount(accountId)) if (pool.org_id === orgId) await leaveForGood(store, rooms, pool, accountId, now);
}
