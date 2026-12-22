import { OFFLINE_AFTER_MS } from "@neuronpool/shared";
import { describe, expect, it } from "vitest";
import { makeApp, seeded, signup } from "../test-helpers";
import { COMPUTERS_A_PAGE, HOME_COMPUTERS } from "./dashboard";

const NOW = Date.UTC(2026, 11, 20, 15);
const PAGE_BYTES_MOST = 400_000;
const MODELS = ["qwen2.5-7b", "llama-3.2-3b", "gemma-2-9b", "whisper-small", "phi-4-mini"];
const SIZES = [0, 5, 24, 25, 49, 2_000, 9_800];

type Shown = { id: string; name: string; state: { text: string }; models: string[] };
type Props = { computers: Shown[]; list: { q: string; show: string; place: string; previous: string | null; next: string | null } | null; summary?: string; moreComputers?: boolean };

function read(html: string): Props {
  const json = /<script type="application\/json" id="page">([\s\S]*?)<\/script>/.exec(html)![1]!;
  return (JSON.parse(json) as { props: Props }).props;
}

async function world(seed: number, count: number) {
  const random = seeded(seed);
  const { app, env, store } = makeApp({ now: () => NOW });
  const owner = await signup(app, env, `racks-${seed}@example.com`);
  const made: Array<{ id: string; name: string; state: string; models: string[] }> = [];
  for (let at = 0; at < count; at++) {
    const state = (["online", "online", "online", "offline", "paused", "removed"] as const)[Math.floor(random() * 6)]!;
    const models = MODELS.filter(() => random() < 0.3);
    const id = `pc_${seed}_${at}`;
    const name = `rack-${String(Math.floor(random() * 40)).padStart(2, "0")}-node-${String(at).padStart(5, "0")}`;
    await store.upsertHost({
      id,
      account_id: owner.body.account.id,
      os: (["linux", "macos", "windows"] as const)[Math.floor(random() * 3)]!,
      hostname: name,
      runner: "llamacpp",
      models_json: JSON.stringify(models),
      hardware_json: JSON.stringify({ arch: "x64", ram_gb: 64, gpus: [{ vendor: "nvidia", vram_gb: 24 }] }),
      sell_idle: random() < 0.5 ? 1 : 0,
      paused_at: state === "paused" ? NOW - 1_000 : null,
      revoked_at: state === "removed" ? NOW - 86_400_000 : null,
      last_heartbeat_at: state === "offline" ? NOW - OFFLINE_AFTER_MS - 60_000 : NOW - 1_000,
      created_at: NOW - 86_400_000 * 3,
      updated_at: NOW,
    });
    made.push({ id, name, state, models });
  }
  const get = async (path: string) => {
    const res = await app.request(path, { headers: { Cookie: `neuronpool_session=${owner.cookie}` } }, env);
    expect(res.status, path).toBe(200);
    const html = await res.text();
    return { html, props: read(html) };
  };
  const walk = async (first: string) => {
    const seen: string[] = [];
    let largest = 0;
    let pages = 0;
    for (let path: string | null = first; path; pages++) {
      const { html, props } = await get(path);
      largest = Math.max(largest, html.length);
      expect(props.computers.length).toBeLessThanOrEqual(Math.max(COMPUTERS_A_PAGE, count <= COMPUTERS_A_PAGE ? count : 0));
      for (const computer of props.computers) expect(html).toContain(`>${computer.name}</span>`);
      seen.push(...props.computers.map((computer) => computer.id));
      path = props.list?.next ?? null;
      expect(pages).toBeLessThan(1_000);
    }
    return { seen, largest, pages };
  };
  return { random, made, get, walk };
}

describe("the Computers and Home pages with many computers", () => {
  it.each(SIZES.map((count, at) => [1_901 + at, count] as const))("stay small and still reach every computer (seed %i: %i computers)", async (seed, count) => {
    const w = await world(seed, count);
    const all = await w.walk("/dashboard/machines");
    expect(all.largest, `${count} computers`).toBeLessThan(PAGE_BYTES_MOST);
    expect([...all.seen].sort()).toEqual(w.made.map((computer) => computer.id).sort());
    expect(all.pages).toBe(Math.max(1, Math.ceil(count / COMPUTERS_A_PAGE)));

    const first = await w.get("/dashboard/machines");
    expect(first.props.list === null).toBe(count <= COMPUTERS_A_PAGE);
    expect(first.html.includes('role="search"')).toBe(count > COMPUTERS_A_PAGE);
    const online = w.made.filter((computer) => computer.state === "online").length;
    const present = w.made.filter((computer) => computer.state !== "removed").length;
    expect(first.props.summary).toBe(present === 0 ? "" : `${online.toLocaleString("en-US")} of ${present.toLocaleString("en-US")} computer${present === 1 ? "" : "s"} online.`);

    if (count > COMPUTERS_A_PAGE) {
      for (let round = 0; round < 6; round++) {
        const show = ["", "online", "offline", "paused", "removed"][Math.floor(w.random() * 5)]!;
        const pick = w.made[Math.floor(w.random() * w.made.length)]!;
        const q = [
          "",
          pick.name.slice(0, 7),
          pick.name.toUpperCase(),
          MODELS[Math.floor(w.random() * MODELS.length)]!.slice(0, 6),
          "nothing has this name",
          "a&b=c#d <x>",
        ][Math.floor(w.random() * 6)]!;
        const words = q.trim().toLowerCase();
        const expected = w.made.filter((computer) => (!show || computer.state === show) && (!words || computer.name.toLowerCase().includes(words) || computer.models.some((model) => model.includes(words))));
        const found = await w.walk(`/dashboard/machines?${new URLSearchParams({ q, show })}`);
        expect([...found.seen].sort(), JSON.stringify({ seed, q, show })).toEqual(expected.map((computer) => computer.id).sort());
        expect(found.largest).toBeLessThan(PAGE_BYTES_MOST);
        if (expected.length === 0) expect((await w.get(`/dashboard/machines?${new URLSearchParams({ q, show })}`)).html).toContain("No Matches");
      }
      for (const page of ["0", "-3", "99999999", "abc", "1.5", ""]) {
        const odd = await w.get(`/dashboard/machines?page=${page}`);
        expect(odd.props.computers.length, page).toBeGreaterThan(0);
      }
      const last = await w.get(`/dashboard/machines?page=99999999`);
      expect(last.props.list!.next).toBeNull();
      expect(last.props.list!.previous).not.toBeNull();
      expect((await w.get("/dashboard/machines?show=everything")).props.list!.show).toBe("");
    }

    const home = await w.get("/dashboard");
    const kept = w.made.filter((computer) => computer.state !== "removed").length;
    expect(home.html.length, `${count} computers`).toBeLessThan(PAGE_BYTES_MOST);
    expect(home.props.computers.length).toBe(Math.min(HOME_COMPUTERS, kept));
    expect(home.props.moreComputers).toBe(kept > HOME_COMPUTERS);
    expect(home.html.includes("All computers")).toBe(kept > HOME_COMPUTERS);
    if (process.env.SIM_SHOW) console.log(count, "computers page", all.largest, "home", home.html.length);
  }, 300_000);
});
