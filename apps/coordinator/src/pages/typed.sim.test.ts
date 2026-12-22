import { describe, expect, it } from "vitest";
import { json, makeApp, seeded, signup } from "../test-helpers";

const NOW = Date.UTC(2026, 11, 22, 9);
const ORIGIN = "https://neuronpool.example.test";
const SEEDS = Array.from({ length: Number(process.env.SIM_SEEDS ?? 12) }, (_, at) => 8_601 + at);

const anyCase = (text: string, random: () => number) => [...text].map((letter) => (random() < 0.5 ? letter.toUpperCase() : letter)).join("");

describe("what people type", () => {
  it.each(SEEDS)("addresses in any letter case lead there in one step (seed %i)", async (seed) => {
    const random = seeded(seed);
    const { app, env } = makeApp({ now: () => NOW });
    const { cookie } = await signup(app, env, `types-${seed}@example.com`);
    const headers = { Cookie: `neuronpool_session=${cookie}` };
    const visit = async (path: string) => {
      const res = await app.request(path, { headers }, env);
      return { status: res.status, to: res.headers.get("location") };
    };
    for (const [short, target] of [["/ask", "/playground"], ["/models", "/dashboard/models"], ["/computers", "/dashboard/machines"], ["/settings", "/dashboard/settings"]] as const) {
      const typed = anyCase(short, random) + (random() < 0.5 ? "/" : "");
      const got = await visit(typed);
      expect(got.to, `${typed}: ${JSON.stringify(got)}`).toBe(target);
      expect((await visit(target)).status, target).toBe(200);
    }
    for (const page of ["", "/docs", "/pricing"]) {
      const typed = `${page}/${anyCase("index.html", random)}`;
      expect((await visit(typed)).to, typed).toBe(page || "/");
    }
    expect((await visit("/nothing-here")).status).toBe(404);
  });

  it.each(SEEDS)("a computer's code works however it is written, and a wrong one stays in the box (seed %i)", async (seed) => {
    const random = seeded(seed);
    const { app, env } = makeApp({ now: () => NOW });
    const { cookie } = await signup(app, env, `codes-${seed}@example.com`);
    const headers = { Cookie: `neuronpool_session=${cookie}` };
    const { user_code: code } = await json<{ user_code: string }>(await app.request("/v1/device/code", { method: "POST" }, env));
    const plain = code.replace("-", "");
    const between = ["-", "", " ", ".", "_", "–", "—", " - "][Math.floor(random() * 8)]!;
    const wide = (text: string) => [...text].map((letter) => String.fromCharCode(letter.charCodeAt(0) + 0xfee0)).join("");
    const half = random() < 0.3 ? wide : (text: string) => anyCase(text.toLowerCase(), random);
    const typed = `${half(plain.slice(0, 4))}${between}${half(plain.slice(4))}`;
    const open = async (text: string) => (await app.request(`/device?user_code=${encodeURIComponent(text)}`, { headers }, env)).text();
    expect(await open(typed), typed).toContain('"kind":"ready"');
    const wrong = [...plain];
    wrong[0] = wrong[0] === "B" ? "C" : "B";
    const shown = await open(random() < 0.5 ? wrong.join("") : plain.slice(0, 7));
    expect(shown).toContain('"kind":"form"');
    expect(shown).toContain(shown.includes(wrong.join("")) ? wrong.join("") : plain.slice(0, 7));
    for (const path of ["/device/approve", "/device/deny"]) {
      const res = await app.request(path, { method: "POST", headers: { "Content-Type": "application/json", Origin: ORIGIN }, body: '{"user_code":"a\\ud800b"}' }, env);
      expect(res.status, path).toBe(302);
    }
  });

  it.each(SEEDS)("a routing word the site does not know is refused, never sent to strangers (seed %i)", async (seed) => {
    const random = seeded(seed);
    const { app, env } = makeApp({ now: () => NOW });
    const { cookie } = await signup(app, env, `routes-${seed}@example.com`);
    const { key } = await json<{ key: string }>(await app.request("/v1/api-keys", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json", Origin: ORIGIN }, body: "{}" }, env));
    const ask = async (route: string) => {
      const res = await app.request("/v1/chat/completions", { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json", "X-NeuronPool-Route": route }, body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "hi" }] }) }, env);
      return { status: res.status, code: (await json<{ error: { code: string } }>(res)).error.code };
    };
    const wrong = ["own", "local", "pools", "network", "bogus", "selfs"][Math.floor(random() * 6)]!;
    expect(await ask(wrong), wrong).toEqual({ status: 400, code: "unknown_route" });
    const right = ["self", "pool", "prefer-pool", "public", " Self "][Math.floor(random() * 5)]!;
    expect((await ask(right)).code, right).not.toBe("unknown_route");
  });
});
