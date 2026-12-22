import { trustMeets, isSealKey } from "@neuronpool/shared";
import { QUARANTINE_THRESHOLD, REPUTATION_START, reputationState } from "../hosts/reputation";
import type { Host } from "../types";

export function maxConcurrency(host: Pick<Host, "max_concurrency">): number {
  const raw = host.max_concurrency;
  if (raw == null || !Number.isFinite(raw) || raw < 1) return 1;
  return Math.floor(raw);
}

export function isConnectReady(host: Pick<Host, "seal_pubkey">): boolean {
  return isSealKey(host.seal_pubkey);
}

export type HostRoutingStats = {
  inFlight: number;
  held?: number;
  lastAssignedAt: number | null;
};

export const DEFAULT_STATS: HostRoutingStats = { inFlight: 0, held: 0, lastAssignedAt: null };

export const W_REPUTATION = 1;
export const W_TRUST = 15;
export const W_PROBATION = 40;
export const W_CONNECT = 25;
export const W_TTFT = 0.01;
export const W_TPS = 0.2;
export const W_LOAD = 50;
export const TTFT_REFERENCE_MS = 1000;
export const TTFT_MOST_MS = 5_000;
export const TPS_MOST = 250;

export type Speed = { tps: number | null; first_ms: number | null };

export function scoreHost(host: Host, inFlight = 0, speed?: Speed, usual: { tps: number; first: number } = { tps: 0, first: TTFT_REFERENCE_MS }): number {
  const rep = reputationState(host);
  let score = W_REPUTATION * (host.reputation ?? REPUTATION_START);
  if (trustMeets(host.trust_level ?? "none", "software")) score += W_TRUST;
  if (rep.probation === 1) score -= W_PROBATION;
  if (isConnectReady(host)) score += W_CONNECT;
  score -= W_TTFT * Math.min(TTFT_MOST_MS, speed?.first_ms ?? usual.first);
  score += (W_TPS * Math.min(TPS_MOST, speed?.tps ?? usual.tps)) / (1 + inFlight);
  score -= (W_LOAD * inFlight) / maxConcurrency(host);
  return score;
}

export type Candidate = { host: Host; stats: HostRoutingStats; speed?: Speed };

function isQuarantined(host: Host): boolean {
  return (host.quarantined ?? 0) === 1 || (host.reputation ?? REPUTATION_START) < QUARANTINE_THRESHOLD;
}

export type Audience = "public" | "private";

const mayAnswer = (host: Host, audience: Audience) => audience === "private" || !isQuarantined(host);

const speedOf = ({ speed }: Candidate, known: number) => speed?.tps || known;

function middleOf(candidates: Candidate[], field: keyof Speed): number | undefined {
  const known = candidates.flatMap(({ speed }) => speed?.[field] ?? []).sort((a, b) => a - b);
  return known[Math.floor((known.length - 1) / 2)];
}

const ABOUT_AS_GOOD = { private: (best: number) => best * 0.85, public: (best: number) => best - 2 };
const ABOUT_AS_FAST = 0.85;

function mix(value: number): number {
  let mixed = Math.imul(value ^ (value >>> 16), 0x45d9f3b);
  mixed = Math.imul(mixed ^ (mixed >>> 16), 0x45d9f3b);
  return (mixed ^ (mixed >>> 16)) >>> 0;
}

export function fingerprint(text: string, from = 0x811c9dc5): number {
  let hash = from;
  for (let at = 0; at < text.length; at++) hash = Math.imul(hash ^ text.charCodeAt(at), 0x01000193);
  return mix(hash);
}

export function selectHost(candidates: Candidate[], audience: Audience = "public", conversation: number | null = null): Host | null {
  const eligible = candidates.filter(({ host, stats }) => mayAnswer(host, audience) && stats.inFlight < maxConcurrency(host));
  if (eligible.length === 0) return null;
  let best: Candidate | null = null;
  let bestScore = -Infinity;
  const scores = new Map<Candidate, number>();
  const fastest = Math.max(1, ...eligible.map((candidate) => speedOf(candidate, 0)));
  const usual = { tps: middleOf(eligible, "tps") ?? 0, first: middleOf(eligible, "first_ms") ?? TTFT_REFERENCE_MS };
  const untried = audience === "private" ? fastest : usual.tps;
  for (const cand of eligible) {
    const score = audience === "private" ? speedOf(cand, fastest) / (1 + cand.stats.inFlight) : scoreHost(cand.host, cand.stats.inFlight, cand.speed, usual);
    scores.set(cand, score);
    if (best === null || score > bestScore || (score === bestScore && breaksTie(cand, best))) {
      best = cand;
      bestScore = score;
    }
  }
  if (conversation === null) return best?.host ?? null;
  const enough = ABOUT_AS_GOOD[audience](bestScore);
  const quick = (best ? speedOf(best, untried) : 0) * ABOUT_AS_FAST;
  let home: { host: Host; pull: number } | null = null;
  for (const [candidate, score] of scores) {
    const { host } = candidate;
    if (score < enough || speedOf(candidate, untried) < quick) continue;
    const pull = fingerprint(host.id, conversation);
    if (home === null || pull > home.pull) home = { host, pull };
  }
  return home?.host ?? best?.host ?? null;
}

export const LINE_PER_SLOT = 8;
export const LINE_PER_SLOT_MOST = 64;
export const LINE_MOST_MS = 60_000;
const USUAL_ANSWER_TOKENS = 256;

function answerMs({ speed }: Candidate): number | null {
  return speed?.tps ? (speed.first_ms ?? 0) + (USUAL_ANSWER_TOKENS / speed.tps) * 1000 : null;
}

function hasRoom(candidate: Candidate): boolean {
  const slots = maxConcurrency(candidate.host);
  const ahead = (candidate.stats.inFlight + 1 - slots) / slots;
  if (ahead <= LINE_PER_SLOT) return true;
  const each = answerMs(candidate);
  return each !== null && ahead <= LINE_PER_SLOT_MOST && ahead * each <= LINE_MOST_MS;
}

export function soonestFree(candidates: Candidate[]): number {
  return Math.min(Infinity, ...candidates.map((candidate) => (answerMs(candidate) ?? Infinity) / maxConcurrency(candidate.host)));
}

export function shortestLine(candidates: Candidate[], audience: Audience): Host | null {
  const open = candidates.filter((candidate) => mayAnswer(candidate.host, audience) && hasRoom(candidate));
  const fastest = Math.max(1, ...open.map((candidate) => speedOf(candidate, 0)));
  const wait = (candidate: Candidate) => (candidate.stats.inFlight + 1 - maxConcurrency(candidate.host)) / (maxConcurrency(candidate.host) * speedOf(candidate, fastest));
  return open.reduce<Candidate | null>((best, candidate) => (best && wait(best) <= wait(candidate) ? best : candidate), null)?.host ?? null;
}

function breaksTie(candidate: Candidate, incumbent: Candidate): boolean {
  const a = candidate.stats.lastAssignedAt;
  const b = incumbent.stats.lastAssignedAt;
  if (a !== b) {
    if (a === null) return true;
    if (b === null) return false;
    return a < b;
  }
  return candidate.host.id < incumbent.host.id;
}
