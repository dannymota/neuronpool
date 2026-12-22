import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import path from "node:path";

export const ANSWER_KEPT_MS = 2 * 3_600_000;
const ANSWER_FILE = /^([0-9a-f]{64})\.sqlite(-shm|-wal)?$/;

export function tidyAnswers(folder, now) {
  let removed = 0;
  for (const root of [path.join(folder, "do"), path.join(folder, "v3/do")]) {
    if (!existsSync(root)) continue;
    for (const name of readdirSync(root).filter((item) => item.endsWith("-JobBridge"))) {
      const place = path.join(root, name);
      const answers = new Map();
      for (const file of readdirSync(place)) {
        const id = ANSWER_FILE.exec(file)?.[1];
        const touched = id && statSync(path.join(place, file), { throwIfNoEntry: false })?.mtimeMs;
        if (touched) answers.set(id, { files: [...(answers.get(id)?.files ?? []), file], touched: Math.max(answers.get(id)?.touched ?? 0, touched) });
      }
      for (const { files, touched } of answers.values()) {
        if (now - touched < ANSWER_KEPT_MS) continue;
        for (const file of files) rmSync(path.join(place, file), { force: true });
        removed += 1;
      }
    }
  }
  return removed;
}
