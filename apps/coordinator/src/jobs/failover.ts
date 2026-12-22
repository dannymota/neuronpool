import { FIRST_TOKEN_DEADLINE_MS, HEARTBEAT_INTERVAL_MS, JOB_WAIT_MS, LEASE_MS, LINKED_HEARTBEAT_MS, OFFLINE_AFTER_MS, QUEUE_DEPTH_CAPACITY_MULTIPLIER, STALL_BACKOFF_BASE_MS, STALL_BACKOFF_MOST_MS, STALL_TOGETHER_MS, STALL_TIMEOUTS_BEFORE_BACKOFF, STALL_WINDOW_MS, hostOnline, modelsMatch, refusalOf, OUT_OF_MEMORY, trySeal } from "@neuronpool/shared";
import { READER_LEFT, type FirstEvent, type JobWaitOptions, type JobHub } from "./job-hub";
import { recountAnswer, returnUnreadableAnswer } from "../billing/holdback";
import { fairCounts, mostCounts, usedCounts, withinMost, type Counts } from "../billing/token-count";
import { abandonJob } from "../billing/metering";
import { recountPoolAnswer } from "../pools/pool-quota";
import { betterPlace, findPlace, type Place } from "./placement";
import { measureAnswer } from "./speed";
import { noRing, type Ring } from "./ring";
import { isConnectReady } from "./scoring";
import { coordinatorKey, createCoordinatorChannel, dropCoordinatorChannel } from "./seal";
import { log } from "../log";
import { seeing } from "../models/sight";
import type { NeuronpoolStore } from "../storage/store";
import { earlierParts, type AnswerPart, type ChatRequest, type Host, type Job } from "../types";

export type JobFailoverContext = {
  forwarded: ChatRequest;
  eligibleHostIds: string[] | null;
  orgId?: string | null;
  placedOn?: string;
};

const plaintextByJob = new Map<string, JobFailoverContext>();

export function rememberJobPlaintext(jobId: string, ctx: JobFailoverContext): void {
  plaintextByJob.set(jobId, ctx);
}

export function takeJobPlaintext(jobId: string): JobFailoverContext | undefined {
  return plaintextByJob.get(jobId);
}

export function dropJobPlaintext(jobId: string): void {
  plaintextByJob.delete(jobId);
}

export function isQueueOverloaded(depth: number, capacity: number): boolean {
  if (capacity <= 0) return false;
  return depth >= QUEUE_DEPTH_CAPACITY_MULTIPLIER * capacity;
}

type StallState = { times: number[]; backoffUntil: number };
const stalls = new Map<string, StallState>();

export function resetStallStateForTests(): void {
  stalls.clear();
  plaintextByJob.clear();
}

export function recordStallTimeout(hostId: string, now: number): number {
  const windowStart = now - STALL_WINDOW_MS;
  for (const [id, state] of stalls) if (state.backoffUntil <= now && (state.times.at(-1) ?? 0) < windowStart) stalls.delete(id);
  const prev = stalls.get(hostId) ?? { times: [], backoffUntil: 0 };
  if (now - (prev.times.at(-1) ?? Number.NEGATIVE_INFINITY) < STALL_TOGETHER_MS) return prev.backoffUntil;
  const times = [...prev.times.filter((t) => t >= windowStart), now];
  let backoffUntil = prev.backoffUntil;
  if (times.length >= STALL_TIMEOUTS_BEFORE_BACKOFF) {
    const over = times.length - STALL_TIMEOUTS_BEFORE_BACKOFF;
    backoffUntil = now + Math.min(STALL_BACKOFF_MOST_MS, STALL_BACKOFF_BASE_MS * 2 ** over);
  }
  stalls.set(hostId, { times, backoffUntil });
  return backoffUntil;
}

export function hostBackoffUntil(hostId: string): number {
  return stalls.get(hostId)?.backoffUntil ?? 0;
}

export function isHostBackingOff(hostId: string, now: number): boolean {
  return hostBackoffUntil(hostId) > now;
}

export async function penalizeHostTimeout(store: NeuronpoolStore, hostId: string, now: number): Promise<void> {
  await store.applyHostEvent(hostId, "timeout", {}, now);
}

function hostModels(host: Host): string[] {
  try {
    const parsed = JSON.parse(host.models_json);
    return Array.isArray(parsed) ? (parsed as string[]) : [];
  } catch {
    return [];
  }
}

export async function orgOverlayHosts(store: NeuronpoolStore, orgId: string, hosts: Host[]): Promise<Host[]> {
  const owners = new Set(
    (await store.listOrgMembers(orgId)).filter((m) => m.role !== "auditor").map((m) => m.account_id),
  );
  return hosts.filter((h) => h.org_id === orgId && owners.has(h.account_id));
}

function jobOrgId(job: Job, ctx: JobFailoverContext): string | null {
  return job.org_id ?? ctx.orgId ?? null;
}

async function capableForJob(store: NeuronpoolStore, job: Job, ctx: JobFailoverContext, now: number, among?: readonly string[]): Promise<Host[]> {
  const allowed = ctx.eligibleHostIds ? new Set(ctx.eligibleHostIds) : null;
  const ids = among ? among.filter((id) => !allowed || allowed.has(id)) : ctx.eligibleHostIds;
  const hosts = (await store.hostsThatMayTake(job.id, ids, now - OFFLINE_AFTER_MS)).filter((h) => hostOnline(h.last_heartbeat_at, now) && h.paused_at == null);
  let capable = hosts.filter((h) => modelsMatch(hostModels(h), job.model));
  const orgId = jobOrgId(job, ctx);
  if (orgId) capable = await orgOverlayHosts(store, orgId, capable);
  return seeing(store, capable, job.model, ctx.forwarded.messages);
}

function sealOrPlain(
  jobId: string,
  forwarded: ChatRequest,
  winner: Host | null,
  key: (jobId: string) => string,
): { requestJson: string; assignedHostId: string | null } {
  if (winner && isConnectReady(winner)) {
    const sealed = trySeal(winner.seal_pubkey!, JSON.stringify(forwarded));
    if (sealed) return { requestJson: JSON.stringify({ sealed, coordinator_epk: key(jobId) }), assignedHostId: winner.id };
  }
  return { requestJson: JSON.stringify(forwarded), assignedHostId: winner?.id ?? null };
}

const audienceOf = (job: Job) => (job.billable === 0 ? "private" : "public");
const NOBODY: ReadonlySet<string> = new Set();

type Move = "failed" | "waiting" | "lost";

async function putJob(store: NeuronpoolStore, job: Job, ctx: JobFailoverContext, place: Place, now: number, why: Move, parts?: AnswerPart[]): Promise<boolean> {
  const orgId = jobOrgId(job, ctx);
  const { requestJson, assignedHostId } = sealOrPlain(job.id, ctx.forwarded, place.host, why === "failed" ? createCoordinatorChannel : coordinatorKey);
  const guard = why === "waiting" && job.assigned_host_id ? { waitingFor: job.assigned_host_id } : ({ unfinished: true } as const);
  try {
    const moved = await store.updateJob(
      job.id,
      { status: "queued", host_id: null, lease_expires_at: null, error: null, completed_at: null, started_at: null, assigned_host_id: assignedHostId, request_json: requestJson, org_id: orgId, ...(job.progress ? { progress: 0 } : {}), ...(parts ? { earlier_parts: JSON.stringify(parts) } : {}) },
      now,
      guard,
    );
    return moved != null;
  } finally {
    place.landed();
  }
}

type Seen = { others: number; working: number; allowed: number };

async function placeElsewhere(store: NeuronpoolStore, job: Job, ctx: JobFailoverContext, excludeHostIds: ReadonlySet<string>, now: number, seen?: Seen): Promise<Place | null> {
  const all = await capableForJob(store, job, ctx, now);
  const capable = all.filter((h) => !excludeHostIds.has(h.id) && !isHostBackingOff(h.id, now));
  if (seen) {
    seen.allowed = all.length;
    seen.others = capable.length;
    const busy = capable.length === 0 && all.length > 0 ? new Set((await store.hostRoutingLoad(all.map((h) => h.id))).filter((row) => (row.held ?? row.in_flight) > 0).map((row) => row.host_id)) : NOBODY;
    seen.working = all.filter((h) => busy.has(h.id)).length;
  }
  return findPlace(store, capable, now, job.model, audienceOf(job));
}

export const SOUND_UNREAD = "audio_format_unsupported";
const NAMED_FAILURES: ReadonlySet<string> = new Set([SOUND_UNREAD, OUT_OF_MEMORY]);

export async function answerUnreadable(store: NeuronpoolStore, jobId: string, now: number): Promise<void> {
  if (await abandonJob(store, jobId, "seal_open_failed", now)) return;
  const job = await store.getJob(jobId);
  if (!job || job.status !== "completed") return;
  if (job.billable === 0) await recountPoolAnswer(store, jobId, 0, 0);
  else await returnUnreadableAnswer(store, jobId, now);
  if (job.host_id) await store.applyHostEvent(job.host_id, "timeout", {}, now);
}

async function moveFailed(store: NeuronpoolStore, jobId: string, now: number, letGo?: (attempt: number) => Promise<boolean>, away: ReadonlySet<string> = NOBODY, seen?: Seen): Promise<Host | "spoke" | null> {
  const job = await store.getJob(jobId);
  const ctx = takeJobPlaintext(jobId);
  if (!job || !ctx || refusalOf(job.error ?? "")) return null;
  const failedHostId = job.host_id ?? job.assigned_host_id ?? null;
  const place = await placeElsewhere(store, job, ctx, new Set([...away, ...(failedHostId ? [failedHostId] : [])]), now, seen);
  if (!place) return null;
  if (letGo && !(await letGo(job.attempt ?? 0))) {
    place.landed();
    return "spoke";
  }
  if (failedHostId) {
    recordStallTimeout(failedHostId, now);
    if (audienceOf(job) === "public") await penalizeHostTimeout(store, failedHostId, now);
  }
  return (await putJob(store, job, ctx, place, now, "failed")) ? place.host : null;
}

export async function moveOn(store: NeuronpoolStore, jobId: string, now: number): Promise<Host | null> {
  const moved = await moveFailed(store, jobId, now);
  return moved === "spoke" ? null : moved;
}

type Turn = { wait: "next" | "in_line" | "nobody" } | { movedTo: Host };

async function waitForTurn(store: NeuronpoolStore, jobId: string, now: number, away: ReadonlySet<string>): Promise<Turn> {
  const job = await store.getJob(jobId);
  const ctx = takeJobPlaintext(jobId);
  if (!job || !ctx || job.status !== "queued" || !job.assigned_host_id) return { wait: "next" };
  const usable = (hosts: Host[]) => hosts.filter((h) => !isHostBackingOff(h.id, now) && !away.has(h.id));
  const audience = audienceOf(job);
  const mine = usable(await capableForJob(store, job, ctx, now, [job.assigned_host_id]));
  if (mine.length > 0 && (await betterPlace(store, mine, job.assigned_host_id, now, job.model, audience)) === "next") return { wait: "next" };
  const open = await store.hostIdsWithRoom(ctx.eligibleHostIds, now - OFFLINE_AFTER_MS);
  const others = open.length > 0 ? usable(await capableForJob(store, job, ctx, now, open)).filter((h) => h.id !== job.assigned_host_id) : [];
  const place = await betterPlace(store, [...mine, ...others], job.assigned_host_id, now, job.model, audience);
  if (typeof place === "string") return { wait: place === "in_line" && mine.length === 0 ? "nobody" : place };
  return (await putJob(store, job, ctx, place, now, "waiting")) ? { movedTo: place.host } : { wait: "next" };
}

export function carryOn(request: ChatRequest, said: string): ChatRequest | null {
  if (!said) return request;
  if (request.tools || request.response_format || !Array.isArray(request.messages)) return null;
  const left = typeof request.max_tokens === "number" ? { max_tokens: Math.max(1, Math.floor(request.max_tokens - said.length / CHARACTERS_PER_TOKEN)) } : {};
  return { ...request, ...left, messages: [...request.messages, { role: "assistant", content: said }] };
}

export type Carried = { request: ChatRequest; said: string };

async function moveLost(store: NeuronpoolStore, jobId: string, carry: (attempt: number) => Promise<Carried | null>, now: number, away: ReadonlySet<string>): Promise<Host | "ended" | "nowhere" | "stuck"> {
  const job = await store.getJob(jobId);
  const ctx = takeJobPlaintext(jobId);
  if (!job || !ctx || job.status === "completed") return "ended";
  const lostHostId = job.host_id ?? job.assigned_host_id ?? null;
  const place = await placeElsewhere(store, job, ctx, new Set([...away, ...(lostHostId ? [lostHostId] : [])]), now);
  if (!place) return "nowhere";
  const carried = await carry(job.attempt ?? 0);
  if (!carried) {
    place.landed();
    return "stuck";
  }
  const next = { ...ctx, forwarded: carried.request };
  rememberJobPlaintext(jobId, next);
  const parts = earlierParts(job);
  const written = Math.ceil(carried.said.length / CHARACTERS_PER_TOKEN) - parts.reduce((sum, part) => sum + part.completion_tokens, 0);
  const withLost = job.host_id && written > 0 ? [...parts, { host_id: job.host_id, completion_tokens: written }] : parts;
  return (await putJob(store, job, next, place, now, "lost", withLost)) ? place.host : "nowhere";
}

async function pickedUp(store: NeuronpoolStore, jobId: string): Promise<boolean> {
  const status = (await store.getJob(jobId))?.status;
  return status === "running" || status === "completed";
}

async function computerNow(store: NeuronpoolStore, jobId: string, now: number, ring: Ring): Promise<"working" | "untaken" | "gone" | "paused" | "barred"> {
  const job = await store.getJob(jobId);
  const untaken = job?.status === "queued";
  const hostId = job?.host_id ?? job?.assigned_host_id;
  if (!hostId) return untaken ? "untaken" : "working";
  const host = await store.getHost(hostId);
  if (host?.revoked_at != null && untaken) return "barred";
  if (!host || !hostOnline(host.last_heartbeat_at, now)) return "gone";
  if (host.paused_at != null && untaken) return "paused";
  if (untaken && (await store.hostsThatMayTake(jobId, [hostId], now - OFFLINE_AFTER_MS)).length === 0) return "barred";
  if ((await ring(hostId)) === "gone") return "gone";
  return untaken ? "untaken" : "working";
}

const CHARACTERS_PER_TOKEN = 4;
const MOST_MOVES = 3;
const MOST_LOOKS = 200;
const RETURN_WAIT_MS = 30_000;
const END_LOOK_MS = 60_000;
const LOST_LOOK_MS = 3_000;
const SILENT_MS = LINKED_HEARTBEAT_MS + HEARTBEAT_INTERVAL_MS;
const LINE_LOOK_MS = 1_500;
const LINE_LOOK_DOUBLINGS = 2;
const MOVE_LOOK_MS = 3_000;
const FINISH_LOOK_MS = 5_000;

const READ_AGAIN_MS = [200, 800];
const READS = /^(get|list|host|count|find)/;

export function steadyReads(store: NeuronpoolStore): NeuronpoolStore {
  return new Proxy(store, {
    get(target, name) {
      const method = Reflect.get(target, name, target) as unknown;
      if (typeof method !== "function") return method;
      const call = (...args: unknown[]) => (method as (...args: unknown[]) => unknown).apply(target, args);
      if (typeof name !== "string" || !READS.test(name)) return call;
      return async (...args: unknown[]) => {
        for (const pause of READ_AGAIN_MS) {
          try {
            return await call(...args);
          } catch {
            await new Promise((resolve) => setTimeout(resolve, pause));
          }
        }
        return call(...args);
      };
    },
  });
}

export type WaitWithFailoverOpts = {
  store: NeuronpoolStore;
  jobs: JobHub;
  jobId: string;
  stream: boolean;
  timeoutMs?: number;
  ttftMs?: number;
  includeUsage?: boolean;
  model?: string;
  locationHint?: DurableObjectLocationHint;
  now: () => number;
  ring?: Ring;
  reader?: AbortSignal;
  keep?: (work: Promise<unknown>) => void;
};

export async function waitWithFailover(opts: WaitWithFailoverOpts): Promise<Response> {
  const timeoutMs = opts.timeoutMs ?? JOB_WAIT_MS;
  const ttftMs = opts.ttftMs ?? FIRST_TOKEN_DEADLINE_MS;
  const waitOpts: JobWaitOptions = { includeUsage: opts.includeUsage, model: opts.model, locationHint: opts.locationHint, reader: opts.reader, unreadable: () => answerUnreadable(store, jobId, opts.now()), counting: { check: (result, said, told) => check(result, said, told), done: () => recounting, left: (heard) => opts.keep?.(readerLeft(heard).catch((error) => log("error", "job.limit_failed", { job_id: jobId, error: String(error) }))) } };
  const { jobs, jobId } = opts;
  const store = steadyReads(opts.store);
  const away = new Set<string>();
  const ring: Ring = async (hostId) => {
    const answer = await (opts.ring ?? noRing)(hostId);
    if (answer === "gone") away.add(hostId);
    else away.delete(hostId);
    return answer;
  };
  const { forwarded: asked, placedOn } = takeJobPlaintext(jobId) ?? {};
  let sent = asked;
  let recounting: Promise<unknown> = Promise.resolve();
  let checked = false;
  const readerLeft = async (heard: string): Promise<void> => {
    if (checked || !sent) return;
    const most = mostCounts(sent, heard);
    const limits = { most_prompt_tokens: most.prompt, most_completion_tokens: most.completion };
    if (await store.updateJob(jobId, limits, opts.now(), { unfinished: true })) return;
    const job = await store.getJob(jobId);
    if (job?.status !== "completed" || !job.result_json?.startsWith('{"sealed"')) return;
    const told = { prompt: job.prompt_tokens ?? 0, completion: job.completion_tokens ?? 0 };
    const fair = withinMost(told, limits);
    if (fair.prompt < told.prompt || fair.completion < told.completion) await recountAnswer(store, jobId, fair, opts.now());
  };
  const check = (result: unknown, said: string | null, told: Counts): Counts => {
    checked = true;
    opts.keep?.(measureAnswer(store, jobId, result, said, opts.now()).catch((error) => log("error", "job.speed_failed", { job_id: jobId, error: String(error) })));
    if (!sent) return told;
    const fair = fairCounts(sent, result, said, told);
    const used = usedCounts(sent, result, said, fair);
    if (fair.prompt < told.prompt || fair.completion < told.completion || used.completion > fair.completion) {
      recounting = recountAnswer(store, jobId, fair, opts.now(), used).catch((error) => log("error", "job.recount_failed", { job_id: jobId, error: String(error) }));
      opts.keep?.(recounting);
    }
    return fair;
  };

  const giveUp = async (reason: string): Promise<void> => {
    let finished = false;
    try {
      const ended = await abandonJob(store, jobId, reason, opts.now());
      finished = !ended && (await store.getJob(jobId))?.status === "completed";
    } finally {
      if (!finished) await jobs.fail(jobId, reason, true);
    }
  };

  const leaveLine = async (): Promise<void> => {
    const job = await store.getJob(jobId);
    if (job?.status !== "queued" || !job.assigned_host_id || job.earlier_parts) return;
    const left = await store.updateJob(jobId, { status: "failed", error: READER_LEFT, completed_at: opts.now() }, opts.now(), { waitingFor: job.assigned_host_id });
    if (!left) return;
    if ((left.billable ?? 1) === 1) await store.releaseFailedHold(jobId, opts.now());
    await jobs.fail(jobId, READER_LEFT, true);
  };
  const leaving = () => {
    const work = leaveLine().catch((error) => log("error", "job.leave_failed", { job_id: jobId, error: String(error) }));
    opts.keep?.(work);
  };
  opts.reader?.addEventListener("abort", leaving, { once: true });
  if (opts.reader?.aborted) leaving();

  let waited = 0;
  const first = async (ms: number): Promise<FirstEvent> => {
    const span = Math.min(ms, timeoutMs - waited);
    if (span <= 0) return "timeout";
    waited += span;
    return jobs.watchFirst(jobId, span);
  };

  const firstEvent = async (): Promise<FirstEvent> => {
    let inLine = 0;
    for (let due = 0; due < ttftMs; ) {
      const look = Math.min(ttftMs, LINE_LOOK_MS * 2 ** Math.min(inLine, LINE_LOOK_DOUBLINGS));
      const before = waited;
      const event = await first(Math.min(look, ttftMs - due));
      if (event !== "timeout") return event;
      if (waited === before) break;
      const turn = await waitForTurn(store, jobId, opts.now(), away);
      if ("movedTo" in turn) await ring(turn.movedTo.id);
      else if (turn.wait === "nobody") break;
      inLine = !("movedTo" in turn) && turn.wait === "in_line" ? inLine + 1 : 0;
      due = "movedTo" in turn || turn.wait === "in_line" ? 0 : due + waited - before;
    }
    return "timeout";
  };

  const begin = async (): Promise<boolean> => {
    const tried = new Set<string>();
    let rang: string | null = null;
    let failures = 0;
    let silent = 0;
    let said: string | null = null;
    for (;;) {
      const event = await firstEvent();
      if (event === "chunk" || event === "completed") return true;
      const job = await store.getJob(jobId);
      if (job?.status === "failed" && job.error === READER_LEFT) return false;
      const holder = job?.host_id ?? job?.assigned_host_id ?? null;
      if (holder ?? rang) tried.add((holder ?? rang)!);
      if (event !== "timeout") failures += 1;
      else if (job?.status === "running") silent += 1;
      if (event === "failed" && job?.status === "failed" && NAMED_FAILURES.has(job.error ?? "")) said = job.error;
      if (waited >= timeoutMs || failures > 1 || silent >= MOST_MOVES) {
        await giveUp(event !== "timeout" ? (said ?? "host_failed") : waited >= timeoutMs ? "job_timeout" : "ttft_timeout");
        return false;
      }
      const seen: Seen = { others: 0, working: 0, allowed: 0 };
      const move = () => moveFailed(store, jobId, opts.now(), (held) => jobs.letGo(jobId, held, true), new Set([...away, ...tried]), seen);
      let host = await move();
      let late: FirstEvent = event;
      for (let alone = 0; !host; ) {
        const computer = await computerNow(store, jobId, opts.now(), ring);
        if (computer === "paused") {
          await giveUp("host_paused");
          return false;
        }
        if (computer === "barred" && seen.allowed === 0) {
          await giveUp("host_barred");
          return false;
        }
        if (event !== "timeout" || alone >= RETURN_WAIT_MS) break;
        const before = waited;
        late = await first(MOVE_LOOK_MS);
        if (late !== "timeout" || waited === before) break;
        alone = seen.others === 0 && seen.working === 0 && computer !== "working" ? alone + waited - before : 0;
        host = await move();
      }
      if (host === "spoke") return true;
      if (host) {
        rang = host.id;
        await ring(host.id);
        continue;
      }
      if (late === "chunk" || late === "completed") return true;
      await giveUp(event !== "timeout" ? (said ?? "no_failover_host") : late === "timeout" ? (waited >= timeoutMs ? "job_timeout" : "ttft_timeout") : late === "failed" ? "host_failed" : "no_failover_host");
      return false;
    }
  };

  const stillWriting = async (): Promise<void> => {
    const job = await store.getJob(jobId);
    if (job?.status === "running" && job.host_id && (job.lease_expires_at ?? 0) < opts.now() + LEASE_MS / 2) await store.renewLease(jobId, job.host_id, opts.now() + LEASE_MS);
  };

  const silent = async (): Promise<boolean> => {
    const job = await store.getJob(jobId);
    const hostId = job?.host_id ?? job?.assigned_host_id;
    if (!job || !hostId || job.status === "completed") return false;
    const answer = await ring(hostId);
    if (answer !== "unlinked") return answer === "gone";
    return opts.now() - ((await store.getHost(hostId))?.last_heartbeat_at ?? 0) > SILENT_MS;
  };

  const seeThrough = async (): Promise<void> => {
    let moves = 0;
    let lostAt: number | null = null;
    let movedAt: number | null = null;
    for (let look = 0; look < MOST_LOOKS; look++) {
      const event = await jobs.watchEnd(jobId, lostAt === null && movedAt === null ? END_LOOK_MS : LOST_LOOK_MS);
      if (event === "done") return;
      if (event === "expired") return giveUp("job_timeout");
      if (event === "going" || event === "open") lostAt = movedAt = null;
      if (event === "going") await stillWriting();
      if ((event === "open" || event === "quiet") && movedAt === null && (await silent())) lostAt ??= opts.now();
      if (event === "lost" || event === "failed") lostAt ??= opts.now();
      if (event === "quiet" && movedAt !== null && opts.now() - movedAt >= ttftMs) {
        if (await pickedUp(store, jobId)) movedAt = null;
        else lostAt ??= opts.now();
      }
      if (lostAt === null) continue;
      const sayable = async (): Promise<string | null> => (opts.stream ? jobs.said(jobId) : "");
      const before = await sayable();
      const able = asked !== undefined && before !== null && moves < MOST_MOVES && carryOn(asked, before) !== null;
      const carry = async (held: number): Promise<Carried | null> => {
        await jobs.letGo(jobId, held);
        const said = await sayable();
        const request = asked && said !== null ? carryOn(asked, said) : null;
        if (request) sent = request;
        return request && said !== null ? { request, said } : null;
      };
      const to = able ? await moveLost(store, jobId, carry, opts.now(), away) : "nowhere";
      if (to === "ended") return;
      if (to === "stuck" || (to === "nowhere" && (event === "failed" || moves >= MOST_MOVES || opts.now() - lostAt > RETURN_WAIT_MS))) return giveUp(event === "failed" ? "host_failed" : "host_lost");
      if (to === "nowhere") continue;
      moves += 1;
      lostAt = null;
      movedAt = (await ring(to.id)) === "gone" ? opts.now() - ttftMs : opts.now();
    }
  };

  const watch = async (): Promise<void> => {
    try {
      const wake = async () => {
        const hostId = placedOn ?? (await store.getJob(jobId))?.assigned_host_id;
        if (hostId) await ring(hostId);
      };
      const [begun] = await Promise.all([begin(), wake()]);
      if (begun) await seeThrough();
    } catch (error) {
      log("error", "job.watch_failed", { job_id: jobId, error: String(error) });
      await giveUp("internal_error").catch((again) => log("error", "job.give_up_failed", { job_id: jobId, error: String(again) }));
    } finally {
      dropJobPlaintext(jobId);
    }
  };

  const waitP = jobs.wait(jobId, opts.stream, timeoutMs, waitOpts);
  const watching = watch();
  opts.keep?.(watching);
  const res = await waitP;
  if (!opts.stream && res.status === 504) {
    const ended = await abandonJob(store, jobId, "job_timeout", opts.now());
    const finished = !ended && (await store.getJob(jobId))?.status === "completed";
    const late = finished ? await jobs.wait(jobId, false, FINISH_LOOK_MS, waitOpts) : res;
    dropCoordinatorChannel(jobId);
    return late;
  }
  return res;
}
