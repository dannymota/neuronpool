import type { NeuronpoolStore } from "../storage/store";
import type { Host } from "../types";
import { type Audience, type Candidate, DEFAULT_STATS, fingerprint, maxConcurrency, selectHost, shortestLine, soonestFree } from "./scoring";

type RoutingStore = Pick<NeuronpoolStore, "hostRoutingLoad" | "hostSpeeds">;
type Arrival = { hostId: string; landed: number | null; at: number };

export type Place = { host: Host; landed: () => void };

const OPENING_CHARACTERS = 4_000;

export function conversationOf(askerId: string, messages: readonly { role?: unknown; content?: unknown }[]): number | null {
  const opening = messages.findIndex((message) => message.role === "user");
  if (opening < 0) return null;
  return messages.slice(0, opening + 1).reduce((hash, { content }) => fingerprint((typeof content === "string" ? content : (JSON.stringify(content) ?? "")).slice(0, OPENING_CHARACTERS), hash), fingerprint(askerId));
}

const FORGET_AFTER_MS = 30_000;

let tick = 0;
const arrivals = new Set<Arrival>();
const reading = new Set<number>();

function forget(now: number): void {
  const oldest = Math.min(tick + 1, ...reading);
  for (const arrival of arrivals) if ((arrival.landed !== null && arrival.landed < oldest) || now - arrival.at > FORGET_AFTER_MS) arrivals.delete(arrival);
}

export async function candidatesNow(store: RoutingStore, hosts: Host[], now: number, model: string, audience: Audience): Promise<Candidate[]> {
  const began = ++tick;
  reading.add(began);
  let load, speeds;
  const hostIds = hosts.map((host) => host.id);
  try {
    [load, speeds] = await Promise.all([store.hostRoutingLoad(hostIds), store.hostSpeeds(audience, { model, hostIds })]);
  } finally {
    reading.delete(began);
  }
  const known = new Map(load.map((row) => [row.host_id, { inFlight: row.in_flight, held: row.held ?? row.in_flight, lastAssignedAt: row.last_assigned_at }]));
  const measured = new Map(speeds.map((row) => [row.host_id, row]));
  const coming = new Map<string, number>();
  for (const arrival of arrivals) if (arrival.landed === null || arrival.landed > began) coming.set(arrival.hostId, (coming.get(arrival.hostId) ?? 0) + 1);
  forget(now);
  return hosts.map((host) => {
    const stats = known.get(host.id) ?? DEFAULT_STATS;
    return { host, speed: measured.get(host.id), stats: { ...stats, inFlight: stats.inFlight + (coming.get(host.id) ?? 0) } };
  });
}

export function take(hostId: string, now: number): () => void {
  const arrival: Arrival = { hostId, landed: null, at: now };
  arrivals.add(arrival);
  return () => {
    arrival.landed = ++tick;
  };
}

export async function findPlace(store: RoutingStore, hosts: Host[], now: number, model: string, audience: Audience, conversation: number | null = null): Promise<Place | null> {
  const found = await placeOrWait(store, hosts, now, model, audience, conversation);
  return "freeInMs" in found ? null : found;
}

export async function placeOrWait(store: RoutingStore, hosts: Host[], now: number, model: string, audience: Audience, conversation: number | null = null): Promise<Place | { freeInMs: number }> {
  if (hosts.length === 0) return { freeInMs: Infinity };
  const candidates = await candidatesNow(store, hosts, now, model, audience);
  const host = selectHost(candidates, audience, conversation) ?? (audience === "private" ? shortestLine(candidates, audience) : null);
  return host ? { host, landed: take(host.id, now) } : { freeInMs: soonestFree(candidates) };
}

export async function betterPlace(store: RoutingStore, hosts: Host[], current: string, now: number, model: string, audience: Audience): Promise<Place | "next" | "in_line"> {
  const candidates = await candidatesNow(store, hosts, now, model, audience);
  const mine = candidates.find((candidate) => candidate.host.id === current);
  if (mine && (mine.stats.inFlight <= maxConcurrency(mine.host) || (mine.stats.held ?? mine.stats.inFlight) === 0)) return "next";
  const host = selectHost(candidates.filter((candidate) => candidate.host.id !== current), audience);
  return host ? { host, landed: take(host.id, now) } : "in_line";
}
