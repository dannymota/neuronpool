import { mustImprove, type ModelFile, type TrainerMessage, type TrainerOrder, type TrainingPlan } from "@neuronpool/shared";
import type { FileStore } from "../files";
import { openTrained } from "./finished";
import { finishEarly, goalSize, hear, isPresent, leave, newRoom, progressOf, type ClosedRound, type Room, type RoomStatus } from "./room";
import type { NeuronpoolStore } from "../storage/store";
import type { Training, TrainingStatus } from "../types";

export type ComputerState = "preparing" | "training" | "testing" | "waiting" | "away" | "failed";

export type RoomView = {
  progress: number;
  rounds: number;
  secondsLeft: number | null;
  check: number | null;
  finishing: boolean;
  computers: Array<{ host: string; state: ComputerState; error: string | null; device: string | null; precision: string | null; part: number; turns: number; share: number }>;
};

export type RoomShelf = { read(): Promise<Room | null>; write(room: Room): Promise<void>; clear(): Promise<void> };
export type KeeperDeps = { store: NeuronpoolStore; files: FileStore };
export type OpenRoom = { training: Training; plan: TrainingPlan; weightBytes: number; hosts: string[]; now: number };

export const ROUNDS_KEPT = 200;

export const trainingFolder = (id: string) => `training/${id}/`;
export const trainingFile = (id: string, file: string) => `${trainingFolder(id)}${file}`;

const withoutTimes = (room: Room) => JSON.stringify(room, (key, value) => (key === "seen" ? undefined : value));

const STATUS_OF: Record<RoomStatus["at"], TrainingStatus> = { running: "running", finishing: "finishing", done: "done", stopped: "stopped", failed: "failed" };

export class RoomKeeper {
  private room: Room | null = null;
  private written = "";

  constructor(
    private readonly shelf: RoomShelf,
    private readonly deps: KeeperDeps,
  ) {}

  private async held(now: number): Promise<Room | null> {
    if (this.room) return this.room;
    const found = await this.shelf.read();
    if (this.room) return this.room;
    if (!found) return null;
    for (const member of Object.values(found.members)) if (now - member.seen < 24 * 3600_000) member.seen = now;
    this.room = found;
    this.written = withoutTimes(found);
    return found;
  }

  private async keep(room: Room): Promise<void> {
    const next = withoutTimes(room);
    if (next === this.written) return;
    this.written = next;
    await this.shelf.write(room);
  }

  async open(input: OpenRoom): Promise<void> {
    this.room = newRoom({
      id: input.training.id,
      goal: JSON.parse(input.training.goal_json),
      weightBytes: input.weightBytes,
      strict: mustImprove(input.plan.method),
      expected: input.hosts,
      now: input.now,
    });
    await this.keep(this.room);
  }

  async hear(host: string, message: TrainerMessage, now: number): Promise<TrainerOrder> {
    const room = await this.held(now);
    if (!room) return { do: "stop" };
    const before = room.status.at;
    const { order, closed, dropped } = hear(room, host, message, now);
    await this.keep(room);
    await this.settle(room, before, closed, now);
    if (dropped.length > 0) await this.deps.files.remove(dropped.map((file) => trainingFile(room.id, file.id)));
    return order;
  }

  async invite(host: string): Promise<void> {
    const room = await this.held(Date.now());
    if (!room) return;
    const known = room.members[host];
    if (known?.state.at === "failed") delete room.members[host];
    await this.keep(room);
  }

  async leave(host: string, now: number): Promise<void> {
    const room = await this.held(now);
    if (!room) return;
    leave(room, host);
    await this.keep(room);
  }

  async finish(now: number): Promise<void> {
    const room = await this.held(now);
    if (!room) return;
    const before = room.status.at;
    finishEarly(room, now);
    await this.keep(room);
    await this.settle(room, before, null, now);
  }

  async stop(now: number): Promise<void> {
    const room = await this.held(now);
    if (!room || room.status.at === "done") return;
    const before = room.status.at;
    room.status = { at: "stopped" };
    await this.keep(room);
    await this.settle(room, before, null, now);
  }

  async clear(): Promise<void> {
    this.room = null;
    this.written = "";
    await this.shelf.clear();
  }

  async view(now: number): Promise<RoomView | null> {
    const room = await this.held(now);
    return room && viewOf(room, now);
  }

  private async settle(room: Room, before: RoomStatus["at"], closed: ClosedRound | null, now: number): Promise<void> {
    const { store, files } = this.deps;
    if (closed) await store.putTrainingRound({ training_id: room.id, number: closed.number, closed_at: now, record_json: JSON.stringify(closed) }, ROUNDS_KEPT);
    if (!closed && room.status.at === before) return;
    const progress = progressOf(room);
    if (room.status.at === "done" && before !== "done") {
      const kept = room.status.files;
      await files.removeAll(trainingFolder(room.id), new Set([...kept.map((file) => trainingFile(room.id, file.id)), trainingFile(room.id, "examples.jsonl")]));
      await openTrained(store, room.id, kept, now);
      return;
    }
    const over = room.status.at === "stopped" || room.status.at === "failed";
    await store.updateTraining(room.id, {
      status: STATUS_OF[room.status.at],
      progress,
      updated_at: now,
      ...(room.status.at === "failed" ? { error: room.status.error } : {}),
      ...(over ? { finished_at: now } : {}),
    });
    if (over) {
      await files.removeAll(trainingFolder(room.id));
      await Promise.all((await store.listTrainingComputers(room.id)).map((row) => store.bumpHostLibrary(row.host_id)));
    }
  }
}

function stateOf(room: Room, host: string, now: number): ComputerState {
  const member = room.members[host]!;
  if (member.state.at === "failed") return "failed";
  if (!isPresent(member, now)) return "away";
  if (member.state.at === "preparing") return "preparing";
  const round = room.round;
  if (round?.given[host] && !round.chunks[host]) return "training";
  if (round && Object.values(round.chunks).some((chunk) => chunk.asked[host] !== undefined && !chunk.opinions.some((opinion) => opinion.by === host))) return "testing";
  return "waiting";
}

export function viewOf(room: Room, now: number): RoomView {
  const members = Object.values(room.members);
  const total = members.reduce((sum, member) => sum + member.weight, 0);
  const goal = goalSize(room.goal);
  const spent = room.firstReadyAt == null ? 0 : (now - room.firstReadyAt) / 1000;
  const left = room.goal.kind === "time" ? goal - room.done : room.done > 0 ? (spent / room.done) * (goal - room.done) : null;
  return {
    progress: progressOf(room),
    rounds: room.next,
    secondsLeft: room.status.at === "running" && left !== null && room.next > 0 ? Math.max(0, Math.round(left)) : null,
    check: room.lastCheck,
    finishing: room.status.at === "finishing",
    computers: members.map((member) => ({
      host: member.host,
      state: stateOf(room, member.host, now),
      error: member.state.at === "failed" ? member.state.error : null,
      device: member.mode?.device ?? null,
      precision: member.mode?.precision ?? null,
      part: member.mode?.share ?? 1,
      turns: member.turns,
      share: total > 0 ? member.weight / total : 0,
    })),
  };
}

export type TrainingHub = {
  open(input: OpenRoom): Promise<void>;
  hear(training: string, host: string, message: TrainerMessage, now: number): Promise<TrainerOrder>;
  view(training: string, now: number): Promise<RoomView | null>;
  invite(training: string, host: string): Promise<void>;
  leave(training: string, host: string, now: number): Promise<void>;
  finish(training: string, now: number): Promise<void>;
  stop(training: string, now: number): Promise<void>;
  clear(training: string): Promise<void>;
};

export function memoryTrainingHub(deps: KeeperDeps): TrainingHub & { keeper(id: string): RoomKeeper } {
  const keepers = new Map<string, RoomKeeper>();
  const keeper = (id: string) => {
    const found = keepers.get(id);
    if (found) return found;
    let held: string | null = null;
    const made = new RoomKeeper(
      {
        read: async () => (held ? (JSON.parse(held) as Room) : null),
        write: async (room) => {
          held = JSON.stringify(room);
        },
        clear: async () => {
          held = null;
        },
      },
      deps,
    );
    keepers.set(id, made);
    return made;
  };
  return {
    keeper,
    open: (input) => keeper(input.training.id).open(input),
    hear: (training, host, message, now) => keeper(training).hear(host, message, now),
    view: (training, now) => keeper(training).view(now),
    invite: (training, host) => keeper(training).invite(host),
    leave: (training, host, now) => keeper(training).leave(host, now),
    finish: (training, now) => keeper(training).finish(now),
    stop: (training, now) => keeper(training).stop(now),
    clear: async (training) => {
      await keeper(training).clear();
      keepers.delete(training);
    },
  };
}

export type RoomCall =
  | { call: "open"; input: OpenRoom }
  | { call: "hear"; host: string; message: TrainerMessage; now: number }
  | { call: "view"; now: number }
  | { call: "invite"; host: string }
  | { call: "leave"; host: string; now: number }
  | { call: "finish"; now: number }
  | { call: "stop"; now: number }
  | { call: "clear" };

export function remoteTrainingHub(rooms: DurableObjectNamespace): TrainingHub {
  const send = async <T>(training: string, call: RoomCall): Promise<T> => {
    const res = await rooms.get(rooms.idFromName(training)).fetch("https://training/", { method: "POST", body: JSON.stringify(call) });
    if (!res.ok) throw new Error(`training room ${res.status}`);
    return (await res.json()) as T;
  };
  return {
    open: (input) => send(input.training.id, { call: "open", input }),
    hear: (training, host, message, now) => send(training, { call: "hear", host, message, now }),
    view: (training, now) => send(training, { call: "view", now }),
    invite: (training, host) => send(training, { call: "invite", host }),
    leave: (training, host, now) => send(training, { call: "leave", host, now }),
    finish: (training, now) => send(training, { call: "finish", now }),
    stop: (training, now) => send(training, { call: "stop", now }),
    clear: (training) => send(training, { call: "clear" }),
  };
}

const hubs = new WeakMap<object, TrainingHub>();

export function trainingHubFor(store: NeuronpoolStore, files: FileStore, rooms: DurableObjectNamespace | undefined): TrainingHub {
  if (rooms) return remoteTrainingHub(rooms);
  const found = hubs.get(store);
  if (found) return found;
  const made = memoryTrainingHub({ store, files });
  hubs.set(store, made);
  return made;
}

export const planOf = (training: Pick<Training, "plan_json">) => JSON.parse(training.plan_json) as TrainingPlan;
export type TrainedFiles = { files: Array<{ id: string; name: string; size: number; sha256: string; part?: string }> };
export const resultOf = (training: Pick<Training, "result_json">) => (training.result_json ? (JSON.parse(training.result_json) as TrainedFiles) : null);
export type { ModelFile };
