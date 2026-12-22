import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app";
import { randomToken, sha256Hex } from "../crypto";
import { hourBucket, recommendForHost, runDemandRollup } from "../jobs/demand";
import { MemoryJobHub } from "../jobs/job-hub";
import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { NeuronpoolStore } from "../storage/store";
import { startSqlite } from "../test-d1";
import { seeded, signup, testEnv } from "../test-helpers";
import type { Job } from "../types";
import { pausedComputers } from "./pause";

const MODEL = "neuronpool-tiny-chat";
const HOUR = 3_600_000;
const SEEDS = Array.from({ length: 8 }, (_, at) => 6001 + at);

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

const SHOWN = {
  schedule: /Paused\. Sharing hours start in \d+ (minutes?|hours?|days)/,
  owner_active: /Paused while in use/,
  unknown_idle: /Can’t tell when it’s idle/,
  manual: />Paused</,
  stopping: />Stopping</,
  nonsense: />Paused</,
} as const;
const ANSWERED = {
  schedule: /^studio is paused\. Its sharing hours start in /,
  owner_active: /^studio is paused\. It answers once nobody is using it\.$/,
  unknown_idle: /^studio is paused\. It can't tell when it's idle\./,
  manual: /^studio is paused\. Run neuronpool resume on it\.$/,
  stopping: /^studio is paused\. NeuronPool is closing on it\./,
  nonsense: /^studio is paused\. Run neuronpool resume on it\.$/,
} as const;
type Reason = keyof typeof SHOWN;

describe("a computer that stopped sharing for a while", () => {
  it.each(RUNS)("tells its owner why and until when, everywhere, and nobody else (%s, seed %i)", async (kind, seed, make) => {
    const random = seeded(seed);
    const store: NeuronpoolStore = make();
    let now = Date.UTC(2026, 11, 21, 12);
    const env = testEnv();
    const app = createApp({ store, jobs: new MemoryJobHub(), now: () => now });
    const { cookie, body } = await signup(app, env, `owner-${kind}-${seed}@example.com`);
    const id = `box-${kind}-${seed}`;
    const token = randomToken("ht-neuronpool-");
    await store.createHostToken({ id: `t-${id}`, account_id: body.account.id, prefix: token.slice(0, 16), token_hash: await sha256Hex(token), created_at: now });
    await store.upsertHost({ id, account_id: body.account.id, os: "linux", hostname: "studio", runner: "llamacpp", models_json: JSON.stringify([MODEL]), resident_models_json: JSON.stringify([MODEL]), last_heartbeat_at: now, created_at: now, updated_at: now });
    const signedIn = { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json", Origin: env.APP_URL! };
    const { key } = (await (await app.request("/v1/api-keys", { method: "POST", headers: signedIn, body: "{}" }, env)).json()) as { key: string };
    const beat = (more: object) => app.request("/v1/host/heartbeat", { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ host_id: id, models: [MODEL], resident: [MODEL], ...more }) }, env);
    let pausedSince: number | null = null;
    for (let step = 0; step < 12; step += 1) {
      now += 20_000;
      const reason = random() < 0.25 ? null : (Object.keys(SHOWN) as Reason[])[Math.floor(random() * 6)]!;
      const until = now + Math.ceil(random() * 100) * HOUR;
      const given = random() < 0.15 ? [-5, "soon", now + 400 * 24 * HOUR, now - HOUR, null][Math.floor(random() * 5)] : until;
      const said = `seed ${seed} step ${step} ${reason} ${String(given)}`;
      expect((await beat(reason ? { paused_reason: reason, paused_until: given } : {})).status, said).toBe(200);
      pausedSince = reason ? (pausedSince ?? now) : null;
      const row = (await store.getHost(id))!;
      const kept = reason === "schedule" && given === until ? until : null;
      expect(pausedComputers([row], now).length, said).toBe(reason ? 1 : 0);
      expect(pausedComputers([row], now + HOUR), said).toEqual([]);
      expect(pausedComputers([{ ...row, revoked_at: now }], now), said).toEqual([]);
      expect([row.paused_at ?? null, row.paused_reason ?? null, row.paused_until ?? null], said).toEqual([pausedSince, reason === "nonsense" ? null : reason, kept]);

      const listed = (await (await app.request("/v1/hosts", { headers: signedIn }, env)).json()) as { hosts: Array<Record<string, unknown>> };
      expect(listed.hosts[0], said).toMatchObject({ paused: reason !== null, paused_reason: reason === "nonsense" ? null : reason, paused_until: kept });
      const page = await (await app.request("/dashboard/machines", { headers: signedIn }, env)).text();
      if (!reason) expect(page, said).toContain(">Online<");
      else if (reason === "schedule" && !kept) expect(page, said).toContain("Paused outside sharing hours");
      else expect(page, said).toMatch(SHOWN[reason]);

      const asked = await app.request("/v1/chat/completions", { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "X-NeuronPool-Route": "self" }, body: JSON.stringify({ model: reason ? MODEL : "llama-3.1-8b-instruct", messages: [{ role: "user", content: "hi" }] }) }, env);
      const { error } = (await asked.json()) as { error: { code: string; message: string } };
      expect(asked.status, said).toBe(503);
      if (!reason) expect(error.code, said).toBe("no_self_hosts");
      else {
        expect(error.code, said).toBe("self_paused");
        if (reason === "schedule" && !kept) expect(error.message, said).toBe("studio is paused. It is outside its sharing hours.");
        else expect(error.message, said).toMatch(ANSWERED[reason]);
      }
      const ask = await (await app.request("/playground", { headers: signedIn }, env)).text();
      expect(ask.includes("studio is paused."), said).toBe(reason !== null);
    }
  });
});

describe("what the network lacks", () => {
  it.each(RUNS)("counts only questions the network was paid to answer, and never suggests a model a computer has (%s, seed %i)", async (kind, seed, make) => {
    const random = seeded(seed);
    const store: NeuronpoolStore = make();
    const now = Date.UTC(2020 + seed - 6000, 5, 1, 12, 30);
    const account = await store.createAccount(`asker-${kind}-${seed}@example.com`, "x", 1);
    const models = (await store.listEnabledModels()).filter((model) => (model.min_ram_gb ?? 0) <= 64).slice(0, 4).map((model) => model.id);
    expect(models.length).toBeGreaterThan(2);
    const held = models[0]!;
    const host = await store.upsertHost({ id: `h-${kind}-${seed}`, account_id: account.id, os: "linux", hostname: "h", runner: "llamacpp", models_json: JSON.stringify([held]), sell_idle: random() < 0.5 ? 1 : 0, hardware_json: JSON.stringify({ ram_gb: 128 }), last_heartbeat_at: now, created_at: 1, updated_at: now });
    if (random() < 0.5) await store.heartbeat(host.id, now, undefined, undefined, { reason: "manual", until: null });
    const wanted = new Map<string, [number, number]>();
    for (let at = 0; at < 40; at += 1) {
      const model = models[Math.floor(random() * models.length)]!;
      const billable = random() < 0.5 ? 1 : 0;
      const status = random() < 0.5 ? "completed" : "failed";
      await store.createJob({ id: `j-${kind}-${seed}-${at}`, buyer_account_id: account.id, host_id: null, status, model, stream: 0, request_json: "{}", result_json: null, error: null, prompt_tokens: 1, completion_tokens: 1, gross_microusd: 0, lease_expires_at: null, created_at: now - 1_000, updated_at: now, completed_at: now, billable } as Job);
      if (!billable) continue;
      const [asked, unmet] = wanted.get(model) ?? [0, 0];
      wanted.set(model, [asked + 1, unmet + Number(status === "failed")]);
    }
    await runDemandRollup({ store, now });
    const rows = (await store.listModelDemandSince(hourBucket(now))).filter((row) => row.hour === hourBucket(now));
    expect(new Map(rows.map((row) => [row.model, [row.requests, row.unmet]]))).toEqual(wanted);
    const suggested = (await recommendForHost(store, host, now)).map((row) => row.model).sort();
    expect(suggested).toEqual([...wanted].filter(([model, [, unmet]]) => unmet > 0 && model !== held).map(([model]) => model).sort());
  });
});
