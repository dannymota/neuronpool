import { computerName } from "../hosts/name";
import { modelsOn } from "../models/engine-models";
import { namesApart } from "../models/names";
import { resumeCopy } from "../hosts/pause";
import { percentDone } from "../models/library";
import { canSee } from "../models/sight";
import { privateModels } from "../training/private";
import { hostOnline, modelsMatch, OFFLINE_AFTER_MS } from "@neuronpool/shared";
import type { Place } from "@/lib/ask";
import Ask from "@/pages/ask";
import { renderPage } from "@/document";
import { hasModality, listEnabledModels } from "../catalog";
import { accountFromCookie, type App, type AppDeps } from "../http";
import { hostPseudonym } from "../jobs/job-hub";
import { buyerBalance } from "../billing/metering";
import { hostResidentModels, openToNetwork } from "../jobs/routing";
import type { NeuronpoolStore } from "../storage/store";
import type { Account, Host, HostModel } from "../types";
import { usdCopy } from "./html";
import { typicalPrice } from "./pricing";
import { modelCopy, originOf } from "./view";
import { sharesWithStrangers } from "../hosts/sharing";

const QUESTION_MAX = 2000;

export type AskView = { user: { email: string } | null; places: Place[]; names: Record<string, string>; modelNames: Record<string, string>; question: string; pool?: string; model?: string };

export function playgroundPageHtml(view: AskView, origin: string): string {
  return renderPage("ask", Ask, view, {
    title: "Ask",
    description: "Run open AI models on pooled computers, right in the browser. Send a request and see which computer answered.",
    path: "/playground",
    origin,
    index: !view.user,
  });
}

const COMING: Partial<Record<HostModel["state"], (name: string, on: string, done: number) => string>> = {
  waiting: (name, on) => `${name} is waiting to start on ${on}.`,
  downloading: (name, on, done) => `${name} is downloading on ${on}, ${done}%.`,
  making: (name, on) => `${name} is being prepared on ${on}.`,
  starting: (name, on) => `${name} is starting on ${on}.`,
};

function comingCopy(row: HostModel, on: string): string | null {
  return COMING[row.state]?.(row.name, on, percentDone(row)) ?? null;
}

async function askPlaces(store: NeuronpoolStore, account: Account | null, now: number): Promise<Pick<AskView, "places" | "names" | "modelNames">> {
  const heardSince = now - OFFLINE_AFTER_MS;
  const [enabled, pools, attachedTo, ownOnline, credits] = await Promise.all([
    listEnabledModels(store),
    account ? store.listPoolsForAccount(account.id) : [],
    account ? store.hostsOfPoolsWith(account.id) : new Map<string, string[]>(),
    account ? store.listHostsOnline(heardSince, account.id) : [],
    account ? buyerBalance(store, account.id) : 0,
  ]);
  const chatModels = enabled.filter((model) => hasModality(model, "text"));
  const catalog = chatModels.map((model) => model.id);
  const [near, network] = await Promise.all([
    store.listHostsByIds([...new Set([...attachedTo.values()].flat())]),
    !account || credits > 0 ? store.listHostsOnline(heardSince) : [],
  ]);
  const listed = (hosts: Host[]) => catalog.filter((id) => hosts.some((host) => modelsMatch(hostResidentModels(host), id)));
  const named = (ids: string[]) => Object.fromEntries(ids.map((id) => [id, modelCopy(id)] as const));
  if (!account) {
    const models = listed(network.filter((host) => sharesWithStrangers(host, now)));
    return { places: [{ id: "key", name: "My key", kind: "key", models }], names: {}, modelNames: named(models) };
  }

  const connected = [...new Map([...ownOnline, ...near].map((host) => [host.id, host])).values()]
    .filter((host) => hostOnline(host.last_heartbeat_at, now) && host.revoked_at == null)
    .sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? 1 : -1));
  const online = connected.filter((host) => host.paused_at == null);
  const paused = connected.filter((host) => host.paused_at != null);
  const visible = new Map<string, Host>();
  const groups: { place: Omit<Place, "models">; hosts: Host[] }[] = [];
  for (const pool of pools) {
    const attached = new Set(attachedTo.get(pool.id));
    const hosts = online.filter((host) => attached.has(host.id));
    for (const host of hosts) visible.set(host.id, host);
    groups.push({ place: { id: pool.id, name: pool.name, kind: "pool", online: hosts.length, paused: paused.filter((host) => attached.has(host.id)).length }, hosts });
  }
  const mine = online.filter((host) => host.account_id === account.id);
  for (const host of mine) visible.set(host.id, host);
  const resting = paused.filter((host) => host.account_id === account.id);
  const minePaused = resting.length;
  const why = resting.length > 0 ? { why: `${computerName(resting[0]!)} is paused. ${resumeCopy(resting[0]!, now)}` } : {};
  if (mine.length + minePaused > 0) groups.push({ place: { id: "mine", name: "My computers", kind: "mine", online: mine.length, paused: minePaused, ...why }, hosts: mine });
  const held = await modelsOn(store, [...visible.values()], new Set(enabled.map((model) => model.id)));
  const hidden = await privateModels(store, [...new Set(held.map((row) => row.model_id))], account.id);
  const chats = held.filter((row) => !hidden.has(row.model_id) && row.kind === "chat");
  const added = chats.filter((row) => row.state === "ready" && !(row.alias && catalog.includes(row.alias)));
  const modelNames = { ...named(catalog), ...Object.fromEntries(namesApart(added.map((row) => ({ id: row.model_id, name: row.name, at: row.created_at })))) };
  const places: Place[] = groups.map(({ place, hosts }) => {
    const ids = new Set(hosts.map((host) => host.id));
    const fromCatalog = listed(hosts);
    const own = [...new Set(added.filter((row) => ids.has(row.host_id)).map((row) => row.model_id))].filter((id) => !fromCatalog.includes(id));
    const models = [...own, ...fromCatalog];
    const coming = models.length > 0 ? [] : chats.filter((row) => ids.has(row.host_id)).flatMap((row) => comingCopy(row, computerName(visible.get(row.host_id)!)) ?? []);
    const sharp = new Set(chats.filter((row) => ids.has(row.host_id) && row.state === "ready" && canSee(row)).flatMap((row) => [row.model_id, row.alias]));
    const sees = models.filter((id) => sharp.has(id));
    return { ...place, models, ...(sees.length > 0 ? { sees } : {}), ...(coming.length > 0 ? { coming: coming[0] } : {}) };
  });
  if (credits > 0) {
    const models = listed(openToNetwork(network, now));
    const prices = Object.fromEntries(chatModels.filter((model) => models.includes(model.id)).map((model) => [model.id, usdCopy(typicalPrice(model))]));
    if (models.length > 0) places.push({ id: "anyone", name: "Network, with credits", kind: "anyone", models, prices });
  }
  const names = Object.fromEntries(await Promise.all([...visible.values()].map(async (host) => [await hostPseudonym(host.id), computerName(host)] as const)));
  return { places, names, modelNames };
}

export function registerPlaygroundPage(app: App, deps: AppDeps) {
  app.get("/v1/ask/places", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const account = await accountFromCookie(c, now);
    if (!account) return c.json({ error: "unauthorized" }, 401);
    c.header("Cache-Control", "no-store");
    return c.json(await askPlaces(c.get("store"), account, now));
  });

  app.get("/playground", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = await accountFromCookie(c, now);
    const view = await askPlaces(store, account, now);
    return c.html(
      playgroundPageHtml({
        user: account ? { email: account.email } : null,
        question: (c.req.query("q") ?? "").slice(0, QUESTION_MAX),
        pool: view.places.find((place) => place.id === c.req.query("pool"))?.id,
        model: view.places.flatMap((place) => place.models).find((id) => id === c.req.query("model")),
        ...view,
      }, originOf(c)),
    );
  });
}
