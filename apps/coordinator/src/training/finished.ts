import { LIBRARY_LIMIT, type ModelFile, type StoredFile, type TrainingPlan } from "@neuronpool/shared";
import { withMade, type ModelDetails } from "../models/hub";
import type { NeuronpoolStore } from "../storage/store";
import { spaceOn } from "../models/library";
import type { Host, HostModel, Training } from "../types";
import { TRAINED } from "./private";

type Kept = Array<StoredFile & { name: string; part?: string }>;

const WRITTEN_AS = "Q8_0";

export function trainedModelId(training: Pick<Training, "id" | "name">): string {
  const name = training.name.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "model";
  return `${TRAINED}${training.id.replace(/-/g, "").slice(0, 10)}/${name}`;
}

export function trainedDetails(training: Training): ModelDetails | null {
  if (training.status !== "done" || !training.result_json || !training.model_id) return null;
  const plan = JSON.parse(training.plan_json) as TrainingPlan;
  const made = (JSON.parse(training.result_json) as { files: Kept }).files.find((file) => file.part === "lora" || file.part === "model");
  if (!made) return null;
  const own: ModelFile = { part: made.part === "lora" ? "lora" : "model", name: made.name, size: made.size, sha256: made.sha256, urls: [`/v1/trainings/${training.id}/files/${made.name}`] };
  const files = own.part === "lora" ? [{ ...plan.engine, part: "model" as const }, own] : [own];
  const size = files.reduce((sum, file) => sum + file.size, 0);
  const versions = withMade([{ quant: own.part === "model" ? WRITTEN_AS : null, size, files }]);
  return { id: training.model_id, repo: "", name: training.name, maker: "mine", kind: "chat", params: plan.params, size, downloads: 0, about: null, license: null, alias: null, aliasQuant: null, versions };
}

async function roomyHomes(store: NeuronpoolStore, ids: string[], size: number): Promise<Set<string>> {
  const [hosts, held] = await Promise.all([Promise.all(ids.map((id) => store.getHost(id))), store.listHostModels(ids)]);
  const open = hosts
    .filter((host): host is Host => host !== null && held.filter((row) => row.host_id === host.id).length < LIBRARY_LIMIT)
    .map((host) => ({ id: host.id, most: spaceOn(host, held).most }))
    .sort((a, b) => b.most - a.most);
  const roomy = open.filter((one) => one.most >= size);
  return new Set((roomy.length > 0 ? roomy : open.slice(0, 1)).map((one) => one.id));
}

export async function openTrained(store: NeuronpoolStore, id: string, files: Kept, now: number): Promise<void> {
  const row = await store.getTraining(id);
  if (!row) return;
  const training = await store.updateTraining(id, { status: "done", progress: 1, updated_at: now, finished_at: now, model_id: trainedModelId(row), result_json: JSON.stringify({ files }) });
  const model = training && trainedDetails(training);
  const computers = await store.listTrainingComputers(id);
  const version = model?.versions.find((item) => !item.made);
  const homes = version ? await roomyHomes(store, computers.filter((one) => one.account_id === row.account_id).map((one) => one.host_id), version.size) : new Set<string>();
  for (const { host_id } of computers) {
    if (model && version && homes.has(host_id)) {
      const held: HostModel = {
        host_id,
        model_id: model.id,
        alias: null,
        name: model.name,
        repo: "",
        quant: version.quant,
        kind: "chat",
        size_bytes: version.size,
        files_json: JSON.stringify(version.files),
        state: "waiting",
        done_bytes: 0,
        error: null,
        attempt: 1,
        created_at: now,
        updated_at: now,
      };
      await store.putHostModel(held);
    }
    await store.bumpHostLibrary(host_id);
  }
}
