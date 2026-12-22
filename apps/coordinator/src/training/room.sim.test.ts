import { createHash } from "node:crypto";
import type { StoredFile, TrainerMessage, TrainerOrder, TrainingError, TrainingGoal, TrainingMode, Turn } from "@neuronpool/shared";
import { describe, expect, it } from "vitest";
import { agreedPrint, FINISH_PAUSES_MS, goalSize, hear, newRoom, progressOf, type ClosedRound, type Room } from "./room";

function randomFrom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

type Fault = "honest" | "garbage" | "wrong_math" | "drifts";

type Computer = {
  host: string;
  speed: number;
  fault: Fault;
  flaky: number;
  offline: boolean;
  wakesAt: number;
  weights: string | null;
  holds: number;
  replayed: boolean;
  mode: TrainingMode;
  pending: { round: number; weights: string } | null;
  saving: number | null;
  moving: number;
  task: { until: number; then: TrainerMessage } | null;
  background: { until: number; then: TrainerMessage } | null;
  stopped: boolean;
};

type Stored = { kind: "chunk"; owner: string; good: boolean } | { kind: "weights"; weights: string };

type World = {
  room: Room;
  now: number;
  random: () => number;
  computers: Computer[];
  rounds: ClosedRound[];
  stored: Map<string, Stored>;
  files: number;
  finishedWith: string | null;
  finishedRound: number;
  trained: Map<number, number>;
  noise: number;
  wrongBy: number;
  skew: Record<string, number>;
  restarts: Record<string, number>;
  finishFaults: FinishFault[];
  finishes: Array<{ host: string; round: number; mode: string; at: number; fault: FinishFault | null }>;
  trainedAfterFinish: number;
};

type FinishFault = { error: TrainingError; held: boolean };

const FAST: TrainingMode = { device: "cuda", precision: "bfloat16", rows: 8, share: 1, torch: "2.15.0", pace: 0.1 };
const SAFE: TrainingMode = { ...FAST, device: "cpu", precision: "float32" };
const KINDS: TrainingMode[] = [FAST, SAFE, { ...FAST, device: "mps" }, { ...FAST, device: "xpu" }, { ...FAST, precision: "float32" }, { ...FAST, device: "mps", precision: "float32" }];
const nameOf = (mode: TrainingMode) => `${mode.device}:${mode.precision}`;
const exact = (mode: TrainingMode) => mode.precision === "float32";

function nextMode(mode: TrainingMode, avoid: string[]): TrainingMode {
  const choices = [mode, { ...mode, precision: "float32" }, SAFE];
  return choices.find((choice) => choice.device === "cpu" || !avoid.includes(nameOf(choice))) ?? SAFE;
}

function turned(world: World, weights: string, turns: Turn[]): string {
  return turns.reduce((held, turn) => {
    for (const chunk of turn.chunks) if (!world.stored.has(chunk.file.id)) throw new Error("a chunk was deleted while still needed");
    return digest(`${held}|${turn.round}|${turn.chunks.map((chunk) => `${chunk.file.sha256}:${chunk.weight}:${chunk.scale}`).join(",")}`);
  }, weights);
}

function build(seed: number, goal: TrainingGoal, faults: Fault[], flaky = 0.5, modes: TrainingMode[] = [], noise = 0): World {
  const random = randomFrom(seed);
  const skew = Object.fromEntries(KINDS.filter((kind) => !exact(kind)).map((kind) => [nameOf(kind), noise > 0 || modes.length > 0 ? (random() - 0.5) * 0.16 : 0]));
  const computers = faults.map((fault, index): Computer => ({
    host: `computer-${index}`,
    speed: 0.2 + random() * 20,
    fault,
    flaky: random() < flaky ? random() * 0.01 : 0,
    offline: false,
    wakesAt: random() * 60_000,
    weights: null,
    holds: 0,
    replayed: false,
    mode: modes[index] ?? FAST,
    pending: null,
    saving: null,
    moving: 500 + random() * 8_000,
    task: null,
    background: null,
    stopped: false,
  }));
  return {
    room: newRoom({ id: "t", goal, weightBytes: 400_000, strict: true, expected: computers.map((item) => item.host), now: 0 }),
    now: 0,
    random,
    computers,
    rounds: [],
    stored: new Map(),
    files: 0,
    finishedWith: null,
    finishedRound: 0,
    trained: new Map(),
    noise,
    wrongBy: 1.3,
    skew,
    restarts: {},
    finishFaults: [],
    finishes: [],
    trainedAfterFinish: 0,
  };
}

function store(world: World, item: Stored, size: number): StoredFile {
  const id = `file-${(world.files += 1)}`;
  world.stored.set(id, item);
  return { id, size, sha256: digest(id) };
}

function begin(computer: Computer): void {
  Object.assign(computer, { weights: "start", holds: 0, replayed: true, pending: null, saving: null, task: null, background: null });
}

function follow(world: World, computer: Computer, order: TrainerOrder): number {
  const { random } = world;
  switch (order.do) {
    case "wait":
      return order.ms;
    case "stop":
      computer.stopped = true;
      return 0;
    case "restart":
      if (order.avoid.includes(nameOf(SAFE))) throw new Error("told to avoid the exact mode every computer has");
      begin(computer);
      computer.mode = nextMode(computer.mode, order.avoid);
      world.restarts[computer.host] = (world.restarts[computer.host] ?? 0) + 1;
      return 5_000;
    case "keep":
      if (computer.pending?.round !== computer.holds) throw new Error("told to keep work it does not have");
      computer.weights = computer.pending.weights;
      computer.holds = order.round;
      computer.pending = null;
      return 200;
    case "load": {
      const saved = order.files[0] ? world.stored.get(order.files[0].id) : { kind: "weights" as const, weights: "start" };
      if (saved?.kind !== "weights") throw new Error("a saved copy was deleted while still needed");
      computer.weights = turned(world, saved.weights, order.turns);
      computer.holds = order.round + order.turns.length;
      computer.replayed = true;
      computer.pending = null;
      return computer.moving;
    }
    case "apply":
      computer.weights = turned(world, computer.weights!, order.turns);
      computer.holds += order.turns.length;
      computer.replayed = false;
      computer.pending = null;
      if (computer.fault === "drifts" && random() < 0.05) computer.weights = digest(`${computer.weights}drift`);
      return computer.moving;
    case "train": {
      if (world.finishes.length > 0) world.trainedAfterFinish += 1;
      const steps = Math.max(1, Math.floor(order.seconds * computer.speed));
      const used = Math.min(order.blocks.length, Math.max(1, Math.round(steps / 8)));
      const good = computer.fault !== "garbage";
      const wrong = computer.fault === "wrong_math" && !exact(computer.mode);
      const lean = exact(computer.mode) ? 1 : 1 + world.skew[nameOf(computer.mode)]!;
      if (order.alone) computer.pending = { round: order.round, weights: digest(`${computer.weights}|${random()}`) };
      const base = 4 / (1 + order.round * 0.1);
      const took = Math.max(order.seconds, 1 / computer.speed) * 1000 + computer.moving;
      const file = order.alone ? null : store(world, { kind: "chunk", owner: computer.host, good }, 50_000);
      computer.task = {
        until: world.now + took,
        then: {
          say: "chunk",
          chunk: {
            round: order.round,
            start: computer.weights!,
            weight: steps * 256,
            steps,
            loss: base,
            check: (wrong ? base * world.wrongBy : base * (1 + random() * 0.002)) * lean,
            norm: good ? 1 + random() : 50,
            pace: 1 / computer.speed,
            blocks: order.blocks.slice(0, used),
            notes: {},
            file,
            signature: null,
          },
        },
      };
      return took;
    }
    case "check": {
      const chunk = world.stored.get(order.file.id);
      if (chunk?.kind !== "chunk") throw new Error("a chunk was deleted while being checked");
      const took = 1_000 + computer.moving / 4;
      const before = world.noise > 0 ? 3 * Math.exp(-order.round * random()) : 3;
      const wobble = (random() - 0.5) * 2 * world.noise * before;
      const after = chunk.good ? (world.noise > 0 ? before * (1 - random() * 0.01) + wobble : 2.95 - random() * 0.1) : before * (1.1 + random() * 0.2) + 0.01 + wobble;
      computer.task = { until: world.now + took, then: { say: "checked", round: order.round, host: order.host, before, after } };
      return took;
    }
    case "save": {
      const file = store(world, { kind: "weights", weights: computer.weights! }, 400_000);
      computer.saving = order.round;
      computer.background = { until: world.now + computer.moving * 4, then: { say: "saved", round: order.round, print: computer.weights!, files: [file] } };
      return 500;
    }
    case "finish": {
      const fault = world.finishFaults.shift() ?? null;
      world.finishes.push({ host: computer.host, round: order.round, mode: nameOf(computer.mode), at: world.now, fault });
      if (fault) {
        computer.task = { until: world.now + 3_000, then: { say: "failed", error: fault.error, mode: computer.mode, held: fault.held } };
        return 3_000;
      }
      world.finishedWith = computer.weights;
      world.finishedRound = order.round;
      computer.task = { until: world.now + 10_000, then: { say: "result", files: [{ ...store(world, { kind: "weights", weights: computer.weights! }, 400_000), name: "model.gguf" }] } };
      return 10_000;
    }
  }
}

function send(world: World, computer: Computer, message: TrainerMessage): TrainerOrder | null {
  if (world.random() < 0.01) return null;
  const outcome = hear(world.room, computer.host, message, world.now);
  if (outcome.closed) {
    world.rounds.push(outcome.closed);
  }
  for (const file of outcome.dropped) world.stored.delete(file.id);
  return world.random() < 0.01 ? null : outcome.order;
}

function run(world: World, limit = 400_000): void {
  for (let turn = 0; turn < limit; turn += 1) {
    if (world.room.status.at !== "running" && world.room.status.at !== "finishing") return;
    const computer = world.computers.reduce((best, item) => (item.wakesAt < best.wakesAt ? item : best));
    world.now = Math.max(world.now, computer.wakesAt);
    if (computer.stopped) {
      computer.wakesAt = Number.POSITIVE_INFINITY;
      if (world.computers.every((item) => item.stopped)) break;
      continue;
    }
    if (computer.weights == null) {
      send(world, computer, { say: "here", holds: null, print: null, replayed: false, pending: null, saving: null, moving: 0, mode: null });
      begin(computer);
      computer.wakesAt = world.now + 3_000 + world.random() * 20_000;
      continue;
    }
    if (world.random() < computer.flaky) {
      const restarts = world.random() < 0.5;
      if (restarts) computer.weights = null;
      computer.wakesAt = world.now + 10_000 + world.random() * 600_000;
      continue;
    }
    if (computer.background && world.now >= computer.background.until && send(world, computer, computer.background.then)) {
      computer.background = null;
      computer.saving = null;
    }
    if (computer.task) {
      if (world.now < computer.task.until) {
        send(world, computer, { say: "busy" });
        computer.wakesAt = Math.min(computer.task.until, world.now + 10_000);
        continue;
      }
      const reply = send(world, computer, computer.task.then);
      if (!reply) {
        computer.wakesAt = world.now + 2_000;
        continue;
      }
      const failed = computer.task.then.say === "failed" ? computer.task.then : null;
      computer.task = null;
      if (failed) {
        if (reply.do === "restart") follow(world, computer, reply);
        else if (reply.do === "stop" || !failed.held) computer.stopped = true;
        computer.wakesAt = world.now + 1_000;
        continue;
      }
    }
    const order = send(world, computer, {
      say: "here",
      holds: computer.holds,
      print: computer.weights,
      replayed: computer.replayed,
      pending: computer.pending?.round ?? null,
      saving: computer.saving,
      moving: computer.moving,
      mode: computer.mode,
    });
    computer.wakesAt = world.now + (order ? Math.min(10_000, follow(world, computer, order)) : 2_000) + 1;
  }
  throw new Error(`stuck at round ${world.room.next} with ${JSON.stringify(world.room.status)}, progress ${progressOf(world.room).toFixed(2)}`);
}

function plays(seed: number, goal: TrainingGoal, faults: Fault[], flaky?: number, modes?: TrainingMode[], noise?: number, wrongBy = 1.3): World {
  const world = build(seed, goal, faults, flaky, modes, noise);
  world.wrongBy = wrongBy;
  try {
    run(world);
  } catch (error) {
    throw new Error(`seed ${seed}, ${faults.join(" ")}, ${JSON.stringify(goal)}: ${error instanceof Error ? error.message : String(error)}`);
  }
  expect(world.room.status.at, `seed ${seed}`).toBe("done");
  return world;
}

function checkRecord(world: World, seed: number): void {
  const agreed = agreedPrint(world.room, world.finishedRound);
  if (agreed != null) expect(world.finishedWith, `seed ${seed}`).toBe(agreed);
  if (world.room.goal.kind === "examples") {
    const last = new Map<number, ClosedRound>();
    for (const round of world.rounds) {
      for (const number of [...last.keys()]) if (number >= round.number) last.delete(number);
      last.set(round.number, round);
    }
    const trained = [...last.values()].flatMap((round) => round.chunks.filter((chunk) => chunk.counted).flatMap((chunk) => chunk.blocks));
    for (let block = 0; block < goalSize(world.room.goal); block += 1) expect(trained, `seed ${seed} block ${block}`).toContain(block);
  }
}

describe("shared training room", () => {
  it("always finishes, uses every example and ends with one agreed model", () => {
    for (let seed = 1; seed <= (Number(process.env.SIM_SEEDS) || 400); seed += 1) {
      const random = randomFrom(seed * 31);
      const count = 1 + Math.floor(random() * 5);
      const goal: TrainingGoal = random() < 0.5 ? { kind: "time", seconds: 900 + random() * 3_000 } : { kind: "examples", count: 100 + Math.floor(random() * 4_000) };
      const faults = Array.from({ length: count }, (): Fault => (random() < 0.1 ? "drifts" : "honest"));
      checkRecord(plays(seed, goal, faults), seed);
    }
  });

  it("counts only chunks another computer tested, and never a broken one", () => {
    for (let seed = 1; seed <= 150; seed += 1) {
      const broken: Fault = seed % 2 ? "garbage" : "wrong_math";
      const world = plays(seed, { kind: "time", seconds: 1_800 }, ["honest", "honest", "honest", broken], 0.3);
      for (const round of world.rounds) {
        const counted = round.chunks.filter((chunk) => chunk.counted && chunk.file);
        const where = `seed ${seed} round ${round.number}`;
        if (counted.length > 1) for (const chunk of counted) expect(chunk.opinions.some((opinion) => opinion.by !== chunk.host && opinion.good), where).toBe(true);
        if (broken === "garbage") for (const chunk of counted) if (chunk.opinions.length > 0) expect(chunk.host, where).not.toBe("computer-3");
        if (broken === "wrong_math" && round.chunks.length > 2) for (const chunk of counted) expect(Math.abs(chunk.check - round.check!) / round.check!, where).toBeLessThan(0.05);
      }
    }
  });

  it("counts honest work from computers of different kinds and precisions", () => {
    let joined = 0;
    let possible = 0;
    for (let seed = 1; seed <= 150; seed += 1) {
      const random = randomFrom(seed * 17);
      const count = 2 + Math.floor(random() * 5);
      const modes = Array.from({ length: count }, () => KINDS[Math.floor(random() * KINDS.length)]!);
      const world = plays(seed, { kind: "time", seconds: 2_400 }, modes.map(() => "honest"), 0, modes, 0.007);
      expect(world.restarts, `seed ${seed}`).toEqual({});
      for (const member of Object.values(world.room.members)) expect(member.state.at, `seed ${seed} ${member.host}`).not.toBe("failed");
      for (const round of world.rounds.slice(1)) {
        possible += count;
        joined += round.chunks.filter((chunk) => chunk.counted).length;
      }
    }
    expect(joined / possible).toBeGreaterThan(0.95);
  });

  it("moves a computer whose fast mode gives wrong numbers to an exact mode, whatever the others run", () => {
    for (let seed = 1; seed <= 150; seed += 1) {
      const random = randomFrom(seed * 13);
      const others = Array.from({ length: 2 + Math.floor(random() * 3) }, () => KINDS[Math.floor(random() * KINDS.length)]!);
      const broken = [FAST, KINDS[2]!, KINDS[3]!][seed % 3]!;
      const world = plays(seed, { kind: "time", seconds: 2_400 }, [...others.map((): Fault => "honest"), "wrong_math"], 0, [...others, broken], 0.007, 1.6);
      const last = world.computers.at(-1)!;
      const where = `seed ${seed} ${others.map(nameOf).join(" ")} with ${nameOf(broken)}`;
      expect(exact(last.mode), where).toBe(true);
      expect(world.restarts[last.host], where).toBeLessThanOrEqual(2);
      const moved = world.computers.slice(0, -1).filter((computer) => world.restarts[computer.host]);
      expect(moved.length, where).toBeLessThanOrEqual(1);
      for (const computer of moved) {
        expect(world.restarts[computer.host], where).toBe(1);
        expect(nameOf(others[world.computers.indexOf(computer)]!), where).toBe(nameOf(broken));
      }
      for (const round of world.rounds) {
        if (round.check == null) continue;
        for (const chunk of round.chunks) if (chunk.counted && round.chunks.length > 2) expect(Math.abs(chunk.check - round.check) / round.check, `${where} round ${round.number}`).toBeLessThan(0.27);
      }
    }
  });

  it("counts honest work when the test of a chunk is noisy, and still refuses harmful work", () => {
    let joined = 0;
    let possible = 0;
    for (let seed = 1; seed <= 150; seed += 1) {
      const world = plays(seed, { kind: "time", seconds: 2_400 }, ["honest", "honest", "honest", "garbage"], 0, [], 0.007);
      for (const round of world.rounds.slice(1)) {
        possible += 3;
        joined += round.chunks.filter((chunk) => chunk.counted && chunk.host !== "computer-3").length;
        for (const chunk of round.chunks) if (chunk.counted && chunk.opinions.length > 0) expect(chunk.host, `seed ${seed} round ${round.number}`).not.toBe("computer-3");
      }
    }
    expect(joined / possible).toBeGreaterThan(0.98);
  });

  it("keeps steady computers busy", () => {
    let joined = 0;
    let possible = 0;
    for (let seed = 1; seed <= 60; seed += 1) {
      const world = plays(seed, { kind: "time", seconds: 2_400 }, ["honest", "honest", "honest", "honest"], 0);
      for (const round of world.rounds.slice(1)) {
        possible += 4;
        joined += round.chunks.filter((chunk) => chunk.counted).length;
      }
    }
    expect(joined / possible).toBeGreaterThan(0.95);
  });

  it("keeps a training whose only computer fails to write the finished model, and tries again", () => {
    const errors: TrainingError[] = ["no_memory", "no_space", "failed"];
    for (let seed = 1; seed <= 300; seed += 1) {
      const random = randomFrom(seed * 7 + 3);
      const mode = KINDS[Math.floor(random() * KINDS.length)]!;
      const goal: TrainingGoal = random() < 0.5 ? { kind: "examples", count: 200 + Math.floor(random() * 2_000) } : { kind: "time", seconds: 600 + Math.floor(random() * 1_800) };
      const world = build(seed, goal, ["honest"], 0, [mode]);
      const faults = Array.from({ length: 1 + Math.floor(random() * (FINISH_PAUSES_MS.length - 1)) }, (): FinishFault => ({ error: errors[Math.floor(random() * errors.length)]!, held: random() < 0.7 }));
      world.finishFaults = faults.map((fault) => ({ ...fault }));
      const story = `seed ${seed} ${nameOf(mode)} ${JSON.stringify(faults)}`;
      try {
        run(world);
      } catch (error) {
        throw new Error(`${story}: ${error instanceof Error ? error.message : String(error)}`);
      }
      expect(world.room.status.at, story).toBe("done");
      checkRecord(world, seed);
      const tried = world.finishes.filter((finish) => finish.fault);
      expect(tried.length, story).toBeGreaterThanOrEqual(1);
      expect(world.finishes.at(-1)!.fault, story).toBeNull();
      if (faults.every((fault) => fault.held)) {
        expect(world.trainedAfterFinish, story).toBe(0);
        expect(new Set(world.finishes.map((finish) => finish.round)).size, story).toBe(1);
      }
      for (const [at, finish] of world.finishes.entries()) {
        const before = world.finishes[at - 1];
        if (!before?.fault) continue;
        const lighter = before.fault.error === "no_memory" && before.mode !== nameOf(SAFE);
        if (lighter && finish.round === before.round) expect(finish.mode, story).not.toBe(before.mode);
        if (!lighter && before.fault.held) expect(finish.mode, story).toBe(before.mode);
      }
    }
  });

  it("gives up after a few failed tries instead of finishing forever", () => {
    for (let seed = 1; seed <= 120; seed += 1) {
      const random = randomFrom(seed * 11 + 5);
      const world = build(seed, { kind: "examples", count: 400 }, ["honest"], 0, [KINDS[Math.floor(random() * KINDS.length)]!]);
      const error: TrainingError = (["no_memory", "no_space", "failed"] as const)[Math.floor(random() * 3)]!;
      world.finishFaults = Array.from({ length: 40 }, () => ({ error, held: random() < 0.5 }));
      run(world, 400_000);
      expect(world.room.status, `seed ${seed}`).toEqual({ at: "failed", error });
      const tries = world.finishes.length;
      expect(tries, `seed ${seed}`).toBeGreaterThan(1);
      expect(tries, `seed ${seed}`).toBeLessThanOrEqual(FINISH_PAUSES_MS.length + 1);
    }
  });

  it("still hands the finish to another computer when there is one", () => {
    for (let seed = 1; seed <= 120; seed += 1) {
      const random = randomFrom(seed * 13 + 1);
      const world = build(seed, { kind: "time", seconds: 1_200 }, ["honest", "honest", "honest"], 0);
      world.finishFaults = [{ error: "no_memory", held: random() < 0.5 }];
      run(world);
      expect(world.room.status.at, `seed ${seed}`).toBe("done");
      checkRecord(world, seed);
      expect(world.finishes.length, `seed ${seed}`).toBe(2);
      expect(world.finishes[1]!.host, `seed ${seed}`).not.toBe(world.finishes[0]!.host);
      expect(world.trainedAfterFinish, `seed ${seed}`).toBe(0);
    }
  });

  it("goes back to the last saved copy when the only computer holding the work disappears", () => {
    const world = build(5, { kind: "time", seconds: 2_000 }, ["honest", "honest"], 0);
    const [first, second] = world.computers as [Computer, Computer];
    first.wakesAt = 0;
    second.wakesAt = 700_000;
    const hold = setVanish(world, first, 650_000);
    run(world);
    expect(hold.vanished).toBe(true);
    expect(world.room.status.at).toBe("done");
    expect(world.finishedWith).toBe(second.weights);
  });
});

function setVanish(world: World, computer: Computer, at: number): { vanished: boolean } {
  const state = { vanished: false };
  let wakes = computer.wakesAt;
  Object.defineProperty(computer, "wakesAt", {
    get: () => (wakes >= at ? Number.POSITIVE_INFINITY : wakes),
    set: (value: number) => {
      wakes = value;
      if (value >= at) state.vanished = true;
    },
  });
  return state;
}
