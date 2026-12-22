import type { ModelFile } from "@neuronpool/shared";
import { safeJson } from "../http";
import type { NeuronpoolStore } from "../storage/store";
import type { Host, HostModel } from "../types";

export function hasPictures(messages: unknown): boolean {
  if (!Array.isArray(messages)) return false;
  return messages.some((message: { content?: unknown } | null) => Array.isArray(message?.content) && message.content.some((part: { type?: unknown } | null) => part?.type === "image_url"));
}

export function canSee(row: Pick<HostModel, "files_json">): boolean {
  return ((safeJson(row.files_json) ?? []) as ModelFile[]).some((file) => file.part === "mmproj");
}

export async function seeing(store: Pick<NeuronpoolStore, "listHostModels">, hosts: Host[], model: string, messages: unknown): Promise<Host[]> {
  if (hosts.length === 0 || !hasPictures(messages)) return hosts;
  const rows = (await store.listHostModels(hosts.map((host) => host.id))).filter((row) => row.model_id === model || row.alias === model);
  const blind = new Set(rows.filter((row) => !canSee(row)).map((row) => row.host_id));
  return hosts.filter((host) => !blind.has(host.id));
}
