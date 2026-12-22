import type { ModelFile } from "@neuronpool/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type AskMessage, questionOf } from "@/lib/ask";
import { prepareChatJob } from "../http";
import { moveOn } from "../jobs/failover";
import { engineFor } from "../training/plan";
import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { NeuronpoolStore } from "../storage/store";
import { startSqlite } from "../test-d1";
import { seeded } from "../test-helpers";
import type { ChatRequest, Host } from "../types";
import { type HubFetch, modelDetails } from "./hub";
import { heldModels } from "./library";
import { canSee } from "./sight";

const NOW = Date.UTC(2026, 11, 22, 9);
const SEEDS = Array.from({ length: Number(process.env.SIM_SEEDS ?? 15) }, (_, at) => 8_101 + at);
const PICTURE = "data:image/png;base64,iVBORw0KGgo=";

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

describe("pictures in questions", () => {
  it.each(RUNS)("only reach computers whose model can see, at first and after a move (%s, seed %i)", async (kind, seed, make) => {
    const random = seeded(seed);
    const store: NeuronpoolStore = make();
    const model = `maker/eyes-${kind}-${seed}`;
    const account = await store.createAccount(`${kind}-${seed}@example.com`, "hash", NOW);
    const sight = new Map<string, "sees" | "blind" | "own engine">();
    for (let at = 0; at < 1 + Math.floor(random() * 5); at += 1) {
      const id = `${kind}-${seed}-pc${at}`;
      const how = (["sees", "blind", "own engine"] as const)[Math.floor(random() * 3)]!;
      sight.set(id, how);
      await store.upsertHost({ id, account_id: account.id, os: "linux", hostname: id, runner: "llamacpp", models_json: JSON.stringify([model]), last_heartbeat_at: NOW, created_at: NOW, updated_at: NOW, max_concurrency: 2 } as Host);
      if (how === "own engine" && at > 0) continue;
      sight.set(id, how === "own engine" ? "blind" : how);
      const files: Partial<ModelFile>[] = [{ part: "model", name: "words.gguf", size: 10 }, ...(sight.get(id) === "sees" ? [{ part: "mmproj" as const, name: "eyes.gguf", size: 5 }] : [])];
      await store.putHostModel({ host_id: id, model_id: model, alias: null, name: "Eyes", repo: "maker/eyes", quant: "Q4_K_M", kind: "chat", size_bytes: 15, files_json: JSON.stringify(files), state: "ready", done_bytes: 0, error: null, attempt: 1, created_at: NOW, updated_at: NOW });
    }
    const ids = [...sight.keys()];
    const able = ids.filter((id) => sight.get(id) !== "blind");
    for (let turn = 0; turn < 6; turn += 1) {
      const pictured = random() < 0.6;
      const later = random() < 0.5 ? [{ role: "assistant", content: "Yes." }, { role: "user", content: "And now?" }] : [];
      const messages = [{ role: "user", content: pictured ? [{ type: "text", text: `Look ${turn}` }, { type: "image_url", image_url: { url: PICTURE } }] : `Hello ${turn}` }, ...later];
      const said = `seed ${seed} turn ${turn} pictured ${pictured} ${JSON.stringify([...sight])}`;
      const made = await prepareChatJob(store, account, { model, messages } as unknown as ChatRequest, NOW + turn, { billable: false, poolId: null, eligibleHostIds: ids });
      if (pictured && able.length === 0) {
        expect(made, said).toEqual({ ok: false, error: "no_sight" });
        continue;
      }
      expect(made.ok, said).toBe(true);
      if (!made.ok) continue;
      const first = (await store.getJob(made.jobId))!.assigned_host_id!;
      if (pictured) expect(able, said).toContain(first);
      const next = await moveOn(store, made.jobId, NOW + turn);
      const others = (pictured ? able : ids).filter((id) => id !== first);
      expect(next === null, said).toBe(others.length === 0);
      if (next) expect(others, said).toContain(next.id);
      await store.failJobIfOpen(made.jobId, "test_over", NOW + turn);
    }
    const shown = (await heldModels(store, account.id, NOW)).models;
    for (const row of shown) expect(row.sees).toBe(sight.get(row.computer.id) === "sees");
  });

  it.each(SEEDS)("bring the model's vision file along with the version picked, once and whole (seed %i)", async (seed) => {
    const random = seeded(seed + 500);
    const file = (rfilename: string) => ({ rfilename, size: 1000 + Math.floor(random() * 9000), lfs: { sha256: "a".repeat(64), size: 1000 } });
    const eyes = ["mmproj-F32.gguf", "mmproj-F16.gguf", "mmproj-BF16.gguf", "mmproj-One-Q8_0.gguf", "one.mmproj-f16.gguf"].filter(() => random() < 0.5);
    const hears = random() < 0.2;
    const siblings = [file("README.md"), ...["Q4_K_M", "Q8_0", "F16"].map((quant) => file(`One-${quant}.gguf`)), ...eyes.map(file)].sort(() => random() - 0.5);
    const repo = { id: "maker/one-GGUF", sha: "abc", gated: false, siblings, gguf: { total: 1e9 }, pipeline_tag: hears ? "audio-text-to-text" : "image-text-to-text" };
    const hub: HubFetch = async (input) => Response.json(String(input).includes("/api/models?") ? [{ id: repo.id, gated: false }] : repo);
    const details = await modelDetails(hub, { repo: repo.id });
    const said = `seed ${seed} ${eyes.join()} hears ${hears}`;
    const wanted = hears ? undefined : ["mmproj-One-Q8_0.gguf", "mmproj-F16.gguf", "one.mmproj-f16.gguf", "mmproj-BF16.gguf", "mmproj-F32.gguf"].find((name) => eyes.includes(name));
    for (const version of details.versions) {
      const own = version.files.filter((item) => item.part === "mmproj").map((item) => item.name);
      expect(own, `${said} ${version.quant}`).toEqual(wanted && !version.made ? [wanted] : []);
      expect(canSee({ files_json: JSON.stringify(version.files) })).toBe(own.length === 1);
      if (!version.made) expect(version.size, said).toBe(version.files.reduce((sum, item) => sum + item.size, 0));
    }
    const blindHub: HubFetch = async (input) => Response.json(String(input).includes("/api/models?") ? [{ id: repo.id, gated: false }] : { ...repo, siblings: siblings.filter((item) => !eyes.includes(item.rfilename)) });
    expect(await engineFor(hub, "maker/one"), said).toEqual(await engineFor(blindHub, "maker/one"));
  });

  it.each(SEEDS)("are sent newest first within one question's room, and never lose the words (seed %i)", (seed) => {
    const random = seeded(seed + 900);
    const messages: AskMessage[] = Array.from({ length: 1 + Math.floor(random() * 25) }, (_, at) => ({
      id: String(at),
      role: at % 2 === 0 ? "user" : "assistant",
      parts: [
        ...(random() < 0.8 ? [{ type: "text" as const, text: `words ${at}` }] : []),
        ...(at % 2 === 0 && random() < 0.7 ? [{ type: "file" as const, mediaType: "image/jpeg", url: `data:image/jpeg;base64,${at}${"x".repeat(100_000 + Math.floor(random() * 160_000))}` }] : []),
      ],
    }));
    const sent = questionOf(messages);
    const pictures = sent.flatMap((message) => (typeof message.content === "string" ? [] : message.content.flatMap((part) => (part.type === "image_url" ? [part.image_url.url] : []))));
    const all = messages.flatMap((message) => message.parts.flatMap((part) => (part.type === "file" ? [part.url] : [])));
    expect(JSON.stringify(sent).length, `seed ${seed}`).toBeLessThan(1_000_000);
    expect(pictures).toEqual(all.slice(all.length - pictures.length));
    if (all.length > 0) expect(pictures.length).toBeGreaterThanOrEqual(Math.min(3, all.length));
    const words = JSON.stringify(sent);
    for (const message of messages) for (const part of message.parts) if (part.type === "text") expect(words).toContain(part.text);
  });
});
