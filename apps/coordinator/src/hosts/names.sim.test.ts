import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app";
import { givenName, NAME_MAX } from "../http";
import { MemoryJobHub } from "../jobs/job-hub";
import { hostAbout } from "../pages/view";
import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { NeuronpoolStore } from "../storage/store";
import { startSqlite } from "../test-d1";
import { seeded, signup, testEnv } from "../test-helpers";
import type { Host } from "../types";

const SEEDS = Array.from({ length: 6 }, (_, at) => 7301 + at);
let d1: D1Database;
let close: () => void;
beforeAll(async () => {
  ({ d1, close } = await startSqlite());
});
afterAll(() => close());
beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});

const STORES = [["memory", () => new MemoryNeuronpoolStore()], ["d1", () => new D1Store(d1)]] as const;
const RUNS = STORES.flatMap(([kind, make]) => SEEDS.map((seed) => [kind, seed, make] as const));

describe("the name a person gives a computer", () => {
  it.each(RUNS)("shows everywhere, outlives restarts, and never replaces the computer's own name (%s, seed %i)", async (kind, seed, make) => {
    const random = seeded(seed);
    const store: NeuronpoolStore = make();
    const now = Date.UTC(2026, 11, 22, 12);
    const env = testEnv();
    const app = createApp({ store, jobs: new MemoryJobHub(), now: () => now });
    const { cookie, body } = await signup(app, env, `namer-${kind}-${seed}@example.com`);
    const stranger = await signup(app, env, `stranger-${kind}-${seed}@example.com`);
    const ids = [0, 1].map((at) => `twin-${kind}-${seed}-${at}`);
    const start = (id: string) => store.upsertHost({ id, account_id: body.account.id, os: "linux", hostname: "server", runner: "llamacpp", models_json: "[]", last_heartbeat_at: now, created_at: now, updated_at: now });
    for (const id of ids) await start(id);
    const rename = (id: string, value: unknown, as = cookie) =>
      app.request(`/v1/hosts/${id}`, { method: "PATCH", headers: { Cookie: `neuronpool_session=${as}`, Origin: "https://neuronpool.example.test", "Content-Type": "application/json" }, body: JSON.stringify(value) }, env);
    const shown = async () => {
      const list = (await (await app.request("/v1/hosts", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env)).json()) as { hosts: { id: string; name: string; hostname: string }[] };
      return new Map(list.hosts.map((host) => [host.id, host]));
    };
    let wanted = "server";
    for (let step = 0; step < 14; step += 1) {
      const pick = random();
      if (pick < 0.35) {
        const name = `Rack ${Math.floor(random() * 90)}`;
        expect((await rename(ids[0]!, { name: `  ${name}\u202e ` })).status).toBe(200);
        wanted = name;
      } else if (pick < 0.5) {
        expect((await rename(ids[0]!, { name: random() < 0.5 ? "" : "server" })).status).toBe(200);
        wanted = "server";
      } else if (pick < 0.65) {
        expect((await rename(ids[0]!, { name: "Stolen" }, stranger.cookie)).status).toBe(404);
      } else if (pick < 0.8) {
        expect((await rename(ids[0]!, random() < 0.5 ? {} : { name: ["x"] })).status).toBe(400);
      } else await start(ids[0]!);
      const now_ = await shown();
      expect(now_.get(ids[0]!), `step ${step}`).toMatchObject({ name: wanted, hostname: "server" });
      expect(now_.get(ids[1]!)).toMatchObject({ name: "server", hostname: "server" });
    }
    await rename(ids[0]!, { name: "Basement Box" });
    const page = await (await app.request("/dashboard/machines", { headers: { Cookie: `neuronpool_session=${cookie}` } }, env)).text();
    expect(page).toContain("Basement Box");
    expect((await store.getHost(ids[0]!))!.hostname).toBe("server");
    const code = `NAME${String(seed)}`;
    await store.createDeviceCode({ device_code: `hash-${kind}-${seed}`, user_code: code, account_id: null, status: "pending", expires_at: now + 900_000, interval_s: 5, last_polled_at: null, created_at: now, hostname: "server" });
    const approve = (as: string) => app.request("/device/approve", { method: "POST", redirect: "manual", headers: { Cookie: `neuronpool_session=${as}`, Origin: "https://neuronpool.example.test", "Content-Type": "application/x-www-form-urlencoded" }, body: `user_code=${code}` }, env);
    expect((await approve(cookie)).status).toBe(302);
    for (const used of [false, true]) {
      if (used) await store.consumeDeviceCode(`hash-${kind}-${seed}`, 0);
      expect((await approve(cookie)).headers.get("location"), `used ${used}`).toBe(`/device?user_code=${code}`);
      expect((await approve(stranger.cookie)).status).toBe(400);
    }
    await store.revokeHost(ids[0]!, body.account.id, now);
    expect((await rename(ids[0]!, { name: "Late" })).status).toBe(404);
  });
});

describe("what a computer has inside", () => {
  it.each(SEEDS)("counts every card and adds their memory (seed %i)", (seed) => {
    const random = seeded(seed);
    const kinds = ["RTX 4090", "H100", "RTX 3060"].slice(0, 1 + Math.floor(random() * 3));
    const gpus = kinds.flatMap((model) => Array.from({ length: 1 + Math.floor(random() * 4) }, () => ({ model, vram_gb: 8 * (1 + Math.floor(random() * 5)) })));
    const said = hostAbout({ os: "linux", hardware_json: JSON.stringify({ ram_gb: 64, gpus }) } as Host);
    for (const model of kinds) {
      const count = gpus.filter((gpu) => gpu.model === model).length;
      expect(said).toContain(count > 1 ? `${count} x ${model}` : model);
    }
    expect(said).toMatch(new RegExp(`, ${gpus.reduce((sum, gpu) => sum + gpu.vram_gb, 0)} GB$`));
    expect(hostAbout({ os: "linux", hardware_json: JSON.stringify({ ram_gb: 128, gpus: [{ model: "GB10", vram_gb: null }] }) } as unknown as Host)).toBe("Linux computer, GB10, 128 GB");
    expect(hostAbout({ os: "macos", hardware_json: "{\"gpus\":5}" } as Host)).toBe("Mac");
  });
});

describe("a name longer than the room for it", () => {
  it.each(Array.from({ length: 40 }, (_, at) => 7401 + at))("ends after a whole word and says it goes on (seed %i)", (seed) => {
    const random = seeded(seed);
    const words = Array.from({ length: 1 + Math.floor(random() * 24) }, () => [..."aé🖥b字".repeat(2)].slice(0, 1 + Math.floor(random() * 10)).join(""));
    const typed = words.join(random() < 0.5 ? " " : "  ");
    const whole = words.join(" ");
    const kept = givenName(typed);
    expect([...kept].length).toBeLessThanOrEqual(NAME_MAX);
    if ([...whole].length <= NAME_MAX) expect(kept).toBe(whole);
    else {
      expect(kept.endsWith("…")).toBe(true);
      expect(whole.startsWith(`${kept.slice(0, -1)} `), kept).toBe(true);
    }
    expect([...givenName("x".repeat(200))]).toHaveLength(NAME_MAX);
  });
});
