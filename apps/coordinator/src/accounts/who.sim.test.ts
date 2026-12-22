import { ASK_KEY_NAME, ASK_POOL_HEADER, HOST_ID_HEADER, PHASE0_MODEL_ID } from "@neuronpool/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../app";
import { MemoryJobHub } from "../jobs/job-hub";
import { TERMS_VERSION } from "../pages/legal";
import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { NeuronpoolStore } from "../storage/store";
import { startSqlite } from "../test-d1";
import { json, seeded, sessionCookie, signup, testEnv } from "../test-helpers";
import { runRetentionPurge } from "./retention";

const START = 1_800_000_000_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const SEEDS = Array.from({ length: Number(process.env.SIM_SEEDS ?? 6) }, (_, at) => 9_401 + at);

async function eachStore(run: (store: NeuronpoolStore, kind: string) => Promise<void>): Promise<void> {
  const { d1, close } = await startSqlite();
  try {
    await run(new D1Store(d1), "d1");
    await run(new MemoryNeuronpoolStore(), "memory");
  } finally {
    close();
  }
}

function site(store: NeuronpoolStore) {
  const clock = { now: START };
  const app = createApp({ store, jobs: new MemoryJobHub(), now: () => clock.now });
  const env = testEnv();
  const send = async (method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<Response> =>
    app.request(path, { method, redirect: "manual", headers: { "Content-Type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, env);
  const made = async <T>(method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<T> => {
    const res = await send(method, path, headers, body);
    expect(res.status, `${method} ${path}`).toBeLessThan(300);
    return json<T>(res);
  };
  const person = async (email: string) => {
    const { cookie, body } = await signup(app, env, email);
    return { id: body.account.id, email, session: { Cookie: `neuronpool_session=${cookie}` } };
  };
  const computer = async (session: Record<string, string>, given?: string) => {
    const token = given ?? (await made<{ token: string }>("POST", "/v1/host-tokens", session, {})).token;
    const auth = { Authorization: `Bearer ${token}` };
    const { host } = await made<{ host: { id: string } }>("POST", "/v1/host/register", auth, { os: "linux", hostname: "box", runner: "llamacpp", models: [PHASE0_MODEL_ID], slots: 4 });
    return { id: host.id, token, auth };
  };
  return { app, env, clock, send, made, person, computer };
}

const question = { model: PHASE0_MODEL_ID, messages: [{ role: "user", content: "a private question" }] };
const answer = { result: { model: PHASE0_MODEL_ID, choices: [{ index: 0, message: { role: "assistant", content: "a private answer" }, finish_reason: "stop" }] }, usage: { prompt_tokens: 3, completion_tokens: 3 } };

describe("asking from the Ask page", () => {
  it("uses the sign-in, only from our own page and only while it lasts", async () => {
    await eachStore(async (store, kind) => {
      const { clock, send, made, person, computer } = site(store);
      const ana = await person("ana@example.com");
      const bob = await person("bob@example.com");
      const box = await computer(ana.session);
      const pool = (await made<{ pool: { id: string } }>("POST", "/v1/pools", ana.session, { name: "Pool" })).pool.id;
      await store.addPoolHost(pool, box.id, clock.now);
      const from = (who: { email: string; session: Record<string, string> }, more: Record<string, string> = {}) => ({ ...who.session, "X-NeuronPool-Account": encodeURIComponent(who.email), "X-NeuronPool-Route": "self", ...more });
      const ask = async (headers: Record<string, string>) => {
        const reply = send("POST", "/v1/chat/completions", headers, question);
        const leased = async () => (await json<{ job: { id: string } | null }>(await send("POST", "/v1/host/lease", box.auth, { host_id: box.id }))).job;
        for (let look = 0; look < 20; look += 1) {
          const early = await Promise.race([reply, new Promise<null>((resolve) => setTimeout(() => resolve(null), 5))]);
          if (early) return early;
          const job = await leased();
          if (job) await send("POST", `/v1/host/jobs/${job.id}/complete`, { ...box.auth, [HOST_ID_HEADER]: box.id }, answer);
        }
        return reply;
      };
      const code = async (headers: Record<string, string>) => {
        const res = await ask(headers);
        const { error } = await json<{ error?: string | { code: string } }>(res);
        return [res.status, typeof error === "string" ? error : error?.code];
      };

      expect(await code(from(ana)), kind).toEqual([200, undefined]);
      expect(await code(from(ana, { "Sec-Fetch-Site": "same-origin" }))).toEqual([200, undefined]);
      const inPool = { "X-NeuronPool-Route": "pool", [ASK_POOL_HEADER]: pool };
      expect(await code(from(ana, inPool))).toEqual([200, undefined]);
      expect(await code(from(bob, inPool))).toEqual([403, "not_pool_member"]);

      expect(await code(ana.session)).toEqual([401, "invalid_api_key"]);
      expect(await code(from(ana, { Origin: "https://elsewhere.test" }))).toEqual([401, "invalid_api_key"]);
      expect(await code(from(ana, { "Sec-Fetch-Site": "cross-site" }))).toEqual([401, "invalid_api_key"]);
      expect(await code(from(ana, { "Sec-Fetch-Site": "same-site", Origin: "https://other.neuronpool.org" }))).toEqual([401, "invalid_api_key"]);
      expect(await code(from(ana, { Authorization: "Bearer sk-neuronpool-wrong" }))).toEqual([401, "invalid_api_key"]);
      expect(await code({ ...from(ana), "X-NeuronPool-Account": encodeURIComponent(bob.email) })).toEqual([409, "account_changed"]);
      expect((await store.listApiKeys(ana.id)).length).toBe(0);

      const old = await made<{ key: string }>("POST", "/v1/api-keys", ana.session, { name: ASK_KEY_NAME });
      const own = await made<{ key: string }>("POST", "/v1/api-keys", ana.session, { name: "Script" });
      clock.now += 29 * DAY;
      await runRetentionPurge({ store, now: clock.now, hourly: true });
      expect((await store.listApiKeys(ana.id)).every((key) => key.revoked_at === null)).toBe(true);
      clock.now += 2 * DAY;
      await runRetentionPurge({ store, now: clock.now, hourly: true });
      const works = async (key: string) => (await send("GET", "/v1/usage", { Authorization: `Bearer ${key}` })).status;
      expect([await works(old.key), await works(own.key)]).toEqual([401, 200]);
      expect(await code(from(ana)), "a sign-in older than 30 days").toEqual([401, "invalid_api_key"]);
    });
  });
});

describe("a computer's sign-in key", () => {
  it("speaks for its own computer and no other", async () => {
    await eachStore(async (store, kind) => {
      const { send, made, person, computer } = site(store);
      const ana = await person("ana@example.com");
      const [one, two] = [await computer(ana.session), await computer(ana.session)];
      const shared = await computer(ana.session, one.token);
      const { key } = await made<{ key: string }>("POST", "/v1/api-keys", ana.session, {});
      const calls = (id: string): Array<[string, string, unknown?]> => [
        ["POST", "/v1/host/heartbeat", { host_id: id }],
        ["POST", "/v1/host/lease", { host_id: id }],
        ["POST", "/v1/host/challenge", { host_id: id, challenge_id: "none" }],
        ["POST", "/v1/host/keys/rotate", { host_id: id }],
        ["GET", `/v1/host/link?host_id=${id}`],
        ["GET", `/v1/host/recommendations?host_id=${id}`],
        ["POST", "/v1/host/verifier", { host_id: id, artifact_sha256: "a" }],
        ["POST", "/v1/host/verify/lease", { host_id: id }],
      ];
      for (const [method, path, body] of calls(two.id)) {
        const res = await send(method, path, one.auth, body);
        expect([403, 404], `${kind} ${path}`).toContain(res.status);
        expect(["unknown_host", "forbidden"]).toContain((await json<{ error: string }>(res)).error);
      }
      for (const id of [one.id, shared.id]) expect((await send("POST", "/v1/host/heartbeat", one.auth, { host_id: id })).status).toBe(200);

      await store.heartbeat(one.id, START, JSON.stringify([]), JSON.stringify([]));
      await store.heartbeat(shared.id, START, JSON.stringify([]), JSON.stringify([]));
      const reply = send("POST", "/v1/chat/completions", { Authorization: `Bearer ${key}`, "X-NeuronPool-Route": "self" }, question);
      let job: { id: string } | null = null;
      while (!job) job = (await json<{ job: { id: string } | null }>(await send("POST", "/v1/host/lease", two.auth, { host_id: two.id }))).job;
      expect((await send("POST", `/v1/host/jobs/${job.id}/complete`, { ...one.auth, [HOST_ID_HEADER]: two.id }, answer)).status).toBe(404);
      expect((await send("POST", `/v1/host/jobs/${job.id}/complete`, { ...two.auth, [HOST_ID_HEADER]: two.id }, answer)).status).toBe(200);
      expect((await reply).status).toBe(200);
    });
  });
});

describe("a directory that hands over a company", () => {
  it.each(SEEDS)("leaves only the owners it names, whatever the order (seed %i)", async (seed) => {
    await eachStore(async (store, kind) => {
      const random = seeded(seed);
      const { send, made, person } = site(store);
      const founder = await person("founder@acme.test");
      const org = (await made<{ org: { id: string } }>("POST", "/v1/orgs", founder.session, { name: "Acme" })).org.id;
      const scim = { Authorization: `Bearer ${(await made<{ token: string }>("POST", `/v1/orgs/${org}/scim/token`, founder.session, {})).token}` };
      await store.upsertOrgSsoConfig({ org_id: org, type: "oidc", issuer: "https://id.acme.test", client_id: "x", client_secret: null, domain: "acme.test", pending_domain: null, domain_token: null, domain_verified_at: START, enforced: 0, idp_metadata_xml: null, idp_cert: null, created_at: START, updated_at: START });
      const ids: string[] = [];
      for (const name of ["founder", "ana", "bob"]) ids.push((await made<{ id: string }>("POST", "/scim/v2/Users", scim, { userName: `${name}@acme.test`, active: true })).id);
      const owners = (await made<{ id: string }>("POST", "/scim/v2/Groups", scim, { displayName: "Owners", members: [{ value: ids[0] }] })).id;
      let named = new Set([0]);
      for (let step = 0; step < 12; step += 1) {
        const at = Math.floor(random() * 3);
        const add = !named.has(at);
        const next = new Set(named);
        if (add) next.add(at);
        else next.delete(at);
        const op = add ? { op: "add", path: "members", value: [{ value: ids[at] }] } : { op: "remove", path: `members[value eq "${ids[at]}"]` };
        const res = await send("PATCH", `/scim/v2/Groups/${owners}`, scim, { schemas: ["urn:ietf:params:scim:api:messages:2.0:PatchOp"], Operations: [op] });
        expect(res.status, `${kind} seed ${seed} step ${step}`).toBeLessThan(300);
        named = next;
        const users = await store.listScimUsers(org);
        const real = (await store.listOrgMembers(org)).filter((member) => member.role === "owner").map((member) => ids.indexOf(users.find((user) => user.account_id === member.account_id)!.id)).sort();
        if (named.size > 0) expect(real, `${kind} seed ${seed} step ${step}`).toEqual([...named].sort());
        else expect(real.length, `${kind} seed ${seed} step ${step}`).toBe(1);
      }
    });
  });
});

describe("a company that keeps questions for less time", () => {
  it("has them erased on its own schedule, and others keep the usual one", async () => {
    await eachStore(async (store, kind) => {
      const { clock, send, made, person, computer } = site(store);
      const ana = await person("ana@example.com");
      const org = (await made<{ org: { id: string } }>("POST", "/v1/orgs", ana.session, { name: "Acme" })).org.id;
      const box = await computer(ana.session);
      const company = await made<{ key: string }>("POST", "/v1/api-keys", ana.session, { org_id: org });
      const own = await made<{ key: string }>("POST", "/v1/api-keys", ana.session, {});
      const asked = async (key: string): Promise<string> => {
        await send("POST", "/v1/host/heartbeat", box.auth, { host_id: box.id });
        const reply = send("POST", "/v1/chat/completions", { Authorization: `Bearer ${key}`, "X-NeuronPool-Route": "self" }, question);
        let job: { id: string } | null = null;
        while (!job) job = (await json<{ job: { id: string } | null }>(await send("POST", "/v1/host/lease", box.auth, { host_id: box.id }))).job;
        await send("POST", `/v1/host/jobs/${job.id}/complete`, { ...box.auth, [HOST_ID_HEADER]: box.id }, answer);
        expect((await reply).status, kind).toBe(200);
        return job.id;
      };
      const holdsWords = async (id: string) => {
        const job = await store.getJob(id);
        return job!.request_json !== '{"purged":true}' || job!.result_json !== null;
      };
      for (const [days, lasts] of [[0, HOUR], [2, 2 * DAY], [null, 7 * DAY], [90, 7 * DAY]] as const) {
        await made("PUT", `/v1/orgs/${org}/policy`, ana.session, { retention_days: days });
        const theirs = await asked(company.key);
        const mine = await asked(own.key);
        const at = clock.now;
        const purge = async (after: number) => {
          clock.now = at + after;
          await runRetentionPurge({ store, now: clock.now });
          return [await holdsWords(theirs), await holdsWords(mine)];
        };
        expect(await purge(lasts - 1_000), `${kind} ${days} days, before`).toEqual([true, true]);
        expect(await purge(lasts + 1_000), `${kind} ${days} days, after`).toEqual([false, lasts < 7 * DAY]);
      }
    });
  });
});

describe("a new account", () => {
  it("is made only after the terms are accepted, and says which ones", async () => {
    await eachStore(async (store, kind) => {
      const { app, env, send } = site(store);
      env.APP_URL = "https://neuronpool.org";
      const fields = { email: "new@example.com", password: "a long password" };
      const refused = await send("POST", "/v1/auth/signup", {}, fields);
      expect([refused.status, (await json<{ error: string }>(refused)).error], kind).toEqual([400, "terms_required"]);
      expect(await store.getAccountByEmail(fields.email)).toBeNull();
      const joined = await send("POST", "/v1/auth/signup", {}, { ...fields, accepted_terms: true });
      expect([joined.status, Boolean(sessionCookie(joined))]).toEqual([200, true]);
      const form = await app.request("/signup", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ email: "form@example.com", password: "a long password", accepted_terms: "1" }).toString() }, env);
      expect(form.status).toBe(302);
      for (const email of [fields.email, "form@example.com"]) expect(await store.getAccountByEmail(email)).toMatchObject({ terms_version: TERMS_VERSION, terms_accepted_at: START });
      expect(TERMS_VERSION).toMatch(/^[A-Z][a-z]+ \d+, \d{4}$/);
    });
  });
});
