import { describe, expect, it } from "vitest";

import { sha256Hex } from "../crypto";
import { createApp } from "../app";
import { MemoryJobHub } from "../jobs/job-hub";
import { MODEL, PoolWorld, type Person } from "../pools/pool-world";
import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { NeuronpoolStore } from "../storage/store";
import { startSqlite } from "../test-d1";
import { seeded, testEnv } from "../test-helpers";
import { checkPolicy, useOf } from "./policy";
import { SAML_FIXTURE_CERT } from "./saml.fixtures";
import { browserName, sendReset, SESSION_LONGEST_MS, SESSION_TTL_MS } from "./sign-ins";

const SEEDS = Array.from({ length: Number(process.env.SIGN_IN_SEEDS ?? 5) }, (_, at) => 17_101 + at);
const STEPS = 45;
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const EMAIL = "ana@example.com";
const ORIGIN = "https://pool.test";
const CHROME = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";

type Browser = { token: string; made: number; used: number; ends: number; renews: boolean; ended: boolean };
type Link = { token: string; ends: number; spent: boolean };

class SignInWorld {
  now = Date.UTC(2026, 11, 22, 9);
  mail: { to: string; text: string }[] = [];
  env = testEnv({ APP_URL: ORIGIN, NOTIFY_FROM: "hello@pool.test", EMAIL: { send: async (message: { to: string; text: string }) => void this.mail.push(message) } as never });
  app: ReturnType<typeof createApp>;
  constructor(readonly store: NeuronpoolStore) {
    this.app = createApp({ store, jobs: new MemoryJobHub(), now: () => this.now });
  }
  async ask(method: string, path: string, browser: Browser | null, body?: unknown, form = false) {
    const res = await this.app.request(
      path,
      {
        method,
        headers: {
          Origin: ORIGIN,
          "User-Agent": CHROME,
          Accept: path.startsWith("/v1/") ? "application/json" : "text/html",
          "Content-Type": form ? "application/x-www-form-urlencoded" : "application/json",
          ...(browser ? { Cookie: `neuronpool_session=${browser.token}` } : {}),
        },
        body: body === undefined ? undefined : form ? new URLSearchParams(body as Record<string, string>).toString() : JSON.stringify(body),
      },
      this.env,
    );
    return { status: res.status, cookies: res.headers.getSetCookie(), text: await res.text(), location: res.headers.get("location") };
  }
  async enter(path: string, body: Record<string, unknown>): Promise<Browser | null> {
    const res = await this.ask("POST", path, null, body);
    if (res.status !== 200) return null;
    const token = JSON.parse(res.text).session_id as string;
    return { token, made: this.now, used: this.now, ends: this.now + SESSION_TTL_MS, renews: true, ended: false };
  }
}

describe.each(["memory", "D1"])("signing in, in %s", (kind) => {
  it.each(SEEDS)("a browser stays signed in exactly as long as it should (seed %i)", async (seed) => {
    const random = seeded(seed);
    const database = kind === "D1" ? await startSqlite() : null;
    const world = new SignInWorld(database ? new D1Store(database.d1) : new MemoryNeuronpoolStore());
    try {
      let password = "first password";
      const browsers: Browser[] = [(await world.enter("/v1/auth/signup", { email: EMAIL, password, accepted_terms: true }))!];
      const other = (await world.enter("/v1/auth/signup", { email: "ben@example.com", password, accepted_terms: true }))!;
      const accountId = (await world.store.getAccountByEmail(EMAIL))!.id;
      const links: Link[] = [];
      const open = (browser: Browser) => !browser.ended && world.now <= browser.ends;
      const uses = (browser: Browser) => {
        if (world.now - browser.used < DAY) return false;
        browser.used = world.now;
        const until = browser.renews ? Math.max(browser.ends, Math.min(world.now + SESSION_TTL_MS, browser.made + SESSION_LONGEST_MS)) : browser.ends;
        const later = until > browser.ends;
        browser.ends = until;
        return later;
      };
      const pick = <T>(list: T[]) => list[Math.floor(random() * list.length)]!;
      for (let step = 0; step < STEPS; step += 1) {
        world.now += random() < 0.5 ? Math.floor(random() * 3 * HOUR) : Math.floor(random() * 24 * DAY);
        const where = `seed ${seed}, step ${step}`;
        const choice = random();
        const signedIn = browsers.filter(open);
        const browser = signedIn.length > 0 && random() < 0.75 ? pick(signedIn) : pick(browsers);
        const alive = open(browser);
        if (choice < 0.2) {
          const right = random() < 0.7;
          const made = await world.enter("/v1/auth/login", { email: EMAIL, password: right ? password : `${password}!` });
          expect(made !== null, where).toBe(right);
          if (made) browsers.push(made);
        } else if (choice < 0.3) {
          const company = await world.store.createSession(accountId, world.now, SESSION_TTL_MS, { browser: null, renews: false });
          browsers.push({ token: company.id, made: world.now, used: world.now, ends: world.now + SESSION_TTL_MS, renews: false, ended: false });
        } else if (choice < 0.55) {
          const res = await world.ask("GET", "/dashboard/settings", browser);
          expect(res.status, where).toBe(alive ? 200 : 302);
          const later = alive && uses(browser);
          const kept = res.cookies.find((cookie) => cookie.startsWith("neuronpool_session="));
          expect(Boolean(kept), where).toBe(later);
          if (kept) expect(Number(/Max-Age=(\d+)/.exec(kept)?.[1]), where).toBe(Math.floor((browser.ends - world.now) / 1000));
        } else if (choice < 0.65) {
          const target = pick(browsers);
          const there = !target.ended && alive;
          const res = await world.ask("DELETE", `/v1/account/sign-ins/${await sha256Hex(target.token)}`, browser);
          expect(res.status, where).toBe(!alive ? 401 : there ? 200 : 404);
          if (alive) uses(browser);
          if (there) target.ended = true;
          if (open(other)) expect((await world.ask("DELETE", `/v1/account/sign-ins/${await sha256Hex(browser.token)}`, other)).status, where).toBe(404);
        } else if (choice < 0.72) {
          expect((await world.ask("POST", "/v1/account/sign-ins/end-others", browser)).status, where).toBe(alive ? 200 : 401);
          if (alive) {
            uses(browser);
            for (const each of browsers) if (each !== browser) each.ended = true;
          }
        } else if (choice < 0.82) {
          const right = random() < 0.6;
          const long = random() < 0.8;
          const next = long ? `changed password ${step}` : "short";
          const res = await world.ask("POST", "/v1/account/password", browser, { current_password: right ? password : "wrong guess", new_password: next });
          expect(res.status, where).toBe(!alive ? 401 : !right ? 403 : long ? 200 : 400);
          if (alive) uses(browser);
          if (res.status === 200) {
            password = next;
            for (const each of browsers) if (each !== browser) each.ended = true;
            for (const link of links) link.spent = true;
          }
        } else if (choice < 0.9) {
          const known = random() < 0.7;
          const before = world.mail.length;
          const res = await world.ask("POST", "/forgot", null, { email: known ? EMAIL : "nobody@example.com" }, true);
          expect(res.status, where).toBe(200);
          expect(res.text, where).toContain("Check Your Email");
          await new Promise((resolve) => setTimeout(resolve, 5));
          expect(world.mail.length - before, where).toBe(known ? 1 : 0);
          if (known) {
            const sent = world.mail.at(-1)!;
            expect(sent.to).toBe(EMAIL);
            links.push({ token: /\/reset\?token=([\w-]+)/.exec(sent.text)![1]!, ends: world.now + HOUR, spent: false });
          }
          world.now += Math.floor(random() * 1.6 * HOUR);
        }
        if (links.length > 0 && random() < 0.3) {
          const link = pick(links);
          const works = !link.spent && world.now < link.ends;
          expect((await world.ask("GET", `/reset?token=${link.token}`, null)).status, where).toBe(works ? 200 : 410);
          const next = `reset password ${step}`;
          expect((await world.ask("POST", "/reset", null, { token: link.token, new_password: "short" }, true)).status, where).toBe(400);
          expect((await world.ask("POST", "/reset", null, { token: link.token, new_password: next }, true)).status, where).toBe(works ? 200 : 410);
          if (works) {
            password = next;
            for (const each of browsers) each.ended = true;
            for (const each of links) each.spent = true;
          }
        }
        for (const each of browsers) expect(((await world.store.getSession(each.token))?.expires_at ?? 0) >= world.now, `${where}: a browser from ${new Date(each.made).toISOString()}`).toBe(open(each));
        const listed = await world.store.listSessions(accountId, world.now, 100);
        expect(listed.length, where).toBe(browsers.filter(open).length);
      }
      expect(await world.store.getSession(other.token)).not.toBeNull();
    } finally {
      database?.close();
    }
  }, 60_000);

  it("a browser used every week stays signed in for a year and no longer", async () => {
    const database = kind === "D1" ? await startSqlite() : null;
    const world = new SignInWorld(database ? new D1Store(database.d1) : new MemoryNeuronpoolStore());
    try {
      const browser = (await world.enter("/v1/auth/signup", { email: EMAIL, password: "first password", accepted_terms: true }))!;
      const began = world.now;
      for (let week = 1; week <= 56; week += 1) {
        world.now = began + week * 7 * DAY;
        const res = await world.ask("GET", "/dashboard/settings", browser);
        expect(res.status, `week ${week}`).toBe(world.now <= began + SESSION_LONGEST_MS ? 200 : 302);
      }
    } finally {
      database?.close();
    }
  });

  it("changing a password needs the old one and ends every link sent before", async () => {
    const database = kind === "D1" ? await startSqlite() : null;
    const world = new SignInWorld(database ? new D1Store(database.d1) : new MemoryNeuronpoolStore());
    try {
      const browser = (await world.enter("/v1/auth/signup", { email: EMAIL, password: "first password", accepted_terms: true }))!;
      await world.ask("POST", "/forgot", null, { email: EMAIL }, true);
      for (let looks = 0; looks < 100 && world.mail.length === 0; looks += 1) await new Promise((resolve) => setTimeout(resolve, 5));
      const token = /\/reset\?token=([\w-]+)/.exec(world.mail[0]!.text)![1]!;
      expect((await world.ask("GET", `/reset?token=${token}`, null)).status).toBe(200);
      const change = (current: string) => world.ask("POST", "/v1/account/password", browser, { current_password: current, new_password: "second password" });
      expect((await change("wrong password")).status).toBe(403);
      expect(await world.enter("/v1/auth/login", { email: EMAIL, password: "second password" })).toBeNull();
      expect((await change("first password")).status).toBe(200);
      expect((await world.ask("POST", "/reset", null, { token, new_password: "third password" }, true)).status).toBe(410);
      expect(await world.enter("/v1/auth/login", { email: EMAIL, password: "second password" })).not.toBeNull();
    } finally {
      database?.close();
    }
  });

  it("a company's enforced sign-in answers before a wrong password does, and tells nobody apart", async () => {
    const database = kind === "D1" ? await startSqlite() : null;
    const world = new PoolWorld(database ? new D1Store(database.d1) : new MemoryNeuronpoolStore(), "company");
    try {
      await world.start(2);
      const [owner, worker] = world.people as [Person, Person];
      const org = (await world.call("POST", "/v1/orgs", world.as(owner), { name: "Acme", slug: "acme" })).body.org.id;
      await world.store.upsertOrgSsoConfig({ org_id: org, type: "oidc", issuer: "https://id.example.com", client_id: "c", client_secret: null, domain: "example.com", pending_domain: null, domain_token: null, domain_verified_at: world.now, enforced: 1, idp_metadata_xml: null, idp_cert: null, created_at: world.now, updated_at: world.now });
      const emailOf = async (person: Person) => (await world.store.getAccountById(person.id))!.email;
      const attempt = (email: string, password: string) => world.call("POST", "/v1/auth/login", {}, { email, password });
      for (const email of [await emailOf(owner), await emailOf(worker), "nobody@example.com"]) {
        expect(await attempt(email, "not the password")).toMatchObject({ status: 403, body: { error: "sso_required" } });
      }
      const mail: unknown[] = [];
      const env = { ...world.env, NOTIFY_FROM: "hello@pool.test", EMAIL: { send: async (message: unknown) => void mail.push(message) } } as never;
      await sendReset(world.store, env, await emailOf(worker), world.now);
      expect(mail).toHaveLength(0);
      await sendReset(world.store, env, await emailOf(owner), world.now);
      expect(mail).toHaveLength(1);
      expect(await attempt("nobody@elsewhere.com", "not the password")).toMatchObject({ status: 401, body: { error: "invalid_credentials" } });
    } finally {
      database?.close();
    }
  });

  it("a person removed from a pool has their waiting question ended with the reason", async () => {
    const database = kind === "D1" ? await startSqlite() : null;
    const world = new PoolWorld(database ? new D1Store(database.d1) : new MemoryNeuronpoolStore(), "leaving");
    try {
      await world.start(3);
      const [owner, removed, staying] = world.people as [Person, Person, Person];
      const pool = `/v1/pools/${world.poolId}`;
      expect((await world.call("POST", `${pool}/hosts`, world.as(owner), { host_id: owner.computer })).status).toBe(200);
      const asking = await Promise.all(
        [removed, staying].map(async (person) => {
          expect((await world.call("POST", "/v1/pools/join", world.as(person), { code: world.invite })).status).toBe(200);
          const { key } = (await world.call("POST", "/v1/api-keys", world.as(person), { pool_id: world.poolId })).body;
          return { answer: world.call("POST", "/v1/chat/completions", { Authorization: `Bearer ${key}` }, { model: MODEL, messages: [{ role: "user", content: "hello" }] }), person };
        }),
      );
      const waiting = async (person: Person) => (await world.store.listWaitingInPool(world.poolId, person.id, 10)).length;
      for (let looks = 0; looks < 200 && ((await waiting(removed)) === 0 || (await waiting(staying)) === 0); looks += 1) await new Promise((resolve) => setTimeout(resolve, 10));
      expect((await world.call("DELETE", `${pool}/members/${removed.id}`, world.as(owner))).status).toBe(200);
      const ended = await asking[0]!.answer;
      expect(ended.status).toBeGreaterThanOrEqual(400);
      expect(ended.body.error).toMatchObject({ code: "removed_from_pool" });
      expect(await waiting(removed)).toBe(0);
      expect(await waiting(staying)).toBe(1);
      expect((await world.call("DELETE", `${pool}/members/${staying.id}`, world.as(staying))).status).toBe(200);
      expect((await asking[1]!.answer).body.error).toMatchObject({ code: "removed_from_pool" });
    } finally {
      database?.close();
    }
  });
});

describe.each(["memory", "D1"])("edges of access, in %s", (kind) => {
  const open = async (name: string, people: number) => {
    const database = kind === "D1" ? await startSqlite() : null;
    const world = new PoolWorld(database ? new D1Store(database.d1) : new MemoryNeuronpoolStore(), name);
    await world.start(people);
    return { world, close: () => database?.close() };
  };

  it("a code approved in its last seconds still signs the computer in, and an old one does not", async () => {
    const { world, close } = await open("late", 1);
    try {
      for (const [late, status] of [[5_000, 200], [59_000, 200], [61_000, 400]] as const) {
        const asked = (await world.call("POST", "/v1/device/code", {}, { hostname: "Studio" })).body;
        world.now += asked.expires_in * 1000 - 1_000;
        const approve = await world.app.request("/device/approve", { method: "POST", headers: { ...world.as(world.people[0]!), "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ user_code: asked.user_code }).toString() }, world.env);
        expect(approve.status).toBeLessThan(400);
        world.now += 1_000 + late;
        const got = await world.call("POST", "/v1/device/token", {}, { grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: asked.device_code });
        expect(got.status, `${late} ms late`).toBe(status);
      }
      const waiting = (await world.call("POST", "/v1/device/code", {}, { hostname: "Studio" })).body;
      world.now += waiting.expires_in * 1000 + 1_000;
      expect((await world.call("POST", "/v1/device/token", {}, { grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: waiting.device_code })).body.error).toBe("expired_token");
    } finally {
      close();
    }
  });

  it("a key limited to one use is refused for every other", async () => {
    const { world, close } = await open("uses", 1);
    try {
      const { key, id } = (await world.call("POST", "/v1/api-keys", world.as(world.people[0]!), {})).body;
      const row = (await world.store.listApiKeys(world.people[0]!.id)).find((each) => each.id === id)!;
      expect(key).toBeTruthy();
      const kinds = { chat: undefined, pictures: "image", speech: "speech", transcription: "stt", video: "video" } as const;
      const doc = { version: 1 } as never;
      for (const scope of [...Object.keys(kinds), "manage"]) {
        for (const [use, asked] of Object.entries(kinds)) {
          const decision = await checkPolicy({ store: world.store, key: { ...row, scopes: [scope] }, rules: { org: null, doc, version: null, unreadable: false } as never, request: { model: MODEL, route: "public", maxTokens: 10, messages: [], endpoint: useOf(asked) } });
          expect(decision.allow, `${scope} key, ${use}`).toBe(scope === "manage" || scope === use);
        }
      }
    } finally {
      close();
    }
  });

  it("company settings that could never work are named when they are saved", async () => {
    const { world, close } = await open("saml", 1);
    try {
      const owner = world.as(world.people[0]!);
      const org = (await world.call("POST", "/v1/orgs", owner, { name: "Acme", slug: "acme" })).body.org.id;
      const save = async (fields: Record<string, unknown>) => (await world.call("PUT", `/v1/orgs/${org}/sso`, owner, { type: "saml", ...fields })).body.error;
      const place = '<SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="https://id.example.com/sso"/>';
      expect(await save({ idp_cert: "hello" })).toBe("saml_certificate_unreadable");
      expect(await save({ idp_cert: SAML_FIXTURE_CERT, idp_metadata_xml: "<not xml" })).toBe("saml_metadata_unreadable");
      expect(await save({ idp_cert: SAML_FIXTURE_CERT, idp_metadata_xml: place })).toBeUndefined();
      expect(await save({ idp_metadata_xml: place })).toBeUndefined();
    } finally {
      close();
    }
  });

  it("two synced people never end up with one name", async () => {
    const { world, close } = await open("names", 1);
    try {
      const org = (await world.call("POST", "/v1/orgs", world.as(world.people[0]!), { name: "Acme", slug: "acme" })).body.org.id;
      const person = (id: string, name: string) => ({ id, org_id: org, account_id: world.people[0]!.id, external_id: null, user_name: name, active: 1, created_at: world.now, updated_at: world.now }) as never;
      await world.store.createScimUser(person("one", "ivy"));
      await world.store.createScimUser(person("two", "jon"));
      await expect(world.store.updateScimUser("two", { user_name: "ivy" }, world.now)).rejects.toThrow(/UNIQUE/);
      expect((await world.store.getScimUser("two"))!.user_name).toBe("jon");
    } finally {
      close();
    }
  });
});

describe("naming a browser", () => {
  it("says the browser and the computer, and nothing when it can't tell", () => {
    const named: Array<[string | undefined, string | null]> = [
      [CHROME, "Chrome on Mac"],
      ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0", "Edge on Windows"],
      ["Mozilla/5.0 (iPhone; CPU iPhone OS 19_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/19.0 Mobile/15E148 Safari/604.1", "Safari on iPhone"],
      ["Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0", "Firefox on Linux"],
      ["Mozilla/5.0 (Linux; Android 16; Pixel 10) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36", "Chrome on Android"],
      ["curl/8.7.1", null],
      [undefined, null],
    ];
    for (const [agent, name] of named) expect(browserName(agent), agent).toBe(name);
  });
});
