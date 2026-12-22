import { readableName } from "./names";
import { isTrainedName } from "../training/private";
import type { NeuronpoolStore } from "../storage/store";
import type { Host, HostModel } from "../types";

const NO_MODEL = "llamacpp";

function listed(json: string | null | undefined): string[] {
  try {
    const names: unknown = JSON.parse(json || "[]");
    return Array.isArray(names) ? names.filter((name): name is string => typeof name === "string" && name !== "") : [];
  } catch {
    return [];
  }
}

function engineModelName(id: string): string {
  const file = id.slice(id.lastIndexOf("/") + 1).replace(/-(?:\d+bit|q\d\w*)$/i, "");
  return file.includes(":") ? file : readableName(file);
}

function engineModels(hosts: readonly Host[], known: ReadonlySet<string>): HostModel[] {
  return hosts
    .filter((host) => host.library_rev == null && host.revoked_at == null && host.org_id == null)
    .flatMap((host) =>
      [...new Set(listed(host.resident_models_json ?? host.models_json))]
        .filter((id) => id !== NO_MODEL && !known.has(id) && !isTrainedName(id))
        .map((id) => ({
          host_id: host.id,
          model_id: id,
          alias: null,
          name: engineModelName(id),
          repo: "",
          quant: null,
          kind: "chat" as const,
          size_bytes: 0,
          files_json: "[]",
          state: "ready" as const,
          done_bytes: 0,
          error: null,
          attempt: 0,
          created_at: host.created_at,
          updated_at: host.updated_at,
        })),
    );
}

export async function modelsOn(store: Pick<NeuronpoolStore, "listHostModels">, hosts: readonly Host[], catalog: ReadonlySet<string>): Promise<HostModel[]> {
  const engines = new Map(hosts.filter((host) => host.library_rev == null).map((host) => [host.id, new Set(listed(host.resident_models_json ?? host.models_json))] as const));
  const added = (await store.listHostModels(hosts.map((host) => host.id))).filter((row) => engines.get(row.host_id)?.has(row.model_id) ?? true);
  return [...added, ...engineModels(hosts, new Set([...catalog, ...added.map((row) => row.model_id)]))];
}

export async function engineModelFor(store: NeuronpoolStore, name: string, accountId: string): Promise<HostModel | null> {
  const wanted = name.trim().toLowerCase();
  if (!wanted) return null;
  const [own, pooled] = await Promise.all([store.listHosts(accountId), store.hostsOfPoolsWith(accountId)]);
  const mine = new Set(own.map((host) => host.id));
  const others = [...new Set([...pooled.values()].flat())].filter((id) => !mine.has(id));
  const rows = engineModels([...own, ...(others.length > 0 ? await store.listHostsByIds(others) : [])], new Set());
  return rows.find((row) => row.model_id === name.trim()) ?? rows.find((row) => row.model_id.toLowerCase() === wanted) ?? null;
}
