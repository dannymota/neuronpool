import { describe, expect, it } from "vitest";

import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { NeuronpoolStore } from "../storage/store";
import { startSqlite } from "../test-d1";
import { seeded } from "../test-helpers";
import { type AlertPayload, runAlertTick } from "./alerts";
import { type NotifyEnv, runHostOfflineNotifyTick } from "./notify";

const START = Date.UTC(2026, 11, 21, 9);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const SEEDS = Array.from({ length: Number(process.env.SIM_SEEDS ?? 6) }, (_, at) => 8_101 + at);
const MAIL: NotifyEnv = { NOTIFY_FROM: "NeuronPool <hello@example.test>", RESEND_API_KEY: "re_test", NOTIFY_UNSUBSCRIBE_SECRET: "secret", APP_URL: "https://notices.example.test" };

type Mail = { to: string[]; subject: string; text: string; html: string };

function post(up: () => boolean) {
  const sent: Mail[] = [];
  const fetch = (async (_url: string, init: RequestInit) => {
    if (!up()) return new Response("busy", { status: 503 });
    sent.push(JSON.parse(String(init.body)));
    return Response.json({ id: "1" });
  }) as unknown as typeof globalThis.fetch;
  return { sent, fetch };
}

async function inBoth(work: (store: NeuronpoolStore, name: string) => Promise<void>) {
  const { d1, close } = await startSqlite();
  try {
    await work(new D1Store(d1), "database");
    await work(new MemoryNeuronpoolStore(), "memory");
  } finally {
    close();
  }
}

describe("emails about silent computers, simulated", () => {
  it.each(SEEDS)("tell each owner once in one email, whatever the number of computers, and try again after a failure (seed %i)", async (seed) => {
    await inBoth(async (store, name) => {
      const random = seeded(seed);
      type Computer = { id: string; owner: string; shows: boolean; on: boolean; seen: number; told: number };
      const owners = await Promise.all(Array.from({ length: 12 }, (_, at) => store.createAccount(`owner${at}@example.com`, "x", 1)));
      const quiet = new Set(owners.filter(() => random() < 0.2).map((owner) => owner.id));
      for (const id of quiet) await store.updateAccount(id, { notify_email: 0 }, START);
      const computers: Computer[] = [];
      for (let at = 0; at < 260; at++) {
        const owner = owners[Math.floor(random() ** 3 * owners.length)]!.id;
        const id = `c${String(at).padStart(3, "0")}`;
        const stopped = random();
        await store.upsertHost({ id, account_id: owner, os: "linux", hostname: `<${id}>`, runner: "llamacpp", models_json: "[]", last_heartbeat_at: START, created_at: 1, updated_at: START });
        if (stopped < 0.1) await store.heartbeat(id, START, undefined, undefined, { reason: "manual", until: null });
        if (stopped > 0.9) await store.revokeHost(id, owner, START);
        computers.push({ id, owner, shows: stopped >= 0.1 && stopped <= 0.9 && !quiet.has(owner), on: true, seen: START, told: -Infinity });
      }
      let up = true;
      const mailbox = post(() => up);
      const mails = new Map(owners.map((owner) => [owner.email, owner.id]));
      for (let now = START; now < START + 16 * DAY; now += 30 * MINUTE) {
        for (const computer of computers) {
          if (random() < 0.02) computer.on = !computer.on;
          if (!computer.on) continue;
          computer.seen = now;
          await store.heartbeat(computer.id, now);
        }
        up = random() > 0.2;
        mailbox.sent.length = 0;
        const due = computers.filter((one) => one.shows && now - one.seen > HOUR && now - one.seen <= DAY && now - one.told > 7 * DAY);
        await Promise.all(Array.from({ length: up ? 1 + Math.floor(random() * 3) : 1 }, () => runHostOfflineNotifyTick({ store, now, env: MAIL, fetch: mailbox.fetch })));
        const story = `${name} at ${(now - START) / HOUR} h`;
        const expected = up ? new Map([...new Set(due.map((one) => one.owner))].map((owner) => [owner, due.filter((one) => one.owner === owner)])) : new Map<string, Computer[]>();
        expect(new Set(mailbox.sent.map((mail) => mails.get(mail.to[0]!))), story).toEqual(new Set(expected.keys()));
        expect(mailbox.sent.length, story).toBe(expected.size);
        for (const mail of mailbox.sent) {
          const theirs = expected.get(mails.get(mail.to[0]!)!)!;
          expect(mail.subject, story).toBe(theirs.length === 1 ? "NeuronPool: Computer Offline Over 1 Hour" : `NeuronPool: ${theirs.length} Computers Offline Over 1 Hour`);
          expect(theirs.filter((one) => mail.text.includes(`<${one.id}>`)).length, story).toBe(Math.min(10, theirs.length));
          expect(mail.html).not.toMatch(/<c\d/);
          expect(mail.html).toContain("https://notices.example.test/dashboard/machines");
          for (const one of theirs) one.told = now;
        }
      }
      expect(computers.some((one) => one.told > 0)).toBe(true);
    });
  }, 60_000);
});

describe("alerts to the operator, simulated", () => {
  it.each(SEEDS)("name only models people asked for, once a day while it lasts, and say when it is over (seed %i)", async (seed) => {
    const random = seeded(seed);
    const models = ["asked", "failing", "never"].map((id) => ({ id, online: 1, completed: 0, failed: 0, share: id === "failing" ? 0.6 : 0.99 }));
    const kept = new Map<string, string>();
    const kv = { get: async (key: string) => kept.get(key) ?? null, put: async (key: string, value: string) => void kept.set(key, value) };
    const store = {
      listEnabledModels: async () => models,
      listHosts: async () => models.flatMap((model) => Array.from({ length: model.online }, () => ({ models_json: JSON.stringify([model.id]), last_heartbeat_at: now }))),
      reliabilityByModel: async () => models.filter((model) => model.completed + model.failed > 0).map(({ id, completed, failed }) => ({ model: id, completed, failed })),
    } as unknown as NeuronpoolStore;
    const told = new Map<string, number>();
    let now = START;
    let up = true;
    const heard: AlertPayload[] = [];
    const fetch = (async (_url: string, init: RequestInit) => {
      if (up) heard.push(JSON.parse(String(init.body)));
      return new Response("", { status: up ? 200 : 500 });
    }) as unknown as typeof globalThis.fetch;
    let messages = 0;
    for (let step = 0; step < 900; step++, now += 10 * MINUTE) {
      for (const model of models) {
        if (now % DAY < 10 * MINUTE) [model.completed, model.failed] = [0, 0];
        if (random() < 0.03) model.online = model.online > 0 ? 0 : 1 + Math.floor(random() * 3);
        if (model.id !== "never" && random() < 0.5) model[random() < model.share ? "completed" : "failed"] += 1;
        if (step > 700 && random() < 0.01) model.share = 1;
      }
      up = random() > 0.1;
      heard.length = 0;
      await runAlertTick({ store, now, kv, webhookUrl: "https://alerts.example.test/hook", fetch });
      const expected = new Set<string>();
      for (const { id, online, completed, failed } of models) {
        const asked = completed + failed;
        const enough = asked >= 20;
        for (const [condition, bad, good] of [["zero_hosts", online === 0 && asked > 0, online > 0], ["success_rate", enough && completed / asked < 0.95, enough && completed / asked >= 0.95]] as const) {
          const key = `${id} ${condition}`;
          const since = told.get(key);
          if (up && bad && (since === undefined || now - since >= DAY)) {
            expected.add(`${key} firing`);
            told.set(key, now);
          } else if (up && good && since !== undefined) {
            expected.add(`${key} resolved`);
            told.delete(key);
          }
        }
      }
      expect(new Set(heard.map(({ alert }) => `${alert.model} ${alert.condition} ${alert.state}`)), `step ${step}`).toEqual(expected);
      for (const { text } of heard) expect(text).not.toMatch(/zero_hosts|success_rate|firing|resolved|\bnever\b/);
      messages += heard.length;
    }
    expect(messages).toBeGreaterThan(2);
  });
});
