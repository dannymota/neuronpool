import { describe, expect, it } from "vitest";

import { r2Files, sweepOlder } from "./files";
import { seeded } from "./test-helpers";

const MINUTE = 60_000;
const KEPT_MS = 60 * MINUTE;
const RUN_EVERY_MS = 10 * MINUTE;

function fakeBucket() {
  const held = new Map<string, number>();
  let sorted: string[] | null = null;
  const bucket = {
    async list(opts: { prefix: string; limit: number; cursor?: string; startAfter?: string }) {
      sorted = sorted ?? [...held.keys()].sort();
      const from = opts.cursor ?? opts.startAfter;
      let low = 0;
      let high = sorted.length;
      while (from !== undefined && low < high) {
        const middle = (low + high) >> 1;
        if (sorted[middle]! <= from) low = middle + 1;
        else high = middle;
      }
      const objects: { key: string; uploaded: Date }[] = [];
      let at = low;
      for (; at < sorted.length && objects.length < opts.limit; at += 1) {
        const key = sorted[at]!;
        const uploaded = held.get(key);
        if (uploaded !== undefined && key.startsWith(opts.prefix)) objects.push({ key, uploaded: new Date(uploaded) });
      }
      const truncated = at < sorted.length;
      return { objects, truncated, cursor: truncated ? objects.at(-1)?.key : undefined };
    },
    async delete(keys: string | string[]) {
      for (const key of [keys].flat()) held.delete(key);
    },
  };
  return {
    held,
    put(key: string, at: number) {
      held.set(key, at);
      sorted = null;
    },
    files: r2Files(bucket as unknown as R2Bucket),
  };
}

function fakeMarks() {
  const kept = new Map<string, string>();
  return {
    get: async (key: string) => kept.get(key) ?? null,
    put: async (key: string, value: string) => void kept.set(key, value),
    delete: async (key: string) => void kept.delete(key),
  };
}

describe("cleanup of files kept for an hour", () => {
  it.each([
    [1, 6_000],
    [2, 30_000],
    [3, 60_000],
    [4, 90_000],
  ])("leaves nothing old behind at any volume (seed %i, %i files an hour)", async (seed, hourly) => {
    const random = seeded(seed);
    const world = fakeBucket();
    const marks = fakeMarks();
    const id = () => Array.from({ length: 4 }, () => Math.floor(random() * 0x100000000).toString(16).padStart(8, "0")).join("");
    let now = Date.UTC(2026, 11, 21);
    for (let sound = 0; sound < 50; sound += 1) world.put(`media/sound/${id()}`, now);
    world.put("training-drafts/kept", now);
    let oldest = 0;
    for (let run = 0; run < 36; run += 1) {
      for (let made = 0; made < hourly / 6; made += 1) world.put(`media/${id()}/0`, now + Math.floor(random() * RUN_EVERY_MS));
      now += RUN_EVERY_MS;
      await sweepOlder(world.files, marks, "media/", now - KEPT_MS);
      if (run >= 18) for (const at of world.held.values()) oldest = Math.max(oldest, now - at);
    }
    const media = [...world.held.keys()].filter((key) => key.startsWith("media/"));
    expect(media.filter((key) => key.startsWith("media/sound/"))).toEqual([]);
    expect(oldest - 6 * 60 * MINUTE, "oldest file other than the one outside the folder").toBeLessThanOrEqual(0);
    const stale = media.filter((key) => now - world.held.get(key)! > KEPT_MS + 50 * MINUTE);
    expect(stale.length, `held ${media.length}`).toBe(0);
    expect(world.held.has("training-drafts/kept")).toBe(true);
    expect(media.length).toBeLessThan(hourly * 3);
  }, 120_000);
});
