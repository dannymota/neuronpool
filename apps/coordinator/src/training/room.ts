import {
  EXAMPLES_PER_BLOCK,
  type ChunkReport,
  type StoredFile,
  type TrainerHere,
  type TrainerMessage,
  type TrainerOrder,
  type TrainingError,
  type TrainingGoal,
  type TrainingMode,
  type Turn,
} from "@neuronpool/shared";

export type MemberState = { at: "preparing" } | { at: "working" } | { at: "failed"; error: TrainingError };

export type Member = {
  host: string;
  state: MemberState;
  joined: number;
  seen: number;
  holds: number | null;
  print: string | null;
  replayed: boolean;
  pending: number | null;
  saving: number | null;
  mode: TrainingMode | null;
  avoid: string[];
  moving: number;
  pace: number;
  used: number;
  last: number | null;
  weight: number;
  turns: number;
  reloads: number;
  restart?: boolean;
  strikes?: number;
  finishTries?: number;
  finishAt?: number;
  lighter?: number;
};

export type Opinion = { by: string; before: number; after: number; good: boolean };
export type Chunk = ChunkReport & { host: string; opinions: Opinion[]; asked: Record<string, number> };
export type Given = { blocks: number[]; seconds: number };

export type OpenRound = {
  number: number;
  startedAt: number;
  seconds: number;
  given: Record<string, Given>;
  chunks: Record<string, Chunk>;
};

export type ClosedChunk = Omit<Chunk, "asked"> & { counted: boolean; scale: number };
export type ClosedRound = {
  number: number;
  at: number;
  seconds: number;
  check: number | null;
  loss: number | null;
  notes: Record<string, number>;
  chunks: ClosedChunk[];
};

export type ResultFile = StoredFile & { name: string; part?: string };

export type RoomStatus =
  | { at: "running" }
  | { at: "finishing"; by: string | null; since: number }
  | { at: "done"; files: ResultFile[] }
  | { at: "stopped" }
  | { at: "failed"; error: TrainingError };

type Checkpoint = { round: number; done: number; print: string | null; files: StoredFile[]; at: number };

export type Room = {
  id: string;
  status: RoomStatus;
  goal: TrainingGoal;
  weightBytes: number;
  strict: boolean;
  expected: string[];
  members: Record<string, Member>;
  round: OpenRound | null;
  next: number;
  log: Turn[];
  checkpoint: Checkpoint;
  saver: { host: string; round: number; done: number; since: number } | null;
  saveWanted: boolean;
  alone: { host: string; round: number } | null;
  prints: Record<string, Record<string, Record<string, number>>>;
  nextBlock: number;
  returned: number[];
  spent: Array<{ round: number; blocks: number[] }>;
  done: number;
  lastCheck: number | null;
  firstReadyAt: number | null;
  createdAt: number;
};

export type RoomOutcome = { order: TrainerOrder; closed: ClosedRound | null; dropped: StoredFile[] };

export const AWAY_MS = 60_000;
export const LOST_MS = 300_000;
export const GATHER_MS = 120_000;
export const POLL_MS = 1_500;
export const FIRST_ROUND_SECONDS = 20;
export const MAX_ROUND_SECONDS = 600;
export const SHORT_TRAINING_SECONDS = 4 * 3600;
export const ALONE_SAVE_MS = 15 * 60_000;
export const CHECK_SLACK = 0.02;
export const CHECK_FLOOR = 0.002;
export const SCORE_TOLERANCE = 0.02;
export const MODE_TOLERANCE = 0.25;
export const EXACT = "float32";
export const STRIKES = 3;
const SAVE_LIMIT_MS = 45 * 60_000;
const FINISH_LIMIT_MS = 60 * 60_000;
export const FINISH_PAUSES_MS = [0, 60_000, 5 * 60_000];
const FINISH_GATHER_MS = 30_000;
const NORM_ROOM = 4;
const MAX_RELOADS = 4;
const MAX_BLOCKS = 64;

export function newRoom(input: { id: string; goal: TrainingGoal; weightBytes: number; strict: boolean; expected: string[]; now: number }): Room {
  return {
    id: input.id,
    status: { at: "running" },
    goal: input.goal,
    weightBytes: input.weightBytes,
    strict: input.strict,
    expected: input.expected,
    members: {},
    round: null,
    next: 0,
    log: [],
    checkpoint: { round: 0, done: 0, print: null, files: [], at: input.now },
    saver: null,
    saveWanted: false,
    alone: null,
    prints: {},
    nextBlock: 0,
    returned: [],
    spent: [],
    done: 0,
    lastCheck: null,
    firstReadyAt: null,
    createdAt: input.now,
  };
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

const sum = (values: number[]) => values.reduce((total, value) => total + value, 0);
const turnFiles = (turns: Turn[]) => turns.flatMap((turn) => turn.chunks.map((chunk) => chunk.file));
const modeName = (mode: TrainingMode) => `${mode.device}:${mode.precision}`;

export function goalSize(goal: TrainingGoal): number {
  return goal.kind === "examples" ? Math.max(1, Math.ceil(goal.count / EXAMPLES_PER_BLOCK)) : goal.seconds;
}

export function progressOf(room: Room): number {
  return room.status.at === "done" ? 1 : Math.min(1, room.done / goalSize(room.goal));
}

export function isPresent(member: Member, now: number): boolean {
  return member.state.at !== "failed" && now - member.seen <= AWAY_MS;
}

function presentHost(room: Room, host: string, now: number): boolean {
  const member = room.members[host];
  return member !== undefined && isPresent(member, now);
}

function working(room: Room, now: number): Member[] {
  return Object.values(room.members).filter((member) => member.state.at === "working" && isPresent(member, now));
}

function roundSeconds(room: Room, now: number): number {
  const members = working(room, now);
  const slowestMove = Math.max(0, ...members.map((member) => member.moving)) / 1000;
  const slowestStep = Math.max(0, ...members.map((member) => member.pace));
  const wanted = Math.ceil(Math.max(FIRST_ROUND_SECONDS, Math.min(MAX_ROUND_SECONDS, Math.max(slowestMove * 6, slowestStep * 4))));
  return room.goal.kind === "time" ? Math.max(5, Math.min(wanted, Math.ceil(room.goal.seconds - room.done))) : wanted;
}

function graceMs(round: OpenRound, room: Room): number {
  const members = Object.keys(round.given).flatMap((host) => room.members[host] ?? []);
  return Math.max(30_000, round.seconds * 500, ...members.map((member) => 2 * member.moving + 2_000 * member.pace));
}

function takeBlocks(room: Room, member: Member, sharing: number): number[] {
  const wanted = member.turns === 0 ? 4 : Math.min(MAX_BLOCKS, Math.ceil(member.used * 1.5) + 1);
  const fresh = room.goal.kind === "examples" ? goalSize(room.goal) - room.nextBlock : Number.POSITIVE_INFINITY;
  const left = room.returned.length + fresh;
  const count = Math.min(wanted, Number.isFinite(left) ? Math.ceil(left / sharing) : wanted);
  const again = room.returned.splice(0, count);
  const more = Array.from({ length: count - again.length }, (_, index) => room.nextBlock + index);
  room.nextBlock += more.length;
  return [...again, ...more];
}

function giveBack(room: Room, blocks: number[]): void {
  room.returned = [...new Set([...room.returned, ...blocks])].sort((a, b) => a - b);
}

function verdict(chunk: Chunk): "good" | "bad" | "open" {
  const good = chunk.opinions.filter((opinion) => opinion.good).length;
  const bad = chunk.opinions.length - good;
  if (good > bad) return "good";
  return bad > 1 && bad > good ? "bad" : "open";
}

function settled(room: Room, round: OpenRound, chunk: Chunk, now: number): boolean {
  if (chunk.file === null || verdict(chunk) !== "open") return true;
  return Object.keys(round.given).every((host) => host === chunk.host || !presentHost(room, host, now) || chunk.opinions.some((opinion) => opinion.by === host));
}

function passed(chunk: Chunk, checkedAny: boolean): boolean {
  const good = chunk.opinions.filter((opinion) => opinion.good).length;
  return chunk.opinions.length === 0 ? !checkedAny : good > 0 && good * 2 >= chunk.opinions.length;
}

function sane(chunk: ChunkReport): boolean {
  return [chunk.weight, chunk.steps, chunk.loss, chunk.check, chunk.norm].every(Number.isFinite) && chunk.weight > 0 && chunk.steps > 0 && chunk.norm >= 0;
}

export function agreedPrint(room: Room, round: number): string | null {
  const votes = Object.entries(room.prints[String(round)] ?? {}).map(([print, by]) => ({ print, votes: sum(Object.values(by)) }));
  return votes.reduce<{ print: string; votes: number } | null>((best, item) => (!best || item.votes > best.votes ? item : best), null)?.print ?? null;
}

function vote(room: Room, member: Member): void {
  if (member.holds == null || member.print == null) return;
  const votes = (room.prints[String(member.holds)] ??= {});
  for (const by of Object.values(votes)) delete by[member.host];
  (votes[member.print] ??= {})[member.host] = member.replayed ? 2 : 1;
}

function forgetPrints(room: Room, keep: (round: number) => boolean): void {
  for (const round of Object.keys(room.prints)) if (!keep(Number(round))) delete room.prints[round];
}

function reaches(room: Room, from: number): boolean {
  if (from > room.next) return false;
  return room.log.filter((turn) => turn.round >= from).length === room.next - from;
}

const turnsFrom = (room: Room, from: number) => room.log.filter((turn) => turn.round >= from);

const near = (value: number, reference: number, tolerance: number) => Math.abs(value - reference) <= tolerance * Math.max(0.05, Math.abs(reference));

export function improved(before: number, after: number): boolean {
  return Number.isFinite(before) && Number.isFinite(after) && after <= before + Math.max(CHECK_FLOOR, Math.abs(before) * CHECK_SLACK);
}

function scoreGroup(room: Room, host: string): string {
  const mode = room.members[host]?.mode;
  return !mode || mode.precision === EXACT ? EXACT : modeName(mode);
}

type Scores = { reference: number | null; right: (chunk: Chunk) => boolean };

function judgeScores(room: Room, chunks: Chunk[]): Scores {
  const groups: Record<string, Chunk[]> = {};
  for (const chunk of chunks) if (Number.isFinite(chunk.check)) (groups[scoreGroup(room, chunk.host)] ??= []).push(chunk);
  const agreed: Record<string, number> = {};
  for (const [name, group] of Object.entries(groups)) {
    const middle = median(group.map((chunk) => chunk.check));
    if (group.length !== 2 || near(group[0]!.check, group[1]!.check, SCORE_TOLERANCE)) agreed[name] = middle;
  }
  const everyAgreed = Object.keys(agreed).flatMap((name) => groups[name]!.map((chunk) => chunk.check));
  const reference = agreed[EXACT] ?? (everyAgreed.length > 0 ? median(everyAgreed) : null);
  const right = (chunk: Chunk) => {
    if (chunks.length === 1 || !Number.isFinite(chunk.check)) return true;
    const name = scoreGroup(room, chunk.host);
    const own = agreed[name];
    if (own === undefined) {
      if (reference == null) return name === EXACT;
      const other = groups[name]!.find((item) => item !== chunk)!;
      const closer = Math.abs(chunk.check - reference) <= Math.abs(other.check - reference);
      return near(chunk.check, reference, MODE_TOLERANCE) && (name === EXACT || closer);
    }
    if (!near(chunk.check, own, SCORE_TOLERANCE)) return false;
    return name === EXACT || reference == null || near(own, reference, MODE_TOLERANCE);
  };
  return { reference, right };
}

function closeRound(room: Room, now: number): { closed: ClosedRound; dropped: StoredFile[] } {
  const round = room.round!;
  const chunks = Object.values(round.chunks).sort((a, b) => (a.host < b.host ? -1 : 1));
  const alone = chunks.length === 1 && chunks[0]!.file === null;
  const scores = judgeScores(room, chunks);
  const reference = scores.reference;
  const start = agreedPrint(room, round.number);
  const checkedAny = chunks.some((chunk) => chunk.opinions.length > 0);
  const scoredRight = scores.right;
  const counted = chunks.filter((chunk) => sane(chunk) && (start == null || chunk.start === start) && (alone || (chunk.file !== null && scoredRight(chunk) && passed(chunk, checkedAny))));
  const middle = counted.length > 0 ? median(counted.map((chunk) => chunk.norm)) : 0;
  const scaleOf = (chunk: Chunk) => (middle > 0 && chunk.norm > NORM_ROOM * middle ? (NORM_ROOM * middle) / chunk.norm : 1);
  const dropped = chunks.flatMap((chunk) => (chunk.file && !counted.includes(chunk) ? [chunk.file] : []));
  const usedBlocks: number[] = [];
  for (const [host, given] of Object.entries(round.given)) {
    const member = room.members[host];
    const chunk = round.chunks[host];
    const used = chunk ? given.blocks.filter((block) => chunk.blocks.includes(block)) : [];
    const good = chunk !== undefined && counted.includes(chunk);
    giveBack(room, good ? given.blocks.filter((block) => !used.includes(block)) : given.blocks);
    if (good) usedBlocks.push(...used);
    if (!member || !chunk) continue;
    member.used = used.length;
    member.last = chunk.blocks.at(-1) ?? member.last;
    member.pace = chunk.pace;
    member.turns += 1;
    if (good) member.weight += chunk.weight;
    if (scoredRight(chunk)) {
      member.strikes = 0;
    } else if (member.mode && !(member.mode.device === "cpu" && member.mode.precision === EXACT)) {
      member.avoid = [...new Set([...member.avoid, modeName(member.mode)])];
      member.restart = true;
    } else {
      member.strikes = (member.strikes ?? 0) + 1;
    }
  }
  const seconds = Math.max(1, (now - round.startedAt) / 1000);
  const weight = sum(counted.map((chunk) => chunk.weight));
  const notes: Record<string, number> = {};
  for (const chunk of counted) for (const [name, value] of Object.entries(chunk.notes)) notes[name] = (notes[name] ?? 0) + (value * chunk.weight) / weight;
  const closed: ClosedRound = {
    number: round.number,
    at: now,
    seconds,
    check: reference ?? (chunks.length > 0 ? median(chunks.map((chunk) => chunk.check)) : null),
    loss: weight > 0 ? sum(counted.map((chunk) => chunk.loss * chunk.weight)) / weight : null,
    notes,
    chunks: chunks.map(({ asked: _asked, ...chunk }, at) => ({ ...chunk, counted: counted.includes(chunks[at]!), scale: scaleOf(chunks[at]!) })),
  };
  room.round = null;
  if (counted.length === 0) return { closed, dropped };
  if (alone) {
    dropped.push(...turnFiles(room.log));
    room.log = [];
    room.alone = { host: counted[0]!.host, round: round.number + 1 };
  } else {
    const refused = chunks.filter((chunk) => !counted.includes(chunk)).map((chunk) => chunk.host);
    room.log.push({ round: round.number, refused, chunks: counted.map((chunk) => ({ host: chunk.host, weight: chunk.weight, scale: scaleOf(chunk), file: chunk.file! })) });
    room.alone = null;
  }
  room.next = round.number + 1;
  room.done += room.goal.kind === "time" ? seconds : usedBlocks.length;
  room.spent.push({ round: round.number, blocks: usedBlocks });
  room.lastCheck = closed.check;
  forgetPrints(room, (number) => number >= room.next - 3 || number === room.checkpoint.round);
  const logBytes = sum(turnFiles(room.log).map((file) => file.size));
  if (alone ? now - room.checkpoint.at > ALONE_SAVE_MS : logBytes > 2 * room.weightBytes && room.log.length > 8) room.saveWanted = true;
  return { closed, dropped };
}

function roundReady(room: Room, now: number): boolean {
  const round = room.round;
  if (!round) return false;
  const chunks = Object.values(round.chunks);
  if (chunks.length === 0) return false;
  const grace = graceMs(round, room);
  const deadline = round.startedAt + round.seconds * 1000 + grace;
  const everyoneIn = Object.keys(round.given).every((host) => round.chunks[host] || !presentHost(room, host, now));
  const everythingChecked = chunks.every((chunk) => settled(room, round, chunk, now));
  if (everyoneIn || now >= deadline) return everythingChecked || now >= deadline + grace;
  return false;
}

function advance(room: Room, now: number): { closed: ClosedRound | null; dropped: StoredFile[] } {
  if (room.status.at !== "running") return { closed: null, dropped: [] };
  let result: { closed: ClosedRound | null; dropped: StoredFile[] } = { closed: null, dropped: [] };
  if (roundReady(room, now)) {
    result = closeRound(room, now);
  } else if (room.round && Object.keys(room.round.chunks).length === 0 && Object.keys(room.round.given).every((host) => !presentHost(room, host, now))) {
    for (const given of Object.values(room.round.given)) giveBack(room, given.blocks);
    room.round = null;
  }
  if (!room.round && room.next > 0 && room.done >= goalSize(room.goal)) room.status = { at: "finishing", by: null, since: now };
  return result;
}

function goBack(room: Room): StoredFile[] {
  const { round, done } = room.checkpoint;
  const dropped = turnFiles(room.log.filter((turn) => turn.round >= round));
  dropped.push(...Object.values(room.round?.chunks ?? {}).flatMap((chunk) => chunk.file ?? []));
  for (const given of Object.values(room.round?.given ?? {})) giveBack(room, given.blocks);
  giveBack(room, room.spent.filter((item) => item.round >= round).flatMap((item) => item.blocks));
  room.spent = room.spent.filter((item) => item.round < round);
  room.log = [];
  room.next = round;
  room.done = done;
  room.round = null;
  room.alone = null;
  room.saver = null;
  room.saveWanted = false;
  room.lastCheck = null;
  if (room.status.at === "finishing") room.status = { at: "running" };
  forgetPrints(room, (number) => number <= round);
  return dropped;
}

function latestHolder(room: Room, now: number): "here" | "away" | "gone" {
  const agreed = agreedPrint(room, room.next);
  const holders = Object.values(room.members).filter((member) => (member.holds === room.next && (agreed == null || member.print === agreed)) || (room.alone?.host === member.host && room.alone.round === room.next));
  const alive = holders.filter((member) => member.state.at !== "failed");
  if (alive.some((member) => isPresent(member, now))) return "here";
  return alive.some((member) => now - member.seen <= LOST_MS) ? "away" : "gone";
}

function saveOrder(room: Room, member: Member, now: number): TrainerOrder | null {
  const { saver } = room;
  if (saver && (now - saver.since > SAVE_LIMIT_MS || !presentHost(room, saver.host, now) || (saver.host === member.host && member.saving !== saver.round && member.holds !== saver.round))) room.saver = null;
  if (room.saver?.host === member.host && room.saver.round === member.holds && member.saving !== room.saver.round) return { do: "save", round: room.saver.round };
  if (!room.saveWanted || room.saver || member.holds !== room.next || room.checkpoint.round === room.next) return null;
  room.saver = { host: member.host, round: room.next, done: room.done, since: now };
  return { do: "save", round: room.next };
}

function checkOrder(room: Room, round: OpenRound, member: Member, now: number): TrainerOrder | null {
  for (const chunk of Object.values(round.chunks)) {
    if (chunk.host === member.host || !chunk.file || verdict(chunk) !== "open") continue;
    const answered = (host: string) => chunk.opinions.some((opinion) => opinion.by === host);
    if (answered(member.host)) continue;
    const beingTested = Object.entries(chunk.asked).some(([host, at]) => host !== member.host && !answered(host) && now - at < AWAY_MS && presentHost(room, host, now));
    if (beingTested) continue;
    chunk.asked[member.host] = now;
    return { do: "check", round: round.number, host: chunk.host, file: chunk.file, blocks: chunk.blocks.slice(-2), seed: (round.number * 7919 + now) % 2 ** 31 };
  }
  return null;
}

function trainOrder(room: Room, member: Member, now: number): TrainerOrder {
  const others = working(room, now).filter((other) => other.host !== member.host);
  if (!room.round) {
    const missing = room.expected.some((host) => {
      const other = room.members[host];
      return !other || (other.state.at === "preparing" && isPresent(other, now));
    });
    room.firstReadyAt ??= now;
    if (room.next === 0 && missing && now - room.firstReadyAt < GATHER_MS) return { do: "wait", ms: POLL_MS };
    room.round = { number: room.next, startedAt: now, seconds: roundSeconds(room, now), given: {}, chunks: {} };
  }
  const round = room.round;
  if (round.chunks[member.host]) return checkOrder(room, round, member, now) ?? { do: "wait", ms: POLL_MS };
  const left = round.seconds - (now - round.startedAt) / 1000;
  let given = round.given[member.host];
  if (!given) {
    if (left < round.seconds * 0.4) return { do: "wait", ms: POLL_MS };
    const blocks = takeBlocks(room, member, 1 + others.filter((other) => other.holds === room.next && !round.given[other.host]).length);
    if (blocks.length === 0) {
      if (Object.keys(round.given).length === 0) room.round = null;
      return { do: "wait", ms: POLL_MS };
    }
    given = { blocks, seconds: Math.max(1, left) };
    round.given[member.host] = given;
  }
  const goal = goalSize(room.goal);
  const step = room.goal.kind === "time" ? round.seconds : sum(Object.entries(round.given).map(([host, item]) => Math.min(item.blocks.length, Math.max(1, room.members[host]?.used ?? 1))));
  const short = room.goal.kind === "examples" || room.goal.seconds <= SHORT_TRAINING_SECONDS;
  return {
    do: "train",
    round: round.number,
    seconds: Math.max(1, Math.min(given.seconds, left)),
    blocks: given.blocks,
    progress: [progressOf(room), Math.min(1, progressOf(room) + step / goal)],
    sending: Math.max(5, round.seconds * (short ? 0.5 : 0.2)),
    alone: others.length === 0 && Object.keys(round.given).length === 1,
  };
}

function finishOrder(room: Room, member: Member, now: number): TrainerOrder {
  if (room.status.at !== "finishing") return { do: "stop" };
  if (member.finishAt != null && now < member.finishAt) return { do: "wait", ms: Math.min(10_000, member.finishAt - now) };
  const { by, since } = room.status;
  if (by && by !== member.host && presentHost(room, by, now) && now - since < FINISH_LIMIT_MS) return { do: "wait", ms: 5_000 };
  if (by !== member.host) {
    const others = working(room, now).filter((other) => other.host !== member.host);
    const gather = Math.max(FINISH_GATHER_MS, ...others.map((other) => 3 * other.moving));
    if (others.some((other) => other.holds !== room.next) && now - since < gather) return { do: "wait", ms: POLL_MS };
    if (others.some((other) => other.holds === room.next && other.print !== member.print)) return { do: "wait", ms: POLL_MS };
  }
  room.status = { at: "finishing", by: member.host, since: by === member.host ? since : now };
  return { do: "finish", round: room.next };
}

function place(room: Room, member: Member, now: number): { order: TrainerOrder; dropped: StoredFile[] } {
  const only = (order: TrainerOrder) => ({ order, dropped: [] });
  if ((member.strikes ?? 0) >= STRIKES) {
    member.state = { at: "failed", error: "bad_numbers" };
    return only({ do: "stop" });
  }
  if (member.restart || member.holds == null) {
    member.restart = false;
    member.holds = null;
    member.state = { at: "preparing" };
    return only({ do: "restart", avoid: member.avoid });
  }
  if (room.alone?.host === member.host && member.holds !== room.alone.round) {
    if (room.alone.round === room.next && member.holds === room.next - 1 && member.pending === member.holds) return only({ do: "keep", round: room.next });
    room.alone = null;
  }
  const agreed = agreedPrint(room, member.holds);
  const trusted = agreed == null || agreed === member.print;
  if (!trusted || !reaches(room, member.holds)) {
    if (reaches(room, room.checkpoint.round)) {
      if (!trusted) member.reloads += 1;
      if (member.reloads > MAX_RELOADS) {
        member.state = { at: "failed", error: "bad_numbers" };
        return only({ do: "stop" });
      }
      return only({ do: "load", round: room.checkpoint.round, files: room.checkpoint.files, turns: turnsFrom(room, room.checkpoint.round) });
    }
    const holder = latestHolder(room, now);
    if (holder === "gone") {
      const dropped = goBack(room);
      return { order: member.holds === room.next && trusted ? { do: "wait", ms: 100 } : { do: "load", round: room.checkpoint.round, files: room.checkpoint.files, turns: [] }, dropped };
    }
    room.saveWanted = true;
    return only({ do: "wait", ms: POLL_MS });
  }
  if (member.holds < room.next) return only({ do: "apply", turns: turnsFrom(room, member.holds) });
  member.reloads = 0;
  const save = saveOrder(room, member, now);
  if (save) return only(save);
  if (member.lighter != null) {
    const moved = member.mode == null || member.mode.device === "cpu" || !member.avoid.includes(modeName(member.mode));
    const saved = room.checkpoint.round === room.next;
    if (!moved && !saved && room.status.at === "finishing" && now - member.lighter < SAVE_LIMIT_MS) return only({ do: "wait", ms: POLL_MS });
    if (!moved) {
      member.holds = null;
      member.state = { at: "preparing" };
      return only({ do: "restart", avoid: member.avoid });
    }
    delete member.lighter;
  }
  return only(room.status.at === "finishing" ? finishOrder(room, member, now) : trainOrder(room, member, now));
}

function welcome(room: Room, host: string, now: number): Member {
  return (room.members[host] ??= {
    host,
    state: { at: "preparing" },
    joined: now,
    seen: now,
    holds: null,
    print: null,
    replayed: false,
    pending: null,
    saving: null,
    mode: null,
    avoid: [],
    moving: 0,
    pace: 0,
    used: 0,
    last: null,
    weight: 0,
    turns: 0,
    reloads: 0,
  });
}

function hearHere(room: Room, member: Member, message: TrainerHere): void {
  member.holds = message.holds;
  member.print = message.print;
  member.replayed = message.replayed;
  member.pending = message.pending;
  member.saving = message.saving;
  member.moving = message.moving;
  member.mode = message.mode ?? member.mode;
  if (message.mode && member.turns === 0) member.pace = message.mode.pace;
  member.state = message.holds == null ? { at: "preparing" } : { at: "working" };
  vote(room, member);
}

function hearChunk(room: Room, member: Member, chunk: ChunkReport): StoredFile[] {
  const round = room.round;
  const given = round?.number === chunk.round ? round.given[member.host] : undefined;
  const kept = round?.chunks[member.host]?.file?.id === chunk.file?.id || room.log.some((turn) => turn.chunks.some((item) => item.file.id === chunk.file?.id));
  if (!round || !given || round.chunks[member.host]) return chunk.file && !kept ? [chunk.file] : [];
  const claimed = chunk.blocks.filter((block) => given.blocks.includes(block) || block === member.last);
  round.chunks[member.host] = { ...chunk, blocks: claimed.length > 0 ? claimed : given.blocks.slice(0, 1), host: member.host, opinions: [], asked: {} };
  return [];
}

function hearSaved(room: Room, host: string, message: Extract<TrainerMessage, { say: "saved" }>, now: number): StoredFile[] {
  const { saver } = room;
  const agreed = agreedPrint(room, message.round);
  if (saver?.host !== host || saver.round !== message.round || (agreed != null && agreed !== message.print)) {
    return room.checkpoint.files.some((file) => file.id === message.files[0]?.id) ? [] : message.files;
  }
  const passedTurns = room.log.filter((turn) => turn.round < message.round);
  const dropped = [...room.checkpoint.files, ...turnFiles(passedTurns)];
  room.checkpoint = { round: message.round, done: saver.done, print: message.print, files: message.files, at: now };
  room.log = room.log.filter((turn) => turn.round >= message.round);
  room.spent = room.spent.filter((item) => item.round >= message.round);
  room.saver = null;
  room.saveWanted = false;
  return dropped;
}

function hearFailed(room: Room, member: Member, message: Extract<TrainerMessage, { say: "failed" }>, now: number): TrainerOrder {
  const mode = message.mode ?? member.mode;
  if (message.error === "bad_numbers" && mode && mode.device !== "cpu" && !member.avoid.includes(modeName(mode))) {
    member.avoid.push(modeName(mode));
    member.state = { at: "preparing" };
    member.holds = null;
    return { do: "restart", avoid: member.avoid };
  }
  const tries = member.finishTries ?? 0;
  const finishing = room.status.at === "finishing" && (room.status.by === member.host || tries > 0);
  const another = Object.values(room.members).some((other) => other.host !== member.host && other.state.at !== "failed" && isPresent(other, now));
  if (finishing && !another && tries < FINISH_PAUSES_MS.length) {
    const lighter = message.error === "no_memory" && mode != null && mode.device !== "cpu" && !member.avoid.includes(modeName(mode));
    if (lighter) member.avoid.push(modeName(mode));
    member.finishTries = tries + 1;
    member.finishAt = now + FINISH_PAUSES_MS[tries]!;
    room.status = { at: "finishing", by: null, since: now };
    if (message.held !== true) {
      delete member.lighter;
      member.state = { at: "preparing" };
      member.holds = null;
      return { do: "restart", avoid: member.avoid };
    }
    if (lighter) {
      member.lighter = now;
      room.saveWanted = true;
    }
    return { do: "wait", ms: 0 };
  }
  member.state = { at: "failed", error: message.error };
  if (room.status.at === "finishing" && room.status.by === member.host) room.status = { at: "finishing", by: null, since: now };
  const everyone = new Set([...room.expected, ...Object.keys(room.members)]);
  if ([...everyone].every((host) => room.members[host]?.state.at === "failed")) room.status = { at: "failed", error: message.error };
  return { do: "stop" };
}

export function hear(room: Room, host: string, message: TrainerMessage, now: number): RoomOutcome {
  if (room.status.at === "done" || room.status.at === "stopped" || room.status.at === "failed") return { order: { do: "stop" }, closed: null, dropped: [] };
  const member = welcome(room, host, now);
  member.seen = now;
  const dropped: StoredFile[] = [];
  const answer = (order: TrainerOrder): RoomOutcome => {
    const step = advance(room, now);
    return { order, closed: step.closed, dropped: [...dropped, ...step.dropped] };
  };
  switch (message.say) {
    case "busy":
      return answer({ do: "wait", ms: POLL_MS });
    case "failed":
      return answer(hearFailed(room, member, message, now));
    case "result":
      if (room.status.at === "finishing" && room.status.by === host) {
        dropped.push(...turnFiles(room.log), ...room.checkpoint.files);
        room.log = [];
        room.status = { at: "done", files: message.files };
      } else {
        dropped.push(...message.files);
      }
      return { order: { do: "stop" }, closed: null, dropped };
    case "here":
      hearHere(room, member, message);
      if (message.holds == null) return answer({ do: "wait", ms: POLL_MS });
      break;
    case "chunk":
      dropped.push(...hearChunk(room, member, message.chunk));
      return answer({ do: "wait", ms: 0 });
    case "checked": {
      const chunk = room.round?.number === message.round ? room.round.chunks[message.host] : undefined;
      if (chunk && message.host !== host && chunk.asked[host] !== undefined && !chunk.opinions.some((opinion) => opinion.by === host)) {
        chunk.opinions.push({ by: host, before: message.before, after: message.after, good: improved(message.before, message.after) });
      }
      return answer({ do: "wait", ms: 0 });
    }
    case "saved":
      dropped.push(...hearSaved(room, host, message, now));
      return answer({ do: "wait", ms: 0 });
  }
  const step = advance(room, now);
  const placed = place(room, member, now);
  return { order: placed.order, closed: step.closed, dropped: [...dropped, ...step.dropped, ...placed.dropped] };
}

export function leave(room: Room, host: string): void {
  const given = room.round?.given[host];
  if (given && !room.round!.chunks[host]) {
    giveBack(room, given.blocks);
    delete room.round!.given[host];
  }
  delete room.members[host];
  room.expected = room.expected.filter((id) => id !== host);
  if (room.saver?.host === host) room.saver = null;
  if (room.status.at === "finishing" && room.status.by === host) room.status = { ...room.status, by: null };
}

export function finishEarly(room: Room, now: number): void {
  if (room.status.at !== "running") return;
  if (room.next === 0) {
    room.status = { at: "stopped" };
    return;
  }
  room.round = null;
  room.status = { at: "finishing", by: null, since: now };
}
