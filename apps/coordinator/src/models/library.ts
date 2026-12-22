import { computerName } from "../hosts/name";
import { hostOnline, isOpenModelId, largestModel, LIBRARY_LIMIT, memoryBesideCards, memoryForModels, modelMemory, type ComputerMemory, type Library, type LibraryError, type LibraryState, type ModelFile, type ModelKind } from "@neuronpool/shared";
import { safeJson } from "../http";
import type { NeuronpoolStore } from "../storage/store";
import type { Account, Host, HostModel } from "../types";
import { namesApart } from "./names";
import { canSee } from "./sight";
import { pickVersion, type ModelDetails, type ModelVersion } from "./hub";

export type LibraryProblem = "unknown_host" | "host_needs_update" | "unknown_model" | "unknown_version" | "too_big" | "too_many_models";

export function memoryOf(host: Pick<Host, "hardware_json">): number {
  return memoryForModels(safeJson(host.hardware_json ?? "null") as ComputerMemory | null);
}

export type Space = { memory: number; free: number; fast: number; most: number };

type Held = Pick<HostModel, "host_id" | "model_id" | "size_bytes" | "state">;

export function spaceOn(host: Pick<Host, "id" | "hardware_json">, held: readonly Held[], model: { id: string; kind: ModelKind } | null = null): Space {
  const hardware = safeJson(host.hardware_json ?? "null") as ComputerMemory | null;
  const beside = model && (model.kind === "image" || model.kind === "video") ? 0 : memoryBesideCards(hardware);
  const cards = memoryForModels(hardware);
  const used = held.reduce((sum, row) => (row.host_id !== host.id || row.model_id === model?.id || row.state === "failed" ? sum : sum + modelMemory(row.size_bytes)), 0);
  const memory = cards + beside;
  const free = Math.max(0, memory - used);
  return { memory, free, fast: largestModel(Math.min(cards, cards - used)), most: largestModel(free) };
}

export function versionFor(versions: readonly ModelVersion[], space: Space, quant: string | null = null): ModelVersion | null {
  if (quant) return pickVersion(versions, space.most, quant);
  return pickVersion(versions, space.fast) ?? pickVersion(versions, space.most);
}

export async function libraryOf(store: NeuronpoolStore, host: Host): Promise<Library> {
  const [rows, training] = await Promise.all([store.listHostModels([host.id]), store.activeTrainingForHost(host.id)]);
  return {
    rev: host.library_rev ?? 0,
    training: training?.id ?? null,
    models: rows.map((row) => ({ id: row.model_id, name: row.name, alias: row.alias, kind: row.kind, attempt: row.attempt, files: JSON.parse(row.files_json) as ModelFile[], ...(row.make ? { make: { quant: row.make, size: row.size_bytes } } : {}) })),
  };
}

export async function ownComputer(store: NeuronpoolStore, account: Pick<Account, "id">, hostId: string): Promise<Host | LibraryProblem> {
  const host = await store.getHost(hostId);
  if (!host || host.account_id !== account.id || host.revoked_at != null) return "unknown_host";
  return host.library_rev == null ? "host_needs_update" : host;
}

export async function addModel(
  store: NeuronpoolStore,
  account: Pick<Account, "id">,
  hostId: string,
  model: ModelDetails,
  quant: string | null,
  now: number,
): Promise<{ ok: true; row: HostModel } | { ok: false; error: LibraryProblem }> {
  const host = await ownComputer(store, account, hostId);
  if (typeof host === "string") return { ok: false, error: host };
  const planned = rowFor(host, await store.listHostModels([host.id]), model, quant, now);
  if (!planned.ok) return planned;
  await store.putHostModel(planned.row);
  await store.bumpHostLibrary(host.id);
  return planned;
}

export const LIBRARY_ADD_MOST = 300;

export type AddedTo = { host: string; ok: true; quant: string | null } | { host: string; ok: false; error: LibraryProblem };

export async function addModelToMany(
  store: NeuronpoolStore,
  account: Pick<Account, "id">,
  mayReach: (host: Host) => boolean,
  hostIds: readonly string[],
  model: ModelDetails,
  quant: string | null,
  now: number,
): Promise<AddedTo[]> {
  const ids = [...new Set(hostIds)].slice(0, LIBRARY_ADD_MOST);
  const [hosts, held] = await Promise.all([store.listHostsByIds(ids), store.listHostModels(ids)]);
  const byId = new Map(hosts.map((host) => [host.id, host]));
  const results: AddedTo[] = [];
  const rows: HostModel[] = [];
  for (const id of ids) {
    const host = byId.get(id);
    if (!host || host.account_id !== account.id || host.revoked_at != null || !mayReach(host)) results.push({ host: id, ok: false, error: "unknown_host" });
    else if (host.library_rev == null) results.push({ host: id, ok: false, error: "host_needs_update" });
    else {
      const planned = rowFor(
        host,
        held.filter((row) => row.host_id === id),
        model,
        quant,
        now,
      );
      if (planned.ok) rows.push(planned.row);
      results.push(planned.ok ? { host: id, ok: true, quant: planned.row.quant } : { host: id, ok: false, error: planned.error });
    }
  }
  await store.putHostModels(rows);
  return results;
}

function rowFor(host: Host, existing: HostModel[], model: ModelDetails, quant: string | null, now: number): { ok: true; row: HostModel } | { ok: false; error: LibraryProblem } {
  const held = existing.find((row) => row.model_id === model.id);
  if (!held && existing.length >= LIBRARY_LIMIT) return { ok: false, error: "too_many_models" };
  const space = spaceOn(host, existing, model);
  const version = versionFor(model.versions, space, quant);
  if (!version) return { ok: false, error: quant ? "unknown_version" : "too_big" };
  if (version.size > space.most) return { ok: false, error: "too_big" };
  const row: HostModel = {
    host_id: host.id,
    model_id: model.id,
    alias: model.alias && model.aliasQuant?.toUpperCase() === version.quant ? model.alias : null,
    name: model.name,
    repo: model.repo,
    quant: version.quant,
    make: version.made ? version.quant : null,
    kind: model.kind,
    size_bytes: version.size,
    files_json: JSON.stringify(version.files),
    state: "waiting",
    done_bytes: 0,
    error: null,
    attempt: (held?.attempt ?? 0) + 1,
    created_at: held?.created_at ?? now,
    updated_at: now,
  };
  return { ok: true, row };
}

export async function removeModel(store: NeuronpoolStore, account: Pick<Account, "id">, hostId: string, modelId: string): Promise<LibraryProblem | null> {
  const host = await ownComputer(store, account, hostId);
  if (typeof host === "string" && host !== "host_needs_update") return host;
  if (!isOpenModelId(modelId) || !(await store.removeHostModel(hostId, modelId))) return "unknown_model";
  await store.bumpHostLibrary(hostId);
  return null;
}

export async function retryModel(store: NeuronpoolStore, account: Pick<Account, "id">, hostId: string, modelId: string, now: number): Promise<LibraryProblem | null> {
  const host = await ownComputer(store, account, hostId);
  if (typeof host === "string") return host;
  const row = await store.getHostModel(host.id, modelId);
  if (!row) return "unknown_model";
  await store.putHostModel({ ...row, state: "waiting", done_bytes: 0, error: null, attempt: row.attempt + 1, updated_at: now });
  await store.bumpHostLibrary(host.id);
  return null;
}

export type HeldModel = {
  id: string;
  name: string;
  kind: ModelKind;
  sees: boolean;
  quant: string | null;
  size: number;
  computer: { id: string; name: string; online: boolean };
  state: LibraryState;
  done: number;
  total: number;
  waits: string | null;
  error: LibraryError | null;
};

const BUSY: ReadonlySet<LibraryState> = new Set(["downloading", "making", "starting"]);

function waitsFor(row: HostModel, host: Host, beside: readonly HostModel[], training: boolean): string | null {
  if (host.library_rev == null) return "Runs its own engine. Remove the model here, or restart NeuronPool without that engine";
  if (row.state !== "waiting") return null;
  if (training) return "Starts after the training";
  if (host.paused_at != null) return "Starts once the computer resumes";
  const first = beside.find((other) => other.model_id !== row.model_id && BUSY.has(other.state));
  return first ? `Starts after ${first.name}` : null;
}

function fetchedBytes(row: HostModel): number {
  const size = (JSON.parse(row.files_json) as ModelFile[]).reduce((sum, file) => sum + file.size, 0);
  return size > 0 ? size : row.size_bytes;
}

export function percentDone(row: HostModel): number {
  const total = fetchedBytes(row);
  return total > 0 ? Math.min(99, Math.floor((row.done_bytes / total) * 100)) : 0;
}

export async function heldModels(store: NeuronpoolStore, accountId: string, now: number): Promise<{ models: HeldModel[]; computers: Host[]; rows: HostModel[] }> {
  const computers = (await store.listHosts(accountId)).filter((host) => host.revoked_at == null);
  const rows = await store.listHostModels(computers.map((host) => host.id));
  const byId = new Map(computers.map((host) => [host.id, host]));
  const waiting = [...new Set(rows.filter((row) => row.state === "waiting").map((row) => row.host_id))];
  const training = new Set(waiting.length > 0 ? await store.activeTrainingHosts(waiting) : []);
  const beside = new Map<string, HostModel[]>();
  for (const row of rows) beside.set(row.host_id, [...(beside.get(row.host_id) ?? []), row]);
  const names = namesApart(rows.map((row) => ({ id: row.model_id, name: row.name, at: row.created_at })));
  const models = rows.map((row) => {
    const host = byId.get(row.host_id)!;
    return {
      id: row.model_id,
      name: names.get(row.model_id) ?? row.name,
      kind: row.kind,
      sees: row.kind === "chat" && canSee(row),
      quant: row.quant,
      size: row.size_bytes,
      computer: { id: host.id, name: computerName(host), online: hostOnline(host.last_heartbeat_at, now) },
      state: row.state,
      done: row.done_bytes,
      total: fetchedBytes(row),
      waits: waitsFor(row, host, beside.get(host.id)!, training.has(host.id)),
      error: row.error,
    };
  });
  return { models, computers, rows };
}
