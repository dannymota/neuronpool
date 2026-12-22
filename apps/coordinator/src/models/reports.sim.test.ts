import type { Library, LibraryError, LibraryReport, LibraryState } from "@neuronpool/shared";
import { describe, expect, it } from "vitest";
import type { LibraryKnown } from "../../../../packages/host-agent/src/client";
import { ReportLine } from "../../../../packages/host-agent/src/report-line";
import { libraryAnswer } from "../routes/hosts";
import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { NeuronpoolStore } from "../storage/store";
import { startSqlite } from "../test-d1";
import { seeded } from "../test-helpers";
import type { HostModel } from "../types";

const START = 1_800_000_000_000;
const SECOND = 1_000;
const ROUGH_UNTIL = 400;
const END = 520;
const MODELS = ["maker/alpha", "maker/beta", "maker/gamma", "maker/delta", "maker/epsilon"];
const FAILURES: LibraryError[] = ["no_space", "unsupported", "make_failed", "engine_failed"];
const SEEDS = Array.from({ length: Number(process.env.SIM_SEEDS ?? 60) }, (_, i) => 1_501 + i);

type Slot = { attempt: number; files: string; state: LibraryState; done: number; error: LibraryError | null; ends: "ready" | LibraryError; atOnce: boolean };

async function play(seed: number, store: NeuronpoolStore, hostId: string) {
  const random = seeded(seed);
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!;
  let tick = 0;
  const now = () => START + tick * SECOND;
  await store.upsertHost({ id: hostId, account_id: "owner", os: "linux", hostname: hostId, runner: "llamacpp", models_json: "[]", last_heartbeat_at: START, created_at: START, updated_at: START });
  await store.setHostLibrary(hostId, true);

  const row = (id: string, attempt: number, version: number): HostModel => ({
    host_id: hostId,
    model_id: id,
    alias: null,
    name: id,
    repo: id,
    quant: "Q4_K_M",
    make: null,
    kind: "chat",
    size_bytes: 1_000,
    files_json: JSON.stringify([{ part: "model", name: `v${version}.gguf`, size: 1_000, sha256: "a".repeat(64), urls: [] }]),
    state: "waiting",
    done_bytes: 0,
    error: null,
    attempt,
    created_at: now(),
    updated_at: now(),
  });
  const person = async () => {
    const id = pick(MODELS);
    const held = await store.getHostModel(hostId, id);
    const act = random();
    if (!held) {
      await store.putHostModel(row(id, 1, 1));
      await store.bumpHostLibrary(hostId);
    } else if (act < 0.45) {
      await store.putHostModel({ ...held, state: "waiting", done_bytes: 0, error: null, attempt: held.attempt + 1, updated_at: now() });
      await store.bumpHostLibrary(hostId);
    } else if (act < 0.8) {
      await store.removeHostModel(hostId, id);
      await store.bumpHostLibrary(hostId);
      await store.putHostModel(row(id, 1, 1));
      await store.bumpHostLibrary(hostId);
    } else {
      await store.removeHostModel(hostId, id);
      await store.bumpHostLibrary(hostId);
    }
  };

  const line = new ReportLine(START);
  const slots = new Map<string, Slot>();
  let rev = -1;
  const fresh = (attempt: number, files: string, was: Slot | undefined): Slot => {
    const ends = was && was.state === "failed" && random() < 0.7 ? was.error! : random() < 0.6 ? "ready" : pick(FAILURES);
    const atOnce = ends !== "ready" && random() < 0.7;
    return { attempt, files, state: atOnce ? "failed" : "waiting", done: 0, error: atOnce ? (ends as LibraryError) : null, ends, atOnce };
  };
  const apply = (news: Library) => {
    rev = news.rev;
    for (const id of [...slots.keys()]) if (!news.models.some((model) => model.id === id)) slots.delete(id);
    for (const model of news.models) {
      const files = JSON.stringify(model.files);
      const was = slots.get(model.id);
      if (!was || was.attempt !== model.attempt || was.files !== files) slots.set(model.id, fresh(model.attempt, files, was));
    }
  };
  const work = () => {
    for (const slot of slots.values()) {
      if (slot.state === "ready" || slot.state === "failed" || random() < 0.5) continue;
      if (slot.state === "waiting") slot.state = "downloading";
      else if (slot.state === "downloading") {
        slot.done = Math.min(1_000, slot.done + 100 + Math.floor(random() * 400));
        if (slot.done === 1_000) slot.state = "starting";
      } else if (slot.ends === "ready") slot.state = "ready";
      else {
        slot.state = "failed";
        slot.error = slot.ends;
      }
    }
  };
  const report = (): LibraryReport[] => [...slots.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([id, slot]) => ({ id, state: slot.state, done: slot.done, error: slot.error }));

  const due: Array<{ at: number; order: number; run: () => Promise<void> }> = [];
  let scheduled = 0;
  const later = (ticks: number, run: () => Promise<void>) => due.push({ at: tick + ticks, order: scheduled++, run });
  const rough = () => tick < ROUGH_UNTIL;
  const delay = () => (rough() ? Math.floor(random() ** 3 * 20) : 0);
  const lost = () => rough() && random() < 0.25;
  const checkIn = () => {
    const sent: LibraryKnown = line.next(rev, report());
    if (lost()) return;
    later(delay(), async () => {
      const host = (await store.getHost(hostId))!;
      const body = { library_rev: sent.rev, ...(sent.report ? { library_report: sent.report, library_order: sent.order } : {}) };
      const answer = (await libraryAnswer(store, host, body, now())) as { library?: Library };
      if (lost()) return;
      later(delay(), async () => {
        line.heard(sent, answer.library !== undefined);
        if (answer.library) apply(answer.library);
      });
    });
  };

  for (tick = 0; tick < END; tick++) {
    if (tick < ROUGH_UNTIL - 20 && random() < 0.06) await person();
    work();
    const senders = random() < 0.2 ? 3 : 1;
    for (let sender = 0; sender < senders; sender++) if (random() < 0.5 || !rough()) checkIn();
    for (;;) {
      due.sort((a, b) => a.at - b.at || a.order - b.order);
      if (!due[0] || due[0].at > tick) break;
      await due.shift()!.run();
    }
  }
  const site = (await store.listHostModels([hostId])).map((held) => ({ id: held.model_id, state: held.state, done: held.done_bytes, error: held.error })).sort((a, b) => a.id.localeCompare(b.id));
  return { site, app: report(), siteRev: (await store.getHost(hostId))!.library_rev, appRev: rev };
}

describe("what the site shows for each model on a computer", () => {
  it.each(SEEDS)("ends on what the computer holds after a rough link, retries and models added back (seed %i)", async (seed) => {
    const outcome = await play(seed, new MemoryNeuronpoolStore(), "computer");
    expect(outcome.site, JSON.stringify({ seed, outcome })).toEqual(outcome.app);
    expect(outcome.appRev).toBe(outcome.siteRev);
  });

  it("ends the same way on the real database", async () => {
    const { d1, close } = await startSqlite();
    try {
      await d1.prepare("INSERT INTO accounts (id, email, password_hash, created_at, updated_at) VALUES ('owner', 'owner@example.com', 'x', 0, 0)").run();
      const store = new D1Store(d1);
      for (const seed of SEEDS.slice(0, 12)) {
        const outcome = await play(seed, store, `computer_${seed}`);
        const twin = await play(seed, new MemoryNeuronpoolStore(), `computer_${seed}`);
        expect(outcome, JSON.stringify({ seed, outcome })).toEqual(twin);
        expect(outcome.site).toEqual(outcome.app);
      }
    } finally {
      close();
    }
  }, 120_000);

  it("keeps the newest report when an older one arrives late, and still takes reports from apps that send no order", async () => {
    const store = new MemoryNeuronpoolStore();
    await store.upsertHost({ id: "c", account_id: "owner", os: "linux", hostname: "c", runner: "llamacpp", models_json: "[]", last_heartbeat_at: START, created_at: START, updated_at: START });
    await store.setHostLibrary("c", true);
    await store.putHostModel({ host_id: "c", model_id: "maker/alpha", alias: null, name: "a", repo: "a", quant: "Q4_K_M", make: null, kind: "chat", size_bytes: 1, files_json: "[]", state: "waiting", done_bytes: 0, error: null, attempt: 1, created_at: START, updated_at: START });
    const say = (state: LibraryState, order?: [number, number]) => store.getHost("c").then((host) => libraryAnswer(store, host!, { library_rev: host!.library_rev, library_report: [{ id: "maker/alpha", state, done: 0, error: null }], ...(order ? { library_order: order } : {}) }, START));
    const shown = async () => (await store.getHostModel("c", "maker/alpha"))!.state;
    await say("ready", [5, 2]);
    await say("starting", [5, 1]);
    expect(await shown()).toBe("ready");
    await say("downloading", [4, 9]);
    expect(await shown()).toBe("ready");
    await say("starting", [6, 1]);
    expect(await shown()).toBe("starting");
    await say("ready");
    expect(await shown()).toBe("ready");
  });
});
