import { ed25519 } from "@noble/curves/ed25519.js";
import { describe, expect, it } from "vitest";
import { COORDINATOR_ID } from "@neuronpool/shared";
import { createApp } from "../app";
import { creditAccount } from "../billing/metering";
import { MemoryJobHub } from "../jobs/job-hub";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import { json, makeApp, signup, testEnv } from "../test-helpers";
import { coordinatorPubkeyB64, signCoordinator } from "../hosts/coordinator-key";
import type { FederationPeer, FederationSettlement } from "../types";
import {
  fetchAndStorePeerSummary,
  federationFetchCopy,
  refreshFederationPeers,
  requireFederationOps,
  settlementTotals,
  type FederationSettlementTotals,
} from "./federation/peers";
import { importPoolBundle, parsePoolExport, signPoolExport, verifyPoolExport } from "./federation/portability";
import { federationSignMessage } from "./federation/sign";
import { signCapacitySummary, verifyCapacitySummary, type CapacitySummary } from "./federation/summary";
import { CAPACITY_SIGN_DOMAIN } from "./federation/summary";

function seedB64(): string {
  const seed = new Uint8Array(32);
  seed[0] = 7;
  return btoa(String.fromCharCode(...seed));
}

function otherKey() {
  const seed = ed25519.utils.randomSecretKey();
  return { seed, pub: btoa(String.fromCharCode(...ed25519.getPublicKey(seed))) };
}

function signWithSeed(domain: string, payload: unknown, seedB64: string): string {
  return signCoordinator(federationSignMessage(domain, payload), { COORDINATOR_SIGNING_KEY: seedB64 });
}

describe("signed capacity summaries", () => {
  it("serves GET /.well-known/neuronpool-capacity.json signed with the coordinator key", async () => {
    const { app, store, env } = makeApp();
    const now = 1_700_000_000_000;
    const { cookie, body } = await signup(app, env, "cap@example.com");
    await store.upsertHost({
      sell_idle: 1,
      id: "host_cap",
      account_id: body.account.id,
      os: "linux",
      hostname: "box",
      runner: "llamacpp",
      models_json: JSON.stringify(["neuronpool-tiny-chat"]),
      resident_models_json: JSON.stringify(["neuronpool-tiny-chat"]),
      trust_level: "software",
      last_heartbeat_at: now,
      created_at: now,
      updated_at: now,
    });
    const appNow = createApp({ store, jobs: new MemoryJobHub(), now: () => now });
    const res = await appNow.request("/.well-known/neuronpool-capacity.json", {}, env);
    expect(res.status).toBe(200);
    const doc = await json<CapacitySummary>(res);
    expect(doc.coordinator_id).toBe(COORDINATOR_ID);
    expect(doc.pubkey_alg).toBe("ed25519");
    expect(doc.pubkey).toBe(coordinatorPubkeyB64(env));
    expect(verifyCapacitySummary(doc)).toBe(true);
    const tiny = doc.models.find((m) => m.id === "neuronpool-tiny-chat");
    expect(tiny?.ready).toBeGreaterThanOrEqual(1);
    expect(tiny?.trust_tiers.software).toBeGreaterThanOrEqual(1);
    expect(tiny?.pricing.input_microusd_per_token).toBeDefined();
    void cookie;
  });

  it("rejects a peer summary with a bad signature and stores a good one", async () => {
    const store = new MemoryNeuronpoolStore();
    const seed = seedB64();
    const env = { COORDINATOR_SIGNING_KEY: seed };
    const good = await signCapacitySummary(store, { ...env, APP_NAME: "Peer", APP_URL: "https://peer.test" }, 1_000, "https://peer.test/");
    expect(verifyCapacitySummary(good)).toBe(true);

    const { pub } = otherKey();
    const bad: CapacitySummary = { ...good, pubkey: pub };
    expect(verifyCapacitySummary(bad)).toBe(false);

    const peer = await store.upsertFederationPeer({
      id: "peer_sig",
      url: "https://peer.test",
      name: null,
      coordinator_id: null,
      pubkey: null,
      federation_key: null,
      share_bps: 8000,
      last_fetched_at: null,
      last_error: null,
      created_at: 1,
      updated_at: 1,
    });

    const rejected = await fetchAndStorePeerSummary(store, peer, 2_000, async () => new Response(JSON.stringify(bad), { status: 200 }));
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.error).toBe("bad_signature");
    expect(await store.getFederationSummary("peer_sig")).toBeNull();
    expect((await store.getFederationPeer("peer_sig"))?.last_error).toBe("bad_signature");

    const stored = await fetchAndStorePeerSummary(store, peer, 3_000, async () => new Response(JSON.stringify(good), { status: 200 }));
    expect(stored.ok).toBe(true);
    expect(await store.getFederationSummary("peer_sig")).toMatchObject({ coordinator_id: good.coordinator_id });
    expect((await store.getFederationPeer("peer_sig"))?.last_error).toBeNull();
  });

  it("POST /v1/federation/peers is ops-only and shows peers on the ops page", async () => {
    const store = new MemoryNeuronpoolStore();
    const seed = seedB64();
    const good = await signCapacitySummary(store, { COORDINATOR_SIGNING_KEY: seed, APP_NAME: "Peer", APP_URL: "https://peer.test" }, 1_000, "https://peer.test/");
    const app = createApp({
      store,
      jobs: new MemoryJobHub(),
      federationFetch: async (url) => {
        if (String(url).includes("neuronpool-capacity")) return new Response(JSON.stringify(good), { status: 200 });
        return new Response("no", { status: 404 });
      },
    });
    const env = testEnv();
    expect((await app.request("/v1/federation/peers", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ url: "https://peer.test" }) }, env)).status).toBe(503);
    env.OPS_KEY = "ops-secret";
    expect((await app.request("/v1/federation/peers", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer nope" }, body: JSON.stringify({ url: "https://peer.test" }) }, env)).status).toBe(401);
    const created = await app.request(
      "/v1/federation/peers",
      { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer ops-secret" }, body: JSON.stringify({ url: "https://peer.test" }) },
      env,
    );
    expect(created.status).toBe(201);
    const body = await json<{ peer: { url: string; id: string }; fetch: string }>(created);
    expect(body.peer.url).toBe("https://peer.test");
    expect(body.fetch).toBe("stored");
    const peerAudit = await store.listAuditLog({ action: "federation.peer.add" });
    expect(peerAudit).toHaveLength(1);
    expect(peerAudit[0]).toMatchObject({
      actor_type: "ops",
      actor_id: "ops",
      target_type: "federation_peer",
      target_id: body.peer.id,
      org_id: null,
    });
    expect(JSON.stringify(peerAudit)).not.toContain("ops-secret");

    const page = await app.request("/ops/federation", { headers: { Authorization: "Bearer ops-secret" } }, env);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("peer.test");
    expect(html).not.toContain('class="app-rail"');
  });

  it("ops federation HTML uses human fetch copy; JSON last_error stays the stored code", async () => {
    const now = 1_700_000_000_000;
    const { app, store, env } = makeApp();
    env.OPS_KEY = "ops-secret";
    await store.upsertFederationPeer({
      id: "peer_html_err",
      url: "https://peer-err.test",
      name: null,
      coordinator_id: null,
      pubkey: null,
      federation_key: null,
      share_bps: 8000,
      last_fetched_at: now,
      last_error: "bad_signature",
      created_at: 1,
      updated_at: 1,
    });
    expect(federationFetchCopy("bad_signature")).toBe("Bad signature");
    expect(federationFetchCopy("http_503")).toBe("HTTP 503");
    const page = await app.request("/ops/federation", { headers: { Authorization: "Bearer ops-secret" } }, env);
    const html = await page.text();
    expect(html).toContain("Bad signature");
    expect(html).not.toContain(">bad_signature<");
    expect(html).not.toContain(`>${now}<`);
    expect(html).not.toContain("last_fetched_at");
    const listed = await json<{ peers: Array<{ last_error: string | null; last_fetched_at: number | null }> }>(
      await app.request("/v1/federation/peers", { headers: { Authorization: "Bearer ops-secret" } }, env),
    );
    expect(listed.peers[0]?.last_error).toBe("bad_signature");
    expect(listed.peers[0]?.last_fetched_at).toBe(now);
  });

  it("ops federation is JSON without Accept and HTML with text/html when gated", async () => {
    const { app, env } = makeApp();
    const asJson = await app.request("/ops/federation", {}, env);
    expect(asJson.status).toBe(503);
    expect(await json<{ error: string }>(asJson)).toMatchObject({ error: "ops_unconfigured" });
    const asHtml = await app.request("/ops/federation", { headers: { Accept: "text/html" } }, env);
    expect(asHtml.status).toBe(503);
    expect(asHtml.headers.get("content-type")).toContain("text/html");
    const page = await asHtml.text();
    expect(page).not.toContain("ops_unconfigured");
    expect(page.trimStart().startsWith("{")).toBe(false);
  });

  it("accepts FEDERATION_ADMIN_TOKEN when OPS_KEY is unset", () => {
    expect(requireFederationOps({ FEDERATION_ADMIN_TOKEN: "fed-admin" }, "Bearer fed-admin")).toEqual({ ok: true });
    expect(requireFederationOps({}, "Bearer x")).toMatchObject({ ok: false, status: 503 });
  });

  it("hourly refresh skips a peer fetched within the hour", async () => {
    const store = new MemoryNeuronpoolStore();
    await store.upsertFederationPeer({
      id: "peer_hour",
      url: "https://peer.test",
      name: null,
      coordinator_id: null,
      pubkey: null,
      federation_key: null,
      share_bps: 8000,
      last_fetched_at: 1_000,
      last_error: null,
      created_at: 1,
      updated_at: 1,
    });
    let calls = 0;
    const result = await refreshFederationPeers({
      store,
      env: testEnv(),
      now: 1_000 + 10 * 60 * 1000,
      fetchImpl: async () => {
        calls += 1;
        return new Response("{}", { status: 200 });
      },
    });
    expect(result.fetched).toBe(0);
    expect(calls).toBe(0);
  });
});

describe("pool/host export-import", () => {
  it("round-trips export→import keeping host identities and membership", async () => {
    const { app, store, env } = makeApp();
    const { cookie, body: owner } = await signup(app, env, "owner@example.com");
    const { body: member } = await signup(app, env, "member@example.com");
    const poolRes = await app.request(
      "/v1/pools",
      { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: JSON.stringify({ name: "Squad", routing_mode: "prefer-pool" }) },
      env,
    );
    const poolId = (await json<{ pool: { id: string } }>(poolRes)).pool.id;
    await store.addPoolMember({ pool_id: poolId, account_id: member.account.id, role: "member", created_at: 2_000 });
    await store.upsertHost({
      sell_idle: 1,
      id: "host_portable",
      account_id: owner.account.id,
      os: "linux",
      hostname: "box",
      runner: "llamacpp",
      models_json: JSON.stringify(["neuronpool-tiny-chat"]),
      sign_pubkey: "sign-pub-abc",
      seal_pubkey: "seal-pub-xyz",
      trust_level: "software",
      last_heartbeat_at: null,
      created_at: 2_000,
      updated_at: 2_000,
    });
    await store.addPoolHost(poolId, "host_portable", 2_000);

    const exported = await app.request(`/v1/pools/${poolId}/export`, { headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    expect(exported.status).toBe(200);
    const bundle = await json<ReturnType<typeof signPoolExport>>(exported);
    expect(verifyPoolExport(bundle)).toBe(true);
    expect(bundle.hosts[0]).toMatchObject({ id: "host_portable", sign_pubkey: "sign-pub-abc", seal_pubkey: "seal-pub-xyz" });
    expect(bundle.members.some((m) => m.email === "member@example.com")).toBe(true);

    const dest = new MemoryNeuronpoolStore();
    const destOwner = await dest.createAccount("owner@example.com", "hash", 3_000);
    await dest.createAccount("member@example.com", "hash", 3_000);
    const imported = await importPoolBundle(dest, bundle, destOwner, 4_000);
    expect("error" in imported).toBe(false);
    if ("error" in imported) return;
    const host = imported.hosts.find((h) => h.id === "host_portable");
    expect(host).toMatchObject({ id: "host_portable", sign_pubkey: "sign-pub-abc", seal_pubkey: "seal-pub-xyz" });
    expect(imported.members.map((m) => m.role)).toEqual(["owner"]);
    expect(imported.invites.map((invite) => [invite.role, invite.max_uses])).toEqual([["member", 1]]);
    expect((await dest.listPoolHosts(imported.pool.id))).toContain("host_portable");
  });

  it("POST /v1/pools/import rejects a tampered bundle", async () => {
    const { app, store, env } = makeApp();
    const { cookie, body } = await signup(app, env, "imp@example.com");
    const pool = await store.createPool({
      id: "pool_imp",
      owner_account_id: body.account.id,
      name: "A",
      routing_mode: "pool",
      allow_public_spend: 0,
      created_at: 1,
      updated_at: 1,
    });
    await store.addPoolMember({ pool_id: pool.id, account_id: body.account.id, role: "owner", created_at: 1 });
    const exported = await app.request(`/v1/pools/${pool.id}/export`, { headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
    const bundle = await json<ReturnType<typeof signPoolExport>>(exported);
    bundle.pool.name = "tampered";
    const parsed = parsePoolExport(bundle);
    expect(parsed && verifyPoolExport(parsed)).toBe(false);
    const res = await app.request(
      "/v1/pools/import",
      { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: JSON.stringify(bundle) },
      env,
    );
    expect(res.status).toBe(400);
    expect(await json<{ error: string }>(res)).toMatchObject({ error: "bad_signature" });
  });
});

describe("gateway proxy to peer", () => {
  it("forwards when no local capacity and records a federation settlement", async () => {
    const store = new MemoryNeuronpoolStore();
    const seed = seedB64();
    const summary = await signCapacitySummary(
      store,
      { COORDINATOR_SIGNING_KEY: seed, APP_NAME: "Peer", APP_URL: "https://peer.test" },
      1_000,
      "https://peer.test/",
    );
    summary.models = summary.models.map((m) => (m.id === "neuronpool-tiny-chat" ? { ...m, ready: 3 } : m));
    const { signature: _sig, ...payload } = summary;
    const resigned: CapacitySummary = {
      ...payload,
      signature: signWithSeed(CAPACITY_SIGN_DOMAIN, payload, seed),
    };

    let forwardedAuth: string | null = null;
    let forwardedBody: string | null = null;
    const app = createApp({
      store,
      jobs: new MemoryJobHub(),
      federationFetch: async (url, init) => {
        if (String(url).includes("/v1/chat/completions")) {
          forwardedAuth = new Headers(init?.headers).get("Authorization");
          forwardedBody = String(init?.body ?? "");
          return new Response(
            JSON.stringify({
              id: "chatcmpl-peer",
              object: "chat.completion",
              choices: [{ index: 0, message: { role: "assistant", content: "from-peer" }, finish_reason: "stop" }],
              usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify(resigned), { status: 200 });
      },
    });
    const env = testEnv({ FEDERATION_KEY: "fed-shared", OPS_KEY: "ops-secret" });
    const { cookie, body } = await signup(app, env, "buyer-fed@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-fed", Date.now());
    await app.request(
      "/v1/federation/peers",
      { method: "POST", headers: { Authorization: "Bearer ops-secret", "Content-Type": "application/json" }, body: JSON.stringify({ url: "https://peer.test" }) },
      env,
    );
    const keyRes = await app.request(
      "/v1/api-keys",
      { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: "{}" },
      env,
    );
    const apiKey = (await json<{ key: string }>(keyRes)).key;
    const chat = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "hi" }] }),
      },
      env,
    );
    expect(chat.status).toBe(200);
    const completion = await json<{ choices: Array<{ message: { content: string } }> }>(chat);
    expect(completion.choices[0]?.message.content).toBe("from-peer");
    expect(forwardedAuth).toBe("Bearer fed-shared");
    expect(forwardedBody).toContain("neuronpool-tiny-chat");
    expect(forwardedBody).not.toMatch(/system prompt dump/i);
    const settlements = await store.listFederationSettlements();
    expect(settlements).toHaveLength(1);
    expect(settlements[0]?.model).toBe("neuronpool-tiny-chat");
    expect(settlements[0]?.prompt_tokens).toBe(4);
    expect(settlements[0]?.completion_tokens).toBe(2);
    expect(settlements[0]?.gross_microusd).toBeGreaterThan(0);
    expect(settlements[0]?.peer_share_microusd).toBeGreaterThan(0);
    const listed = await json<{ peers: Array<{ settlements: FederationSettlementTotals }> }>(
      await app.request("/v1/federation/peers", { headers: { Authorization: "Bearer ops-secret" } }, env),
    );
    expect(listed.peers[0]?.settlements).toEqual({
      count: 1,
      gross_microusd: settlements[0]?.gross_microusd,
      peer_share_microusd: settlements[0]?.peer_share_microusd,
      last_settlement_at: settlements[0]?.created_at,
    });
  });

  it("streams a mocked peer SSE body and settles after flush", async () => {
    const store = new MemoryNeuronpoolStore();
    const seed = seedB64();
    const summary = await signCapacitySummary(
      store,
      { COORDINATOR_SIGNING_KEY: seed, APP_NAME: "Peer", APP_URL: "https://peer.test" },
      1_000,
      "https://peer.test/",
    );
    const payload = { ...summary, models: summary.models.map((m) => (m.id === "neuronpool-tiny-chat" ? { ...m, ready: 1 } : m)) };
    const { signature: _s, ...unsigned } = payload;
    const resigned: CapacitySummary = { ...unsigned, signature: signWithSeed(CAPACITY_SIGN_DOMAIN, unsigned, seed) };

    const sse =
      "data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\n" +
      "data: {\"usage\":{\"prompt_tokens\":3,\"completion_tokens\":1}}\n\n" +
      "data: [DONE]\n\n";
    const app = createApp({
      store,
      jobs: new MemoryJobHub(),
      federationFetch: async (url) => {
        if (String(url).includes("/v1/chat/completions")) {
          return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
        }
        return new Response(JSON.stringify(resigned), { status: 200 });
      },
    });
    const env = testEnv({ FEDERATION_KEY: "fed-shared", OPS_KEY: "ops-secret" });
    const { cookie, body } = await signup(app, env, "stream-fed@example.com");
    await creditAccount(store, body.account.id, 10_000_000, "credit_pack", "seed-stream", Date.now());
    await app.request(
      "/v1/federation/peers",
      { method: "POST", headers: { Authorization: "Bearer ops-secret", "Content-Type": "application/json" }, body: JSON.stringify({ url: "https://peer.test" }) },
      env,
    );
    const keyRes = await app.request(
      "/v1/api-keys",
      { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}`, "Content-Type": "application/json" }, body: "{}" },
      env,
    );
    const apiKey = (await json<{ key: string }>(keyRes)).key;
    const chat = await app.request(
      "/v1/chat/completions",
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: "neuronpool-tiny-chat", messages: [{ role: "user", content: "hi" }], stream: true }),
      },
      env,
    );
    expect(chat.status).toBe(200);
    expect(await chat.text()).toContain("hi");
    expect(await store.listFederationSettlements()).toHaveLength(1);
  });
});

describe("settlement totals", () => {
  function settlement(over: Partial<FederationSettlement>): FederationSettlement {
    return {
      id: "s",
      peer_id: "p",
      job_id: null,
      model: "neuronpool-tiny-chat",
      prompt_tokens: 4,
      completion_tokens: 2,
      gross_microusd: 0,
      peer_share_microusd: 0,
      created_at: 0,
      ...over,
    };
  }

  function peerRow(id: string, url: string): FederationPeer {
    return {
      id,
      url,
      name: null,
      coordinator_id: null,
      pubkey: null,
      federation_key: null,
      share_bps: 8000,
      last_fetched_at: null,
      last_error: null,
      created_at: 1,
      updated_at: 1,
    };
  }

  it("rolls up count, sums and the latest settlement; empty is zero", () => {
    expect(settlementTotals([])).toEqual({ count: 0, gross_microusd: 0, peer_share_microusd: 0, last_settlement_at: null });
    expect(
      settlementTotals([
        settlement({ gross_microusd: 100, peer_share_microusd: 80, created_at: 5_000 }),
        settlement({ gross_microusd: 50, peer_share_microusd: 40, created_at: 2_000 }),
      ]),
    ).toEqual({ count: 2, gross_microusd: 150, peer_share_microusd: 120, last_settlement_at: 5_000 });
  });

  it("GET /v1/federation/peers and the ops page total settlements per peer, isolated between peers", async () => {
    const { app, store, env } = makeApp();
    env.OPS_KEY = "ops-secret";
    await store.upsertFederationPeer(peerRow("peer_a", "https://a.test"));
    await store.upsertFederationPeer(peerRow("peer_b", "https://b.test"));
    await store.upsertFederationPeer(peerRow("peer_c", "https://c.test"));
    await store.insertFederationSettlement(settlement({ id: "s1", peer_id: "peer_a", job_id: "job_s1", gross_microusd: 1_500_000, peer_share_microusd: 1_200_000, created_at: 5_000 }));
    await store.insertFederationSettlement(settlement({ id: "s2", peer_id: "peer_a", job_id: "job_s2", gross_microusd: 2_500_000, peer_share_microusd: 2_000_000, created_at: 9_000 }));
    await store.insertFederationSettlement(settlement({ id: "s3", peer_id: "peer_b", job_id: "job_s3", gross_microusd: 700_000, peer_share_microusd: 560_000, created_at: 7_000 }));

    const listed = await json<{ peers: Array<{ id: string; settlements: FederationSettlementTotals }> }>(
      await app.request("/v1/federation/peers", { headers: { Authorization: "Bearer ops-secret" } }, env),
    );
    const byId = Object.fromEntries(listed.peers.map((p) => [p.id, p.settlements]));
    expect(byId.peer_a).toEqual({ count: 2, gross_microusd: 4_000_000, peer_share_microusd: 3_200_000, last_settlement_at: 9_000 });
    expect(byId.peer_b).toEqual({ count: 1, gross_microusd: 700_000, peer_share_microusd: 560_000, last_settlement_at: 7_000 });
    expect(byId.peer_c).toEqual({ count: 0, gross_microusd: 0, peer_share_microusd: 0, last_settlement_at: null });

    const dup = await app.request(
      "/v1/federation/peers",
      { method: "POST", headers: { Authorization: "Bearer ops-secret", "Content-Type": "application/json" }, body: JSON.stringify({ url: "https://a.test" }) },
      env,
    );
    expect(dup.status).toBe(409);
    expect((await json<{ peer: { settlements: FederationSettlementTotals } }>(dup)).peer.settlements.count).toBe(2);

    const page = await app.request("/ops/federation", { headers: { Authorization: "Bearer ops-secret" } }, env);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("$4.00");
    expect(html).toContain("$3.20");
    expect(html).toContain("$0.70");
    expect(html).toContain("$0.56");
    expect(html).not.toContain(new Date(5_000).toISOString());
    expect(html).not.toContain("peer_share_microusd");
  });
});
