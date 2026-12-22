import { hostOnline } from "@neuronpool/shared";
import type { Host } from "../types";

export const PAUSE_REASONS = ["schedule", "owner_active", "unknown_idle", "manual", "stopping"] as const;
export type PauseReason = (typeof PAUSE_REASONS)[number];
export type Pause = { reason: PauseReason | null; until: number | null };

const AHEAD_MOST_MS = 9 * 24 * 60 * 60_000;

export function pauseFrom(body: Record<string, unknown>, now: number): Pause | null {
  if (typeof body.paused_reason !== "string" || body.paused_reason === "") return null;
  const reason = PAUSE_REASONS.find((known) => known === body.paused_reason) ?? null;
  const until = Number(body.paused_until);
  const ahead = reason === "schedule" && Number.isSafeInteger(until) && until > now && until - now <= AHEAD_MOST_MS;
  return { reason, until: ahead ? until : null };
}

type Paused = Pick<Host, "paused_at" | "paused_reason" | "paused_until">;

function span(ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  if (minutes < 60) return `${minutes} ${minutes === 1 ? "minute" : "minutes"}`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} ${hours === 1 ? "hour" : "hours"}`;
  return `${Math.round(hours / 24)} days`;
}

export function pauseCopy(host: Paused, now: number): string {
  switch (host.paused_reason) {
    case "schedule":
      return host.paused_until != null && host.paused_until > now ? `Paused. Sharing hours start in ${span(host.paused_until - now)}` : "Paused outside sharing hours";
    case "owner_active":
      return "Paused while in use";
    case "unknown_idle":
      return "Paused. Can’t tell when it’s idle";
    case "stopping":
      return "Stopping";
    default:
      return "Paused";
  }
}

export function resumeCopy(host: Paused, now: number): string {
  switch (host.paused_reason) {
    case "schedule":
      return host.paused_until != null && host.paused_until > now ? `Its sharing hours start in ${span(host.paused_until - now)}.` : "It is outside its sharing hours.";
    case "owner_active":
      return "It answers once nobody is using it.";
    case "unknown_idle":
      return "It can't tell when it's idle. Turn off its idle wait to share.";
    case "stopping":
      return "NeuronPool is closing on it. Start it again.";
    default:
      return "Run neuronpool resume on it.";
  }
}

export function pausedComputers<T extends Host>(hosts: readonly T[], now: number): T[] {
  return hosts.filter((host) => host.paused_at != null && host.revoked_at == null && hostOnline(host.last_heartbeat_at, now));
}
