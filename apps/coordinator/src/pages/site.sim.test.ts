import { b64urlJson } from "../test-idp";
import { beforeAll, describe, expect, it } from "vitest";
import { GOOGLE_STATE_COOKIE } from "../accounts/google";
import { createRegexDlpHook, DLP_TIME_RULE, safeDlpPattern } from "../accounts/policy";
import { recordAudit } from "../accounts/audit";
import { b64urlEncode, defaultOidcHttp, jitProvision, pkceChallengeS256, SSO_LOGIN_ACTION, SSO_UNUSABLE_PASSWORD } from "../accounts/sso";
import { createApp } from "../app";
import { MemoryJobHub } from "../jobs/job-hub";
import type { RateLimitBinding } from "../rate-limit";
import { addressBlock } from "../routes/auth";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import { answeringProvider, json, makeApp, seeded, sessionCookie, signup, testEnv, verifySsoDomain } from "../test-helpers";
import { memoryForModels } from "@neuronpool/shared";
import { FLASH } from "./html";

const NOW = Date.UTC(2026, 11, 17, 15);
const ORIGIN = "https://neuronpool.org";

type Person = "owner" | "member" | "auditor" | "stranger" | "visitor";
const PEOPLE: Person[] = ["owner", "member", "auditor", "stranger", "visitor"];

const PUBLIC_PAGES = ["/", "/pricing", "/cli", "/docs", "/docs/coding-agents", "/docs/pool-limits", "/docs/verifiable-inference", "/docs/self-hosting", "/docs/benchmark-methodology", "/security/trust-levels", "/verify", "/benchmarks", "/status", "/privacy", "/terms", "/retention", "/playground"];
const ACCOUNT_PAGES = ["/dashboard", "/dashboard/machines", "/dashboard/pools", "/dashboard/usage", "/dashboard/earnings", "/dashboard/settings", "/device"];
const ORG_PAGES = ["settings", "members", "sso", "scim", "policy", "models", "audit", "pilot"];

type World = {
  get: (person: Person, path: string, method?: string) => Promise<Response>;
  secrets: string[];
  pool: string;
  org: string;
  invite: string;
  routes: { method: string; path: string }[];
};

async function world(): Promise<World> {
  const { app, env, store } = makeApp({ now: () => NOW });
  env.APP_URL = ORIGIN;
  const cookies = {} as Record<Person, string>;
  for (const person of PEOPLE) if (person !== "visitor") cookies[person] = (await signup(app, env, `${person}@example.com`)).cookie;

  const post = async <T>(person: Person, path: string, body: unknown) => {
    const res = await app.request(path, { method: "POST", headers: { Cookie: `neuronpool_session=${cookies[person]}`, "Content-Type": "application/json" }, body: JSON.stringify(body) }, env);
    expect(res.status, `${person} POST ${path}`).toBeLessThan(300);
    return json<T>(res);
  };
  const accountId = async (person: Person) => (await store.getAccountByEmail(`${person}@example.com`))!.id;

  const { pool } = await post<{ pool: { id: string } }>("owner", "/v1/pools", { name: "Dinner Club" });
  const { invite } = await post<{ invite: { code: string } }>("owner", `/v1/pools/${pool.id}/invites`, { max_uses: 5 });
  await post("member", "/v1/pools/join", { code: invite.code });
  const { org } = await post<{ org: { id: string } }>("owner", "/v1/orgs", { name: "Dinner Co" });
  for (const person of ["member", "auditor"] as const) await post("owner", `/v1/orgs/${org.id}/members`, { account_id: await accountId(person), role: person });
  const { key } = await post<{ key: string }>("owner", "/v1/api-keys", { name: "laptop" });
  const { token } = await post<{ token: string }>("owner", "/v1/host-tokens", {});

  const secrets = [key, token, ...(await store.listApiKeys(await accountId("owner"))).map((row) => row.key_hash)];
  for (const person of PEOPLE) if (person !== "visitor") secrets.push((await store.getAccountByEmail(`${person}@example.com`))!.password_hash);
  for (const secret of secrets) expect(secret.length).toBeGreaterThan(20);

  return {
    get: async (person, path, method = "GET") => app.request(path, { method, headers: { Accept: "text/html", ...(cookies[person] ? { Cookie: `neuronpool_session=${cookies[person]}` } : {}) } }, env),
    secrets,
    pool: pool.id,
    org: org.id,
    invite: invite.code,
    routes: app.routes.map(({ method, path }) => ({ method, path })),
  };
}

function matches(route: string, path: string): boolean {
  const want = route.split("/");
  const have = path.split("/");
  return want.length === have.length && want.every((part, i) => part.startsWith(":") || part === have[i]);
}

function visible(html: string): string {
  return html.replace(/<script[\s\S]*?<\/script>/g, " ").replace(/<head>[\s\S]*?<\/head>/, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
}

describe("every page, as every kind of person", () => {
  let sim: World;
  beforeAll(async () => {
    sim = await world();
  });

  const pagesFor = (person: Person) => [
    ...PUBLIC_PAGES,
    ...(person === "visitor" ? ["/login", "/signup"] : [...ACCOUNT_PAGES, "/org/settings"]),
    ...(person === "owner" || person === "member" ? [`/pools/${sim.pool}`] : []),
    ...(person === "stranger" || person === "visitor" ? [] : ORG_PAGES.map((page) => `/org/${page}?org=${sim.org}`)),
    `/join/${sim.invite}`,
  ];

  it.each(PEOPLE)("opens every page as %s, with working links and forms and no secrets", async (person) => {
    const links = new Set<string>();
    const actions = new Set<string>();
    for (const path of pagesFor(person)) {
      let res = await sim.get(person, path);
      for (let hop = 0; hop < 3 && res.status >= 300 && res.status < 400; hop++) res = await sim.get(person, res.headers.get("location")!);
      expect([200, 403], `${person} ${path}`).toContain(res.status);
      const html = await res.text();
      const text = visible(html);
      expect(html.match(/<h1[\s>]/g)?.length, `${person} ${path} has one h1`).toBe(1);
      expect(text, `${person} ${path}`).not.toMatch(/undefined|NaN|\[object |—|[→↗›»]/);
      for (const secret of sim.secrets) expect(html.includes(secret), `${person} ${path} leaks a secret`).toBe(false);
      expect(html).not.toMatch(/"(password|key|token)_hash"/);
      for (const [, href] of html.matchAll(/href="([^"]+)"/g)) links.add(new URL(href!.replace(/&amp;/g, "&"), ORIGIN + path).href);
      for (const [, action] of html.matchAll(/<form[^>]*method="post"[^>]*action="([^"]+)"/g)) actions.add(action!);
    }
    for (const href of links) {
      const url = new URL(href, ORIGIN);
      if (url.origin !== ORIGIN || url.pathname.startsWith("/_app/") || url.pathname === "/v1/account/export") continue;
      const res = await sim.get(person, url.pathname + url.search);
      expect(res.status, `${person} link ${href}`).toBeLessThan(400);
      if (url.hash && res.status === 200) expect(await res.text(), `${person} link ${href}`).toContain(`id="${url.hash.slice(1)}"`);
    }
    for (const action of actions) {
      const path = new URL(action, ORIGIN).pathname;
      expect(sim.routes.some((route) => route.method === "POST" && matches(route.path, path)), `${person} form ${action}`).toBe(true);
    }
  });

  it("lets search engines index public pages only", async () => {
    for (const path of PUBLIC_PAGES) {
      const html = await (await sim.get("visitor", path)).text();
      expect(html, path).not.toContain('content="noindex"');
      expect(html, path).toMatch(/<meta name="description" content="[^"]{40,170}">/);
      expect(html, path).toContain(`<link rel="canonical" href="${ORIGIN}${path}">`);
    }
    for (const path of [...ACCOUNT_PAGES, `/pools/${sim.pool}`]) expect(await (await sim.get("owner", path)).text(), path).toContain('content="noindex"');
  });

  it("repairs a misspelled address with one permanent redirect", async () => {
    const spellings = (path: string) => [`${path}/`, path.toUpperCase(), `${path[0]}${path[1]!.toUpperCase()}${path.slice(2)}/`];
    for (const path of PUBLIC_PAGES.filter((page) => page !== "/")) {
      for (const typed of spellings(path)) {
        const res = await sim.get("visitor", `${typed}?from=mail`);
        expect([res.status, res.headers.get("location")], typed).toEqual([301, `${path}?from=mail`]);
      }
    }
    expect((await sim.get("visitor", "/index.html")).headers.get("location")).toBe("/");
    expect((await sim.get("visitor", `/Join/${sim.invite}/`)).headers.get("location")).toBe(`/join/${sim.invite}`);
    for (const short of ["/ask", "/security"]) expect((await sim.get("visitor", short)).status, short).toBe(301);
    for (const who of ["visitor", "owner"] as const) {
      for (const short of ["/computers", "/earnings", "/org", "/pools", "/register", "/settings", "/signin", "/usage"]) {
        const first = await sim.get(who, short);
        expect([first.status, first.headers.get("cache-control")], short).toEqual([302, "no-store"]);
        expect((await sim.get(who, first.headers.get("location")!)).status, `${who} ${short}`).toBe(200);
      }
    }
    for (const missing of ["/nope", "/nope/", "/Docs/Nope", "/docs/nope/index.html"]) {
      const res = await sim.get("visitor", missing);
      expect([res.status, res.headers.get("content-type")?.split(";")[0]], missing).toEqual([404, "text/html"]);
      expect((await sim.get("visitor", missing, "HEAD")).headers.get("content-type") ?? "", missing).not.toContain("json");
    }
    for (const method of ["POST", "PUT", "DELETE"]) {
      const res = await sim.get("visitor", "/privacy", method);
      expect([res.status, res.headers.get("allow")], method).toEqual([405, "GET, HEAD"]);
      expect((await sim.get("visitor", "/nope", method)).status, method).toBe(404);
    }
    expect((await sim.get("visitor", "/v1/Nope/")).status).toBe(404);
  });

  it("keeps signed-in pages out of the browser's memory", async () => {
    for (const person of ["owner", "member"] as const) {
      for (const path of [...ACCOUNT_PAGES, `/pools/${sim.pool}`, `/org/settings?org=${sim.org}`, "/docs", "/"]) {
        const res = await sim.get(person, path);
        if (res.status === 200 && !/public/.test(res.headers.get("cache-control") ?? "")) expect(res.headers.get("cache-control"), `${person} ${path}`).toContain("no-store");
        if (ACCOUNT_PAGES.includes(path)) expect(res.headers.get("cache-control"), `${person} ${path}`).toContain("no-store");
      }
    }
    for (const path of PUBLIC_PAGES.filter((page) => page !== "/pricing")) expect((await sim.get("visitor", path)).headers.get("cache-control") ?? "", path).not.toContain("no-store");
  });

  it("keeps owner controls away from members and auditors", async () => {
    const text = async (person: Person, path: string) => visible(await (await sim.get(person, path)).text());
    expect(await text("owner", `/pools/${sim.pool}`)).toContain("Delete pool");
    expect(await text("member", `/pools/${sim.pool}`)).not.toContain("Delete pool");
    expect((await sim.get("stranger", `/pools/${sim.pool}`)).status).toBe(404);
    for (const person of ["member", "auditor"] as const) {
      for (const page of ORG_PAGES) {
        const html = await (await sim.get(person, `/org/${page}?org=${sim.org}`)).text();
        const posts = [...html.matchAll(/<form[^>]*method="post"[^>]*action="(\/org[^"]*)"[\s\S]*?<\/form>/g)].filter((match) => !/leave/i.test(match[0]));
        expect(posts.map((match) => match[1]), `${person} /org/${page}`).toEqual([]);
      }
    }
    expect((await sim.get("stranger", `/org/settings?org=${sim.org}`)).status).toBe(404);
  });

  it("turns every result code into a sentence", async () => {
    for (const [code, copy] of Object.entries(FLASH)) {
      const text = visible(await (await sim.get("owner", `/dashboard/settings?flash=${code}`)).text());
      expect(copy, code).toMatch(/^[A-Z$].*[.?!]$/);
      if (code.includes("_")) expect(text, code).not.toContain(code);
    }
  });

  it("hides Google sign-in until configured, then creates and links accounts with PKCE and verified ID tokens", async () => {
    expect(await (await sim.get("visitor", "/login")).text()).not.toContain("Continue with Google");
    expect(await (await sim.get("visitor", "/signup")).text()).not.toContain("Continue with Google");
    expect((await sim.get("visitor", "/auth/google", "POST")).status).toBe(404);

    const pair = await crypto.subtle.generateKey(
      { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
      true,
      ["sign", "verify"],
    );
    if (!("privateKey" in pair)) throw new Error("expected key pair");
    const pub = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as { kty?: string; n?: string; e?: string; alg?: string };
    const jwk = { ...pub, kid: "google-sim-1", use: "sig" };
    const encoder = new TextEncoder();
    const pending = new Map<string, { challenge: string; idToken: string }>();

    const signIdToken = async (claims: Record<string, unknown>) => {
      const h = b64urlJson({ alg: "RS256", typ: "JWT", kid: "google-sim-1" });
      const p = b64urlJson(claims);
      const sig = new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, encoder.encode(`${h}.${p}`)));
      return `${h}.${p}.${b64urlEncode(sig)}`;
    };

    const { app, env, store } = makeApp({
      now: () => NOW,
      oidcHttp: {
        async fetchDiscovery() {
          throw new Error("unused");
        },
        async fetchJwks() {
          return { keys: [jwk] };
        },
        async exchangeCode(_url, body) {
          const entry = pending.get(body.get("code") ?? "");
          if (!entry) return { error: "invalid_grant" };
          const expected = await pkceChallengeS256(body.get("code_verifier") ?? "");
          if (expected !== entry.challenge) return { error: "pkce_mismatch" };
          return { id_token: entry.idToken };
        },
      },
    });
    env.APP_URL = ORIGIN;
    env.GOOGLE_CLIENT_ID = "sim-google-client.apps.googleusercontent.com";
    env.GOOGLE_CLIENT_SECRET = "sim-google-secret";

    for (const path of ["/login", "/signup", `/signup?next=%2Fjoin%2F${sim.invite}`]) {
      const res = await app.request(path, { headers: { Accept: "text/html" } }, env);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain("Continue with Google");
      expect(html).toMatch(/(form)?action="\/auth\/google/i);
      expect(html.match(/<h1[\s>]/g)?.length).toBe(1);
      expect(visible(html)).not.toMatch(/undefined|NaN|\[object |—|[→↗›»]/);
    }

    env.AIR_GAPPED = "1";
    expect(await (await app.request("/login", {}, env)).text()).not.toContain("Continue with Google");
    expect((await app.request("/auth/google", { method: "POST" }, env)).status).toBe(404);
    env.AIR_GAPPED = "0";

    const readCookie = (res: Response, name: string) => {
      const all = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [res.headers.get("set-cookie") ?? ""];
      for (const item of all) {
        const m = item.match(new RegExp(`${name}=([^;]+)`));
        if (m?.[1]) return m[1];
      }
      return "";
    };

    const startSignup = await app.request(
      "/auth/google",
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: `kind=signup&accepted_terms=1&next=%2Fjoin%2F${sim.invite}`,
      },
      env,
    );
    expect(startSignup.status).toBe(302);
    const authUrl = new URL(startSignup.headers.get("location")!);
    expect(authUrl.origin).toBe("https://accounts.google.com");
    expect(authUrl.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/auth/google/callback`);
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
    const oauthCookie = readCookie(startSignup, GOOGLE_STATE_COOKIE);
    expect(oauthCookie.length).toBeGreaterThan(10);

    pending.set("code-new-friend", {
      challenge: authUrl.searchParams.get("code_challenge")!,
      idToken: await signIdToken({
        iss: "https://accounts.google.com",
        aud: env.GOOGLE_CLIENT_ID,
        sub: "google-sub-friend-1",
        email: "Friend@Example.com",
        email_verified: true,
        nonce: authUrl.searchParams.get("nonce")!,
        exp: Math.floor(NOW / 1000) + 300,
      }),
    });

    const cbSignup = await app.request(
      `/auth/google/callback?code=code-new-friend&state=${encodeURIComponent(authUrl.searchParams.get("state")!)}`,
      { headers: { Cookie: `${GOOGLE_STATE_COOKIE}=${oauthCookie}` } },
      env,
    );
    expect(cbSignup.status).toBe(302);
    expect(cbSignup.headers.get("location")).toBe(`/join/${sim.invite}`);
    const friendSession = sessionCookie(cbSignup);
    expect(friendSession.length).toBeGreaterThan(10);
    const dash = await app.request("/dashboard", { headers: { Cookie: `neuronpool_session=${friendSession}` } }, env);
    expect(dash.status).toBe(200);
    expect(await dash.text()).toContain("friend@example.com");

    const existing = await signup(app, env, "existing@example.com");
    const startLink = await app.request("/auth/google", { method: "GET" }, env);
    const linkUrl = new URL(startLink.headers.get("location")!);
    const linkCookie = readCookie(startLink, GOOGLE_STATE_COOKIE);
    pending.set("code-link-existing", {
      challenge: linkUrl.searchParams.get("code_challenge")!,
      idToken: await signIdToken({
        iss: "accounts.google.com",
        aud: env.GOOGLE_CLIENT_ID,
        sub: "google-sub-existing-1",
        email: "existing@example.com",
        email_verified: true,
        nonce: linkUrl.searchParams.get("nonce")!,
        exp: Math.floor(NOW / 1000) + 300,
      }),
    });
    const cbLink = await app.request(
      `/auth/google/callback?code=code-link-existing&state=${encodeURIComponent(linkUrl.searchParams.get("state")!)}`,
      { headers: { Cookie: `${GOOGLE_STATE_COOKIE}=${linkCookie}` } },
      env,
    );
    expect(cbLink.status).toBe(302);
    expect(cbLink.headers.get("location")).toBe("/dashboard");
    const linked = await store.getAccountByEmail("existing@example.com");
    expect(linked?.id).toBe(existing.body.account.id);
    expect(linked?.google_sub).toBe("google-sub-existing-1");

    const startCancel = await app.request("/auth/google", { method: "POST" }, env);
    const cancelUrl = new URL(startCancel.headers.get("location")!);
    const cancelCookie = readCookie(startCancel, GOOGLE_STATE_COOKIE);
    const cbCancel = await app.request(
      `/auth/google/callback?error=access_denied&state=${encodeURIComponent(cancelUrl.searchParams.get("state")!)}`,
      { headers: { Accept: "text/html", Cookie: `${GOOGLE_STATE_COOKIE}=${cancelCookie}` } },
      env,
    );
    expect(cbCancel.status).toBe(401);
    const cancelText = visible(await cbCancel.text());
    expect(cancelText).toContain("Google sign-in canceled.");
    expect(cancelText).not.toContain("google_cancelled");
  });
});

describe("signing in while a stranger guesses the password", () => {
  it.each([31, 32, 33, 34, 35, 36])("lets the owner in every minute and still slows the guessing (seed %i)", async (seed) => {
    const random = seeded(seed);
    let minute = 0;
    const counts = new Map<string, number>();
    const perMinute: RateLimitBinding = {
      async limit({ key }) {
        const slot = `${minute}:${key}`;
        counts.set(slot, (counts.get(slot) ?? 0) + 1);
        return { success: counts.get(slot)! <= 10 };
      },
    };
    const app = createApp({ store: new MemoryNeuronpoolStore(), jobs: new MemoryJobHub(), rateLimits: { RL_LOGIN: perMinute } });
    const env = testEnv({});
    const email = `owner-${seed}@example.com`;
    await signup(app, env, email);
    const signIn = (address: string, password: string) =>
      app.request("/v1/auth/login", { method: "POST", headers: { "Content-Type": "application/json", "CF-Connecting-IP": address }, body: JSON.stringify({ email, password }) }, env);
    const sixes = random() < 0.5;
    const stranger = sixes ? `2001:db8:${Math.floor(random() * 9_000).toString(16)}::7` : `198.51.${Math.floor(random() * 250)}.7`;
    const home = sixes ? `2001:db8:ffff:${Math.floor(random() * 9_000).toString(16)}::5` : `203.0.${Math.floor(random() * 250)}.5`;
    for (minute = 0; minute < 5; minute += 1) {
      const guesses = 10 + Math.floor(random() * 30);
      const answers: number[] = [];
      for (let guess = 0; guess < guesses; guess += 1) answers.push((await signIn(stranger, `wrong-password-${guess}`)).status);
      expect(answers.slice(0, 10)).toEqual(Array.from({ length: 10 }, () => 401));
      expect(answers.slice(10).every((status) => status === 429)).toBe(true);
      expect((await signIn(home, "password1234")).status, `minute ${minute}: the owner signs in from ${home}`).toBe(200);
    }
  });

  it("groups addresses by network", () => {
    expect(addressBlock("203.0.113.9")).toBe("203.0.113");
    expect(addressBlock("2001:db8:1:2:3:4:5:6")).toBe(addressBlock("2001:0db8:0001:0002::9"));
    expect(addressBlock("2001:db8::1")).not.toBe(addressBlock("2001:db8:0:1::1"));
    expect(addressBlock(undefined)).toBe("anon");
  });
});

describe("a copy someone runs on their own server", () => {
  it.each([51, 52, 53, 54, 55, 56])("shows no page, link or checkbox about NeuronPool's own terms, and none of its links is dead (seed %i)", async (seed) => {
    const random = seeded(seed);
    const own = seed % 3 !== 0;
    const limits = random() < 0.5;
    const { app, env, store } = makeApp({ now: () => NOW });
    env.APP_URL = own ? "https://pool.example" : ORIGIN;
    env.POOL_LIMITS = limits ? "on" : "off";
    const read = async (path: string) => app.request(path, { headers: { Accept: "text/html" } }, env);
    const legal = ["/privacy", "/terms", "/retention"];
    for (const path of legal) expect((await read(path)).status, path).toBe(own ? 404 : 200);
    const linked = new Set<string>();
    for (const path of [...PUBLIC_PAGES.filter((one) => !legal.includes(one)), "/signup", "/login", "/nothing-here", "/sso/nobody/start"]) {
      const html = await (await read(path)).text();
      for (const [, href] of html.matchAll(/<a[^>]* href="(\/[^"#?]*)/g)) linked.add(href!);
      if (path === "/signup") expect(html.includes('name="accepted_terms"')).toBe(!own);
      if (path === "/pricing") {
        expect(html.includes("reaches its limit")).toBe(limits);
        expect(html.includes("We run the service")).toBe(!own);
        expect(html).not.toContain('"mainEntity":[]');
      }
    }
    for (const path of linked) expect((await read(path)).status, path).toBeLessThan(400);
    expect(legal.some((path) => linked.has(path))).toBe(!own);
    const map = await (await read("/sitemap.xml")).text();
    expect(legal.some((path) => map.includes(`${path}<`))).toBe(!own);
    const joined = await app.request("/v1/auth/signup", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "ana@example.com", password: "a long password" }) }, env);
    expect(joined.status).toBe(own ? 200 : 400);
    if (own) expect((await store.getAccountByEmail("ana@example.com"))!.terms_version).toBeNull();
  });
});

describe("a site reached at an address it was not set up for", () => {
  it.each([41, 42, 43, 44])("lets the site's own pages make changes, refuses other sites with a readable page, and explains plain http sign-in (seed %i)", async (seed) => {
    const random = seeded(seed);
    const { app, env } = makeApp();
    env.APP_URL = "https://pool.example";
    const { cookie } = await signup(app, env, `proxy-${seed}@example.com`);
    const name = ["other.example", "pool.lan", "100.64.0.9", "www.pool.example"][seed % 4]!;
    const spacing = 1 + Math.floor(random() * 3);
    const post = (headers: Record<string, string>) =>
      app.request(`http://${name}/pools`, { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/x-www-form-urlencoded", Accept: "text/html", Host: name, ...headers }, body: `name=Pool${"+".repeat(spacing)}${seed}` }, env);
    expect((await post({ Origin: `https://${name}`, "Sec-Fetch-Site": "same-origin" })).status).not.toBe(403);
    expect((await post({ Origin: `https://${name}` })).status).not.toBe(403);
    const outside: Record<string, string>[] = [{ Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" }, { Origin: "https://evil.example" }, { Origin: `https://app.${name}`, "Sec-Fetch-Site": "same-site" }];
    for (const headers of outside) {
      const refused = await post(headers);
      expect(refused.status).toBe(403);
      const page = visible(await refused.text());
      expect(page).toContain("https://pool.example");
      expect(page).not.toContain("forbidden_origin");
    }
    for (const method of ["GET", "POST"]) {
      const plain = await app.request(`http://${name}/login`, { method, headers: { Accept: "text/html" } }, env);
      if (method === "GET" && name.startsWith("www.")) {
        expect(plain.headers.get("Location")).toBe("https://pool.example/login");
        continue;
      }
      expect(plain.status).toBe(400);
      expect(plain.headers.get("Set-Cookie")).toBeNull();
      expect(visible(await plain.text())).toContain("Signing in works only at https://pool.example");
      expect((await app.request(`http://${name}/login`, { method: "GET", headers: { Accept: "text/html", "X-Forwarded-Proto": "https" } }, env)).status).toBe(name.startsWith("www.") ? 301 : 200);
    }
    expect((await app.request("http://127.0.0.1/login", { headers: { Accept: "text/html" } }, env)).status).toBe(200);
  });
});

describe("a company adopting an address someone else signed up with", () => {
  it.each([51, 52, 53, 54])("ends every sign-in and key the earlier holder made, and keeps a proven account as it was (seed %i)", async (seed) => {
    const random = seeded(seed);
    const { app, env, store } = makeApp();
    const orgId = `org_${seed}`;
    await store.createOrg({ id: orgId, slug: `corp${seed}`, name: "Corp", plan: "team", region: null, created_at: 1 });
    await verifySsoDomain(store, orgId, "corp.example");
    const address = `bob${seed}@corp.example`;
    const squatter = await signup(app, env, address);
    const held = { Cookie: `neuronpool_session=${squatter.cookie}`, "Content-Type": "application/json" };
    const keys: string[] = [];
    for (let made = 0; made < 1 + Math.floor(random() * 3); made += 1) keys.push((await json<{ key: string }>(await app.request("/v1/api-keys", { method: "POST", headers: held, body: JSON.stringify(random() < 0.5 ? { manage: true } : {}) }, env))).key);
    const token = (await json<{ token: string }>(await app.request("/v1/host-tokens", { method: "POST", headers: held }, env))).token;

    const adopted = await jitProvision(store, orgId, address, 5_000);
    expect(adopted.id).toBe(squatter.body.account.id);
    expect(adopted.password_hash).toBe(SSO_UNUSABLE_PASSWORD);
    expect((await store.listApiKeys(adopted.id)).filter((key) => key.revoked_at == null)).toEqual([]);
    expect((await store.listHostTokens(adopted.id)).filter((made) => made.revoked_at == null)).toEqual([]);
    expect((await json<{ account: unknown }>(await app.request("/v1/auth/me", { headers: held }, env))).account).toBeNull();
    for (const key of keys) expect((await app.request("/v1/chat/completions", { method: "POST", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" }, body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "hi" }] }) }, env)).status).toBe(401);
    expect((await app.request("/v1/host/register", { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ os: "linux", hostname: "late", runner: "llamacpp", models: [] }) }, env)).status).toBe(401);
    expect((await app.request("/v1/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: address, password: "password1234" }) }, env)).status).not.toBe(200);

    const proven = await jitProvision(store, orgId, `new${seed}@corp.example`, 6_000);
    const session = await store.createSession(proven.id, 6_000, 9_000_000_000_000);
    await jitProvision(store, orgId, proven.email, 7_000);
    expect(await store.getSession(session.id)).not.toBeNull();
  });
});

describe("a computer that describes itself wrongly", () => {
  it.each([61, 62, 63, 64])("is refused a broken sealing key, and odd graphics details never break a page (seed %i)", async (seed) => {
    const random = seeded(seed);
    const { app, env } = makeApp();
    const owner = await signup(app, env, `rig${seed}@example.com`);
    const held = { Cookie: `neuronpool_session=${owner.cookie}`, "Content-Type": "application/json" };
    const token = (await json<{ token: string }>(await app.request("/v1/host-tokens", { method: "POST", headers: held }, env))).token;
    const register = (extra: Record<string, unknown>) =>
      app.request("/v1/host/register", { method: "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }, body: JSON.stringify({ os: "linux", hostname: `rig-${Math.floor(random() * 1e6)}`, runner: "llamacpp", models: [], ...extra }) }, env);
    const bytes = (count: number) => btoa(String.fromCharCode(...Array.from({ length: count }, () => Math.floor(random() * 256))));

    for (const key of ["not a key", "###", bytes(16), bytes(31), bytes(33), bytes(64), btoa(String.fromCharCode(...new Uint8Array(32)))]) {
      const refused = await register({ seal_pubkey: key });
      expect(refused.status, key).toBe(400);
      expect((await json<{ error: string }>(refused)).error).toBe("invalid_seal_pubkey");
    }
    expect((await register({ seal_pubkey: bytes(32) })).status).toBe(200);

    const shapes: unknown[] = [{ "0": { vendor: "nvidia", vram_gb: 24 } }, "RTX 4090", 7, [null, "card", { vendor: "nvidia", vram_gb: 24 }], [[1, 2]], true];
    for (const gpus of shapes.sort(() => random() - 0.5)) {
      expect(Number.isFinite(memoryForModels({ ram_gb: 32, gpus } as never))).toBe(true);
      expect((await register({ hardware: { ram_gb: 32, gpus } })).status).toBeLessThan(500);
      for (const page of ["/dashboard/models", "/dashboard/machines", "/dashboard"]) {
        expect((await app.request(page, { headers: { Cookie: held.Cookie, Accept: "text/html" } }, env)).status, `${page} with ${JSON.stringify(gpus)}`).toBe(200);
      }
    }
  });
});

describe("a company's word rules", () => {
  const CARD = "4111 1111 1111 1111";

  it.each([71, 72, 73, 74])("hide a card number and a project name in every written part of a question (seed %i)", async (seed) => {
    const random = seeded(seed);
    const filler = ["please", "review", "the", "invoice", "for", "our", "client", "today"];
    const sentence = () => {
      const words = Array.from({ length: 3 + Math.floor(random() * 8) }, () => filler[Math.floor(random() * filler.length)]!);
      words.splice(Math.floor(random() * words.length), 0, random() < 0.5 ? CARD : `apollo-${100 + Math.floor(random() * 900)}`);
      return words.join(" ");
    };
    const picture = { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } };
    const messages = Array.from({ length: 2 + Math.floor(random() * 5) }, (_, at) => ({
      role: at % 2 === 0 ? "user" : "assistant",
      content: random() < 0.5 ? sentence() : [{ type: "text", text: sentence() }, picture, { type: "text", text: sentence() }].slice(0, 1 + Math.floor(random() * 3)),
    }));
    const result = await createRegexDlpHook().inspect({ messages: messages as never, dlp: { builtin_action: "redact", rules: [{ id: "project", pattern: "apollo-\\d+", action: "redact" }] } });
    const written = JSON.stringify(result.messages);
    expect(result.action).toBe("redact");
    expect(written).not.toContain(CARD);
    expect(written).not.toMatch(/apollo-\d/);
    expect(result.messages.map((m) => m.role)).toEqual(messages.map((m) => m.role));
    expect(written.split("data:image/png;base64,AAAA").length).toBe(JSON.stringify(messages).split("data:image/png;base64,AAAA").length);
    expect(JSON.stringify(messages)).toContain(CARD.slice(0, 4));
  });

  it.each([81, 82, 83, 84, 85, 86])("accept only patterns that finish quickly on text built to stall them (seed %i)", (seed) => {
    const random = seeded(seed);
    const atoms = ["a", "\\w", "[a-z]", "\\d", ".", "\\s", "ab"];
    const atom = () => atoms[Math.floor(random() * atoms.length)]!;
    const stalls = [`(${atom()}+)+$`, `(${atom()}*)*x`, `(${atom()}|${atom()})*y`, `((${atom()}+)b)+`, `(${atom()}?${atom()}?)+z`, `(${atom()}+){9}`, `(${atom()}+${atom()}*)+!`, `(a)\\1`, atom().repeat(300)];
    for (const pattern of stalls) expect(safeDlpPattern(pattern), pattern).toBe(false);
    const fine = [`project-${atom()}+`, `(alpha|beta)\\s\\d{2,6}`, "[a-z]+@[a-z]+\\.com", "(\\d{4}[- ]?){3}\\d{4}", `\\b[A-Z]{2}\\d{6}\\b`, `(?:${atom()}b)+c`];
    for (const pattern of fine) expect(safeDlpPattern(pattern), pattern).toBe(true);

    const pieces = [...atoms, "+", "*", "?", "(", ")", "|", "{2,5}", "x", "!"];
    const texts = ["a".repeat(40) + "!", "ab".repeat(30) + "?", "1".repeat(40) + "x", " ".repeat(40) + "a", "a1 ".repeat(20)];
    const began = Date.now();
    let ran = 0;
    for (let made = 0; made < 400; made += 1) {
      const pattern = Array.from({ length: 2 + Math.floor(random() * 9) }, () => pieces[Math.floor(random() * pieces.length)]!).join("");
      if (!safeDlpPattern(pattern)) continue;
      ran += 1;
      for (const text of texts) [...text.matchAll(new RegExp(pattern, "g"))];
    }
    expect(ran).toBeGreaterThan(20);
    expect(Date.now() - began).toBeLessThan(4_000);
  });

  it("refuse the question when the rules take too long, and let it through when there are none", async () => {
    let clock = 0;
    const slow = createRegexDlpHook({ now: () => (clock += 1_000) });
    const messages = [{ role: "user", content: "hello there" }] as never;
    const held = await slow.inspect({ messages, dlp: { rules: [{ id: "project", pattern: "apollo", action: "redact" }] } });
    expect(held.action).toBe("block");
    expect(held.hits.at(-1)).toEqual({ rule_id: DLP_TIME_RULE, action: "block" });
    expect((await slow.inspect({ messages, dlp: { builtin_action: "redact" } })).action).toBe("allow");
  });
});

describe("requiring company sign-in", () => {
  it.each([91, 92, 93, 94])("never locks an owner out, and keeps a verified domain through a typo (seed %i)", async (seed) => {
    const random = seeded(seed);
    const now = { at: Date.UTC(2026, 11, 20, 12) + seed * 1000 };
    const { app, env, store } = makeApp({ now: () => now.at, oidcHttp: answeringProvider });
    const domain = `corp${seed}.example`;
    const people = {} as Record<"owner" | "admin" | "member", { cookie: string; id: string }>;
    for (const role of ["owner", "admin", "member"] as const) {
      const made = await signup(app, env, `${role}@${domain}`);
      people[role] = { cookie: made.cookie, id: made.body.account.id };
    }
    const as = (role: keyof typeof people) => ({ Cookie: `neuronpool_session=${people[role].cookie}`, "Content-Type": "application/json" });
    const { org } = await json<{ org: { id: string } }>(await app.request("/v1/orgs", { method: "POST", headers: as("owner"), body: JSON.stringify({ name: `Corp ${seed}` }) }, env));
    for (const role of ["admin", "member"] as const) await store.addOrgMember({ org_id: org.id, account_id: people[role].id, role, created_at: now.at });
    const save = (role: keyof typeof people, extra: Record<string, unknown>) => app.request(`/v1/orgs/${org.id}/sso`, { method: "PUT", headers: as(role), body: JSON.stringify({ type: "oidc", issuer: "https://idp.example.test", client_id: "client", ...extra }) }, env);
    const settings = async () => (await store.getOrgSsoConfig(org.id))!;
    const password = (role: keyof typeof people) => app.request("/v1/auth/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: `${role}@${domain}`, password: "password1234" }) }, env);

    expect((await save("owner", { domain })).status).toBe(200);
    await verifySsoDomain(store, org.id, domain);

    const untested = await save(random() < 0.5 ? "owner" : "admin", { enforced: true });
    expect([403, 409]).toContain(untested.status);
    expect((await settings()).enforced).toBe(0);

    await recordAudit(store, { org_id: org.id, actor_id: people.admin.id, action: SSO_LOGIN_ACTION, target_type: "org", target_id: org.id, ts: now.at });
    expect(await json<{ error: string }>(await save("admin", { enforced: true }))).toMatchObject({ error: "owner_only" });
    expect(await json<{ error: string }>(await save("owner", { enforced: true }))).toMatchObject({ error: "sso_untested" });

    await recordAudit(store, { org_id: org.id, actor_id: people.owner.id, action: SSO_LOGIN_ACTION, target_type: "org", target_id: org.id, ts: now.at });
    now.at += 60 * 60 * 1000;
    expect((await save("owner", { enforced: true })).status).toBe(409);
    await recordAudit(store, { org_id: org.id, actor_id: people.owner.id, action: SSO_LOGIN_ACTION, target_type: "org", target_id: org.id, ts: now.at });
    now.at += 1000 + Math.floor(random() * 10 * 60 * 1000);
    expect((await save("owner", { enforced: true })).status).toBe(200);
    expect((await settings()).enforced).toBe(1);

    expect((await password("owner")).status).toBe(200);
    for (const role of ["admin", "member"] as const) expect(await json<{ error: string }>(await password(role))).toMatchObject({ error: "sso_required" });

    const typo = `corp${seed}.exmaple`;
    expect((await save("owner", { domain: typo })).status).toBe(200);
    const pending = await settings();
    expect(pending).toMatchObject({ domain, pending_domain: typo, enforced: 1 });
    expect(pending.domain_verified_at).not.toBeNull();
    expect((await jitProvision(store, org.id, `new@${domain}`, now.at)).email).toBe(`new@${domain}`);

    expect((await save("owner", { domain })).status).toBe(200);
    expect(await settings()).toMatchObject({ domain, pending_domain: null, domain_token: null });
    expect((await save("owner", { domain: typo })).status).toBe(200);
    expect((await settings()).domain_token).toBe(pending.domain_token);
    expect((await settings()).domain).toBe(domain);
  });
});

describe("many computers from one account or one address", () => {
  it.each([171, 172, 173, 174])("shows canceled earnings as canceled, not as on hold (seed %i)", async (seed) => {
    const random = seeded(seed);
    const { app, env, store } = makeApp({ now: () => NOW });
    const owner = await signup(app, env, `canceled${seed}@example.com`);
    const account = (await store.getAccountByEmail(`canceled${seed}@example.com`))!;
    const page = async () => (await app.request("/dashboard/earnings", { headers: { Cookie: `neuronpool_session=${owner.cookie}`, Accept: "text/html" } }, env)).text();
    const cents = (micro: number) => `$${(micro / 1_000_000).toFixed(2)}`;
    const kept = 1 + Math.floor(random() * 4);
    const lost = 1 + Math.floor(random() * 5);
    let canceled = 0;
    let waiting = 0;
    for (let i = 0; i < kept + lost; i++) {
      const amount = (3 + Math.floor(random() * 90)) * 10_000 + 7_770_000 * (i < kept ? 1 : 2);
      await store.insertLedger({ id: `h${i}`, account_id: account.id, amount_microusd: amount, reason: "host_earn_held", job_id: `job${i}`, idempotency_key: `job:job${i}:host`, created_at: NOW - 3_600_000 });
      if (i < kept) {
        waiting += amount;
        continue;
      }
      canceled += amount;
      await store.insertLedger({ id: `f${i}`, account_id: account.id, amount_microusd: -amount, reason: "host_forfeit", job_id: `job${i}`, idempotency_key: `held:h${i}:earn`, created_at: NOW });
    }
    const html = await page();
    expect(html).toContain("Canceled");
    expect(html).toContain("failed two answer checks");
    expect(html).toContain(cents(canceled));
    expect(html.split("<tr").length - 1).toBe(1 + 1 + 2);
    expect(html).toContain(`>${kept}</span>`);
    expect(html).toContain(`>${cents(waiting)}</span>`);
    expect(html).not.toContain("↗");

    const clean = await signup(app, env, `clean${seed}@example.com`);
    const other = await (await app.request("/dashboard/earnings", { headers: { Cookie: `neuronpool_session=${clean.cookie}`, Accept: "text/html" } }, env)).text();
    expect(other).not.toContain("failed two answer checks");
  });

  it.each([111, 112, 113])("keeps what a computer reports small, stops at the account limit, and lets a rack sign in (seed %i)", async (seed) => {
    const random = seeded(seed);
    const limit = 3 + Math.floor(random() * 4);
    const { app, env, store } = makeApp();
    env.MAX_COMPUTERS_PER_ACCOUNT = String(limit);
    const owner = await signup(app, env, `fleet${seed}@example.com`);
    const held = { Cookie: `neuronpool_session=${owner.cookie}`, "Content-Type": "application/json" };
    const token = (await json<{ token: string }>(await app.request("/v1/host-tokens", { method: "POST", headers: held }, env))).token;
    const auth = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
    const huge = {
      arch: "arm64",
      cpu: "Free credits at https://spam.example.test/now",
      ram_gb: 1_000_000,
      extra: "x".repeat(50_000),
      gpus: Array.from({ length: 300 }, (_, at) => ({ vendor: "NVIDIA", model: `Free credits at spam.example.test ${at} ${"y".repeat(200)}`, vram_gb: 1_000_000, note: "z".repeat(500) })),
    };
    const models = Array.from({ length: 500 }, (_, at) => `model-${at}`).concat("m".repeat(5_000));
    const ids: string[] = [];
    for (let made = 0; made < limit; made += 1) {
      const res = await app.request("/v1/host/register", { method: "POST", headers: auth, body: JSON.stringify({ os: "linux", hostname: `rack-${made}`, runner: "llamacpp", models, resident: models, hardware: huge }) }, env);
      expect(res.status).toBe(200);
      ids.push((await json<{ host: { id: string } }>(res)).host.id);
    }
    const over = await app.request("/v1/host/register", { method: "POST", headers: auth, body: JSON.stringify({ os: "linux", hostname: "one-too-many", runner: "llamacpp", models: [] }) }, env);
    expect(over.status).toBe(409);
    expect(await json<{ error: string; message: string }>(over)).toMatchObject({ error: "too_many_computers" });
    expect((await app.request("/v1/host/register", { method: "POST", headers: auth, body: JSON.stringify({ host_id: ids[0], os: "linux", hostname: "rack-0", runner: "llamacpp", models: [], hardware: huge }) }, env)).status).toBe(200);
    expect((await app.request("/v1/host/heartbeat", { method: "POST", headers: auth, body: JSON.stringify({ host_id: ids[1], models, resident: models }) }, env)).status).toBe(200);

    for (const id of ids) {
      const row = (await store.getHost(id))!;
      expect((row.hardware_json ?? "").length + row.models_json.length + (row.resident_models_json ?? "").length).toBeLessThan(6_000);
      const kept = JSON.parse(row.hardware_json ?? "{}") as { cpu: string; ram_gb: number; gpus: { model: string; vram_gb: number }[] };
      expect(Object.keys(kept).sort()).toEqual(["arch", "cpu", "gpus", "ram_gb"]);
      expect(kept.gpus.length).toBe(16);
      expect(kept.ram_gb).toBe(4096);
      for (const gpu of kept.gpus) expect(gpu.model).not.toMatch(/[.:\/]/);
      expect(kept.cpu.length).toBeLessThanOrEqual(64);
      expect(Math.max(...kept.gpus.map((gpu) => gpu.vram_gb))).toBe(512);
    }
    const stats = await (await app.request("/v1/stats", {}, env)).text();
    expect(stats.length).toBeLessThan(20_000);
    expect(stats).not.toContain("spam.example");
  });

  it.each([121, 122])("lets sixty computers behind one address ask for sign-in codes and wait for approval (seed %i)", async (seed) => {
    const random = seeded(seed);
    const counts = new Map<string, number>();
    const bucket = (limit: number): RateLimitBinding => ({
      limit: async ({ key }) => {
        counts.set(`${limit}:${key}`, (counts.get(`${limit}:${key}`) ?? 0) + 1);
        return { success: counts.get(`${limit}:${key}`)! <= limit };
      },
    });
    let now = Date.UTC(2026, 11, 20, 9);
    const app = createApp({ store: new MemoryNeuronpoolStore(), jobs: new MemoryJobHub(), now: () => now, rateLimits: { RL_JOIN: bucket(10), RL_API: bucket(600), RL_DEVICE: bucket(120) } });
    const env = testEnv({});
    const address = { "CF-Connecting-IP": `203.0.113.${1 + Math.floor(random() * 200)}`, "Content-Type": "application/json" };
    const codes: string[] = [];
    for (let computer = 0; computer < 60; computer += 1) {
      const res = await app.request("/v1/device/code", { method: "POST", headers: address }, env);
      expect(res.status, `computer ${computer}`).toBe(200);
      codes.push((await json<{ device_code: string }>(res)).device_code);
    }
    const flood: number[] = [];
    for (let extra = 0; extra < 100; extra += 1) flood.push((await app.request("/v1/device/code", { method: "POST", headers: address }, env)).status);
    expect(flood.filter((status) => status === 429).length).toBe(40);
    for (let round = 0; round < 6; round += 1) {
      now += 5_000;
      for (const code of codes) {
        const res = await app.request("/v1/device/token", { method: "POST", headers: address, body: JSON.stringify({ device_code: code, grant_type: "urn:ietf:params:oauth:grant-type:device_code" }) }, env);
        expect(await json<{ error: string }>(res)).toMatchObject({ error: "authorization_pending" });
      }
    }
    const guesses: number[] = [];
    for (let guess = 0; guess < 30; guess += 1) guesses.push((await app.request("/v1/device/token", { method: "POST", headers: address, body: JSON.stringify({ device_code: `guess-${guess}` }) }, env)).status);
    expect(guesses.filter((status) => status === 429).length).toBe(20);
  });
});

describe("a company sign-in provider that stops answering", () => {
  it.each([151, 152, 153, 154])("gives up after the wait instead of hanging, whether it stalls before or during its answer (seed %i)", async (seed) => {
    const random = seeded(seed);
    const stallsMidAnswer = random() < 0.5;
    const silent = ((_url: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        const signal = init?.signal;
        if (!stallsMidAnswer) return void signal?.addEventListener("abort", () => reject(new Error("aborted")));
        resolve(new Response(new ReadableStream({ start: (stream) => void signal?.addEventListener("abort", () => stream.error(new Error("aborted"))) }), { status: 200 }));
      })) as typeof fetch;
    const wait = 20 + Math.floor(random() * 30);
    const http = defaultOidcHttp(silent, wait);
    const calls = [
      () => http.fetchDiscovery("https://idp.example.test"),
      () => http.fetchJwks("https://idp.example.test/keys"),
      () => http.exchangeCode("https://idp.example.test/token", new URLSearchParams({ code: "c" })),
    ];
    for (const call of calls) {
      const started = Date.now();
      const outcome = await call().then(() => "answered", (err: { code?: string; message: string }) => err.code ?? err.message);
      expect(Date.now() - started).toBeLessThan(wait + 2_000);
      expect(stallsMidAnswer ? ["idp_unreachable", "idp_invalid_discovery", "answered"] : ["idp_unreachable"]).toContain(outcome);
      if (!stallsMidAnswer) expect(outcome).toBe("idp_unreachable");
    }
  });
});

describe("managing keys and computer tokens from a script", () => {
  it.each([161, 162, 163, 164, 165, 166])("lets a managing key do it, and only for its own account (seed %i)", async (seed) => {
    const random = seeded(seed);
    const { app, env, store } = makeApp({ now: () => NOW });
    const owner = await signup(app, env, `script${seed}@example.com`);
    const other = await signup(app, env, `other${seed}@example.com`);
    const call = async (method: string, path: string, auth: Record<string, string>, body?: unknown) => {
      const res = await app.request(path, { method, headers: { "Content-Type": "application/json", ...auth }, body: body === undefined ? undefined : JSON.stringify(body) }, env);
      return { status: res.status, body: (await res.json().catch(() => ({}))) as Record<string, any> };
    };
    const session = (cookie: string) => ({ Cookie: `neuronpool_session=${cookie}` });
    const bearer = (key: string) => ({ Authorization: `Bearer ${key}` });

    const managing = (await call("POST", "/v1/api-keys", session(owner.cookie), { name: "ops", manage: true })).body;
    const second = (await call("POST", "/v1/api-keys", session(owner.cookie), { name: "ops 2", manage: true })).body;
    const plain = (await call("POST", "/v1/api-keys", session(owner.cookie), { name: "app" })).body;
    const theirs = (await call("POST", "/v1/api-keys", session(other.cookie), { name: "theirs" })).body;
    const theirToken = (await call("POST", "/v1/host-tokens", session(other.cookie), {})).body;
    expect(managing.manage).toBe(true);

    const routes: [string, string, unknown?][] = [["GET", "/v1/api-keys"], ["POST", "/v1/api-keys", { name: "x" }], ["DELETE", `/v1/api-keys/${plain.id}`], ["GET", "/v1/host-tokens"], ["POST", "/v1/host-tokens", {}], ["DELETE", "/v1/host-tokens/none"]];
    for (const [method, path, body] of routes) {
      expect((await call(method, path, bearer(plain.key), body)).status, `${method} ${path} with an ordinary key`).toBe(401);
      expect((await call(method, path, {}, body)).status).toBe(401);
    }

    const made: string[] = [];
    const tokens: string[] = [];
    for (let step = 0; step < 12; step += 1) {
      const move = Math.floor(random() * 4);
      if (move === 0) {
        const key = await call("POST", "/v1/api-keys", bearer(managing.key), { name: `made ${step}` });
        expect(key.status).toBe(200);
        expect(key.body.manage).toBe(false);
        made.push(key.body.id);
      } else if (move === 1 && made.length > 0) {
        expect((await call("DELETE", `/v1/api-keys/${made.pop()}`, bearer(managing.key))).status).toBe(200);
      } else if (move === 2) {
        const token = await call("POST", "/v1/host-tokens", bearer(managing.key), {});
        expect(token.status).toBe(200);
        tokens.push(token.body.id);
        expect((await call("POST", "/v1/host/register", bearer(token.body.token), { os: "linux", hostname: `rack-${step}`, runner: "llamacpp", models: [] })).status).toBe(200);
      } else if (tokens.length > 0) {
        expect((await call("DELETE", `/v1/host-tokens/${tokens.pop()}`, bearer(managing.key))).status).toBe(200);
      }
    }
    const listed = await call("GET", "/v1/api-keys", bearer(managing.key));
    const live = (listed.body.keys as { id: string; revoked_at: number | null }[]).filter((key) => key.revoked_at === null).map((key) => key.id);
    expect(new Set(live)).toEqual(new Set([managing.id, second.id, plain.id, ...made]));
    const liveTokens = ((await call("GET", "/v1/host-tokens", bearer(managing.key))).body.tokens as { id: string; revoked_at: number | null }[]).filter((token) => token.revoked_at === null).map((token) => token.id);
    expect(new Set(liveTokens)).toEqual(new Set(tokens));

    expect((await call("POST", "/v1/api-keys", bearer(managing.key), { name: "more power", manage: true })).body).toMatchObject({ error: "sign_in_required" });
    expect((await call("DELETE", `/v1/api-keys/${second.id}`, bearer(managing.key))).body).toMatchObject({ error: "sign_in_required" });
    expect((await call("DELETE", `/v1/api-keys/${theirs.id}`, bearer(managing.key))).status).toBe(404);
    expect((await call("DELETE", `/v1/host-tokens/${theirToken.id}`, bearer(managing.key))).status).toBe(404);
    expect((await store.listApiKeys(other.body.account.id)).every((key) => key.revoked_at === null)).toBe(true);
    expect((await call("DELETE", `/v1/api-keys/${managing.id}`, bearer(managing.key))).status).toBe(200);
    expect((await call("GET", "/v1/api-keys", bearer(managing.key))).status).toBe(401);
  });
});
