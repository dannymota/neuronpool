import { describe, expect, it } from "vitest";
import { createApp } from "../app";
import { MemoryJobHub } from "../jobs/job-hub";
import { fakeRateLimit } from "../rate-limit";
import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { NeuronpoolStore } from "../storage/store";
import { startSqlite } from "../test-d1";
import { seeded, signup, testEnv } from "../test-helpers";
import type { HubFetch } from "./hub";
import { LIBRARY_ADD_MOST } from "./library";

const NOW = Date.UTC(2026, 11, 20, 9);
const GB = 1024 ** 3;
const PER_MINUTE = 600;
const STATEMENTS_MOST = 40;
const REPO = "maker/Model-GGUF";

const hub =
  (sizes: Record<string, number>): HubFetch =>
  (input) => {
    const url = new URL(input);
    if (url.pathname !== `/api/models/${REPO}`) return Promise.resolve(new Response("{}", { status: 404 }));
    const siblings = Object.entries(sizes).map(([quant, size]) => ({ rfilename: `model-${quant}.gguf`, size, lfs: { sha256: "a".repeat(64), size } }));
    return Promise.resolve(Response.json({ id: REPO, sha: "abc123", gated: false, downloads: 10, gguf: { total: 1e9 }, siblings }));
  };

async function world(seed: number, store: NeuronpoolStore, computers: number, tag: string) {
  const random = seeded(seed);
  const env = testEnv({ POOL_LIMITS: "off" });
  const sizes = { Q4_K_M: Math.round((0.5 + random() * 6) * GB), Q8_0: Math.round((1 + random() * 12) * GB) };
  const app = createApp({ store, jobs: new MemoryJobHub(), now: () => NOW, hubFetch: hub(sizes), rateLimits: { RL_API: fakeRateLimit(PER_MINUTE) } });
  const owner = await signup(app, env, `owner-${tag}@example.com`);
  const other = await signup(app, env, `other-${tag}@example.com`);
  const headers = (cookie: string) => ({ "Content-Type": "application/json", Cookie: `neuronpool_session=${cookie}` });
  const ids: string[] = [];
  for (let at = 0; at < computers; at++) {
    const mine = random() < 0.93;
    const id = `pc_${tag}_${String(at).padStart(4, "0")}`;
    const ram = [4, 8, 16, 32, 64][Math.floor(random() * 5)]!;
    await store.upsertHost({
      id,
      account_id: mine ? owner.body.account.id : other.body.account.id,
      os: "linux",
      hostname: id,
      runner: "llamacpp",
      models_json: "[]",
      hardware_json: JSON.stringify({ arch: "x64", ram_gb: ram, gpus: [] }),
      revoked_at: random() < 0.03 ? NOW - 1 : null,
      last_heartbeat_at: NOW,
      created_at: NOW,
      updated_at: NOW,
    });
    await store.setHostLibrary(id, random() < 0.95);
    ids.push(id);
  }
  ids.push(`pc_${tag}_missing`);
  const quant = [undefined, "Q4_K_M", "Q8_0", "Q2_K"][Math.floor(random() * 4)];
  const post = async (path: string, body: unknown) => {
    const res = await app.request(path, { method: "POST", headers: headers(owner.cookie), body: JSON.stringify(body) }, env);
    return { status: res.status, retry: res.headers.get("Retry-After"), body: (await res.json()) as Record<string, any> };
  };
  const state = async () => ({
    rows: (await store.listHostModels(ids)).map((row) => `${row.host_id}|${row.model_id}|${row.quant}|${row.size_bytes}|${row.state}|${row.attempt}|${row.files_json}`).sort(),
    revs: (await store.listHostsByIds(ids)).map((host) => `${host.id}|${host.library_rev}`).sort(),
  });
  return { ids, quant, post, state, random };
}

describe("one model added to many computers", () => {
  it.each([1_801, 1_802, 1_803, 1_804, 1_805, 1_806, 1_807, 1_808])("ends like adding to each computer in turn (seed %i)", async (seed) => {
    const computers = [3, 40, 120, 299, 300, 650, 900, 60][seed - 1_801]!;
    const { d1, close } = await startSqlite();
    try {
      let statements = 0;
      const counted = new Proxy(d1, {
        get(target, name) {
          const real = Reflect.get(target, name, target) as unknown;
          if (name === "prepare")
            return (sql: string) => {
              statements += 1;
              return target.prepare(sql);
            };
          return typeof real === "function" ? (real as (...a: unknown[]) => unknown).bind(target) : real;
        },
      });
      const many = await world(seed, new D1Store(counted), computers, `m${seed}`);
      const each = await world(seed, new MemoryNeuronpoolStore(), computers, `m${seed}`);
      expect(many.ids).toEqual(each.ids);
      const model = { repo: REPO, ...(many.quant ? { quant: many.quant } : {}) };

      const inTurn = new Map<string, string>();
      for (const id of each.ids) {
        const res = await each.post(`/v1/hosts/${id}/models`, model);
        if (res.status === 429) break;
        inTurn.set(id, res.status === 200 ? "ok" : String(res.body.error));
      }
      if (computers >= PER_MINUTE) expect(inTurn.size).toBeLessThan(each.ids.length);

      const atOnce = new Map<string, string>();
      for (let at = 0; at < many.ids.length; at += LIBRARY_ADD_MOST) {
        statements = 0;
        const res = await many.post("/v1/library/add", { ...model, hosts: many.ids.slice(at, at + LIBRARY_ADD_MOST) });
        expect(res.status, JSON.stringify(res.body).slice(0, 200)).toBe(200);
        expect(statements, `${computers} computers`).toBeLessThanOrEqual(STATEMENTS_MOST);
        for (const result of res.body.results as Array<{ host: string; ok: boolean; error?: string }>) atOnce.set(result.host, result.ok ? "ok" : String(result.error));
      }
      expect(atOnce.size).toBe(many.ids.length);
      const kinds = new Map<string, number>();
      for (const outcome of atOnce.values()) kinds.set(outcome, (kinds.get(outcome) ?? 0) + 1);
      if (process.env.SIM_SHOW) console.log(seed, computers, many.quant, JSON.stringify([...kinds]));
      expect(kinds.get("unknown_host") ?? 0).toBeGreaterThan(0);
      if (computers >= 40) expect(kinds.size).toBeGreaterThanOrEqual(3);
      if (many.quant !== "Q2_K" && computers >= 40) expect(kinds.get("ok") ?? 0).toBeGreaterThan(computers / 10);
      for (const [id, outcome] of inTurn) expect(atOnce.get(id), id).toBe(outcome);
      if (computers < PER_MINUTE) expect(await many.state()).toEqual(await each.state());
      expect([...atOnce.values()].filter((outcome) => outcome === "ok").length).toBe((await many.state()).rows.length);

      const again = await many.post("/v1/library/add", { ...model, hosts: many.ids.slice(0, LIBRARY_ADD_MOST) });
      expect(again.status).toBe(200);
      expect((await many.post("/v1/library/add", { ...model, hosts: [] })).body.error).toBe("hosts_required");
      const over = await many.post("/v1/library/add", { ...model, hosts: Array.from({ length: LIBRARY_ADD_MOST + 1 }, (_, at) => `x${at}`) });
      expect([over.status, over.body.error, over.body.most]).toEqual([400, "too_many_hosts", LIBRARY_ADD_MOST]);
    } finally {
      close();
    }
  }, 120_000);
});
