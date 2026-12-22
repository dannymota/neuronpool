import { hostOnline } from "@neuronpool/shared";
import type { Host } from "../types";
import { reputationState } from "./reputation";

type Shared = Pick<Host, "sell_idle" | "revoked_at" | "paused_at" | "unverifiable" | "last_heartbeat_at" | "reputation" | "probation" | "quarantined">;

export function offeredToStrangers(host: Shared): boolean {
  return (host.sell_idle ?? 0) === 1 && host.revoked_at == null && (host.unverifiable ?? 0) !== 1 && reputationState(host).quarantined !== 1;
}

export function sharesWithStrangers(host: Shared, now: number): boolean {
  return offeredToStrangers(host) && host.paused_at == null && hostOnline(host.last_heartbeat_at, now);
}

export function shownToStrangers(host: Shared, now: number): boolean {
  return (host.sell_idle ?? 0) === 1 && host.revoked_at == null && host.paused_at == null && hostOnline(host.last_heartbeat_at, now);
}
