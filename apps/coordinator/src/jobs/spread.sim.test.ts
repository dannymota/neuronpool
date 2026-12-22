import { describe, expect, it } from "vitest";
import { REPUTATION_START } from "../hosts/reputation";
import { seeded } from "../test-helpers";
import type { Host } from "../types";
import { conversationOf } from "./placement";
import { type Candidate, maxConcurrency, selectHost } from "./scoring";

type Shape = { computers: number; questions: number; alike: boolean };

const pick = (random: () => number, low: number, high: number) => low + Math.floor(random() * (high - low + 1));

function computer(index: number, random: () => number, alike: boolean): Host {
  return {
    id: `computer-${String(index).padStart(4, "0")}`,
    reputation: alike ? REPUTATION_START : REPUTATION_START + pick(random, -5, 5),
    trust_level: "software",
    seal_pubkey: "key",
    quarantined: 0,
    max_concurrency: alike ? 4 : pick(random, 1, 4),
  } as Host;
}

function burst(seed: number, shape: Shape): { used: number; fullest: number; emptiest: number; unplaced: number; pool: Candidate[] } {
  const random = seeded(seed);
  const pool: Candidate[] = Array.from({ length: shape.computers }, (_, index) => ({ host: computer(index, random, shape.alike), speed: shape.alike ? { first_ms: 400, tps: 40 } : { first_ms: pick(random, 200, 1_500), tps: pick(random, 10, 80) }, stats: { inFlight: 0, lastAssignedAt: null } }));
  let unplaced = 0;
  for (let question = 0; question < shape.questions; question++) {
    const chosen = selectHost(pool, "public");
    const seat = pool.find((candidate) => candidate.host.id === chosen?.id);
    if (!seat) unplaced += 1;
    else seat.stats = { inFlight: seat.stats.inFlight + 1, lastAssignedAt: question };
  }
  const loads = pool.map((candidate) => candidate.stats.inFlight);
  return { used: loads.filter((load) => load > 0).length, fullest: Math.max(...loads), emptiest: Math.min(...loads), unplaced, pool };
}

const SEEDS = process.env.SIM_SEED ? [Number(process.env.SIM_SEED)] : Array.from({ length: Number(process.env.SIM_SEEDS ?? 20) }, (_, index) => 3_001 + index * 53);

describe("a burst of questions over idle computers, simulated", () => {
  it.each(SEEDS)("gives each question its own computer while equal ones are idle (seed %i)", (seed) => {
    const random = seeded(seed);
    const computers = pick(random, 10, 500);
    const questions = pick(random, 1, computers);
    const result = burst(seed, { computers, questions, alike: true });
    expect({ used: result.used, fullest: result.fullest, unplaced: result.unplaced }).toEqual({ used: questions, fullest: 1, unplaced: 0 });
  });

  it.each(SEEDS)("fills equal computers evenly once all are busy (seed %i)", (seed) => {
    const random = seeded(seed);
    const computers = pick(random, 5, 200);
    const questions = pick(random, computers, computers * 4);
    const result = burst(seed, { computers, questions, alike: true });
    expect(result.unplaced).toBe(0);
    expect(result.fullest - result.emptiest).toBeLessThanOrEqual(1);
  });

  it.each(SEEDS)("leaves no computer idle while another of mixed standing holds three (seed %i)", (seed) => {
    const random = seeded(seed);
    const computers = pick(random, 20, 300);
    const questions = pick(random, Math.ceil(computers / 2), computers);
    const result = burst(seed, { computers, questions, alike: false });
    expect(result.unplaced).toBe(0);
    expect(result.used).toBeGreaterThanOrEqual(Math.floor(questions * 0.75));
    const idle = result.pool.some((candidate) => candidate.stats.inFlight === 0);
    const piled = result.pool.filter((candidate) => candidate.stats.inFlight >= 3).map((candidate) => candidate.host.id);
    expect(idle ? piled : []).toEqual([]);
    for (const candidate of result.pool) expect(candidate.stats.inFlight).toBeLessThanOrEqual(maxConcurrency(candidate.host));
  });
});

describe("conversations over many computers, simulated", () => {
  it.each(SEEDS)("come back to the computer that has read them, spread over all, and never settle for a slow or full one (seed %i)", (seed) => {
    const random = seeded(seed);
    const audience = random() < 0.5 ? ("private" as const) : ("public" as const);
    const count = pick(random, 3, 40);
    const slow = pick(random, 0, count - 1);
    const pool: Candidate[] = Array.from({ length: count }, (_, index) => ({ host: { ...computer(index, random, true), reputation: index === slow ? REPUTATION_START - 20 : REPUTATION_START } as Host, speed: { first_ms: 400, tps: index === slow ? 8 : 40 + random() * 2 }, stats: { inFlight: 0, lastAssignedAt: index } }));
    const settled = new Map<string, number>();
    const talks = count * 12;
    for (let talk = 0; talk < talks; talk++) {
      const picture = random() < 0.2;
      const said = `Question ${seed} ${talk}`;
      const messages: { role: string; content: unknown }[] = [{ role: "system", content: "Be brief." }, { role: "user", content: picture ? [{ type: "text", text: said }] : said }];
      const homes = new Set<string>();
      for (let turn = 0; turn < 5; turn++) {
        const chosen = selectHost(pool, audience, conversationOf("asker", messages))!;
        homes.add(chosen.id);
        for (const candidate of pool) candidate.stats.lastAssignedAt = pick(random, 0, 1_000);
        messages.push({ role: "assistant", content: `Answer ${turn}` }, { role: "user", content: `More ${turn}` });
      }
      const [home] = [...homes];
      expect([...homes], `talk ${talk}`).toHaveLength(1);
      settled.set(home!, (settled.get(home!) ?? 0) + 1);
      const seat = pool.find((candidate) => candidate.host.id === home)!;
      seat.stats.inFlight = maxConcurrency(seat.host);
      const other = selectHost(pool, audience, conversationOf("asker", messages));
      expect(other?.id).not.toBe(home);
      expect(other).not.toBeNull();
      seat.stats.inFlight = 0;
    }
    expect(settled.has(pool[slow]!.host.id)).toBe(false);
    expect(settled.size).toBeGreaterThanOrEqual(Math.floor((count - 1) * 0.9));
    expect(Math.max(...settled.values())).toBeLessThanOrEqual((talks / (count - 1)) * 3.5);
    expect(conversationOf("asker", [{ role: "user", content: "same" }])).not.toBe(conversationOf("other", [{ role: "user", content: "same" }]));
    expect(conversationOf("asker", [{ role: "system", content: "only rules" }])).toBeNull();
  });

  it("a conversation never settles on a computer that writes far slower, however small the difference in words a second", () => {
    for (const audience of ["public", "private"] as const) {
      const pool = [14, 8, 13].map((tps, index): Candidate => ({ host: computer(index, seeded(1), true), speed: { first_ms: 400, tps }, stats: { inFlight: 0, lastAssignedAt: null } }));
      const homes = new Set(Array.from({ length: 200 }, (_, talk) => selectHost(pool, audience, conversationOf("asker", [{ role: "user", content: `Question ${talk}` }]))!.id));
      expect([...homes].sort()).toEqual([pool[0]!.host.id, pool[2]!.host.id]);
    }
  });
});
