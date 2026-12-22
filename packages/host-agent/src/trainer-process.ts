import { spawn, type ChildProcess } from "node:child_process";
import readline from "node:readline";
import { TRAINING_ERRORS, type TrainingError } from "@neuronpool/shared";

export class TrainerError extends Error {
  constructor(
    readonly reason: TrainingError,
    detail: string,
  ) {
    super(detail);
  }
}

export class TrainerDied extends Error {}

type Waiting = { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void };

export type Trainer = { ask<T>(request: Record<string, unknown>): Promise<T>; stop(): Promise<void> };

const TAIL = 4000;

export const TRAINER_FLAGS = ["-I", "-X", "utf8", "-u"];

export function asciiLine(request: Record<string, unknown>): string {
  return `${JSON.stringify(request).replace(/[\u007f-\uffff]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`)}\n`;
}

export function startTrainer(python: string, script: string, env: NodeJS.ProcessEnv): Trainer {
  const child: ChildProcess = spawn(python, [...TRAINER_FLAGS, script], { env, stdio: ["pipe", "pipe", "pipe"] });
  const waiting: Waiting[] = [];
  let tail = "";
  let over = false;
  const closed = new Promise<void>((resolve) => {
    const end = () => {
      over = true;
      for (const item of waiting.splice(0)) item.reject(new TrainerDied(tail.trim().split("\n").at(-1) || "the trainer stopped"));
      resolve();
    };
    child.on("close", end);
    child.on("error", end);
  });
  child.stdin!.on("error", () => {});
  child.stderr!.on("data", (chunk: Buffer) => {
    tail = (tail + chunk.toString("utf8")).slice(-TAIL);
  });
  readline.createInterface({ input: child.stdout! }).on("line", (line) => {
    let said: Record<string, unknown>;
    try {
      said = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    const item = waiting.shift();
    if (!item) return;
    if (said.ok === true) item.resolve(said);
    else item.reject(new TrainerError(TRAINING_ERRORS.find((error) => error === said.error) ?? "failed", String(said.detail ?? "")));
  });
  return {
    ask: <T>(request: Record<string, unknown>) =>
      new Promise<T>((resolve, reject) => {
        if (over) {
          reject(new TrainerDied("the trainer stopped"));
          return;
        }
        waiting.push({ resolve: resolve as Waiting["resolve"], reject });
        child.stdin!.write(asciiLine(request));
      }),
    async stop() {
      if (over) return;
      child.kill();
      const force = setTimeout(() => child.kill("SIGKILL"), 5_000);
      await closed;
      clearTimeout(force);
    },
  };
}
