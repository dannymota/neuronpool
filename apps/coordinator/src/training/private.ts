import type { NeuronpoolStore } from "../storage/store";

export const TRAINED = "mine-";
export const isTrainedName = (id: string): boolean => /^mine-[0-9a-f]{10}\//i.test(id.trim());

export async function mayAsk(store: NeuronpoolStore, modelId: string, accountId: string): Promise<boolean> {
  if (!modelId.startsWith(TRAINED)) return true;
  const training = await store.findTrainingByModel(modelId);
  if (!training) return (await store.listHostModels((await store.listHosts(accountId)).map((host) => host.id))).some((row) => row.model_id === modelId);
  if (training.account_id === accountId) return true;
  return training.pool_id !== null && (await store.getPoolMembership(training.pool_id, accountId)) !== null;
}

export async function privateModels(store: NeuronpoolStore, ids: readonly string[], accountId: string): Promise<Set<string>> {
  const trained = [...new Set(ids)].filter((id) => id.startsWith(TRAINED));
  const allowed = await Promise.all(trained.map((id) => mayAsk(store, id, accountId)));
  return new Set(trained.filter((_, at) => !allowed[at]));
}
