import type { LibraryState } from "@neuronpool/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../app";
import { memoryFiles } from "../files";
import { MemoryJobHub } from "../jobs/job-hub";
import { summarizeLatency } from "../network/latency";
import { SHARED_PATHS, type SharedCache } from "../shared-cache";
import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { NeuronpoolStore } from "../storage/store";
import { startSqlite } from "../test-d1";
import { seeded, signup, testEnv } from "../test-helpers";
import { getModel } from "../catalog";
import { licenseOf, searchModels, type HubFetch } from "./hub";
import { BUNDLES } from "./bundles";
import { openTrained } from "../training/finished";
import { spaceOn, type HeldModel } from "./library";
import { namesApart } from "./names";

const NOW = Date.UTC(2026, 11, 22, 9);
const GB = 1_000_000_000;
const DAY = 24 * 60 * 60_000;
const SEEDS = Number(process.env.SIM_SEEDS ?? 6);
const STATES: LibraryState[] = ["waiting", "downloading", "making", "starting", "ready", "failed"];
const stores: [string, () => Promise<{ store: NeuronpoolStore; close: () => void }>][] = [
  ["memory", async () => ({ store: new MemoryNeuronpoolStore(), close: () => undefined })],
  [
    "d1",
    async () => {
      const { d1, close } = await startSqlite();
      return { store: new D1Store(d1), close: () => close() };
    },
  ],
];

const quietHub: HubFetch = async () => Response.json([]);

async function world(store: NeuronpoolStore, hubFetch: HubFetch = quietHub, sharedCache?: SharedCache) {
  const env = testEnv();
  const files = memoryFiles(() => NOW);
  const app = createApp({ store, jobs: new MemoryJobHub(), files, now: () => NOW, hubFetch, sharedCache });
  const { body, cookie } = await signup(app, env);
  const account: string = body.account.id;
  const headers = { "Content-Type": "application/json", Accept: "application/json", Cookie: `neuronpool_session=${cookie}` };
  const call = async (method: string, path: string, sent?: unknown) => {
    const res = await app.request(path, { method, headers, body: sent === undefined ? undefined : JSON.stringify(sent) }, env);
    const text = await res.text();
    return { status: res.status, text, body: text.startsWith("{") ? JSON.parse(text) : null };
  };
  const computer = async (id: string, more: Record<string, unknown> = {}, library = true) => {
    await store.upsertHost({ id, account_id: account, os: "linux", hostname: id, runner: "llamacpp", models_json: "[]", hardware_json: JSON.stringify({ arch: "x64", ram_gb: 64, gpus: [] }), last_heartbeat_at: NOW, created_at: NOW, updated_at: NOW, ...more } as never);
    await store.setHostLibrary(id, library);
  };
  const hold = (host: string, model: string, name: string, state: LibraryState, more: Record<string, unknown> = {}) =>
    store.putHostModel({ host_id: host, model_id: model, alias: null, name, repo: "a/b", quant: "Q4_K_M", kind: "chat", size_bytes: 100, files_json: JSON.stringify([{ part: "model", name: "f", size: 300, sha256: "a".repeat(64), urls: [] }]), state, done_bytes: 0, error: null, attempt: 1, created_at: NOW, updated_at: NOW, ...more } as never);
  const training = (id: string, status: "running" | "done", model: string | null) =>
    store.createTraining({ id, account_id: account, pool_id: null, name: "Color Words", method: "sft", base_name: "Small", plan_json: "{}", goal_json: "{}", status, progress: 0, error: null, result_json: null, model_id: model, created_at: NOW, updated_at: NOW, finished_at: null });
  const shelf = async (): Promise<HeldModel[]> => (await call("GET", "/v1/library")).body.models;
  return { account, app, env, call, computer, hold, training, shelf };
}

describe.each(stores)("models on a person's computers, %s", (_name, open) => {
  it("says why a model waits, and counts a download against what is downloaded", async () => {
    for (let seed = 1; seed <= SEEDS; seed += 1) {
      const { store, close } = await open();
      try {
        const random = seeded(seed);
        const { computer, hold, training, shelf } = await world(store);
        await training("t", "running", null);
        await training("over", "done", null);
        const expected = new Map<string, string | null>();
        for (let at = 0; at < 8; at += 1) {
          const id = `pc${at}`;
          const [own, trains, paused] = [random() < 0.2, random() < 0.3, random() < 0.3];
          await computer(id, {}, !own);
          if (paused) await store.heartbeat(id, NOW, undefined, undefined, { reason: "manual", until: null } as never);
          await store.addTrainingComputer({ training_id: trains ? "t" : "over", host_id: id, account_id: "x", state: "waiting", round: 0, error: null, added_at: NOW, seen_at: NOW } as never);
          const other = STATES[Math.floor(random() * STATES.length)]!;
          await hold(id, "maker/one", "One", "waiting");
          await hold(id, "maker/two", "Two", other);
          const busy = ["downloading", "making", "starting"].includes(other);
          expected.set(id, own ? "engine" : trains ? "training" : paused ? "resumes" : busy ? "after Two" : null);
        }
        const rows = await shelf();
        for (const [id, reason] of expected) {
          const row = rows.find((model) => model.computer.id === id && model.id === "maker/one")!;
          if (reason === null) expect(row.waits, `seed ${seed}, ${id}`).toBeNull();
          else expect(row.waits, `seed ${seed}, ${id}`).toContain(reason);
          expect(row.total).toBe(300);
          expect(row.size).toBe(100);
        }
        expect(rows.filter((row) => row.state !== "waiting" && row.waits !== null && expected.get(row.computer.id) !== "engine")).toEqual([]);
      } finally {
        close();
      }
    }
  });

  it("keeps finished trainings only where they fit, and always somewhere", async () => {
    for (let seed = 1; seed <= SEEDS; seed += 1) {
      const { store, close } = await open();
      try {
        const random = seeded(seed + 70);
        const { account, app, env, computer, call, hold } = await world(store);
        const memory = new Map<string, number>();
        for (let at = 0; at < 4; at += 1) {
          memory.set(`pc${at}`, [4, 8, 16, 64][Math.floor(random() * 4)]!);
          await computer(`pc${at}`, { hardware_json: JSON.stringify({ arch: "x64", ram_gb: memory.get(`pc${at}`), gpus: [] }) });
        }
        const size = Math.round((0.5 + random() * 2) * GB);
        for (let round = 0; round < 12; round += 1) {
          const id = `t${round}`;
          await store.createTraining({ id, account_id: account, pool_id: null, name: `Run ${round}`, method: "sft", base_name: "Small", plan_json: JSON.stringify({ params: 1e9, engine: { name: "base", size: 0, sha256: "a".repeat(64), urls: [] } }), goal_json: "{}", status: "finishing", progress: 1, error: null, result_json: null, model_id: null, created_at: NOW, updated_at: NOW, finished_at: null });
          for (const host of memory.keys()) await store.addTrainingComputer({ training_id: id, host_id: host, account_id: account, state: "done", round: 0, error: null, added_at: NOW, seen_at: NOW } as never);
          const before = await store.listHostModels([...memory.keys()]);
          const hosts = new Map(await Promise.all([...memory.keys()].map(async (host) => [host, (await store.getHost(host))!] as const)));
          await openTrained(store, id, [{ name: "model.gguf", part: "model", size, sha256: "b".repeat(64) }] as never, NOW + round);
          const placed = (await store.listHostModels([...memory.keys()])).filter((row) => !before.some((old) => old.host_id === row.host_id && old.model_id === row.model_id)).map((row) => row.host_id);
          const fits = [...hosts].filter(([, host]) => spaceOn(host, before).most >= size).map(([host]) => host);
          const said = `seed ${seed} round ${round}`;
          expect(placed.length, said).toBe(Math.max(1, fits.length));
          if (fits.length > 0) expect(placed.sort(), said).toEqual(fits.sort());
        }
        await hold("pc0", "maker/ready", "Ready One", "ready");
        await hold("pc1", "maker/ready", "Ready One", "ready");
        await hold("pc1", "maker/late", "Late", "downloading");
        await hold("pc1", "maker/art", "Art", "ready", { kind: "image" });
        expect((await call("GET", "/docs/coding-agents/models")).body).toEqual({ models: [{ id: "maker/ready", name: "Ready One" }] });
        const stranger = await app.request("/docs/coding-agents/models", {}, env);
        expect([stranger.status, await stranger.json()]).toEqual([200, { models: [] }]);
      } finally {
        close();
      }
    }
  });

  it("removes a model from a computer that runs its own engine without taking that computer over", async () => {
    const { store, close } = await open();
    try {
      const { computer, hold, call, shelf } = await world(store);
      await computer("own", {}, false);
      await hold("own", "maker/one", "One", "downloading");
      expect((await call("POST", "/v1/hosts/own/models/retry", { model: "maker/one" })).status).toBe(409);
      expect((await call("POST", "/v1/hosts/own/models/remove", { model: "maker/one" })).status).toBe(200);
      expect(await shelf()).toEqual([]);
      expect((await store.getHost("own"))!.library_rev ?? null).toBeNull();
    } finally {
      close();
    }
  });

  it("takes a removed training's model off every computer and tells each one", async () => {
    const { store, close } = await open();
    try {
      const { computer, hold, training, call, shelf } = await world(store);
      const mine = "mine-0123456789/color-words";
      for (const id of ["a", "b", "c"]) await computer(id);
      await training("11111111-1111-4111-8111-111111111111", "done", mine);
      await hold("a", mine, "Color Words", "ready");
      await hold("b", mine, "Color Words", "waiting");
      await hold("b", "maker/one", "One", "ready");
      expect((await call("POST", "/v1/trainings/11111111-1111-4111-8111-111111111111/remove", {})).status).toBe(200);
      expect((await shelf()).map((row) => row.id)).toEqual(["maker/one"]);
      expect(await Promise.all(["a", "b", "c"].map(async (id) => (await store.getHost(id))!.library_rev))).toEqual([1, 1, 0]);
    } finally {
      close();
    }
  });

  it("refuses a trained model as a base before anything leaves the server", async () => {
    const { store, close } = await open();
    try {
      const asked: string[] = [];
      const { computer, call } = await world(store, async (url) => {
        asked.push(url);
        return Response.json([]);
      });
      await computer("a");
      for (const field of ["base", "teacher"]) {
        const said = await call("POST", "/v1/trainings", { name: "More", method: "distill", base: "qwen/qwen3-0.6b", teacher: "qwen/qwen3-1.7b", scope: "lora", [field]: "mine-0123456789/acme-support-bot", computers: ["a"] });
        expect([said.status, said.body.error]).toEqual([422, "trained_base"]);
      }
      expect(asked).toEqual([]);
    } finally {
      close();
    }
  });

  it("counts answer times the same way as a full sort, for network questions only", async () => {
    for (let seed = 1; seed <= SEEDS; seed += 1) {
      const { store, close } = await open();
      try {
        const random = seeded(seed);
        const { account } = await world(store);
        const samples: { model: string; latency_ms: number }[] = [];
        for (let at = 0; at < 80; at += 1) {
          const even = at >= 60;
          const model = even ? "even" : `m${Math.floor(random() * 3)}`;
          const billable = even || random() < 0.7 ? 1 : 0;
          const old = !even && random() < 0.2;
          const status = even || random() < 0.85 ? "completed" : "failed";
          const latency_ms = even ? at * 100 : Math.floor(random() * 40) * 100;
          const created_at = old ? NOW - 9 * DAY : NOW - DAY;
          await store.createJob({ id: `j${at}`, buyer_account_id: account, model, status, billable, stream: 0, host_id: null, result_json: null, error: null, prompt_tokens: null, completion_tokens: null, gross_microusd: null, lease_expires_at: null, request_json: "{}", created_at, updated_at: created_at, completed_at: created_at + latency_ms } as never);
          if (billable && !old && status === "completed") samples.push({ model, latency_ms });
        }
        expect(await store.latencyByModel(NOW - 7 * DAY), `seed ${seed}`).toEqual(summarizeLatency(samples));
      } finally {
        close();
      }
    }
  });

  it("finds a built-in model whatever the letter case or spaces around it", async () => {
    const { store, close } = await open();
    try {
      const [first] = await store.listEnabledModels();
      for (const id of [first!.id, first!.id.toUpperCase(), ` ${first!.id} `]) expect((await getModel(store, id))?.id).toBe(first!.id);
      expect(await getModel(store, `${first!.id}x`)).toBeNull();
    } finally {
      close();
    }
  });
});

describe("the model list", () => {
  it("gives different models different names", () => {
    for (let seed = 1; seed <= SEEDS * 10; seed += 1) {
      const random = seeded(seed);
      const rows = Array.from({ length: 12 }, (_, at) => ({
        id: random() < 0.5 ? `mine-${String(at).padStart(10, "0")}/color-words` : `maker${Math.floor(random() * 3)}/model-${at}`,
        name: ["Color Words", "Qwen3 8B"][Math.floor(random() * 2)]!,
        at: NOW - Math.floor(random() * 3) * DAY - Math.floor(random() * 2) * 60_000,
      }));
      const names = namesApart(rows);
      expect(new Set(names.values()).size, `seed ${seed}`).toBe(rows.length);
      for (const row of rows) {
        expect(names.get(row.id)!.startsWith(row.name)).toBe(true);
        if (rows.filter((other) => other.name === row.name).length === 1) expect(names.get(row.id)).toBe(row.name);
      }
    }
  });

  it("looks up a pasted address in every form people copy", async () => {
    for (const typed of ["https://huggingface.co/Qwen/Qwen3-8B", "huggingface.co/Qwen/Qwen3-8B/tree/main?x=1", "https://hf.co/Qwen/Qwen3-8B#files", "Qwen/Qwen3-8B", "https://www.huggingface.co/Qwen/Qwen3-8B/"]) {
      const asked: string[] = [];
      const found = await searchModels(
        async (url) => {
          asked.push(decodeURIComponent(url));
          return Response.json(url.includes("base_model") ? [{ id: "Qwen/Qwen3-8B-GGUF", tags: ["license:apache-2.0"], gguf: { total: 8e9 }, baseModels: { relation: "quantized", models: [{ id: "Qwen/Qwen3-8B" }] } }] : []);
        },
        "chat",
        typed,
      );
      expect(asked.some((url) => url.includes("base_model:quantized:Qwen/Qwen3-8B&")), typed).toBe(true);
      expect(found.map((model) => [model.id, model.license])).toEqual([["qwen/qwen3-8b", "Apache 2.0"]]);
    }
  });

  it("names licenses as people know them", () => {
    const said = ["apache-2.0", "mit", "llama3.2", "gemma", "cc-by-nc-4.0", "bsd-3-clause", "other"].map((tag) => licenseOf(["gguf", `license:${tag}`]));
    expect(said).toEqual(["Apache 2.0", "MIT", "Llama 3.2", "Gemma", "CC BY-NC 4.0", "BSD 3-clause", "the maker’s own"]);
    expect([licenseOf(undefined), licenseOf(["gguf"])]).toEqual([null, null]);
  });

  it("puts the first list in the page itself, and still answers when the library is slow or down", async () => {
    const listing = [{ id: "ggml-org/Qwen3-8B-GGUF", gguf: { total: 8e9 }, baseModels: { relation: "quantized", models: [{ id: "Qwen/Qwen3-8B" }] } }];
    const behaviors: [HubFetch, boolean][] = [
      [async () => Response.json(listing), true],
      [async () => new Response("no", { status: 500 }), false],
      [() => new Promise<Response>(() => undefined), false],
    ];
    for (const [hub, listed] of behaviors) {
      const { call } = await world(new MemoryNeuronpoolStore(), hub);
      const page = await call("GET", "/dashboard/models");
      expect(page.status).toBe(200);
      expect(page.text.split('<script type="application/json"')[0]!.includes("Qwen3 8B")).toBe(listed);
    }
  });

  it("refuses a kind of model it does not know", async () => {
    const { call } = await world(new MemoryNeuronpoolStore());
    const said = await call("GET", "/v1/library/search?kind=poems");
    expect([said.status, said.body.error]).toEqual([400, "unknown_kind"]);
    expect((await call("GET", "/v1/library/search?kind=image")).status).toBe(200);
  });

  it.each(Array.from({ length: 20 }, (_, at) => 2801 + at))("says how big each ready-made model is, and still lists the ones it can't measure (seed %i)", async (seed) => {
    const random = seeded(seed);
    const sizes = new Map(BUNDLES.flatMap((bundle) => bundle.files.map((file) => [`${file.repo}/${file.file}`, 1 + Math.floor(random() * 9e9)] as const)));
    const broken = new Map([...new Set(BUNDLES.flatMap((bundle) => bundle.files.map((file) => file.repo)))].filter(() => random() < 0.2).map((repo) => [repo, random() < 0.5 ? "gone" : "gated"] as const));
    const hub: HubFetch = async (input) => {
      const repo = decodeURIComponent(new URL(input).pathname.replace("/api/models/", ""));
      if (broken.get(repo) === "gone") return new Response("", { status: 404 });
      const siblings = [...sizes].filter(([name]) => name.startsWith(`${repo}/`)).map(([name, size]) => ({ rfilename: name.slice(repo.length + 1), size, lfs: { size, sha256: "a".repeat(64) } }));
      return Response.json({ id: repo, sha: "b".repeat(40), gated: broken.has(repo), tags: ["license:mit"], siblings });
    };
    const { call } = await world(new MemoryNeuronpoolStore(), hub);
    for (const kind of ["speech", "transcribe", "image", "embed", "video"]) {
      const listed = (await call("GET", `/v1/library/search?kind=${kind}`)).body.models as { id: string; size: number | null }[];
      const wanted = BUNDLES.filter((bundle) => bundle.kind === kind);
      expect(listed.map((model) => [model.id, model.size])).toEqual(
        wanted.map((bundle) => [bundle.id, bundle.files.some((file) => broken.has(file.repo)) ? null : bundle.files.reduce((sum, file) => sum + sizes.get(`${file.repo}/${file.file}`)!, 0)]),
      );
    }
  });

  it("lists ready-made models within seconds when their sizes never come", async () => {
    const { call } = await world(new MemoryNeuronpoolStore(), () => new Promise(() => {}));
    const started = Date.now();
    const said = await call("GET", "/v1/library/search?kind=speech");
    expect(said.body.models).toHaveLength(BUNDLES.filter((bundle) => bundle.kind === "speech").length);
    expect(Date.now() - started).toBeLessThan(6_000);
  }, 10_000);
});

describe("shared public answers", () => {
  it("works out each public answer once, whoever asks and whatever they add to the address", async () => {
    const held = new Map<string, Response>();
    const cache: SharedCache = {
      match: async (key) => held.get((key as Request).url)?.clone(),
      put: async (key, res) => void held.set((key as Request).url, res),
    };
    const store = new MemoryNeuronpoolStore();
    let reads = 0;
    const listHosts = store.listHosts.bind(store);
    store.listHosts = async (...args) => {
      reads += 1;
      return listHosts(...args);
    };
    const { app, env, call } = await world(store, quietHub, cache);
    for (const path of SHARED_PATHS) {
      reads = 0;
      const first = await app.request(path, {}, env);
      const cost = reads;
      expect([first.status, cost > 0], path).toEqual([200, true]);
      const second = await app.request(`${path}?spin=${Math.random()}`, {}, env);
      expect(await second.text()).toBe(await first.text());
      expect(second.headers.get("content-type")).toBe(first.headers.get("content-type"));
      expect(second.headers.get("content-security-policy")).toBe(first.headers.get("content-security-policy"));
      expect(second.headers.get("set-cookie")).toBeNull();
      expect((await call("GET", path)).status).toBe(200);
      expect(reads, path).toBe(cost);
    }
    expect(held.size).toBe(SHARED_PATHS.size);
  });

  it("answers when the cache is broken", async () => {
    const broken: SharedCache = { match: () => Promise.reject(new Error("down")), put: () => Promise.reject(new Error("down")) };
    const { app, env } = await world(new MemoryNeuronpoolStore(), quietHub, broken);
    for (const path of SHARED_PATHS) expect((await app.request(path, {}, env)).status).toBe(200);
  });
});
