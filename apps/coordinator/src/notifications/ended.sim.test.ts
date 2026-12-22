import { TRAINING_ERRORS } from "@neuronpool/shared";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../app";
import { MemoryJobHub } from "../jobs/job-hub";
import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { NeuronpoolStore } from "../storage/store";
import { startSqlite } from "../test-d1";
import { seeded, signup, testEnv } from "../test-helpers";
import type { Training } from "../types";
import { type NotifyEnv, runTrainingEndedNotifyTick } from "./notify";

const START = Date.UTC(2026, 11, 22, 9);
const MINUTE = 60_000;
const SEEDS = Array.from({ length: Number(process.env.SIM_SEEDS ?? 6) }, (_, at) => 9_001 + at);
const MAIL: NotifyEnv = { NOTIFY_FROM: "NeuronPool <hello@example.test>", RESEND_API_KEY: "re_test", NOTIFY_UNSUBSCRIBE_SECRET: "secret", APP_URL: "https://notices.example.test" };

type Mail = { to: string[]; subject: string; text: string; html: string };

function mailbox(up: () => boolean) {
  const sent: Mail[] = [];
  const fetch = (async (_url: string, init: RequestInit) => {
    if (!up()) return new Response("busy", { status: 503 });
    sent.push(JSON.parse(String(init.body)));
    return Response.json({ id: "1" });
  }) as unknown as typeof globalThis.fetch;
  const held = new Map<string, string>();
  const kv = { get: async (key: string) => held.get(key) ?? null, put: async (key: string, value: string) => void held.set(key, value) };
  return { sent, fetch, kv };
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

describe("emails about trainings that end", () => {
  it.each(SEEDS)("reach the owner once each, through failures of the mail service, and never for a stopped one (seed %i)", async (seed) => {
    await inBoth(async (store, name) => {
      const random = seeded(seed);
      const owners = await Promise.all(["ana", "ben", "cam"].map((who) => store.createAccount(`${who}@example.com`, "x", 1)));
      await store.updateAccount(owners[2]!.id, { notify_email: 0 }, START);
      let up = true;
      const post = mailbox(() => up);
      const wanted = new Map<string, string>();
      const running: string[] = [];
      for (let step = 0, now = START; step < 60; step += 1, now += 5 * MINUTE) {
        up = step > 54 || random() > 0.25;
        if (random() < 0.5 && step < 45) {
          const owner = owners[Math.floor(random() * owners.length)]!;
          const id = `t-${step}`;
          await store.createTraining({ id, account_id: owner.id, pool_id: null, name: `<Letters> ${step}.`, method: "sft", base_name: "b", plan_json: "{}", goal_json: "{}", status: "running", progress: 0, error: null, result_json: null, model_id: null, created_at: now, updated_at: now, finished_at: null } as Training);
          running.push(id);
        }
        if (running.length > 0 && random() < 0.5) {
          const id = running.splice(Math.floor(random() * running.length), 1)[0]!;
          const status = (["done", "failed", "stopped"] as const)[Math.floor(random() * 3)]!;
          const error = status === "failed" ? TRAINING_ERRORS[Math.floor(random() * TRAINING_ERRORS.length)]! : null;
          const ended = await store.updateTraining(id, { status, error, updated_at: now, finished_at: now });
          const owner = owners.find((one) => one.id === ended!.account_id)!;
          if (status !== "stopped" && owner !== owners[2]) wanted.set(ended!.name, `${owner.email} ${status}`);
        }
        await runTrainingEndedNotifyTick({ store, now, env: MAIL, kv: post.kv, fetch: post.fetch });
      }
      const got = post.sent.map((mail) => [/<Letters> \d+\./.exec(mail.text)![0], `${mail.to[0]} ${mail.subject.endsWith("Finished") ? "done" : "failed"}`]);
      expect(got.sort(), name).toEqual([...wanted].sort());
      for (const mail of post.sent) {
        expect(mail.html).not.toContain("<Letters>");
        expect(mail.text).not.toMatch(/undefined|null|_/);
      }
    });
  });
});

describe("an email for a person added to an organization", () => {
  it("names who added them and where to leave, and only goes out when they were added", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const post = mailbox(() => true);
    const store = new MemoryNeuronpoolStore();
    const app = createApp({ store, jobs: new MemoryJobHub(), now: () => START, outsideFetch: post.fetch });
    const env = testEnv({ ...MAIL } as never);
    const owner = await signup(app, env, "owner@example.com");
    const guest = await signup(app, env, "guest@example.com");
    const send = (path: string, body: unknown) => app.request(path, { method: "POST", headers: { Cookie: `neuronpool_session=${owner.cookie}`, Origin: MAIL.APP_URL!, "Content-Type": "application/json" }, body: JSON.stringify(body) }, env);
    const made = await send("/v1/orgs", { name: "Acme & Sons" });
    expect(made.status, await made.clone().text()).toBe(201);
    const { org } = (await made.json()) as { org: { id: string } };
    for (const status of [201, 409]) expect((await send(`/v1/orgs/${org.id}/members`, { account_id: guest.body.account.id })).status).toBe(status);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(post.sent.map((mail) => [mail.to[0], mail.text.split("\n")[0]])).toEqual([["guest@example.com", "owner@example.com added you to Acme & Sons."]]);
    expect(post.sent[0]!.text).toContain(`/org/members?org=${org.id}`);
  });
});
