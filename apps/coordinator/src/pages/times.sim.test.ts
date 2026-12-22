import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app";
import { MemoryJobHub } from "../jobs/job-hub";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import { json, seeded, signup, testEnv } from "../test-helpers";
import type { Bindings } from "../types";

const ZONES = ["America/New_York", "America/Los_Angeles", "Asia/Tokyo", "Asia/Kolkata", "Pacific/Kiritimati", "Europe/London", "UTC"] as const;
const UNREADABLE = ["Mars/Olympus", "", undefined] as const;

const from = (path: string, zone: string | undefined, headers: Record<string, string> = {}) => Object.assign(new Request(`https://neuronpool.example.test${path}`, { headers }), { cf: { timezone: zone } });
const dayIn = (zone: string, at: number) => new Intl.DateTimeFormat("en-US", { timeZone: zone, month: "short", day: "numeric", year: "numeric" }).format(at);

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("dates on a page", () => {
  it.each(Array.from({ length: 30 }, (_, at) => 2701 + at))("follow the reader's own clock, also when readers far apart load it together (seed %i)", async (seed) => {
    const random = seeded(seed);
    const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
    const store = new MemoryNeuronpoolStore();
    const now = Date.UTC(2026, 11, 1 + Math.floor(random() * 28), Math.floor(random() * 24), Math.floor(random() * 60));
    const serverZone = random() < 0.5 ? pick(ZONES) : undefined;
    const env = testEnv({ TIME_ZONE: serverZone });
    const app = createApp({ store, jobs: new MemoryJobHub(), now: () => now });
    const { cookie } = await signup(app, env, `clock-${seed}@example.com`);
    const session = { Cookie: `neuronpool_session=${cookie}` };
    const pool = await json<{ pool: { id: string } }>(await app.request("/v1/pools", { method: "POST", headers: { ...session, Origin: env.APP_URL, "Content-Type": "application/json" }, body: JSON.stringify({ name: "Lab" }) }, env));
    const readers = Array.from({ length: 6 }, () => {
      const known = random() < 0.75;
      const zone = known ? pick(ZONES) : pick(UNREADABLE);
      return { zone, clock: known ? zone! : (serverZone ?? "UTC") };
    });
    const pages = await Promise.all(readers.map((reader) => Promise.resolve(app.request(from(`/pools/${pool.pool.id}`, reader.zone, session), undefined, env)).then((res) => res.text())));
    for (const [at, reader] of readers.entries()) expect(pages[at], `${reader.zone} read as ${reader.clock}`).toContain(dayIn(reader.clock, now));
  });

  it("is the same for everyone on a page all readers share", async () => {
    const at = Date.UTC(2026, 11, 22, 1, 30);
    const store = new MemoryNeuronpoolStore();
    const app = createApp({ store, jobs: new MemoryJobHub(), now: () => at });
    const outages = JSON.stringify([{ id: "one", title: "Slow answers", status: "resolved", started_at: at - 3_600_000, resolved_at: at, body: "Fixed." }]);
    const env = testEnv({ LOGPROBS: { get: async (key: string) => (key === "incidents.json" ? { text: async () => outages } : null) } as unknown as Bindings["LOGPROBS"] });
    const pages = await Promise.all(ZONES.map((zone) => Promise.resolve(app.request(from("/status", zone), undefined, env)).then((res) => res.text())));
    expect(new Set(pages).size).toBe(1);
    expect(pages[0]).toContain("Dec 22, 2026, 1:30 AM UTC");
  });
});
