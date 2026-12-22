import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { SAML_FIXTURE_CERT } from "./saml.fixtures";
import { createApp } from "../app";
import { MemoryJobHub } from "../jobs/job-hub";
import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { NeuronpoolStore } from "../storage/store";
import { startSqlite } from "../test-d1";
import { seeded, testEnv, verifySsoDomain } from "../test-helpers";
import type { OidcHttp, OidcVerifier, SamlVerifier } from "./sso";

const HOME = "https://neuronpool.test";
const EVIL = "https://evil.example";
const PASSWORD = "password1234";

class Site {
  readonly env = testEnv({ APP_URL: HOME });
  readonly app;
  now = 1_800_000_000_000;
  directoryPerson = "";

  constructor(readonly store: NeuronpoolStore) {
    const oidcHttp: OidcHttp = {
      fetchDiscovery: async () => ({ issuer: "https://idp.test", authorization_endpoint: "https://idp.test/authorize", token_endpoint: "https://idp.test/token", jwks_uri: "https://idp.test/keys" }),
      fetchJwks: async () => ({ keys: [] }),
      exchangeCode: async (_url, body) => ({ id_token: body.get("code") ?? "" }),
    };
    const oidcVerifier: OidcVerifier = { verifyIdToken: async ({ idToken, nonce }) => ({ ok: true, claims: { sub: idToken, email: idToken, nonce, iss: "https://idp.test", aud: "client", exp: this.now } }) };
    const samlVerifier: SamlVerifier = {
      verifyAssertion: async ({ xml }) => {
        const [email = "", requestId = "", assertionId = ""] = xml.slice(1).split("|");
        return { ok: true, email, requestId: requestId || null, assertionId, nameId: email, notOnOrAfter: null };
      },
    };
    this.app = createApp({ store, jobs: new MemoryJobHub(), now: () => this.now, oidcHttp, oidcVerifier, samlVerifier });
  }

  async company(owner: Browser, slug: string, type: "oidc" | "saml"): Promise<string> {
    const org = JSON.parse((await owner.send("POST", "/v1/orgs", { name: slug })).text).org as { id: string; slug: string };
    const sent = await owner.send("PUT", `/v1/orgs/${org.id}/sso`, { type, issuer: "https://idp.test", client_id: "client", idp_cert: type === "saml" ? SAML_FIXTURE_CERT : undefined, domain: `${slug}.test` });
    expect(sent.status, sent.text).toBe(200);
    await verifySsoDomain(this.store, org.id, `${slug}.test`, this.now);
    return org.slug;
  }
}

type Seen = { status: number; text: string; location: string };

class Browser {
  readonly jar = new Map<string, { value: string; path: string }>();

  constructor(readonly site: Site) {}

  async open(path: string, init: RequestInit = {}, from: string = HOME): Promise<Seen> {
    const url = new URL(path, HOME);
    const crossPost = from !== HOME && init.method === "POST";
    const cookies = [...this.jar].filter(([, cookie]) => !crossPost && url.pathname.startsWith(cookie.path)).map(([name, cookie]) => `${name}=${cookie.value}`);
    const headers = new Headers(init.headers);
    if (!headers.has("Accept")) headers.set("Accept", "text/html");
    if (cookies.length > 0) headers.set("Cookie", cookies.join("; "));
    if (init.method && init.method !== "GET") headers.set("Origin", from);
    const res = await this.site.app.request(url.href, { ...init, headers, redirect: "manual" }, this.site.env);
    for (const line of res.headers.getSetCookie()) {
      const [pair = "", ...rest] = line.split("; ");
      const at = pair.indexOf("=");
      const path = rest.find((bit) => bit.startsWith("Path="))?.slice(5) ?? "/";
      if (rest.includes("Max-Age=0")) this.jar.delete(pair.slice(0, at));
      else this.jar.set(pair.slice(0, at), { value: pair.slice(at + 1), path });
      expect(rest, line).toContain("HttpOnly");
      expect(rest, line).toContain("SameSite=Lax");
      expect(rest, line).toContain("Secure");
    }
    return { status: res.status, text: await res.text(), location: res.headers.get("location") ?? "" };
  }

  form(path: string, fields: Record<string, string>, from: string = HOME): Promise<Seen> {
    return this.open(path, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields).toString() }, from);
  }

  send(method: string, path: string, body?: unknown, drawnFor?: string): Promise<Seen> {
    return this.open(path, { method, headers: { Accept: "application/json", "Content-Type": "application/json", ...(drawnFor ? { "X-NeuronPool-Account": encodeURIComponent(drawnFor) } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  }

  async join(email: string): Promise<this> {
    expect((await this.form("/signup", { email, password: PASSWORD, accepted_terms: "on" })).status).toBe(302);
    return this;
  }

  async who(): Promise<string | null> {
    const seen = await this.send("GET", "/v1/auth/me");
    return seen.status === 200 ? ((JSON.parse(seen.text) as { account: { email: string } | null }).account?.email ?? null) : null;
  }

  answer(slug: string, email: string, request: string, from = "https://idp.test", next = ""): Promise<Seen> {
    return this.form(`/sso/${slug}/saml/acs`, { SAMLResponse: btoa(`<${email}|${request}|${crypto.randomUUID()}`), RelayState: next }, from);
  }

  asked(): string {
    return [...this.jar.keys()].filter((name) => name.startsWith("neuronpool_sso_")).at(-1)?.slice("neuronpool_sso_".length) ?? "";
  }
}

let d1: D1Database;
let close: () => void;
beforeAll(async () => {
  ({ d1, close } = await startSqlite());
});
afterAll(() => close());

const STORES = [["in memory", () => new MemoryNeuronpoolStore()], ["in D1", () => new D1Store(d1)]] as const;

describe.each(STORES)("a browser stays in its own account, %s", (place, open) => {
  const tag = place.replace(/\W/g, "").toLowerCase();

  it("signs nobody in or up from another site", async () => {
    const site = new Site(open());
    await new Browser(site).join(`mallory@${tag}.test`);
    const wants = { email: `mallory@${tag}.test`, password: PASSWORD, accepted_terms: "on" };
    for (const from of [EVIL, "null", "https://sub.neuronpool.test"]) {
      for (const path of ["/login", "/signup", "/v1/auth/login", "/v1/auth/signup"]) {
        for (const type of ["application/x-www-form-urlencoded", "text/plain", "application/json"]) {
          const victim = new Browser(site);
          const fields = path.endsWith("signup") ? { ...wants, email: `new@${tag}.test` } : wants;
          const body = type.includes("form") ? new URLSearchParams(fields).toString() : JSON.stringify(fields);
          expect((await victim.open(path, { method: "POST", headers: { "Content-Type": type }, body }, from)).status, `${from} ${path} ${type}`).toBe(403);
          expect(victim.jar.size).toBe(0);
        }
      }
    }
    expect(await site.store.getAccountByEmail(`new@${tag}.test`)).toBeNull();
    const own = new Browser(site);
    expect((await own.form("/login", wants)).status).toBe(302);
    expect(await own.who()).toBe(wants.email);
  });

  it("finishes a company sign-in only in the browser that began it", async () => {
    const site = new Site(open());
    const owner = await new Browser(site).join(`owner@oidc-${tag}.test`);
    const slug = await site.company(owner, `oidc-${tag}`, "oidc");
    const mallory = new Browser(site);
    const victim = new Browser(site);
    const begin = async (browser: Browser) => new URL((await browser.open(`/sso/${slug}/start?next=%2Fdevice`)).location).searchParams.get("state")!;
    const back = (state: string, email: string) => `/sso/callback?code=${encodeURIComponent(email)}&state=${encodeURIComponent(state)}`;

    const handed = back(await begin(mallory), `mallory@oidc-${tag}.test`);
    for (const busy of [false, true]) {
      if (busy) await begin(victim);
      expect((await victim.open(handed)).status).toBe(401);
      expect(await victim.who()).toBeNull();
    }
    expect((await mallory.open(handed)).location).toBe("/device");
    expect(await mallory.who()).toBe(`mallory@oidc-${tag}.test`);
    expect((await mallory.open(handed)).status).toBe(401);

    const tabs = [await begin(victim), await begin(victim)];
    for (const state of tabs) expect((await victim.open(back(state, `victim@oidc-${tag}.test`))).location).toBe("/device");
    expect(await victim.who()).toBe(`victim@oidc-${tag}.test`);
  });

  it("takes a SAML answer only for a request this browser made, and starts over for one nobody asked for", async () => {
    const site = new Site(open());
    const owner = await new Browser(site).join(`owner@saml-${tag}.test`);
    const slug = await site.company(owner, `saml-${tag}`, "saml");
    const [mallory, victim] = [new Browser(site), new Browser(site)];
    const [bad, good] = [`mallory@saml-${tag}.test`, `victim@saml-${tag}.test`];

    await mallory.open(`/sso/${slug}/start`);
    for (const busy of [false, true]) {
      if (busy) await victim.open(`/sso/${slug}/start`);
      const answered = await victim.answer(slug, bad, mallory.asked(), EVIL);
      expect((await victim.open(answered.location)).status).toBe(401);
      expect(await victim.who()).toBeNull();
    }

    const tile = new Browser(site);
    const unasked = await tile.answer(slug, bad, "", EVIL, "/device");
    expect(unasked.location).toBe(`/sso/${slug}/start?next=%2Fdevice&again=1`);
    expect(await tile.who()).toBeNull();
    const again = new URL((await tile.open(unasked.location)).location);
    const answered = await tile.answer(slug, good, tile.asked(), "https://idp.test", again.searchParams.get("RelayState")!);
    expect((await tile.open(answered.location)).location).toBe("/device");
    expect(await tile.who()).toBe(good);
    expect((await tile.open(answered.location)).status).toBe(401);
    expect(tile.asked()).toBe("");

    const stubborn = new Browser(site);
    let next = (await stubborn.answer(slug, good, "")).location;
    expect((await stubborn.open(next)).status).toBe(302);
    next = (await stubborn.answer(slug, good, "")).location;
    expect((await stubborn.open(next)).status).toBe(401);
    expect((await stubborn.open(`/sso/${slug}/start`)).status).toBe(302);

    const slow = new Browser(site);
    await slow.open(`/sso/${slug}/start`);
    const late = await slow.answer(slug, good, slow.asked());
    site.now += 11 * 60_000;
    expect((await slow.open(late.location)).status).toBe(401);
    expect(await slow.who()).toBeNull();
    await site.store.purgeSignInStates(site.now + 60_000, 100);
    expect((await slow.open(late.location)).status).toBe(401);
  });

  it("does nothing for a page drawn for another account", async () => {
    const site = new Site(open());
    const [carol, dave] = [`carol+tag@${tag}.test`, `dave@${tag}.test`];
    const browser = await new Browser(site).join(carol);
    const pool = (JSON.parse((await browser.send("POST", "/v1/pools", { name: "Hers" })).text) as { pool: { id: string } }).pool.id;
    const code = (JSON.parse((await browser.send("POST", `/v1/pools/${pool}/invites`, {})).text) as { invite: { code: string } }).invite.code;
    await browser.join(dave);
    expect(await browser.who()).toBe(dave);
    const { id } = (await site.store.getAccountByEmail(dave))!;

    const random = seeded(7);
    const forms: [string, Record<string, string>][] = [
      ["/v1/account/delete", { confirm: "yes" }],
      ["/v1/account/notify-email", { on: "0" }],
      ["/pools", { name: "Stray" }],
      ["/api-keys", { name: "stray" }],
      ["/host-tokens", {}],
      [`/join/${code}`, {}],
      ["/device/approve", { user_code: "ABCD-EFGH" }],
      ["/device/deny", { user_code: "ABCD-EFGH" }],
      ["/auto-payout", { on: "1" }],
      ["/usdc-payout", { address: "0x0" }],
      ["/org/settings", { name: "Stray" }],
    ];
    for (const [path, fields] of forms.sort(() => random() - 0.5)) {
      const seen = await browser.form(path, { ...fields, page_account: carol });
      expect(seen.status, path).toBe(409);
      expect(seen.text).toContain("You Switched Accounts");
      expect((await browser.send("POST", path, fields, carol)).text, path).toContain(`{"error":"account_changed"`);
    }
    for (const [method, path] of [["POST", "/v1/api-keys"], ["POST", "/v1/pools"], ["DELETE", `/v1/pools/${pool}`], ["POST", "/v1/pools/join"], ["POST", "/v1/orgs"]] as const) {
      expect((await browser.send(method, path, { name: "stray", code }, carol)).status, path).toBe(409);
    }
    expect((await site.store.getAccountById(id))!.deletion_requested_at ?? null).toBeNull();
    expect(await site.store.listPoolsForAccount(id)).toEqual([]);
    expect([(await site.store.listApiKeys(id)).length, (await site.store.listHostTokens(id)).length]).toEqual([0, 0]);

    expect((await browser.form("/pools", { name: "Mine", page_account: dave })).status).toBe(302);
    expect((await browser.send("POST", "/v1/api-keys", { name: "mine" }, dave)).status).toBeLessThan(300);
    expect((await browser.send("POST", "/v1/api-keys", { name: "no page" })).status).toBeLessThan(300);
    expect(await site.store.listPoolsForAccount(id)).toHaveLength(1);
    expect((await browser.form("/logout", { page_account: "" })).status).toBe(302);
    expect((await browser.form("/pools", { name: "Out", page_account: carol })).location).toContain("/login");
  });

  it("marks every form on every page with the account it was drawn for", async () => {
    const site = new Site(open());
    const email = `forms@${tag}.test`;
    const browser = await new Browser(site).join(email);
    const pool = (JSON.parse((await browser.send("POST", "/v1/pools", { name: "Forms" })).text) as { pool: { id: string } }).pool.id;
    await browser.send("POST", "/v1/orgs", { name: "Forms" });
    const other = await new Browser(site).join(`other@${tag}.test`);
    const theirs = (JSON.parse((await other.send("POST", "/v1/pools", { name: "Theirs" })).text) as { pool: { id: string } }).pool.id;
    const code = (JSON.parse((await other.send("POST", `/v1/pools/${theirs}/invites`, {})).text) as { invite: { code: string } }).invite.code;
    let marked = 0;
    for (const path of ["/dashboard", "/dashboard/pools", "/dashboard/machines", "/dashboard/earnings", "/dashboard/usage", "/dashboard/settings", "/dashboard/models", "/playground", `/pools/${pool}`, `/join/${code}`, "/device", "/org/settings", "/org/members", "/org/sso", "/org/scim", "/org/edr", "/org/models", "/org/policy", "/org/pilot"]) {
      const seen = await browser.open(path);
      if (seen.status !== 200) continue;
      for (const [form, tagText] of seen.text.matchAll(/(<form[^>]*>)[\s\S]*?<\/form>/g)) {
        if (!/method="post"/i.test(tagText!) || tagText!.includes('action="/logout"')) continue;
        expect(form, `${path} ${tagText}`).toContain(`name="page_account" value="${email}"`);
        marked += 1;
      }
    }
    expect(marked).toBeGreaterThan(8);
  });
});
