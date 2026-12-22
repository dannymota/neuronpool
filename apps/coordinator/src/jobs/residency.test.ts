import { describe, expect, it } from "vitest";
import { createApp } from "../app";
import { EMBEDDING_MODEL_ID, IMAGE_MODEL_ID, STT_MODEL_ID } from "../catalog";
import { DurableJobHub } from "./job-hub";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import { creditAccount } from "../billing/metering";
import {
  allowsPublicSpend,
  eligibleHosts,
  hostCountry,
  jobBridgeLocationHint,
  normalizeOrgRegion,
  parseAllowedCountries,
  resolveOrgRoute,
  resolvePoolBinding,
  residencyCountries,
} from "./routing";
import { json, makeApp, signup, testEnv } from "../test-helpers";
import type { Bindings, Host, Org, Pool, TrustLevel } from "../types";

const MODEL = "neuronpool-tiny-chat";
const NOW = 1_000_000;

async function seedAccount(store: MemoryNeuronpoolStore, email: string) {
  return store.createAccount(email, "pw", NOW);
}

async function seedOrg(
  store: MemoryNeuronpoolStore,
  opts: {
    id: string;
    ownerId: string;
    region?: string | null;
    allowedCountries?: string[] | null;
    strictPool?: number;
  },
): Promise<Org> {
  const org = await store.createOrg({
    id: opts.id,
    slug: opts.id,
    name: opts.id,
    plan: "enterprise",
    region: opts.region ?? "auto",
    allowed_countries_json: opts.allowedCountries ? JSON.stringify(opts.allowedCountries) : null,
    strict_pool: opts.strictPool ?? 0,
    created_at: NOW,
  });
  await store.addOrgMember({ org_id: org.id, account_id: opts.ownerId, role: "owner", created_at: NOW });
  return org;
}

async function seedHost(
  store: MemoryNeuronpoolStore,
  opts: {
    id: string;
    accountId: string;
    country?: string;
    orgId?: string | null;
    online?: boolean;
    trust?: TrustLevel;
    models?: string[];
    maxConcurrency?: number;
  },
): Promise<Host> {
  return store.upsertHost({
    id: opts.id,
    account_id: opts.accountId,
    os: "linux",
    hostname: opts.id,
    runner: "llamacpp",
    models_json: JSON.stringify(opts.models ?? [MODEL]),
    max_concurrency: opts.maxConcurrency ?? 1,
    country_code: opts.country ?? null,
    trust_level: opts.trust ?? "software",
    sell_idle: 1,
    probation: 0,
    quarantined: 0,
    org_id: opts.orgId ?? null,
    last_heartbeat_at: opts.online === false ? NOW - 60_000 : NOW,
    created_at: NOW,
    updated_at: NOW,
  });
}

async function seedOrgPool(
  store: MemoryNeuronpoolStore,
  id: string,
  ownerId: string,
  orgId: string,
  opts: { maxConcurrency?: number } = {},
): Promise<Pool> {
  const pool = await store.createPool({
    id,
    owner_account_id: ownerId,
    name: id,
    routing_mode: "pool",
    allow_public_spend: 1,
    org_id: orgId,
    ...(opts.maxConcurrency ? { max_concurrency: opts.maxConcurrency } : {}),
    created_at: NOW,
    updated_at: NOW,
  });
  await store.addPoolMember({ pool_id: id, account_id: ownerId, role: "owner", created_at: NOW });
  return pool;
}

type BridgeCall = { name: string; hint: DurableObjectLocationHint | undefined; path?: string };

function cannedCompletion(jobId: string) {
  return {
    id: jobId,
    object: "chat.completion",
    created: Math.floor(NOW / 1000),
    model: MODEL,
    choices: [{ index: 0, message: { role: "assistant", content: "hello" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  };
}

function mockJobBridgeNs() {
  const calls: BridgeCall[] = [];
  const ns = {
    idFromName(name: string) {
      return { name } as unknown as DurableObjectId;
    },
    get(id: DurableObjectId, opts?: { locationHint?: DurableObjectLocationHint }) {
      const call: BridgeCall = { name: (id as unknown as { name: string }).name, hint: opts?.locationHint };
      calls.push(call);
      const stub = {
        id,
        async fetch(input: string | Request) {
          const url = new URL(typeof input === "string" ? input : input.url);
          call.path = url.pathname;
          if (url.pathname === "/watch") return Response.json({ event: "completed" });
          return Response.json(cannedCompletion(call.name));
        },
      };
      return stub as unknown as DurableObjectStub;
    },
  } as unknown as DurableObjectNamespace;
  return { ns, calls };
}

describe("region pin helpers", () => {
  it("normalises region vocabulary; legacy values become auto", () => {
    expect(normalizeOrgRegion("us")).toBe("us");
    expect(normalizeOrgRegion("eu")).toBe("eu");
    expect(normalizeOrgRegion("auto")).toBe("auto");
    expect(normalizeOrgRegion(null)).toBe("auto");
    expect(normalizeOrgRegion("us-east")).toBe("auto");
  });

  it("parses allowed_countries_json; empty/null/invalid is unrestricted", () => {
    expect(parseAllowedCountries(null)).toBeNull();
    expect(parseAllowedCountries("")).toBeNull();
    expect(parseAllowedCountries("[]")).toBeNull();
    expect(parseAllowedCountries("not-json")).toBeNull();
    expect(parseAllowedCountries(JSON.stringify(["de", "FR"]))).toEqual(["DE", "FR"]);
  });

  it("reads the country a computer connects from and fails closed on missing", () => {
    expect(hostCountry({ country_code: "de" })).toBe("DE");
    expect(hostCountry({ country_code: null })).toBeNull();
    expect(hostCountry({ country_code: "" })).toBeNull();
  });

  it("eu region implies the EU set; explicit list wins; auto is unrestricted", () => {
    expect(residencyCountries({ region: "eu", allowed_countries_json: null })?.includes("DE")).toBe(true);
    expect(residencyCountries({ region: "eu", allowed_countries_json: null })?.includes("US")).toBe(false);
    expect(residencyCountries({ region: "us", allowed_countries_json: null })).toEqual(["US"]);
    expect(residencyCountries({ region: "auto", allowed_countries_json: null })).toBeNull();
    expect(residencyCountries({ region: "eu", allowed_countries_json: JSON.stringify(["IE"]) })).toEqual(["IE"]);
  });

  it("derives JobBridge locationHint from the org region", () => {
    expect(jobBridgeLocationHint("us")).toBe("enam");
    expect(jobBridgeLocationHint("eu")).toBe("weur");
    expect(jobBridgeLocationHint("auto")).toBeUndefined();
    expect(jobBridgeLocationHint(null)).toBeUndefined();
    expect(jobBridgeLocationHint("us-east")).toBeUndefined();
  });

  it("DurableJobHub.wait creates the stub with the caller's locationHint; later calls are unhinted", async () => {
    const eu = mockJobBridgeNs();
    const euHub = new DurableJobHub(eu.ns);
    await euHub.wait("job_eu", false, 1_000, { locationHint: jobBridgeLocationHint("eu") });
    expect(eu.calls).toEqual([{ name: "job_eu", hint: "weur", path: "/wait" }]);
    await euHub.push("job_eu", "tok");
    await euHub.complete("job_eu", cannedCompletion("job_eu"));
    expect(eu.calls.slice(1)).toEqual([
      { name: "job_eu", hint: undefined, path: "/push" },
      { name: "job_eu", hint: undefined, path: "/complete" },
    ]);

    const us = mockJobBridgeNs();
    await new DurableJobHub(us.ns).wait("job_us", false, 1_000, { locationHint: jobBridgeLocationHint("us") });
    expect(us.calls).toEqual([{ name: "job_us", hint: "enam", path: "/wait" }]);

    const auto = mockJobBridgeNs();
    await new DurableJobHub(auto.ns).wait("job_auto", false, 1_000, { locationHint: jobBridgeLocationHint("auto") });
    expect(auto.calls).toEqual([{ name: "job_auto", hint: undefined, path: "/wait" }]);
  });
});

describe("buyer routes pin the JobBridge stub to the org region", () => {
  const BUYER_ROUTES = [
    { path: "/v1/chat/completions", body: { model: MODEL, messages: [{ role: "user", content: "hi" }] } },
    { path: "/v1/messages", body: { model: MODEL, max_tokens: 16, messages: [{ role: "user", content: "hi" }] } },
    { path: "/v1/responses", body: { model: MODEL, input: "hi" } },
    { path: "/v1/completions", body: { model: MODEL, prompt: "hi" } },
    { path: "/v1/embeddings", body: { model: EMBEDDING_MODEL_ID, input: "hi" } },
    { path: "/v1/images/generations", body: { model: IMAGE_MODEL_ID, prompt: "a lamp", n: 1 } },
    { path: "/v1/audio/transcriptions", body: { model: STT_MODEL_ID, audio_b64: "QQ==", duration_seconds: 1 } },
  ];
  const HOST_MODELS = [MODEL, EMBEDDING_MODEL_ID, IMAGE_MODEL_ID, STT_MODEL_ID];

  function bridgeApp() {
    const store = new MemoryNeuronpoolStore();
    const bridge = mockJobBridgeNs();
    const app = createApp({ store, jobs: new DurableJobHub(bridge.ns), now: () => NOW });
    return { app, env: testEnv(), store, calls: bridge.calls };
  }

  async function mintKey(
    app: ReturnType<typeof createApp>,
    env: Bindings,
    cookie: string,
    scope: { org_id?: string; pool_id?: string },
  ): Promise<string> {
    const res = await app.request(
      "/v1/api-keys",
      {
        method: "POST",
        headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" },
        body: JSON.stringify(scope),
      },
      env,
    );
    expect(res.status).toBe(200);
    return (await json<{ key: string }>(res)).key;
  }

  async function waitHints(
    app: ReturnType<typeof createApp>,
    env: Bindings,
    calls: BridgeCall[],
    key: string,
    route: { path: string; body: unknown },
  ): Promise<Array<DurableObjectLocationHint | undefined>> {
    const before = calls.length;
    const res = await app.request(
      route.path,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify(route.body),
      },
      env,
    );
    expect(res.status, `${route.path}: ${await res.text()}`).toBe(200);
    return calls.slice(before).filter((c) => c.path === "/wait").map((c) => c.hint);
  }

  it("an org-scoped key on a region=eu org waits with locationHint weur", async () => {
    const { app, env, store, calls } = bridgeApp();
    const { cookie, body } = await signup(app, env, "eu-bridge@example.com");
    const org = await seedOrg(store, { id: "org_eu_bridge", ownerId: body.account.id, region: "eu" });
    await seedOrgPool(store, "pool_eu_bridge", body.account.id, org.id, { maxConcurrency: BUYER_ROUTES.length });
    await seedHost(store, {
      id: "host_de_bridge",
      accountId: body.account.id,
      country: "DE",
      orgId: org.id,
      models: HOST_MODELS,
      maxConcurrency: BUYER_ROUTES.length,
    });
    await store.addPoolHost("pool_eu_bridge", "host_de_bridge", NOW);
    const key = await mintKey(app, env, cookie, { org_id: org.id, pool_id: "pool_eu_bridge" });

    for (const route of BUYER_ROUTES) {
      expect(await waitHints(app, env, calls, key, route), route.path).toEqual(["weur"]);
    }
  });

  it("a public job on a personal key waits with no locationHint", async () => {
    const { app, env, store, calls } = bridgeApp();
    const { cookie, body } = await signup(app, env, "public-bridge@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-bridge", NOW);
    await seedHost(store, {
      id: "host_public_bridge",
      accountId: body.account.id,
      country: "US",
      models: HOST_MODELS,
      maxConcurrency: BUYER_ROUTES.length,
    });
    const key = await mintKey(app, env, cookie, {});

    for (const route of BUYER_ROUTES) {
      expect(await waitHints(app, env, calls, key, route), route.path).toEqual([undefined]);
    }
  });
});

describe("EU-pinned org never leases a non-EU host", () => {
  it("resolvePoolBinding and eligibleHosts drop the US host", async () => {
    const store = new MemoryNeuronpoolStore();
    const owner = await seedAccount(store, "eu-owner@example.com");
    const org = await seedOrg(store, { id: "org_eu", ownerId: owner.id, region: "eu" });
    await seedOrgPool(store, "pool_eu", owner.id, org.id);

    await seedHost(store, { id: "host_de", accountId: owner.id, country: "DE", orgId: org.id });
    await seedHost(store, { id: "host_us", accountId: owner.id, country: "US", orgId: org.id });
    await seedHost(store, { id: "host_none", accountId: owner.id, orgId: org.id });
    await store.addPoolHost("pool_eu", "host_de", NOW);
    await store.addPoolHost("pool_eu", "host_us", NOW);
    await store.addPoolHost("pool_eu", "host_none", NOW);

    const binding = await resolvePoolBinding(store, owner, { pool_id: "pool_eu" }, MODEL, NOW);
    expect(binding.pool?.id).toBe("pool_eu");
    expect(binding.hosts.map((h) => h.id)).toEqual(["host_de"]);

    const eligible = await eligibleHosts(store, "pool", owner, MODEL, NOW);
    expect(eligible.map((h) => h.id)).toEqual(["host_de"]);
  });

  it("explicit allowed_countries_json overrides the region default", async () => {
    const store = new MemoryNeuronpoolStore();
    const owner = await seedAccount(store, "ie-owner@example.com");
    const org = await seedOrg(store, {
      id: "org_ie",
      ownerId: owner.id,
      region: "eu",
      allowedCountries: ["IE"],
    });
    await seedOrgPool(store, "pool_ie", owner.id, org.id);
    await seedHost(store, { id: "host_ie", accountId: owner.id, country: "IE", orgId: org.id });
    await seedHost(store, { id: "host_de", accountId: owner.id, country: "DE", orgId: org.id });
    await store.addPoolHost("pool_ie", "host_ie", NOW);
    await store.addPoolHost("pool_ie", "host_de", NOW);

    const binding = await resolvePoolBinding(store, owner, { pool_id: "pool_ie" }, MODEL, NOW);
    expect(binding.hosts.map((h) => h.id)).toEqual(["host_ie"]);
  });

  it("auto region with empty allowed_countries is unrestricted", async () => {
    const store = new MemoryNeuronpoolStore();
    const owner = await seedAccount(store, "auto-owner@example.com");
    const org = await seedOrg(store, { id: "org_auto", ownerId: owner.id, region: "auto" });
    await seedOrgPool(store, "pool_auto", owner.id, org.id);
    await seedHost(store, { id: "host_us", accountId: owner.id, country: "US", orgId: org.id });
    await seedHost(store, { id: "host_de", accountId: owner.id, country: "DE", orgId: org.id });
    await store.addPoolHost("pool_auto", "host_us", NOW);
    await store.addPoolHost("pool_auto", "host_de", NOW);

    const binding = await resolvePoolBinding(store, owner, { pool_id: "pool_auto" }, MODEL, NOW);
    expect(binding.hosts.map((h) => h.id).sort()).toEqual(["host_de", "host_us"]);
  });
});

describe("allowed_countries set through PATCH /v1/orgs/:id", () => {
  function cookieHeaders(cookie: string) {
    return { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" };
  }

  it("routing honours a newly saved list and widens again when it is cleared", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const { cookie, body } = await signup(app, env, "api-pin@example.com");
    const owner = (await store.getAccountById(body.account.id))!;
    const created = await app.request(
      "/v1/orgs",
      { method: "POST", headers: cookieHeaders(cookie), body: JSON.stringify({ name: "ApiPin", plan: "enterprise", region: "eu" }) },
      env,
    );
    const { org } = await json<{ org: { id: string } }>(created);
    await seedOrgPool(store, "pool_api", owner.id, org.id);
    await seedHost(store, { id: "host_ie", accountId: owner.id, country: "IE", orgId: org.id });
    await seedHost(store, { id: "host_de", accountId: owner.id, country: "DE", orgId: org.id });
    await seedHost(store, { id: "host_us", accountId: owner.id, country: "US", orgId: org.id });
    await store.addPoolHost("pool_api", "host_ie", NOW);
    await store.addPoolHost("pool_api", "host_de", NOW);
    await store.addPoolHost("pool_api", "host_us", NOW);

    const euOnly = await resolvePoolBinding(store, owner, { pool_id: "pool_api" }, MODEL, NOW);
    expect(euOnly.hosts.map((h) => h.id).sort()).toEqual(["host_de", "host_ie"]);

    const pinned = await app.request(
      `/v1/orgs/${org.id}`,
      { method: "PATCH", headers: cookieHeaders(cookie), body: JSON.stringify({ allowed_countries: ["ie"] }) },
      env,
    );
    expect(pinned.status).toBe(200);
    expect(residencyCountries(await store.getOrg(org.id))).toEqual(["IE"]);
    const ieOnly = await resolvePoolBinding(store, owner, { pool_id: "pool_api" }, MODEL, NOW);
    expect(ieOnly.hosts.map((h) => h.id)).toEqual(["host_ie"]);
    expect((await eligibleHosts(store, "pool", owner, MODEL, NOW)).map((h) => h.id)).toEqual(["host_ie"]);

    await app.request(
      `/v1/orgs/${org.id}`,
      { method: "PATCH", headers: cookieHeaders(cookie), body: JSON.stringify({ allowed_countries: "US" }) },
      env,
    );
    const usOnly = await resolvePoolBinding(store, owner, { pool_id: "pool_api" }, MODEL, NOW);
    expect(usOnly.hosts.map((h) => h.id)).toEqual(["host_us"]);

    const cleared = await app.request(
      `/v1/orgs/${org.id}`,
      { method: "PATCH", headers: cookieHeaders(cookie), body: JSON.stringify({ allowed_countries: [] }) },
      env,
    );
    expect(cleared.status).toBe(200);
    expect((await store.getOrg(org.id))?.allowed_countries_json).toBeNull();
    const backToEu = await resolvePoolBinding(store, owner, { pool_id: "pool_api" }, MODEL, NOW);
    expect(backToEu.hosts.map((h) => h.id).sort()).toEqual(["host_de", "host_ie"]);
  });
});

describe("strict_pool never falls back to public", () => {
  it("rejects any X-NeuronPool-Route other than pool with 400", () => {
    const org = { strict_pool: 1 };
    const key = { pool_id: "pool_1" };
    expect(resolveOrgRoute("public", key, org)).toEqual({ ok: false, status: 400, error: "strict_pool_required" });
    expect(resolveOrgRoute("prefer-pool", key, org)).toEqual({ ok: false, status: 400, error: "strict_pool_required" });
    expect(resolveOrgRoute("self", key, org)).toEqual({ ok: false, status: 400, error: "strict_pool_required" });
    expect(resolveOrgRoute("garbage", key, org)).toEqual({ ok: false, status: 400, error: "strict_pool_required" });
    expect(resolveOrgRoute("pool", key, org)).toEqual({ ok: true, mode: "pool" });
    expect(resolveOrgRoute(undefined, key, org)).toEqual({ ok: true, mode: "pool" });
    expect(resolveOrgRoute(undefined, key, { strict_pool: 0 })).toEqual({ ok: true, mode: "prefer-pool" });
  });

  it("does not allow public spend even when the pool opted in", () => {
    const pool = {
      id: "p",
      owner_account_id: "a",
      name: "p",
      routing_mode: "prefer-pool" as const,
      allow_public_spend: 1,
      created_at: 0,
      updated_at: 0,
    };
    expect(allowsPublicSpend(pool)).toBe(true);
    expect(allowsPublicSpend(pool, { strict_pool: 1 })).toBe(false);
    expect(allowsPublicSpend(pool, { strict_pool: 0 })).toBe(true);
  });

  it("a strict org with no pool capacity resolves to pool mode and never a public host", async () => {
    const store = new MemoryNeuronpoolStore();
    const owner = await seedAccount(store, "strict@example.com");
    const org = await seedOrg(store, { id: "org_strict", ownerId: owner.id, region: "auto", strictPool: 1 });
    const pool = await seedOrgPool(store, "pool_strict", owner.id, org.id);
    await seedHost(store, { id: "host_public", accountId: owner.id, country: "US", trust: "software" });

    const publicHosts = await eligibleHosts(store, "public", { id: "asker" }, MODEL, NOW);
    expect(publicHosts.map((h) => h.id)).toEqual(["host_public"]);

    const key = { pool_id: pool.id };
    expect(resolveOrgRoute(undefined, key, org)).toEqual({ ok: true, mode: "pool" });
    expect(resolveOrgRoute("prefer-pool", key, org)).toEqual({ ok: false, status: 400, error: "strict_pool_required" });
    const binding = await resolvePoolBinding(store, owner, key, MODEL, NOW);
    expect(binding.pool?.id).toBe(pool.id);
    expect(binding.hosts).toEqual([]);
    expect(allowsPublicSpend(binding.pool, org)).toBe(false);
  });
});

describe("tenant isolation — cross-org reads 404", () => {
  function cookieHeaders(cookie: string) {
    return { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" };
  }

  it("404s cross-org reads of key, pool, host, job, and audit", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const a = await signup(app, env, "tenant-a@example.com");
    const b = await signup(app, env, "tenant-b@example.com");

    const orgA = await store.createOrg({
      id: "org_iso_a",
      slug: "iso-a",
      name: "Iso A",
      plan: "enterprise",
      region: "eu",
      allowed_countries_json: null,
      strict_pool: 1,
      created_at: NOW,
    });
    await store.addOrgMember({ org_id: orgA.id, account_id: a.body.account.id, role: "owner", created_at: NOW });
    const orgB = await store.createOrg({
      id: "org_iso_b",
      slug: "iso-b",
      name: "Iso B",
      plan: "enterprise",
      region: "us",
      allowed_countries_json: null,
      strict_pool: 1,
      created_at: NOW,
    });
    await store.addOrgMember({ org_id: orgB.id, account_id: b.body.account.id, role: "owner", created_at: NOW });

    const poolA = await store.createPool({
      id: "pool_iso_a",
      owner_account_id: a.body.account.id,
      name: "A pool",
      routing_mode: "pool",
      allow_public_spend: 0,
      org_id: orgA.id,
      created_at: NOW,
      updated_at: NOW,
    });
    await store.addPoolMember({ pool_id: poolA.id, account_id: a.body.account.id, role: "owner", created_at: NOW });

    const keyRes = await app.request(
      "/v1/api-keys",
      {
        method: "POST",
        headers: cookieHeaders(a.cookie),
        body: JSON.stringify({ name: "a-key", org_id: orgA.id, pool_id: poolA.id }),
      },
      env,
    );
    expect(keyRes.status).toBe(200);
    const createdKey = await json<{ id: string }>(keyRes);

    const hostA = await store.upsertHost({
      id: "host_iso_a",
      account_id: a.body.account.id,
      os: "linux",
      hostname: "a-box",
      runner: "llamacpp",
      models_json: JSON.stringify([MODEL]),
      trust_level: "software",
      org_id: orgA.id,
      last_heartbeat_at: NOW,
      created_at: NOW,
      updated_at: NOW,
    });

    await store.createJob({
      id: "job_iso_a",
      buyer_account_id: a.body.account.id,
      host_id: null,
      status: "queued",
      model: MODEL,
      stream: 0,
      request_json: "{}",
      result_json: null,
      error: null,
      prompt_tokens: null,
      completion_tokens: null,
      gross_microusd: null,
      lease_expires_at: null,
      created_at: NOW,
      updated_at: NOW,
      completed_at: null,
      pool_id: poolA.id,
      billable: 0,
    });

    await store.appendAuditLog({
      id: "aud_iso_a",
      org_id: orgA.id,
      actor_type: "account",
      actor_id: a.body.account.id,
      action: "org.create",
      target_type: "org",
      target_id: orgA.id,
      ip: null,
      ua: null,
      meta_json: "{}",
      ts: NOW,
    });

    const headersB = cookieHeaders(b.cookie);

    const orgRead = await app.request(`/v1/orgs/${orgA.id}`, { headers: headersB }, env);
    expect(orgRead.status).toBe(404);

    const poolRead = await app.request(`/v1/pools/${poolA.id}`, { headers: headersB }, env);
    expect(poolRead.status).toBe(404);

    const hostRead = await app.request(
      `/v1/hosts/${hostA.id}/sell-idle`,
      { method: "POST", headers: headersB, body: JSON.stringify({ sell_idle: 1 }) },
      env,
    );
    expect(hostRead.status).toBe(404);

    const keyRead = await app.request(`/v1/api-keys/${createdKey.id}`, { method: "DELETE", headers: headersB }, env);
    expect(keyRead.status).toBe(404);

    const auditRead = await app.request(`/v1/orgs/${orgA.id}/audit`, { headers: headersB }, env);
    expect(auditRead.status).toBe(404);

    const usage = await json<{ jobs: Array<{ id: string }> }>(
      await app.request("/v1/usage", { headers: headersB }, env),
    );
    expect(usage.jobs.some((j) => j.id === "job_iso_a")).toBe(false);

    const jobRead = await app.request(
      `/v1/host/jobs/job_iso_a/start`,
      { method: "POST", headers: { Authorization: "Bearer sk-not-a-host", "Content-Type": "application/json" } },
      env,
    );
    expect(jobRead.status).toBe(401);

    const tokenRes = await app.request("/v1/host-tokens", { method: "POST", headers: cookieHeaders(b.cookie) }, env);
    const tokenB = (await json<{ token: string }>(tokenRes)).token;
    const jobAsB = await app.request(
      `/v1/host/jobs/job_iso_a/start`,
      { method: "POST", headers: { Authorization: `Bearer ${tokenB}`, "Content-Type": "application/json" } },
      env,
    );
    expect([404, 403, 409]).toContain(jobAsB.status);
    expect(jobAsB.status).not.toBe(200);
  });
});

