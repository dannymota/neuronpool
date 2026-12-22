import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ed25519 } from "@noble/curves/ed25519.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "./app";
import { createRegexDlpHook } from "./accounts/policy";
import { fetchAndStorePeerSummary, refreshFederationPeers } from "./integrations/federation/peers";
import { findPeerForModel } from "./integrations/federation/proxy";
import { CAPACITY_SIGN_DOMAIN } from "./integrations/federation/summary";
import { signFederationPayload } from "./integrations/federation/sign";
import { MemoryJobHub } from "./jobs/job-hub";
import { signUnsubscribeToken, unsubscribeUrl, verifyUnsubscribeToken } from "./notifications/notify";
import { outsideAddress, outsideFetch } from "./outside";
import { D1Store } from "./storage/d1-store";
import { MemoryNeuronpoolStore } from "./storage/memory-store";
import type { NeuronpoolStore } from "./storage/store";
import { startSqlite } from "./test-d1";
import { json, seeded, sessionCookie, testEnv } from "./test-helpers";
import type { Account, Bindings, FederationPeer } from "./types";

const NOW = Date.UTC(2026, 11, 21, 12);
const HOME = { ALLOW_PRIVATE_ADDRESSES: "1" };

const INSIDE_HOSTS = [
  "localhost", "LOCALHOST.", "db.localhost", "127.0.0.1", "127.1", "2130706433", "0x7f000001", "0177.0.0.1", "0.0.0.0", "10.4.5.6", "172.16.0.1", "172.31.255.254",
  "192.168.1.1", "169.254.169.254", "100.64.0.1", "198.18.0.1", "224.0.0.1", "255.255.255.255", "[::1]", "[::]", "[::ffff:127.0.0.1]", "[::ffff:a00:1]", "[fe80::1]",
  "[fc00::1]", "[fd12:3456::1]", "[64:ff9b::7f00:1]", "[2002:7f00:1::]", "[2001:db8::1]", "[ff02::1]", "metadata", "metadata.google.internal", "printer.local", "nas.lan", "idp.corp",
];
const OUTSIDE_HOSTS = ["idp.example.com", "login.example.test", "8.8.8.8", "172.32.0.1", "100.128.0.1", "11.0.0.1", "192.169.0.1", "[2606:4700::1111]", "[2a00:1450::1]", "local.example.com", "10.example.com"];

class Internet {
  readonly asked: string[] = [];
  readonly pages = new Map<string, () => Response>();
  readonly fetch: typeof fetch = async (input) => {
    const url = String(input);
    this.asked.push(url);
    return this.pages.get(url)?.() ?? new Response("nothing here", { status: 404 });
  };
  provider(address: string, named = address, tokens = address) {
    this.pages.set(`${address}/.well-known/openid-configuration`, () =>
      Response.json({ issuer: named, authorization_endpoint: `${address}/authorize?tenant=7`, token_endpoint: `${tokens}/token`, jwks_uri: `${tokens}/keys` }));
  }
  insideAsked() {
    return this.asked.filter((url) => outsideAddress(url, {}) === null);
  }
}

async function company(net: Internet, extra: Partial<Bindings> = {}) {
  const store = new MemoryNeuronpoolStore();
  const app = createApp({ store, jobs: new MemoryJobHub(), now: () => NOW, outsideFetch: net.fetch });
  const env = testEnv(extra);
  const joined = await app.request("/v1/auth/signup", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "owner@acme.test", password: "a long password", accepted_terms: true }) }, env);
  const headers = { Cookie: `neuronpool_session=${sessionCookie(joined)}`, "Content-Type": "application/json" };
  const { org } = await json<{ org: { id: string; slug: string } }>(await app.request("/v1/orgs", { method: "POST", headers, body: JSON.stringify({ name: "Acme" }) }, env));
  const call = (method: string, where: string, body?: unknown) => app.request(where, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }, env);
  return { app, store, env, org, call };
}

const oidc = (issuer: string) => ({ type: "oidc", issuer, client_id: "client", client_secret: "secret" });

describe("addresses other people choose", () => {
  it("knows an address inside this network however it is written", () => {
    for (const host of INSIDE_HOSTS) {
      expect(outsideAddress(`https://${host}/x`, {}), host).toBeNull();
      expect(outsideAddress(`https://${host}/x`, HOME), host).not.toBeNull();
    }
    for (const host of OUTSIDE_HOSTS) {
      expect(outsideAddress(`https://${host}/x`, {}), host).not.toBeNull();
      expect(outsideAddress(`http://${host}/x`, {}), host).toBeNull();
    }
    for (const address of ["", "idp.example.com", "file:///etc/passwd", "ftp://example.com", "https://user:pass@example.com", "javascript:alert(1)"]) {
      expect(outsideAddress(address, {}), address).toBeNull();
      expect(outsideAddress(address, HOME), address).toBeNull();
    }
  });

  it.each([9_101, 9_102, 9_103, 9_104, 9_105, 9_106])("never follows a redirect inside or passes a key on (seed %i)", async (seed) => {
    const random = seeded(seed);
    const net = new Internet();
    const inside = `https://${INSIDE_HOSTS[Math.floor(random() * INSIDE_HOSTS.length)]}/secret`;
    const hops = Math.floor(random() * 3);
    for (let hop = 0; hop < hops; hop++) net.pages.set(`https://a.example.com/${hop}`, () => new Response(null, { status: 302, headers: { location: `/${hop + 1}` } }));
    net.pages.set(`https://a.example.com/${hops}`, () => new Response(null, { status: 307, headers: { location: inside } }));
    await expect(outsideFetch({}, net.fetch)("https://a.example.com/0")).rejects.toThrow("address_refused");
    expect(net.asked).toHaveLength(hops + 1);
    expect(net.insideAsked()).toEqual([]);
    net.pages.set("https://b.example.com/", () => new Response(null, { status: 302, headers: { location: "https://c.example.com/" } }));
    net.asked.length = 0;
    expect((await outsideFetch({}, net.fetch)("https://b.example.com/", { method: "POST", body: "a question" })).status).toBe(302);
    expect((await outsideFetch({}, net.fetch)("https://b.example.com/", { headers: { Authorization: "Bearer key" } })).status).toBe(302);
    expect(net.asked).toEqual(["https://b.example.com/", "https://b.example.com/"]);
    net.pages.set("https://loop.example.com/", () => new Response(null, { status: 302, headers: { location: "https://loop.example.com/" } }));
    await expect(outsideFetch({}, net.fetch)("https://loop.example.com/")).rejects.toThrow();
  });

  it("goes out through the guarded way when the server has one", async () => {
    const used: string[] = [];
    const OUTSIDE = { fetch: async (url: string) => (used.push(url), new Response("ok")) } as unknown as Fetcher;
    await outsideFetch({ OUTSIDE })("https://idp.example.com/");
    expect(used).toEqual(["https://idp.example.com/"]);
  });

  it("checks a company's sign-in address when it is saved", async () => {
    const net = new Internet();
    const { call, store, org, app, env } = await company(net);
    for (const host of INSIDE_HOSTS) {
      const res = await call("PUT", `/v1/orgs/${org.id}/sso`, oidc(`https://${host}`));
      expect([res.status, await res.json()], host).toEqual([400, expect.objectContaining({ error: "address_refused" })]);
    }
    expect(net.asked).toEqual([]);
    expect(await (await call("PUT", `/v1/orgs/${org.id}/sso`, oidc("https://idp.example.com"))).json()).toMatchObject({ error: "issuer_unreachable" });
    net.provider("https://idp.example.com", "https://someone-else.example.com");
    expect(await (await call("PUT", `/v1/orgs/${org.id}/sso`, oidc("https://idp.example.com"))).json()).toMatchObject({ error: "issuer_mismatch" });
    expect(await store.getOrgSsoConfig(org.id)).toBeNull();

    net.provider("https://idp.example.com", "https://idp.example.com/");
    expect((await call("PUT", `/v1/orgs/${org.id}/sso`, oidc("https://idp.example.com"))).status).toBe(200);
    expect((await store.getOrgSsoConfig(org.id))?.issuer).toBe("https://idp.example.com/");
    const start = new URL((await app.request(`/sso/${org.slug}/start`, {}, env)).headers.get("location")!);
    expect(start.origin + start.pathname).toBe("https://idp.example.com/authorize");
    expect([start.searchParams.get("tenant"), start.searchParams.get("client_id")]).toEqual(["7", "client"]);

    net.pages.clear();
    expect((await call("PUT", `/v1/orgs/${org.id}/sso`, { type: "oidc", issuer: "https://idp.example.com/", client_id: "changed" })).status).toBe(200);
    expect(net.insideAsked()).toEqual([]);
  });

  it("does not follow a provider that names an address inside", async () => {
    const net = new Internet();
    const { call, org, app, env } = await company(net);
    net.provider("https://idp.example.com", "https://idp.example.com", "http://169.254.169.254");
    expect((await call("PUT", `/v1/orgs/${org.id}/sso`, oidc("https://idp.example.com"))).status).toBe(200);
    const start = await app.request(`/sso/${org.slug}/start`, {}, env);
    const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
    const back = await app.request(`/sso/callback?code=c&state=${encodeURIComponent(state)}`, { headers: { Cookie: start.headers.get("set-cookie")!.split(";")[0]! } }, env);
    expect(back.status).toBe(502);
    expect(net.insideAsked()).toEqual([]);
  });

  it("lets a copy on your own server use addresses inside when it is told to", async () => {
    const net = new Internet();
    const { call, org } = await company(net, HOME);
    net.provider("http://10.0.0.5:8080");
    expect((await call("PUT", `/v1/orgs/${org.id}/sso`, oidc("http://10.0.0.5:8080"))).status).toBe(200);
  });

  it("sends questions only to a word checker outside", async () => {
    const net = new Internet();
    const { call, org } = await company(net);
    for (const host of INSIDE_HOSTS) expect(await (await call("PUT", `/v1/orgs/${org.id}/policy`, { dlp: { classifier_url: `https://${host}/check` } })).json(), host).toMatchObject({ error: "address_refused" });
    expect((await call("PUT", `/v1/orgs/${org.id}/policy`, { dlp: { classifier_url: "https://check.example.com/" } })).status).toBe(200);
    const hook = createRegexDlpHook({ fetch: outsideFetch({}, net.fetch) });
    const checked = await hook.inspect({ messages: [{ role: "user", content: "hello" }], dlp: { classifier_url: "http://127.0.0.1/check", fail_closed: true } });
    expect(checked.action).toBe("block");
    expect(net.asked).toEqual([]);
  });

  it("asks for the device security secret again before sending it to a new address", async () => {
    const net = new Internet();
    const { org, call, store } = await company(net, { EDR_KMS_KEY: Buffer.alloc(32, 7).toString("base64") });
    const save = async (body: Record<string, string>) => new URL((await call("POST", "/org/edr", { org: org.id, provider: "falcon", ...body })).headers.get("location")!, "https://x.test").searchParams.get("flash");
    expect(await save({ base_url: "https://10.0.0.1", client_id: "id", client_secret: "s" })).toBe("address_refused");
    expect(await save({ base_url: "https://api.crowdstrike.com", client_id: "id", client_secret: "s" })).toBe("edr_saved");
    const before = (await store.getOrgEdrConfig(org.id))?.config_enc;
    expect(await save({ base_url: "https://elsewhere.example.com" })).toBe("secret_again");
    expect((await store.getOrgEdrConfig(org.id))?.config_enc).toBe(before);
    expect(await save({ base_url: "https://api.crowdstrike.com", min_score: "20" })).toBe("edr_saved");
    expect(await save({ base_url: "https://elsewhere.example.com", client_secret: "new" })).toBe("edr_saved");
  });
});

describe("another NeuronPool server", () => {
  const keyOf = (random: () => number) => Buffer.from(Array.from({ length: 32 }, () => Math.floor(random() * 256))).toString("base64");
  const publicKey = (seed: string) => Buffer.from(ed25519.getPublicKey(new Uint8Array(Buffer.from(seed, "base64")))).toString("base64");
  const capacity = (seed: string, id: string, ready: number) => {
    const payload = { coordinator_id: id, protocol: 1, name: "Peer", url: "https://peer.example.com", issued_at: NOW, models: [{ id: "m", ready, trust_tiers: {}, pricing: {} }], pubkey: publicKey(seed), pubkey_alg: "ed25519" };
    return Response.json({ ...payload, signature: signFederationPayload(CAPACITY_SIGN_DOMAIN, payload, { COORDINATOR_SIGNING_KEY: seed }) });
  };

  it.each([9_201, 9_202, 9_203, 9_204])("keeps the key it knows, and asks nothing of a server signed by another (seed %i)", async (seed) => {
    const random = seeded(seed);
    const [real, other] = [keyOf(random), keyOf(random)];
    const store = new MemoryNeuronpoolStore();
    const given = random() < 0.5;
    const peer: FederationPeer = {
      id: "p", url: "https://peer.example.com", name: null, coordinator_id: null, pubkey: given ? publicKey(real) : null, federation_key: null, share_bps: 8000,
      last_fetched_at: null, last_error: null, created_at: 1, updated_at: 1,
    };
    await store.upsertFederationPeer(peer);
    const visit = async (reply: Response) => fetchAndStorePeerSummary(store, (await store.getFederationPeer("p"))!, NOW, async () => reply);
    if (given) {
      expect(await visit(capacity(other, "x", 500))).toEqual({ ok: false, error: "key_changed" });
      expect(await findPeerForModel(store, "m")).toBeNull();
    }
    expect((await visit(capacity(real, "x", 2))).ok).toBe(true);
    expect((await findPeerForModel(store, "m"))?.id).toBe("p");
    expect((await visit(capacity(other, "x", 500))).ok).toBe(false);
    expect((await store.getFederationPeer("p"))?.pubkey).toBe(publicKey(real));
    expect(await findPeerForModel(store, "m")).toBeNull();
    expect((await visit(capacity(real, "y", 2))).ok).toBe(false);
    expect((await visit(capacity(real, "x", 3))).ok).toBe(true);
    expect((await findPeerForModel(store, "m"))?.id).toBe("p");
  });

  it("is added only at a public address, and takes a new key only from whoever runs this server", async () => {
    const net = new Internet();
    const { app, env, store } = await company(net, { OPS_KEY: "ops" });
    const add = (body: unknown) => app.request("/v1/federation/peers", { method: "POST", headers: { Authorization: "Bearer ops", "Content-Type": "application/json" }, body: JSON.stringify(body) }, env);
    for (const url of ["http://peer.example.com", "https://10.0.0.1", "https://localhost"]) expect((await add({ url })).status, url).toBe(400);
    const [real, other] = [keyOf(seeded(1)), keyOf(seeded(2))];
    const file = "https://peer.example.com/.well-known/neuronpool-capacity.json";
    net.pages.set(file, () => capacity(real, "x", 1));
    expect((await add({ url: "https://peer.example.com" })).status).toBe(201);
    net.pages.set(file, () => capacity(other, "x", 1));
    expect((await add({ url: "https://peer.example.com" })).status).toBe(409);
    expect((await add({ url: "https://peer.example.com", pubkey: publicKey(other) })).status).toBe(200);
    expect(await store.listFederationPeers()).toMatchObject([{ pubkey: publicKey(other), last_error: null }]);
  });
});

describe("a copy on someone's own server", () => {
  it("signs its own address, stays out of search results, and speaks only for its own name", async () => {
    const official = "https://neuronpool.org";
    for (const [APP_URL, SEARCH_INDEX, listed, wide] of [["https://pool.acme.test", undefined, false, false], ["https://pool.acme.test/", "1", true, false], [official, undefined, true, true], [`${official}/`, "off", false, true]] as const) {
      const { app, env } = await company(new Internet(), { APP_URL, ...(SEARCH_INDEX ? { SEARCH_INDEX } : {}) });
      const story = `${APP_URL} ${SEARCH_INDEX}`;
      const see = (path: string) => app.request(`https://attacker.example${path}`, {}, env);
      expect((await json<{ url: string }>(await see("/.well-known/neuronpool-capacity.json"))).url, story).toBe(APP_URL.replace(/\/$/, ""));
      expect((await (await see("/robots.txt")).text()).split("\n").includes("Disallow: /"), story).toBe(!listed);
      const page = await see("/pricing");
      expect(page.headers.get("X-Robots-Tag"), story).toBe(listed ? null : "noindex");
      expect(page.headers.get("Strict-Transport-Security")?.includes("includeSubDomains"), story).toBe(wide);
    }
  });

  it("calls no other server while offline, unless inside addresses are allowed", async () => {
    for (const [env, calls] of [[{}, 1], [{ AIR_GAPPED: "1" }, 0], [{ AIR_GAPPED: "1", ...HOME }, 1]] as const) {
      const net = new Internet();
      const store = new MemoryNeuronpoolStore();
      await store.upsertFederationPeer({ id: "p", url: "https://peer.example.com", name: null, pubkey: "x", coordinator_id: null, federation_key: null, share_bps: 8_000, created_at: 1, updated_at: 1, last_fetched_at: null, last_error: null });
      await refreshFederationPeers({ store, now: NOW, env: testEnv(env), fetchImpl: net.fetch as never });
      expect(net.asked.length, JSON.stringify(env)).toBe(calls);
    }
  });

  it("looks up a company's domain only when it has internet, and lets whoever runs it approve one", async () => {
    const real = globalThis.fetch;
    const asked: string[] = [];
    globalThis.fetch = (async (url: string) => {
      asked.push(String(url));
      return Response.json({ Answer: [] });
    }) as unknown as typeof fetch;
    try {
      for (const [extra, status, looked] of [[{}, 422, 1], [{ AIR_GAPPED: "1" }, 409, 0]] as const) {
        asked.length = 0;
        const net = new Internet();
        net.provider("https://idp.example.com");
        const { app, env, org, call } = await company(net, { OPS_KEY: "ops", ...extra });
        expect((await call("PUT", `/v1/orgs/${org.id}/sso`, { type: "oidc", issuer: "https://idp.example.com", client_id: "client", domain: "acme.test" })).status).toBe(200);
        const where = `/v1/orgs/${org.id}/sso/verify-domain`;
        expect((await call("POST", where, {})).status, JSON.stringify(extra)).toBe(status);
        expect(asked.length).toBe(looked);
        const approved = await app.request(where, { method: "POST", headers: { Authorization: "Bearer ops", "Content-Type": "application/json" }, body: JSON.stringify({ force: true }) }, env);
        expect((await json<{ sso: { domain: string } }>(approved)).sso.domain).toBe("acme.test");
      }
    } finally {
      globalThis.fetch = real;
    }
  });

  it("refuses addresses no mailbox has and marks nobody can see", async () => {
    const { app, env } = await company(new Internet());
    const join = async (email: string) => (await app.request("/v1/auth/signup", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email, password: "a long password", accepted_terms: true }) }, env)).status;
    for (const mark of ["\u200b", "\u202e", "\u2060", "\u0007", "\ufeff", "\u00ad", "\u2028"]) expect(await join(`al${mark}ice@corp.example`), JSON.stringify(mark)).toBe(400);
    expect(await join(`${"a".repeat(250)}@corp.example`)).toBe(400);
    expect(await join("jose\u0301@corp.example")).toBeLessThan(300);
    expect(await join("jos\u00e9@corp.example")).toBe(409);
  });
});

describe("links that stop emails", () => {
  it("cannot be made by anyone else, and lead to Settings when the server has no secret", async () => {
    const env = { APP_URL: "https://pool.example.com" };
    expect(await signUnsubscribeToken("acct", env)).toBeNull();
    expect(unsubscribeUrl(null, env)).toBe("https://pool.example.com/dashboard/settings");
    const guess = await signUnsubscribeToken("acct", { ...env, NOTIFY_UNSUBSCRIBE_SECRET: "neuronpool-notify-unsub:https://pool.example.com" });
    expect(await verifyUnsubscribeToken(guess!, env)).toEqual({ ok: false });
    const kept = { ...env, COORDINATOR_SIGNING_KEY: "a-key-the-server-keeps" };
    expect(await verifyUnsubscribeToken((await signUnsubscribeToken("acct", kept))!, kept)).toEqual({ ok: true, accountId: "acct" });
  });
});

describe("the keys of a copy on your own server", () => {
  it("are made once, kept privately, and give way to ones you set", () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "neuronpool-keys-"));
    const settings = path.resolve(__dirname, "../../../deploy/settings.mjs");
    const start = (environment: Record<string, string>) =>
      JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", `import { keepKeys } from ${JSON.stringify(settings)}; try { const k = keepKeys(JSON.parse(process.argv[1]), process.argv[2]); console.log(JSON.stringify([k.COORDINATOR_SIGNING_KEY, k.EDR_KMS_KEY])); } catch (e) { console.log(JSON.stringify(e.message)); }`, JSON.stringify(environment), path.join(folder, "data")], { encoding: "utf8" })) as string[] | string;
    try {
      const first = start({});
      expect((first as string[]).map((key) => Buffer.from(key, "base64").length)).toEqual([32, 32]);
      expect(start({})).toEqual(first);
      expect(fs.statSync(path.join(folder, "data/keys.json")).mode & 0o777).toBe(0o600);
      const mine = Buffer.alloc(32, 9).toString("base64");
      expect(start({ COORDINATOR_SIGNING_KEY: mine })).toEqual([mine, first[1]]);
      expect(start({ COORDINATOR_SIGNING_KEY: "too-short" })).toContain("COORDINATOR_SIGNING_KEY must be 32 random bytes");
      expect(start({})).toEqual(first);
    } finally {
      fs.rmSync(folder, { recursive: true });
    }
  });
});

describe.each(["memory", "D1"])("two changes to one row at the same moment, in %s", (kind) => {
  let store: NeuronpoolStore;
  let close = () => {};
  beforeAll(async () => {
    if (kind === "memory") store = new MemoryNeuronpoolStore();
    else {
      const database = await startSqlite();
      store = new D1Store(database.d1);
      close = database.close;
    }
  });
  afterAll(() => close());

  it.each([9_301, 9_302, 9_303, 9_304, 9_305, 9_306, 9_307, 9_308])("are both kept (seed %i)", async (seed) => {
    const random = seeded(seed);
    const id = `${kind}-${seed}`;
    const account = await store.createAccount(`${id}@example.test`, "hash", 1);
    const changes: Partial<Account>[] = [
      { email: `gone-${id}@invalid.invalid`, password_hash: "!", deletion_requested_at: 5, deletion_finalize_at: 9 },
      { billing_mode: "invoice", monthly_cap_microusd: 7_000_000 },
      { notify_email: 0 },
      { auto_payout: 1 },
      { usdc_wallet: "0xabc", usdc_payout: 1 },
      { stripe_customer_id: `cus_${id}` },
      { google_sub: `g-${id}` },
    ];
    const chosen = changes.filter((_, at) => at === 0 || random() < 0.7).sort(() => random() - 0.5);
    await Promise.all(chosen.map((patch) => store.updateAccount(account.id, patch, 10)));
    expect(await store.getAccountById(account.id)).toMatchObject(Object.assign({}, ...chosen));
    expect(await store.getAccountByEmail(`${id}@example.test`)).toBeNull();

    await store.createOrg({ id: `org-${id}`, slug: id.toLowerCase(), name: id, plan: "community", region: null, created_at: 1 });
    await store.createPool({ id: `pool-${id}`, owner_account_id: account.id, name: id, routing_mode: "pool", allow_public_spend: 0, created_at: 1, updated_at: 1 });
    await store.upsertFederationPeer({ id: `peer-${id}`, url: `https://${id}.example.com`, name: null, coordinator_id: null, pubkey: null, federation_key: null, share_bps: 8000, last_fetched_at: null, last_error: null, created_at: 1, updated_at: 1 });
    await Promise.all([
      store.updateOrg(`org-${id}`, { name: "New name" }),
      store.updateOrg(`org-${id}`, { region: "eu" }),
      store.updateOrg(`org-${id}`, { strict_pool: 1 }),
      store.updatePool(`pool-${id}`, { name: "New name" }, 10),
      store.updatePool(`pool-${id}`, { allow_public_spend: 1 }, 10),
      store.updatePool(`pool-${id}`, { daily_token_quota: 5 }, 10),
      store.updateFederationPeer(`peer-${id}`, { pubkey: "key" }, 10),
      store.updateFederationPeer(`peer-${id}`, { last_error: "http_500", last_fetched_at: 10 }, 10),
    ]);
    expect(await store.getOrg(`org-${id}`)).toMatchObject({ name: "New name", region: "eu", strict_pool: 1 });
    expect(await store.getPool(`pool-${id}`)).toMatchObject({ name: "New name", allow_public_spend: 1, daily_token_quota: 5 });
    expect(await store.getFederationPeer(`peer-${id}`)).toMatchObject({ pubkey: "key", last_error: "http_500", last_fetched_at: 10 });
    expect(await store.updateAccount(`nobody-${id}`, { notify_email: 0 }, 10)).toBeNull();
    expect(await store.updateOrg(`org-${id}`, {})).toMatchObject({ name: "New name" });
  });
});
