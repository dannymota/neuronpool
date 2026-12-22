import type { FileStore } from "../files";
import type { NeuronpoolStore } from "../storage/store";
import type { Training } from "../types";
import { trainingFolder, trainingHubFor, type TrainingHub } from "./keeper";

export const DRAFT_KEPT_MS = 24 * 3600_000;
export const FORGOTTEN_MS = 14 * 24 * 3600_000;
const SWEEP_LIMIT = 50;

export const draftFolder = (account: string) => `training-drafts/${account}/`;
export const draftKey = (account: string, id: string) => `${draftFolder(account)}${id}`;
export const isActive = (training: Pick<Training, "status">) => training.status === "running" || training.status === "finishing";

export async function removeTraining(store: NeuronpoolStore, files: FileStore, hub: TrainingHub, training: Training, now: number): Promise<void> {
  if (isActive(training)) await hub.stop(training.id, now);
  await hub.clear(training.id);
  await files.removeAll(trainingFolder(training.id));
  const computers = await store.listTrainingComputers(training.id);
  const holding = training.model_id ? await store.removeModelEverywhere(training.model_id) : [];
  await store.deleteTraining(training.id);
  await Promise.all([...new Set([...computers.map((row) => row.host_id), ...holding])].map((id) => store.bumpHostLibrary(id)));
}

type Sweep = { store: NeuronpoolStore; files: FileStore; rooms: DurableObjectNamespace | undefined; now: number };

export async function stopForgottenTrainings({ store, files, rooms, now }: Sweep): Promise<number> {
  const forgotten = await store.listForgottenTrainings(now - FORGOTTEN_MS, SWEEP_LIMIT);
  const hub = trainingHubFor(store, files, rooms);
  for (const training of forgotten) {
    await hub.stop(training.id, now);
    await store.updateTraining(training.id, { status: "stopped", updated_at: now, finished_at: now });
  }
  return forgotten.length;
}

export async function forgetTrainings({ store, files, rooms, now }: Sweep, accountId: string): Promise<void> {
  const hub = trainingHubFor(store, files, rooms);
  for (const training of await store.listOwnTrainings(accountId)) await removeTraining(store, files, hub, training, now);
  await files.removeAll(draftFolder(accountId));
}
