import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runAlertTick, type AlertKv } from "./notifications/alerts";
import { deliverEmail, emailTransport } from "./notifications/notify";
import { makeApp, seeded, signup } from "./test-helpers";
import type { Bindings } from "./types";

const ROOT = path.resolve(__dirname, "../../..");
const NOW = Date.UTC(2026, 11, 20, 12);
const RESEND = "https://api.resend.com/emails";
const HOOK = "https://alerts.example.test/hook";

type Shared = { OPTIONAL: string[]; defaults: (port: number) => Record<string, string>; settings: (environment: Record<string, string | undefined>, port: number) => Record<string, string>; misspelled: (environment: Record<string, string>) => string[]; checkFee: (value: string) => void };
const shared = (): Promise<Shared> => import(/* @vite-ignore */ path.join(ROOT, "deploy/settings.mjs")) as Promise<Shared>;

function declared(): string[] {
  const source = fs.readFileSync(path.join(ROOT, "apps/coordinator/src/types.ts"), "utf8");
  const block = /export type Bindings = \{([\s\S]*?)\n\};/.exec(source)![1]!;
  return [...block.matchAll(/^\s+([A-Z][A-Z0-9_]+)\??: (?:string|"test")/gm)].map((match) => match[1]!);
}

class Kv implements AlertKv {
  held = new Map<string, string>();
  async get(key: string) {
    return this.held.get(key) ?? null;
  }
  async put(key: string, value: string) {
    this.held.set(key, value);
  }
}

describe("a copy of the site on your own server", () => {
  it("passes every setting the site reads, and no mail stand-in", async () => {
    const { OPTIONAL, defaults, settings } = await shared();
    const known = new Set([...Object.keys(defaults(8787)), ...OPTIONAL]);
    const names = declared();
    expect(names.length).toBeGreaterThan(30);
    expect(names.filter((name) => !known.has(name))).toEqual([]);
    expect([...known].filter((name) => !names.includes(name))).toEqual([]);
    const compose = fs.readFileSync(path.join(ROOT, "deploy/docker/docker-compose.yml"), "utf8");
    expect([...known].filter((name) => !compose.includes(`      ${name}: \${${name}:-`))).toEqual([]);
    const server = fs.readFileSync(path.join(ROOT, "deploy/server.mjs"), "utf8");
    expect(server).toContain("email: _mail");
    const image = fs.readFileSync(path.join(ROOT, "deploy/docker/Dockerfile"), "utf8");
    for (const name of fs.readdirSync(path.join(ROOT, "deploy")).filter((file) => file.endsWith(".mjs"))) expect(image, name).toContain(`deploy/${name} `);
    const chart = fs.readFileSync(path.join(ROOT, "deploy/helm/neuronpool/templates/configmap.yaml"), "utf8");
    for (const name of [...chart.matchAll(/^\s+([A-Z][A-Z0-9_]+):/gm)].map((match) => match[1]!)) if (!["PORT", "DATA_DIR", "TRUST_PROXY"].includes(name)) expect(known.has(name), name).toBe(true);

    for (let seed = 2_201; seed <= 2_240; seed++) {
      const random = seeded(seed);
      const given: Record<string, string | undefined> = { PATH: "/usr/bin", HOME: "/root", SECRET_OF_ANOTHER_APP: "x" };
      for (const name of known) if (random() < 0.4) given[name] = random() < 0.1 ? "" : `value-${seed}-${name}`;
      const passed = settings(given, 8787);
      for (const name of known) expect(passed[name], name).toBe(given[name] || defaults(8787)[name]);
      expect(Object.keys(passed).filter((name) => !known.has(name))).toEqual([]);
    }
  });

  it.each(Array.from({ length: 12 }, (_, at) => 2_251 + at))("names a setting that is misspelled, and nothing else (seed %i)", async (seed) => {
    const { OPTIONAL, misspelled, checkFee } = await shared();
    const random = seeded(seed);
    const known = [...OPTIONAL, "AIR_GAPPED", "POOL_LIMITS", "APP_URL"];
    for (let round = 0; round < 60; round += 1) {
      const name = known[Math.floor(random() * known.length)]!;
      const at = 1 + Math.floor(random() * (name.length - 2));
      const wrong = [name.replaceAll("_", ""), name.toLowerCase(), `${name.slice(0, at)}${name.slice(at + 1)}`, name.replaceAll("_", "-")][Math.floor(random() * 4)]!;
      const said = misspelled({ PATH: "/bin", HOME: "/root", NODE_ENV: "production", KUBERNETES_SERVICE_HOST: "10.0.0.1", LANG: "C", [name]: "x", [wrong]: "x" });
      if (known.includes(wrong)) expect(said).toEqual([]);
      else if (name.replaceAll("_", "").length >= 8) expect(said, wrong).toHaveLength(1);
    }
    for (const fee of ["0", "500", "10000", ""]) expect(() => checkFee(fee)).not.toThrow();
    for (const fee of ["5%", "abc", "20000", "-1", "1.5"]) expect(() => checkFee(fee)).toThrow(/hundredths of a percent/);
  });

  it.each([2_271, 2_272, 2_273, 2_274, 2_275, 2_276])("backs up everything while it is being written to (seed %i)", async (seed) => {
    const { copyData } = (await import(/* @vite-ignore */ path.join(ROOT, "deploy/backup.mjs"))) as { copyData: (from: string, to: string) => void };
    const { DatabaseSync } = await import("node:sqlite");
    const random = seeded(seed);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "np-backup-"));
    try {
      const from = path.join(root, "data");
      const files = ["d1/x/main.sqlite", "do/neuronpool-JobBridge/a.sqlite", "kv/y/k.sqlite"];
      const open = files.map((file) => {
        fs.mkdirSync(path.dirname(path.join(from, file)), { recursive: true });
        const database = new DatabaseSync(path.join(from, file));
        database.exec("PRAGMA journal_mode = WAL; CREATE TABLE rows (id INTEGER PRIMARY KEY, words TEXT)");
        const count = 1 + Math.floor(random() * 300);
        for (let row = 0; row < count; row += 1) database.prepare("INSERT INTO rows (words) VALUES (?)").run("w".repeat(Math.floor(random() * 2_000)));
        return { file, database, count };
      });
      fs.mkdirSync(path.join(from, "r2/blobs"), { recursive: true });
      for (let blob = 0; blob < 5; blob += 1) fs.writeFileSync(path.join(from, "r2/blobs", `b${blob}`), Buffer.alloc(Math.floor(random() * 5_000), blob));
      fs.writeFileSync(path.join(from, "keys.json"), "{}");
      fs.writeFileSync(path.join(from, "running.json"), "{}");
      const unfinished = open[Math.floor(random() * open.length)]!;
      unfinished.database.exec("BEGIN; INSERT INTO rows (words) VALUES ('not saved')");
      const to = path.join(root, "copy");
      copyData(from, to);
      unfinished.database.exec("COMMIT");
      for (const { file, database, count } of open) {
        const copy = new DatabaseSync(path.join(to, file), { readOnly: true });
        expect(Object.values(copy.prepare("PRAGMA integrity_check").get()!)).toEqual(["ok"]);
        expect(copy.prepare("SELECT COUNT(*) AS n FROM rows").get()!.n).toBe(count);
        copy.close();
        database.close();
      }
      for (let blob = 0; blob < 5; blob += 1) expect(fs.readFileSync(path.join(to, "r2/blobs", `b${blob}`))).toEqual(fs.readFileSync(path.join(from, "r2/blobs", `b${blob}`)));
      expect(fs.statSync(path.join(to, "keys.json")).mode & 0o777).toBe(0o600);
      expect(fs.existsSync(path.join(to, "running.json"))).toBe(false);
      expect(fs.readdirSync(path.join(to, "d1/x"))).toEqual(["main.sqlite"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(Array.from({ length: 60 }, (_, at) => 2_301 + at))("says an email was sent only when a mail service took it (seed %i)", async (seed) => {
    const random = seeded(seed);
    const { settings } = await shared();
    const given: Record<string, string> = { OPS_KEY: "ops-key-for-this-run" };
    if (random() < 0.75) given.NOTIFY_FROM = "NeuronPool <hello@pool.example.test>";
    if (random() < 0.5) given.RESEND_API_KEY = "re_test_key";
    if (random() < 0.15) given.AIR_GAPPED = "1";
    if (random() < 0.7) given.ALERT_EMAIL = "ops@example.test";
    if (random() < 0.3) given.ALERT_WEBHOOK_URL = HOOK;
    const passed = settings(given, 8787) as unknown as Bindings;
    const service = { fault: (["none", "none", "refuses", "drops"] as const)[Math.floor(random() * 4)]!, mails: 0, hooks: 0 };
    const net: typeof fetch = async (input) => {
      const url = String(input);
      if (url === HOOK) {
        service.hooks += 1;
        return new Response("ok");
      }
      expect(url).toBe(RESEND);
      if (service.fault === "drops") throw new Error("socket hang up");
      if (service.fault === "refuses") return new Response("{}", { status: 500 });
      service.mails += 1;
      return Response.json({ id: "mail_1" });
    };
    const story = JSON.stringify({ seed, given: Object.keys(given), fault: service.fault });
    const ready = Boolean(given.NOTIFY_FROM && given.RESEND_API_KEY);
    const open = given.AIR_GAPPED !== "1";

    expect(emailTransport(passed), story).toBe(ready ? "resend" : null);
    const sent = await deliverEmail(passed, { to: "person@example.test", subject: "Hello", text: "Hello" }, net);
    expect(sent.ok, story).toBe(ready && open && service.fault === "none");
    expect(service.mails, story).toBe(sent.ok ? 1 : 0);

    const { app, env } = makeApp({ now: () => NOW });
    Object.assign(env, passed);
    const real = globalThis.fetch;
    globalThis.fetch = net;
    try {
      const before = service.mails;
      const test = await app.request("/ops/notify/test", { method: "POST", headers: { Authorization: "Bearer ops-key-for-this-run", "Content-Type": "application/json" }, body: JSON.stringify({ to: "operator@example.test" }) }, env);
      const answer = (await test.json()) as { sent?: boolean; error?: string };
      expect(answer.sent === true, `${story} ${JSON.stringify(answer)}`).toBe(service.mails === before + 1);
      if (!ready) expect(answer.error, story).toBe("email_unconfigured");

      const person = await signup(app, env, `person-${seed}@example.com`);
      const page = await (await app.request("/dashboard/settings", { headers: { Cookie: `neuronpool_session=${person.cookie}` } }, env)).text();
      expect(page.includes('action="/v1/account/notify-email"'), story).toBe(ready && open);
    } finally {
      globalThis.fetch = real;
    }

    const { store } = makeApp({ now: () => NOW });
    const asker = await store.createAccount("asker@example.test", "x", NOW);
    const asked = { host_id: null, model: (await store.listEnabledModels())[0]!.id, stream: 0, request_json: "{}", result_json: null, error: null, prompt_tokens: 1, completion_tokens: 1, gross_microusd: null, lease_expires_at: null };
    await store.createJob({ ...asked, id: "asked", buyer_account_id: asker.id, status: "completed", created_at: NOW, updated_at: NOW, completed_at: NOW });
    const kv = new Kv();
    const tick = (now: number) => runAlertTick({ store, now, kv, webhookUrl: passed.ALERT_WEBHOOK_URL, alertEmail: passed.ALERT_EMAIL, env: passed, fetch: net });
    const mailsBefore = service.mails;
    const first = await tick(NOW);
    const canMail = ready && open && Boolean(given.ALERT_EMAIL);
    const canPost = Boolean(given.ALERT_WEBHOOK_URL);
    const mailed = service.mails - mailsBefore;
    expect(mailed > 0, story).toBe(canMail && service.fault === "none" && first.decisions.some((decision) => decision.firing));
    if (!open) expect(service.mails, story).toBe(0);
    expect(service.hooks > 0, story).toBe(canPost);
    if (open && !canPost && !(canMail && service.fault === "none")) {
      expect(first.posted, story).toEqual([]);
      expect([...kv.held.keys()].filter((key) => key.includes("zero_hosts")), story).toEqual([]);
    }
    if (canMail && !canPost && service.fault !== "none") {
      service.fault = "none";
      const second = await tick(NOW + 3_600_000);
      expect(second.posted.length, story).toBeGreaterThan(0);
      expect(service.mails, story).toBeGreaterThan(mailsBefore);
    }
  });
});
