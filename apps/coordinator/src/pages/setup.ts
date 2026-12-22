import type { SetupStep } from "@/pages/overview";
import type { NeuronpoolStore } from "../storage/store";
import type { Host } from "../types";
import { hostModels } from "./view";

export type SetupFacts = { pools: { id: string; role?: string }[]; hosts: Host[]; asked: boolean };

export async function setupSteps(store: Pick<NeuronpoolStore, "hostsOfPools" | "listHostsByIds" | "listHostModels">, { pools, hosts, asked }: SetupFacts): Promise<SetupStep[] | null> {
  const mine = hosts.filter((host) => host.revoked_at == null);
  if (asked && (pools.length > 0 || mine.length > 0)) return null;
  const shared = [...new Set([...(await store.hostsOfPools(pools.map((pool) => pool.id))).values()].flat())];
  const others = (await store.listHostsByIds(shared)).filter((host) => host.revoked_at == null);
  const reach = [...mine, ...others];
  const joined = pools.length > 0 && !pools.some((pool) => pool.role === "owner");
  const steps: SetupStep[] = [];
  if (pools.length > 0 || mine.length === 0) steps.push({ kind: "pool", title: joined ? "Join pool" : "Create pool", done: pools.length > 0 });
  steps.push({ kind: "computer", title: mine.length === 0 && others.length > 0 ? "Pool computers" : "Add computer", done: reach.length > 0 });
  if (mine.length > 0) steps.push({ kind: "model", title: "Add model", done: reach.some((host) => hostModels(host).length > 0) || (await store.listHostModels(reach.map((host) => host.id))).length > 0 });
  steps.push({ kind: "ask", title: "Ask", done: asked });
  return steps;
}
