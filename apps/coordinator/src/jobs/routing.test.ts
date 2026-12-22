import { describe, expect, it } from "vitest";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import { allowsPublicSpend, eligibleHosts, hostResidentModels, publicHostsMeetingMinTrust, resolveMinTrust, resolvePoolBinding, resolveRoute } from "./routing";
import { type Candidate, DEFAULT_STATS, isConnectReady, maxConcurrency, scoreHost, selectHost } from "./scoring";
import type { ApiKey, Host, Pool, TrustLevel } from "../types";

const MODEL = "neuronpool-tiny-chat";
const NOW = 1_000_000;

function key(pool_id: string | null = null): Pick<ApiKey, "pool_id"> {
  return { pool_id };
}

async function seedAccount(store: MemoryNeuronpoolStore, email: string) {
  return store.createAccount(email, "pw", NOW);
}

async function seedHost(
  store: MemoryNeuronpoolStore,
  opts: {
    id: string;
    accountId: string;
    online?: boolean;
    trust?: TrustLevel;
    models?: string[];
    resident?: string[];
    sellIdle?: boolean;
    probation?: boolean;
    quarantined?: boolean;
  },
): Promise<Host> {
  const models = opts.models ?? [MODEL];
  return store.upsertHost({
    id: opts.id,
    account_id: opts.accountId,
    os: "linux",
    hostname: opts.id,
    runner: "llamacpp",
    models_json: JSON.stringify(models),
    resident_models_json: JSON.stringify(opts.resident ?? models),
    trust_level: opts.trust ?? "none",
    sell_idle: opts.sellIdle === false ? 0 : 1,
    probation: opts.probation ? 1 : 0,
    quarantined: opts.quarantined ? 1 : 0,
    last_heartbeat_at: opts.online === false ? NOW - 600_000 : NOW,
    created_at: NOW,
    updated_at: NOW,
  });
}

async function seedPool(store: MemoryNeuronpoolStore, id: string, ownerId: string, createdAt = NOW): Promise<Pool> {
  const pool = await store.createPool({
    id,
    owner_account_id: ownerId,
    name: id,
    routing_mode: "prefer-pool",
    allow_public_spend: 0,
    created_at: createdAt,
    updated_at: createdAt,
  });
  await store.addPoolMember({ pool_id: id, account_id: ownerId, role: "owner", created_at: createdAt });
  return pool;
}

describe("resolveRoute", () => {
  it("honours an explicit, case-insensitive header for every mode", () => {
    expect(resolveRoute("pool", key())).toBe("pool");
    expect(resolveRoute("self", key())).toBe("self");
    expect(resolveRoute("public", key())).toBe("public");
    expect(resolveRoute("public", key("pool_1"))).toBe("prefer-pool");
    expect(resolveRoute(" Prefer-Pool ", key())).toBe("prefer-pool");
  });

  it("defaults to prefer-pool for a pool-scoped key and public otherwise", () => {
    expect(resolveRoute(undefined, key("pool_1"))).toBe("prefer-pool");
    expect(resolveRoute(undefined, key(null))).toBe("public");
    expect(resolveRoute("", key("pool_1"))).toBe("prefer-pool");
  });

  it("falls back to the default for an unrecognised header rather than erroring", () => {
    expect(resolveRoute("garbage", key("pool_1"))).toBe("prefer-pool");
    expect(resolveRoute("garbage", key(null))).toBe("public");
  });
});

describe("resolveMinTrust", () => {
  it("honours a valid header over the key column", () => {
    expect(resolveMinTrust("hardware", { min_trust: "software" })).toBe("hardware");
    expect(resolveMinTrust(" EDR ", { min_trust: "hardware" })).toBe("edr");
    expect(resolveMinTrust("none", { min_trust: "software" })).toBe("none");
  });

  it("uses the key column, then software, and ignores an unrecognised header", () => {
    expect(resolveMinTrust(undefined, { min_trust: "hardware" })).toBe("hardware");
    expect(resolveMinTrust(undefined, {})).toBe("software");
    expect(resolveMinTrust("gold", { min_trust: "edr" })).toBe("edr");
    expect(resolveMinTrust("gold", {})).toBe("software");
  });
});

describe("allowsPublicSpend", () => {
  it("permits paid public fallback only when the pool opts in", () => {
    const base = { id: "p", owner_account_id: "a", name: "p", routing_mode: "prefer-pool", created_at: 0, updated_at: 0 } as const;
    expect(allowsPublicSpend({ ...base, allow_public_spend: 1 })).toBe(true);
    expect(allowsPublicSpend({ ...base, allow_public_spend: 0 })).toBe(false);
    expect(allowsPublicSpend(null)).toBe(false);
    expect(allowsPublicSpend(undefined)).toBe(false);
  });
});

describe("eligibleHosts", () => {
  it("self returns only the caller's own online hosts", async () => {
    const store = new MemoryNeuronpoolStore();
    const me = await seedAccount(store, "me@example.com");
    const other = await seedAccount(store, "other@example.com");
    await seedHost(store, { id: "mine", accountId: me.id });
    await seedHost(store, { id: "mine_offline", accountId: me.id, online: false });
    await seedHost(store, { id: "theirs", accountId: other.id });

    const hosts = await eligibleHosts(store, "self", me, MODEL, NOW);
    expect(hosts.map((h) => h.id)).toEqual(["mine"]);
  });

  it("public excludes trust_level none and hosts that do not advertise the model", async () => {
    const store = new MemoryNeuronpoolStore();
    const owner = await seedAccount(store, "owner@example.com");
    await seedHost(store, { id: "untrusted", accountId: owner.id, trust: "none" });
    await seedHost(store, { id: "trusted", accountId: owner.id, trust: "software" });
    await seedHost(store, { id: "wrong_model", accountId: owner.id, trust: "software", models: ["some-other-model"] });

    const hosts = await eligibleHosts(store, "public", { id: "asker" }, MODEL, NOW);
    expect(hosts.map((h) => h.id)).toEqual(["trusted"]);
  });

  it("public excludes any host, in a pool or not, unless it opted into sell_idle", async () => {
    const store = new MemoryNeuronpoolStore();
    const owner = await seedAccount(store, "owner@example.com");
    await seedPool(store, "pool_a", owner.id);
    await seedHost(store, { id: "solo", accountId: owner.id, trust: "software" });
    await seedHost(store, { id: "solo_optout", accountId: owner.id, trust: "software", sellIdle: false });
    await seedHost(store, { id: "pool_optout", accountId: owner.id, trust: "software", sellIdle: false });
    await store.addPoolHost("pool_a", "pool_optout", NOW);
    await seedHost(store, { id: "pool_optin", accountId: owner.id, trust: "software", sellIdle: true });
    await store.addPoolHost("pool_a", "pool_optin", NOW);

    const hosts = await eligibleHosts(store, "public", { id: "asker" }, MODEL, NOW);
    expect(hosts.map((h) => h.id).sort()).toEqual(["pool_optin", "solo"]);
  });

  it("public still excludes a sell_idle pool host at trust_level none", async () => {
    const store = new MemoryNeuronpoolStore();
    const owner = await seedAccount(store, "owner@example.com");
    await seedPool(store, "pool_a", owner.id);
    await seedHost(store, { id: "pool_untrusted", accountId: owner.id, trust: "none", sellIdle: true });
    await store.addPoolHost("pool_a", "pool_untrusted", NOW);

    const hosts = await eligibleHosts(store, "public", { id: "asker" }, MODEL, NOW);
    expect(hosts).toEqual([]);
  });

  it("pool routing is unchanged regardless of the sell_idle flag", async () => {
    const store = new MemoryNeuronpoolStore();
    const owner = await seedAccount(store, "owner@example.com");
    await seedPool(store, "pool_a", owner.id);
    await seedHost(store, { id: "opted_out", accountId: owner.id, trust: "none" });
    await store.addPoolHost("pool_a", "opted_out", NOW);
    await seedHost(store, { id: "opted_in", accountId: owner.id, trust: "none", sellIdle: true });
    await store.addPoolHost("pool_a", "opted_in", NOW);

    const hosts = await eligibleHosts(store, "pool", owner, MODEL, NOW);
    expect(hosts.map((h) => h.id).sort()).toEqual(["opted_in", "opted_out"]);
  });

  it("public excludes quarantined and on-probation hosts", async () => {
    const store = new MemoryNeuronpoolStore();
    const owner = await seedAccount(store, "owner@example.com");
    await seedHost(store, { id: "trusted", accountId: owner.id, trust: "software" });
    await seedHost(store, { id: "quarantined", accountId: owner.id, trust: "software", quarantined: true });
    await seedHost(store, { id: "probation", accountId: owner.id, trust: "software", probation: true });

    const hosts = await eligibleHosts(store, "public", { id: "asker" }, MODEL, NOW);
    expect(hosts.map((h) => h.id)).toEqual(["trusted"]);
  });

  it("public min-trust floor keeps only hosts at or above the requested tier", async () => {
    const store = new MemoryNeuronpoolStore();
    const owner = await seedAccount(store, "owner@example.com");
    await seedHost(store, { id: "sw", accountId: owner.id, trust: "software" });
    await seedHost(store, { id: "hw", accountId: owner.id, trust: "hardware" });
    await seedHost(store, { id: "edr", accountId: owner.id, trust: "edr" });

    expect((await eligibleHosts(store, "public", { id: "asker" }, MODEL, NOW, null, "software")).map((h) => h.id).sort()).toEqual([
      "edr",
      "hw",
      "sw",
    ]);
    expect((await eligibleHosts(store, "public", { id: "asker" }, MODEL, NOW, null, "edr")).map((h) => h.id).sort()).toEqual(["edr", "hw"]);
    expect((await eligibleHosts(store, "public", { id: "asker" }, MODEL, NOW, null, "hardware")).map((h) => h.id)).toEqual(["hw"]);
    expect((await publicHostsMeetingMinTrust(store, MODEL, NOW, "hardware")).meeting.map((h) => h.id)).toEqual(["hw"]);
  });

  it("pool ignores quarantine/probation", async () => {
    const store = new MemoryNeuronpoolStore();
    const owner = await seedAccount(store, "owner@example.com");
    await seedPool(store, "pool_a", owner.id);
    await seedHost(store, { id: "q_host", accountId: owner.id, trust: "none", quarantined: true });
    await store.addPoolHost("pool_a", "q_host", NOW);
    await seedHost(store, { id: "p_host", accountId: owner.id, trust: "none", probation: true });
    await store.addPoolHost("pool_a", "p_host", NOW);

    const hosts = await eligibleHosts(store, "pool", owner, MODEL, NOW);
    expect(hosts.map((h) => h.id).sort()).toEqual(["p_host", "q_host"]);
  });

  it("pool returns online hosts attached to the caller's pools regardless of trust", async () => {
    const store = new MemoryNeuronpoolStore();
    const owner = await seedAccount(store, "owner@example.com");
    const stranger = await seedAccount(store, "stranger@example.com");
    await seedPool(store, "pool_a", owner.id);
    await seedPool(store, "pool_b", stranger.id);
    await seedHost(store, { id: "pool_host", accountId: owner.id, trust: "none" });
    await store.addPoolHost("pool_a", "pool_host", NOW);
    await seedHost(store, { id: "foreign_host", accountId: stranger.id, trust: "software" });
    await store.addPoolHost("pool_b", "foreign_host", NOW);
    await seedHost(store, { id: "loose_host", accountId: owner.id, trust: "software" });

    const hosts = await eligibleHosts(store, "pool", owner, MODEL, NOW);
    expect(hosts.map((h) => h.id)).toEqual(["pool_host"]);
  });

  it("excludes a host that has the model installed but not resident", async () => {
    const store = new MemoryNeuronpoolStore();
    const me = await seedAccount(store, "me@example.com");
    await seedHost(store, { id: "cold", accountId: me.id, trust: "software", models: [MODEL], resident: [] });
    await seedHost(store, { id: "warm", accountId: me.id, trust: "software", models: [MODEL], resident: [MODEL] });

    const self = await eligibleHosts(store, "self", me, MODEL, NOW);
    expect(self.map((h) => h.id)).toEqual(["warm"]);
    const pub = await eligibleHosts(store, "public", { id: "asker" }, MODEL, NOW);
    expect(pub.map((h) => h.id)).toEqual(["warm"]);
  });

  it("treats a missing resident set as the advertised models (legacy hosts)", async () => {
    const store = new MemoryNeuronpoolStore();
    const me = await seedAccount(store, "legacy@example.com");
    await store.upsertHost({
      id: "legacy",
      account_id: me.id,
      os: "linux",
      hostname: "legacy",
      runner: "llamacpp",
      models_json: JSON.stringify([MODEL]),
      trust_level: "software",
      last_heartbeat_at: NOW,
      created_at: NOW,
      updated_at: NOW,
    });
    expect(hostResidentModels((await store.getHost("legacy"))!)).toEqual([MODEL]);
    const self = await eligibleHosts(store, "self", me, MODEL, NOW);
    expect(self.map((h) => h.id)).toEqual(["legacy"]);
  });
});

function scoredHost(overrides: Partial<Host> = {}): Host {
  return {
    id: "h",
    account_id: "acct",
    os: "linux",
    hostname: "h",
    runner: "llamacpp",
    models_json: JSON.stringify([MODEL]),
    trust_level: "software",
    sell_idle: 1,
    reputation: 50,
    probation: 0,
    quarantined: 0,
    last_heartbeat_at: NOW,
    created_at: NOW,
    updated_at: NOW,
    ...overrides,
  };
}

function candidate(host: Host, stats: Partial<Candidate["stats"]> = {}): Candidate {
  return { host, stats: { ...DEFAULT_STATS, ...stats } };
}

describe("scoreHost", () => {
  it("ranks a higher-reputation host above an otherwise-identical one", () => {
    const high = scoredHost({ id: "high", reputation: 90 });
    const low = scoredHost({ id: "low", reputation: 55 });
    expect(scoreHost(high)).toBeGreaterThan(scoreHost(low));
  });

  it("prefers lower TTFT and higher TPS EWMA", () => {
    const host = scoredHost({ id: "same" });
    expect(scoreHost(host, 0, { tps: null, first_ms: 200 })).toBeGreaterThan(scoreHost(host, 0, { tps: null, first_ms: 2_000 }));
    expect(scoreHost(host, 0, { tps: 80, first_ms: null })).toBeGreaterThan(scoreHost(host, 0, { tps: 10, first_ms: null }));
  });

  it("rewards Connect-readiness and the software trust tier, and penalises probation", () => {
    const base = scoredHost({ id: "base", trust_level: "none" });
    const connect = scoredHost({ id: "connect", trust_level: "none", seal_pubkey: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=" });
    expect(scoreHost(connect)).toBeGreaterThan(scoreHost(base));

    const trusted = scoredHost({ id: "trusted", trust_level: "software" });
    const untrusted = scoredHost({ id: "untrusted", trust_level: "none" });
    expect(scoreHost(trusted)).toBeGreaterThan(scoreHost(untrusted));

    const onProbation = scoredHost({ id: "prob", probation: 1 });
    const cleared = scoredHost({ id: "clear", probation: 0 });
    expect(scoreHost(cleared)).toBeGreaterThan(scoreHost(onProbation));
  });
});

describe("selectHost", () => {
  it("returns the highest-scoring assignable host", () => {
    const best = scoredHost({ id: "best", reputation: 88 });
    const mid = scoredHost({ id: "mid", reputation: 70 });
    const winner = selectHost([candidate(mid), candidate(best)]);
    expect(winner?.id).toBe("best");
  });

  it("never assigns a quarantined host even at the top reputation", () => {
    const quarantined = scoredHost({ id: "q", reputation: 100, quarantined: 1 });
    const healthy = scoredHost({ id: "ok", reputation: 55 });
    expect(selectHost([candidate(quarantined), candidate(healthy)])?.id).toBe("ok");
  });

  it("skips a host at its max_concurrency cap and picks the free lower-rep host", () => {
    const busy = candidate(scoredHost({ id: "busy", reputation: 95, max_concurrency: 1 }), { inFlight: 1 });
    const free = candidate(scoredHost({ id: "free", reputation: 60, max_concurrency: 1 }), { inFlight: 0 });
    expect(selectHost([busy, free])?.id).toBe("free");
  });

  it("returns null when every candidate is at capacity", () => {
    const a = candidate(scoredHost({ id: "a", max_concurrency: 1 }), { inFlight: 1 });
    const b = candidate(scoredHost({ id: "b", max_concurrency: 2 }), { inFlight: 2 });
    expect(selectHost([a, b])).toBeNull();
  });

  it("breaks ties by least-recently-assigned (never-assigned wins, then oldest)", () => {
    const recent = candidate(scoredHost({ id: "recent" }), { lastAssignedAt: NOW });
    const never = candidate(scoredHost({ id: "never" }), { lastAssignedAt: null });
    expect(selectHost([recent, never])?.id).toBe("never");

    const older = candidate(scoredHost({ id: "older" }), { lastAssignedAt: NOW - 10_000 });
    const newer = candidate(scoredHost({ id: "newer" }), { lastAssignedAt: NOW });
    expect(selectHost([newer, older])?.id).toBe("older");
  });
});

describe("maxConcurrency / isConnectReady helpers", () => {
  it("defaults max_concurrency to 1 and floors invalid values", () => {
    expect(maxConcurrency({ max_concurrency: undefined })).toBe(1);
    expect(maxConcurrency({ max_concurrency: 0 })).toBe(1);
    expect(maxConcurrency({ max_concurrency: 3 })).toBe(3);
    expect(maxConcurrency({ max_concurrency: 2.9 })).toBe(2);
  });

  it("treats a published seal key as Connect-ready", () => {
    expect(isConnectReady({ seal_pubkey: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=" })).toBe(true);
    expect(isConnectReady({ seal_pubkey: "c2VhbA==" })).toBe(false);
    expect(isConnectReady({ seal_pubkey: "" })).toBe(false);
    expect(isConnectReady({ seal_pubkey: null })).toBe(false);
  });
});

describe("resolvePoolBinding", () => {
  it("pins a pool-scoped key to its pool and returns that pool's eligible hosts", async () => {
    const store = new MemoryNeuronpoolStore();
    const owner = await seedAccount(store, "owner@example.com");
    await seedPool(store, "pool_a", owner.id);
    await seedHost(store, { id: "h1", accountId: owner.id });
    await store.addPoolHost("pool_a", "h1", NOW);

    const binding = await resolvePoolBinding(store, owner, key("pool_a"), MODEL, NOW);
    expect(binding.pool?.id).toBe("pool_a");
    expect(binding.hosts.map((h) => h.id)).toEqual(["h1"]);
  });

  it("for an unscoped key picks the first caller pool that has an eligible host", async () => {
    const store = new MemoryNeuronpoolStore();
    const owner = await seedAccount(store, "owner@example.com");
    await seedPool(store, "pool_old", owner.id, NOW - 10_000);
    await seedPool(store, "pool_new", owner.id, NOW);
    await seedHost(store, { id: "old_host", accountId: owner.id });
    await store.addPoolHost("pool_old", "old_host", NOW);

    const binding = await resolvePoolBinding(store, owner, key(null), MODEL, NOW);
    expect(binding.pool?.id).toBe("pool_old");
    expect(binding.hosts.map((h) => h.id)).toEqual(["old_host"]);
  });

  it("returns the preferred pool with no hosts when nothing eligible is online", async () => {
    const store = new MemoryNeuronpoolStore();
    const owner = await seedAccount(store, "owner@example.com");
    await seedPool(store, "pool_a", owner.id);
    await seedHost(store, { id: "offline", accountId: owner.id, online: false });
    await store.addPoolHost("pool_a", "offline", NOW);

    const binding = await resolvePoolBinding(store, owner, key("pool_a"), MODEL, NOW);
    expect(binding.pool?.id).toBe("pool_a");
    expect(binding.hosts).toEqual([]);
  });
});
