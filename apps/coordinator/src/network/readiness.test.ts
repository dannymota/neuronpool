import { OFFLINE_AFTER_MS } from "@neuronpool/shared";
import { describe, expect, it } from "vitest";
import {
  MIN_READY_ACCOUNTS,
  MIN_READY_HOSTS,
  MIN_READY_SUCCESS_RATE,
  READY_SUCCESS_WINDOW_MS,
  computeNetworkReadiness,
  evaluateReadiness,
  isSoftwareTrustOrBetter,
  readinessByModel,
} from "./readiness";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import { json, makeApp, signup } from "../test-helpers";
import type { NetworkReadiness } from "./readiness";
import type { Host, JobReliability } from "../types";

const NOW = 5_000_000;
const MODEL = "llama-3.1-8b-instruct";

const catalog = [{ id: MODEL }, { id: "gpt-oss-20b" }];

function host(overrides: Partial<Host> & { id: string }): Host {
  const models_json = overrides.models_json ?? JSON.stringify([MODEL]);
  return {
    account_id: `acct-${overrides.id}`,
    os: "linux",
    hostname: `box-${overrides.id}`,
    runner: "llamacpp",
    models_json,
    resident_models_json: models_json,
    trust_level: "software",
    last_heartbeat_at: NOW,
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  } as Host;
}

function threeTrustedHosts(): Host[] {
  return [
    host({ id: "h1", account_id: "acct-a" }),
    host({ id: "h2", account_id: "acct-b" }),
    host({ id: "h3", account_id: "acct-c" }),
  ];
}

function reliability(model = MODEL, completed = 20, failed = 0): JobReliability[] {
  return [{ model, completed, failed }];
}

describe("isSoftwareTrustOrBetter", () => {
  it("counts software (or better) and rejects none/unknown", () => {
    expect(isSoftwareTrustOrBetter("software")).toBe(true);
    expect(isSoftwareTrustOrBetter("none")).toBe(false);
    expect(isSoftwareTrustOrBetter(null)).toBe(false);
    expect(isSoftwareTrustOrBetter(undefined)).toBe(false);
  });
});

describe("evaluateReadiness (network + per-model)", () => {
  it("is ready when ≥3 software hosts across ≥2 accounts and ≥95% success", () => {
    const r = evaluateReadiness({ catalog, hosts: threeTrustedHosts(), reliability: reliability(), now: NOW });
    expect(r.is_ready).toBe(true);
    expect(r.reasons).toEqual([]);
    expect(r.software_trust_hosts).toBe(3);
    expect(r.distinct_accounts).toBe(3);
    expect(r.success_rate).toBe(1);

    const model = r.models.find((m) => m.model === MODEL)!;
    expect(model.is_ready).toBe(true);
    expect(model.software_trust_hosts).toBe(3);
    expect(model.distinct_accounts).toBe(3);
    expect(model.reasons).toEqual([]);
  });

  it("flags insufficient_hosts with only two trusted hosts", () => {
    const hosts = [host({ id: "h1", account_id: "acct-a" }), host({ id: "h2", account_id: "acct-b" })];
    const r = evaluateReadiness({ catalog, hosts, reliability: reliability(), now: NOW });
    expect(r.is_ready).toBe(false);
    expect(r.reasons).toContain("insufficient_hosts");
    expect(r.software_trust_hosts).toBe(2);
  });

  it("flags insufficient_accounts when 3 hosts share a single account", () => {
    const hosts = [
      host({ id: "h1", account_id: "solo" }),
      host({ id: "h2", account_id: "solo" }),
      host({ id: "h3", account_id: "solo" }),
    ];
    const r = evaluateReadiness({ catalog, hosts, reliability: reliability(), now: NOW });
    expect(r.is_ready).toBe(false);
    expect(r.reasons).toContain("insufficient_accounts");
    expect(r.reasons).not.toContain("insufficient_hosts");
    expect(r.distinct_accounts).toBe(1);
  });

  it("flags insufficient_success_rate below 95% and passes at exactly 95%", () => {
    const below = evaluateReadiness({
      catalog,
      hosts: threeTrustedHosts(),
      reliability: reliability(MODEL, 90, 10),
      now: NOW,
    });
    expect(below.is_ready).toBe(false);
    expect(below.reasons).toEqual(["insufficient_success_rate"]);
    expect(below.success_rate).toBeCloseTo(0.9, 10);

    const boundary = evaluateReadiness({
      catalog,
      hosts: threeTrustedHosts(),
      reliability: reliability(MODEL, 95, 5),
      now: NOW,
    });
    expect(boundary.success_rate).toBe(0.95);
    expect(boundary.is_ready).toBe(true);
    expect(boundary.reasons).toEqual([]);
  });

  it("is ready without a success rate when no jobs settled in the window", () => {
    const r = evaluateReadiness({ catalog, hosts: threeTrustedHosts(), reliability: [], now: NOW });
    expect(r.is_ready).toBe(true);
    expect(r.success_rate).toBeNull();
    expect(r.settled_jobs).toBe(0);
    expect(r.reasons).toEqual([]);
  });

  it("ignores offline hosts and trust 'none' hosts", () => {
    const hosts = [
      host({ id: "h1", account_id: "acct-a" }),
      host({ id: "h2", account_id: "acct-b" }),
      host({ id: "h_none", account_id: "acct-c", trust_level: "none" }),
      host({ id: "h_off", account_id: "acct-d", last_heartbeat_at: NOW - OFFLINE_AFTER_MS - 1 }),
    ];
    const r = evaluateReadiness({ catalog, hosts, reliability: reliability(), now: NOW });
    expect(r.software_trust_hosts).toBe(2);
    expect(r.is_ready).toBe(false);
    expect(r.reasons).toContain("insufficient_hosts");
  });

  it("does not count a host that has the model installed but not resident", () => {
    const hosts = [
      host({ id: "h1", account_id: "acct-a", resident_models_json: JSON.stringify([MODEL]) }),
      host({ id: "h2", account_id: "acct-b", resident_models_json: JSON.stringify([MODEL]) }),
      host({ id: "h_cold", account_id: "acct-c", resident_models_json: "[]" }),
    ];
    const r = evaluateReadiness({ catalog, hosts, reliability: reliability(), now: NOW });
    const model = r.models.find((m) => m.model === MODEL)!;
    expect(model.software_trust_hosts).toBe(2);
    expect(model.is_ready).toBe(false);
    expect(model.reasons).toContain("insufficient_hosts");
  });

  it("scopes per-model host/account counts to hosts advertising that model", () => {
    const hosts = [
      host({ id: "h1", account_id: "acct-a", models_json: JSON.stringify([MODEL]) }),
      host({ id: "h2", account_id: "acct-b", models_json: JSON.stringify([MODEL]) }),
      host({ id: "h3", account_id: "acct-c", models_json: JSON.stringify(["gpt-oss-20b"]) }),
    ];
    const r = evaluateReadiness({
      catalog,
      hosts,
      reliability: [
        { model: MODEL, completed: 20, failed: 0 },
        { model: "gpt-oss-20b", completed: 20, failed: 0 },
      ],
      now: NOW,
    });
    expect(r.is_ready).toBe(true);

    const model = r.models.find((m) => m.model === MODEL)!;
    expect(model.software_trust_hosts).toBe(2);
    expect(model.is_ready).toBe(false);
    expect(model.reasons).toContain("insufficient_hosts");

    const gpt = r.models.find((m) => m.model === "gpt-oss-20b")!;
    expect(gpt.software_trust_hosts).toBe(1);
    expect(gpt.is_ready).toBe(false);
  });

  it("carries the thresholds used in the network payload", () => {
    const r = evaluateReadiness({ catalog, hosts: [], reliability: [], now: NOW });
    expect(r.thresholds).toEqual({
      min_hosts: MIN_READY_HOSTS,
      min_accounts: MIN_READY_ACCOUNTS,
      min_success_rate: MIN_READY_SUCCESS_RATE,
      window_ms: READY_SUCCESS_WINDOW_MS,
    });
  });
});

describe("readinessByModel", () => {
  it("maps model id → is_ready", () => {
    const r = evaluateReadiness({ catalog, hosts: threeTrustedHosts(), reliability: reliability(), now: NOW });
    const map = readinessByModel(r);
    expect(map.get(MODEL)).toBe(true);
    expect(map.get("gpt-oss-20b")).toBe(false);
  });
});

describe("computeNetworkReadiness (over the store)", () => {
  it("reads live hosts + windowed job outcomes and reports readiness", async () => {
    const store = new MemoryNeuronpoolStore();
    const acctA = await store.createAccount("a@example.com", "pw", NOW);
    const acctB = await store.createAccount("b@example.com", "pw", NOW);
    const acctC = await store.createAccount("c@example.com", "pw", NOW);

    const trusted = (id: string, accountId: string): Host =>
      host({ id, account_id: accountId, models_json: JSON.stringify([MODEL]) });
    await store.upsertHost(trusted("h1", acctA.id));
    await store.upsertHost(trusted("h2", acctB.id));
    await store.upsertHost(trusted("h3", acctC.id));

    for (let i = 0; i < 20; i++) {
      await store.createJob({
        id: `job-${i}`,
        buyer_account_id: acctA.id,
        host_id: "h1",
        status: "completed",
        model: MODEL,
        stream: 0,
        request_json: "{}",
        result_json: null,
        error: null,
        prompt_tokens: 1,
        completion_tokens: 1,
        gross_microusd: 100,
        lease_expires_at: null,
        created_at: NOW - 1_000,
        updated_at: NOW,
        completed_at: NOW,
      });
    }
    await store.createJob({
      id: "job-old",
      buyer_account_id: acctA.id,
      host_id: "h1",
      status: "failed",
      model: MODEL,
      stream: 0,
      request_json: "{}",
      result_json: null,
      error: "old",
      prompt_tokens: 0,
      completion_tokens: 0,
      gross_microusd: null,
      lease_expires_at: null,
      created_at: NOW - READY_SUCCESS_WINDOW_MS - 1,
      updated_at: NOW,
      completed_at: NOW - READY_SUCCESS_WINDOW_MS - 1,
    });

    const r = await computeNetworkReadiness(store, NOW);
    expect(r.is_ready).toBe(true);
    expect(r.software_trust_hosts).toBe(3);
    expect(r.distinct_accounts).toBe(3);
    expect(r.success_rate).toBe(1);
    expect(r.settled_jobs).toBe(20);
    expect(readinessByModel(r).get(MODEL)).toBe(true);
  });

  it("is not ready on an empty network", async () => {
    const store = new MemoryNeuronpoolStore();
    const r = await computeNetworkReadiness(store, NOW);
    expect(r.is_ready).toBe(false);
    expect(r.software_trust_hosts).toBe(0);
    expect(r.reasons).toContain("insufficient_hosts");
  });
});

describe("GET /v1/network/readiness", () => {
  async function seedHost(
    store: { upsertHost: (h: Host) => Promise<Host> },
    accountId: string,
    id: string,
    models: string[],
  ): Promise<void> {
    await store.upsertHost(
      host({ id, account_id: accountId, models_json: JSON.stringify(models) }),
    );
  }

  it("reports a not-ready network with the thresholds and caches for 60s", async () => {
    const { app, env } = makeApp({ now: () => NOW });
    const res = await app.request("/v1/network/readiness", {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=60");
    const body = await json<NetworkReadiness>(res);
    expect(body.is_ready).toBe(false);
    expect(body.thresholds).toEqual({
      min_hosts: MIN_READY_HOSTS,
      min_accounts: MIN_READY_ACCOUNTS,
      min_success_rate: MIN_READY_SUCCESS_RATE,
      window_ms: READY_SUCCESS_WINDOW_MS,
    });
    expect(body.reasons).toContain("insufficient_hosts");
  });

  it("reports is_ready true once the floor is cleared", async () => {
    const { app, env, store } = makeApp({ now: () => NOW });
    const { body: acctA } = await signup(app, env, "readiness.a@example.com");
    const { body: acctB } = await signup(app, env, "readiness.b@example.com");
    await seedHost(store, acctA.account.id, "sw_1", [MODEL]);
    await seedHost(store, acctA.account.id, "sw_2", [MODEL]);
    await seedHost(store, acctB.account.id, "sw_3", [MODEL]);
    for (let i = 0; i < 20; i++) {
      await store.createJob({
        id: `job-${i}`,
        buyer_account_id: acctA.account.id,
        host_id: "sw_1",
        status: "completed",
        model: MODEL,
        stream: 0,
        request_json: "{}",
        result_json: null,
        error: null,
        prompt_tokens: 1,
        completion_tokens: 1,
        gross_microusd: 100,
        lease_expires_at: null,
        created_at: NOW - 1_000,
        updated_at: NOW,
        completed_at: NOW,
      });
    }

    const res = await app.request("/v1/network/readiness", {}, env);
    const body = await json<NetworkReadiness>(res);
    expect(body.is_ready).toBe(true);
    expect(body.software_trust_hosts).toBe(3);
    expect(body.distinct_accounts).toBe(2);
    expect(body.models.find((m) => m.model === MODEL)!.is_ready).toBe(true);
  });
});
