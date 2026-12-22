import { formatUsd } from "@neuronpool/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../app";
import { sendPayout } from "../billing/payouts";
import { creditAccount } from "../billing/metering";
import type { StripeHttp } from "../billing/stripe";
import { MemoryJobHub } from "../jobs/job-hub";
import { renderNotifyTemplate, sendEmail } from "../notifications/notify";
import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { NeuronpoolStore } from "../storage/store";
import { startSqlite } from "../test-d1";
import { json, makeApp, seeded, signup, testEnv } from "../test-helpers";
import { loadAuditChain, recordAudit, verifyAuditChain } from "./audit";
import { unknownRule } from "./policy";

const START = 1_800_000_000_000;
const SEEDS = Array.from({ length: Number(process.env.SIM_SEEDS ?? 8) }, (_, at) => 9_301 + at);
const BROWSER = "Mozilla/5.0 (Test Browser)";

async function eachStore(run: (store: NeuronpoolStore) => Promise<void>): Promise<void> {
  const { d1, close } = await startSqlite();
  try {
    await run(new D1Store(d1));
    await run(new MemoryNeuronpoolStore());
  } finally {
    close();
  }
}

async function company(store: NeuronpoolStore, name: string) {
  let now = START;
  const app = createApp({ store, jobs: new MemoryJobHub(), now: () => (now += 7) });
  const env = testEnv();
  const person = async (who: string) => {
    const made = await signup(app, env, `${who}-${name}@example.com`);
    return { id: made.body.account.id as string, email: `${who}-${name}@example.com`, cookie: `neuronpool_session=${made.cookie}` };
  };
  const owner = await person("owner");
  const send = (path: string, method: string, body?: unknown, more: Record<string, string> = {}) =>
    app.request(path, { method, redirect: "manual", headers: { Cookie: owner.cookie, "Content-Type": "application/json", ...more }, ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) }, env);
  const org = (await json<{ org: { id: string } }>(await send("/v1/orgs", "POST", { name: "Acme" }))).org.id;
  const page = async (path: string) => (await send(path, "GET")).text();
  return { app, env, owner, person, send, org, page };
}

describe("a company's activity, simulated", () => {
  it.each(SEEDS)("stays one unbroken record however many changes land at once (seed %i)", async (seed) => {
    await eachStore(async (store) => {
      const random = seeded(seed);
      const { org: company_id } = await company(store, `burst${seed}`);
      let made = (await loadAuditChain(store, company_id)).length;
      for (let burst = 0; burst < 4; burst += 1) {
        const size = 2 + Math.floor(random() * 24);
        const org = burst % 2 === 0 ? company_id : null;
        await Promise.all(Array.from({ length: size }, (_, at) => recordAudit(store, { org_id: org, actor_id: "a", action: "org.update", target_type: "org", ts: START + 60_000 + burst + Math.floor(random() * 3), id: `${seed}-${burst}-${at}` })));
        if (org) made += size;
      }
      const chain = await loadAuditChain(store, company_id);
      expect(chain).toHaveLength(made);
      expect(await verifyAuditChain(chain), `seed ${seed}`).toEqual({ ok: true });
      expect(new Set(chain.map((event) => event.prev_hash)).size).toBe(made);
    });
  });

  it.each(SEEDS.slice(0, 3))("shows the newest first, pages back to the oldest and downloads all of it (seed %i)", async (seed) => {
    await eachStore(async (store) => {
      const world = await company(store, `list${seed}`);
      const random = seeded(seed);
      for (let at = 0; at < 1_050; at += 1) await recordAudit(store, { org_id: world.org, actor_id: world.owner.id, action: random() < 0.5 ? "org.update" : "org.model.update", target_type: "org", target_id: world.org, ts: START + 60_000 + at });
      const all = await loadAuditChain(store, world.org);
      const seen: string[] = [];
      for (let after = ""; ; ) {
        const got = await json<{ events: { id: string }[]; next: string | null }>(await world.send(`/v1/orgs/${world.org}/audit?order=desc&limit=${50 + Math.floor(random() * 400)}${after}`, "GET"));
        seen.push(...got.events.map((event) => event.id));
        if (!got.next) break;
        after = `&after=${got.next}`;
      }
      expect(seen).toEqual(all.map((event) => event.id).reverse());
      const csv = (await (await world.send(`/v1/orgs/${world.org}/audit?format=csv`, "GET")).text()).trimEnd().split("\n");
      expect(csv).toHaveLength(all.length + 1);
      expect(csv.at(-1)).toContain(world.owner.email);
      expect(csv.at(-1)).toContain(new Date(all.at(-1)!.ts).toISOString());
      const lines = (await (await world.send(`/v1/orgs/${world.org}/audit?format=jsonl&action=org.update`, "GET")).text()).trimEnd().split("\n");
      expect(lines.map((line) => (JSON.parse(line) as { id: string }).id)).toEqual(all.filter((event) => event.action === "org.update").map((event) => event.id));
      expect((await (await world.send(`/v1/orgs/${world.org}/audit?format=csv&limit=7`, "GET")).text()).trimEnd().split("\n")).toHaveLength(8);
      const html = await world.page(`/org/audit?org=${world.org}`);
      expect(html).toContain("Older");
      expect(html).toContain(`/audit?format=csv`);
    });
  });

  it("names who was added and who left, and records the visitor's address and browser", async () => {
    await eachStore(async (store) => {
      const world = await company(store, "names");
      const friend = await world.person("friend");
      expect((await world.send(`/v1/orgs/${world.org}/members`, "POST", { email: friend.email, account_id: friend.id, role: "member" })).status).toBeLessThan(300);
      const saved = await world.send("/org/settings", "POST", new URLSearchParams({ org: world.org, name: "Acme Two" }).toString(), { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": BROWSER, "CF-Connecting-IP": "203.0.113.9" });
      expect(saved.status).toBe(302);
      expect((await world.send(`/v1/orgs/${world.org}/members/${friend.id}`, "DELETE")).status).toBeLessThan(300);
      const log = await loadAuditChain(store, world.org);
      expect(log.find((event) => event.action === "org.member.add")).toMatchObject({ target_type: "account", target_id: friend.id });
      expect(log.filter((event) => event.action === "org.update").map((event) => [event.ip, event.ua])).toContainEqual(["203.0.113.9", BROWSER]);
      const html = await world.page(`/org/audit?org=${world.org}`);
      expect(html.split(friend.email).length - 1).toBeGreaterThanOrEqual(2);
      const only = await world.page(`/org/audit?org=${world.org}&actor=${encodeURIComponent(friend.email)}`);
      expect(only).toContain("No Matches");
      expect(await world.page(`/org/audit?org=${world.org}&actor=${encodeURIComponent(world.owner.email.toUpperCase())}`)).not.toContain("No Matches");
    });
  });

  it("shows the latest rule changes and refuses a misspelled rule by name", async () => {
    await eachStore(async (store) => {
      const world = await company(store, "rules");
      const rules = `/v1/orgs/${world.org}/policy`;
      for (let at = 1; at <= 25; at += 1) expect((await world.send(rules, "PUT", { max_tokens: at })).status).toBe(200);
      const second = await world.person("second");
      await store.addOrgMember({ org_id: world.org, account_id: second.id, role: "admin", created_at: START });
      expect((await world.send(rules, "PUT", { max_tokens: 99 }, { Cookie: second.cookie })).status).toBe(200);
      expect(await world.page(`/org/policy?org=${world.org}`)).toContain(second.email);
      const refused = await world.send(rules, "PUT", { max_token: 100, max_tokens: 50 });
      expect([refused.status, await refused.json()]).toEqual([400, { error: "unknown_rule", message: 'Unknown rule "max_token". Did you mean "max_tokens"?' }]);
      const form = await world.send("/org/policy", "POST", new URLSearchParams({ org: world.org, doc: '{"foo":1}', prior: "" }).toString(), { "Content-Type": "application/x-www-form-urlencoded" });
      expect(form.status).toBe(400);
      expect(await form.text()).toContain("Unknown rule");
      expect(JSON.parse((await store.getOrgPolicy(world.org))!.doc_json)).toEqual({ max_tokens: 99 });
    });
  });

  it("knows every rule it accepts", () => {
    const whole = { models: { allow: ["a"] }, routes: { allow: ["pool"] }, min_trust: "software", max_tokens: 1, max_rpm: 1, retention_days: 0, dlp: { rules: [], classifier_url: null, fail_closed: true, timeout_ms: 1, builtin_action: "log" } };
    expect(unknownRule(whole)).toBeNull();
    expect(unknownRule({ doc: whole })).toBeNull();
    expect(unknownRule({ dlp: { builtin_actions: "log" } })).toBe('Unknown rule "builtin_actions" in "dlp". Did you mean "builtin_action"?');
    expect(unknownRule({ something_else_entirely: 1 })).toBe('Unknown rule "something_else_entirely".');
  });
});

describe("owner emails, simulated", () => {
  const env = { NOTIFY_FROM: "NeuronPool <hello@example.test>", RESEND_API_KEY: "re_test", NOTIFY_UNSUBSCRIBE_SECRET: "secret", APP_URL: "https://messages.example.test" };

  it.each(["prompt-lab-01", "messages", "request_json"])("reach the owner of a computer called %s and carry one-click unsubscribe", async (hostname) => {
    const { store } = makeApp();
    const account = await store.createAccount("owner@example.com", "hash", START);
    const sent: { headers?: Record<string, string>; subject: string }[] = [];
    const post = (async (_url: string, init: RequestInit) => {
      sent.push(JSON.parse(String(init.body)));
      return Response.json({ id: "1" });
    }) as unknown as typeof fetch;
    const data = { host_id: "h1", hostname, model: "meta-llama/Llama-Prompt-Guard-2-86M", computers: [{ host_id: "h1", hostname, last_heartbeat_at: START }] };
    for (const kind of ["quarantine", "host_offline", "challenge_failed"] as const) {
      expect(renderNotifyTemplate(kind, data, "https://example.test")).not.toBeNull();
      expect(await sendEmail(kind, account, data, { env, now: START, fetch: post })).toEqual({ sent: true });
    }
    expect(sent).toHaveLength(3);
    for (const one of sent) expect(one.headers).toEqual({ "List-Unsubscribe": expect.stringMatching(/^<https:\/\/messages\.example\.test\/notify\/unsubscribe\?token=.+>$/), "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" });
  });

  it.each(["sent", "returned"] as const)("never hold up a payout that was %s", async (outcome) => {
    const { store } = makeApp();
    const account = await store.createAccount("owner@example.com", "hash", START);
    await store.updateAccount(account.id, { stripe_connect_id: "acct_1" }, START);
    await creditAccount(store, account.id, 20_000_000, "host_earn", "earned", START);
    await creditAccount(store, account.id, -20_000_000, "cashout", "cashout:one", START);
    const http: StripeHttp = async (path) => (path === "/v1/transfers" && outcome === "returned" ? Response.json({ error: { type: "invalid_request_error", message: "closed" } }, { status: 400 }) : Response.json({ id: "tr_1", capabilities: { transfers: "active" } }));
    const silent = (() => new Promise<Response>(() => undefined)) as unknown as typeof fetch;
    const kept: Promise<unknown>[] = [];
    const payee = (await store.getAccountById(account.id))!;
    const payout = sendPayout({ store, http, account: payee, key: "cashout:one", amount: 20_000_000, feeBps: 0, now: START, env, fetch: silent, keep: (work) => kept.push(work) });
    expect(await Promise.race([payout, new Promise((resolve) => setTimeout(() => resolve("still waiting"), 1_500))])).toBe(outcome);
    expect(kept).toHaveLength(1);
  });
});

describe("money figures", () => {
  it.each([[0, "$0.00"], [999_999, "$0.99"], [1_234_560_000, "$1,234.56"], [107_667_930_000, "$107,667.93"], [-1_000_000_000_000, "-$1,000,000.00"], [100_000_000, "$100.00"]])("writes %i as %s", (microusd, text) => {
    expect(formatUsd(microusd)).toBe(text);
  });
});
