import { isLoopbackApi } from "./sim-users";
import { describe, expect, it } from "vitest";
import type { Bindings } from "../../apps/coordinator/src/types.ts";
import { createMemoryTransport, type E2eTransport } from "./e2e.ts";
import { extraIp, formatTable, parseArgs, redact, runSim, userIp, validateArgs } from "./sim-users.ts";

describe("sim-users helpers", () => {
  it("parses CLI flags", () => {
    const args = parseArgs([
      "--api",
      "http://127.0.0.1:9999",
      "--users",
      "12",
      "--pool-every",
      "3",
      "--ip-prefix",
      "198.51.100.",
      "--run",
      "t1",
      "--persist-to",
      ".wrangler/sim-state",
      "--seed-credits",
      "--no-host",
      "--json",
      "sim.json",
    ]);
    expect(args).toMatchObject({
      api: "http://127.0.0.1:9999",
      users: 12,
      poolEvery: 3,
      ipPrefix: "198.51.100.",
      run: "t1",
      persistTo: ".wrangler/sim-state",
      seedCredits: true,
      host: false,
      jsonOut: "sim.json",
      help: false,
    });

    const defaults = parseArgs([]);
    expect(defaults.api).toBe(process.env.NEURONPOOL_API_URL ?? "http://127.0.0.1:8800");
    expect(defaults.users).toBe(8);
    expect(defaults.poolEvery).toBe(4);
    expect(defaults.ipPrefix).toBe("203.0.113.");
    expect(defaults.run).toMatch(/^[a-z0-9]+$/);
    expect(defaults.host).toBe(true);
    expect(defaults.seedCredits).toBe(false);
    expect(defaults.persistTo).toBeUndefined();
    expect(defaults.jsonOut).toBeUndefined();
    expect(parseArgs(["--help"]).help).toBe(true);
    expect(parseArgs(["-h"]).help).toBe(true);
  });

  it("rejects unusable counts (an invite needs max_uses ≥ 1, so --pool-every ≥ 2)", () => {
    expect(validateArgs({ users: 8, poolEvery: 4, run: "ok" })).toBeNull();
    expect(validateArgs({ users: 0, poolEvery: 4, run: "ok" })).toMatch(/--users/);
    expect(validateArgs({ users: 8, poolEvery: 1, run: "ok" })).toMatch(/--pool-every/);
    expect(validateArgs({ users: 8, poolEvery: Number.NaN, run: "ok" })).toMatch(/--pool-every/);
    expect(validateArgs({ users: 8, poolEvery: 4, run: "bad tag" })).toMatch(/--run/);
  });

  it("keeps the negatives IP outside the user range", () => {
    expect(userIp("203.0.113.", 0)).toBe("203.0.113.0");
    expect(userIp("203.0.113.", 251)).toBe("203.0.113.1");
    for (const run of ["a", "t1", "lz9x", Date.now().toString(36)]) {
      const octet = Number(extraIp("203.0.113.", run).slice("203.0.113.".length));
      expect(octet).toBeGreaterThanOrEqual(250);
      expect(octet).toBeLessThanOrEqual(254);
    }
    expect(extraIp("203.0.113.", "same")).toBe(extraIp("203.0.113.", "same"));
  });

  it("redacts keys, host tokens, and session cookies from details", () => {
    const leaked = [
      "key sk-neuronpool-abcDEF123_xyz-789 and ht-sharepool-ZZZ999",
      "cookie neuronpool_session=deadbeefcafe; Path=/",
      '{"session_id":"s3cr3t"}',
    ].join("\n");
    const clean = redact(leaked);
    expect(clean).not.toContain("abcDEF123");
    expect(clean).not.toContain("ZZZ999");
    expect(clean).not.toContain("deadbeefcafe");
    expect(clean).not.toContain("s3cr3t");
    expect(clean).toContain("sk-neuronpool-…");
    expect(clean).toContain("neuronpool_session=…");
    expect(clean).not.toContain("\n");
  });

  it("prints a name | ok | detail table", () => {
    const table = formatTable([
      { name: "A.signup", ok: true, detail: "5 users" },
      { name: "G.too_many_messages", ok: false, detail: "expected 413" },
    ]);
    const lines = table.split("\n");
    expect(lines[0]).toMatch(/^name\s+\| ok\s+\| detail$/);
    expect(lines[1]).toMatch(/^A\.signup\s+\| ok\s+\| 5 users$/);
    expect(lines[2]).toMatch(/^G\.too_many_messages \| FAIL \| expected 413$/);
  });
});

describe("sim-users in-process (memory store)", () => {
  it("runs every scenario ok with 5 users and one pool of 5", async () => {
    const transport = await createMemoryTransport();
    const result = await runSim(transport, {
      users: 5,
      poolEvery: 5,
      ipPrefix: "203.0.113.",
      run: `t${Date.now().toString(36)}`,
      host: true,
      seedCredits: false,
    });
    const failed = result.scenarios.filter((s) => !s.ok).map((s) => `${s.name}: ${s.detail}`);
    expect(failed).toEqual([]);
    expect(result.ok).toBe(result.total);
    expect(result.scenarios.map((s) => s.name)).toEqual([
      "A.signup",
      "B.password_short",
      "B.terms_required",
      "B.email_taken",
      "B.rate_limit",
      "C.login",
      "D.keys",
      "E.pool_create",
      "E.invite_join",
      "E.invite_used_up",
      "E.pool_keys",
      "E.non_member_key",
      "E.pool_members",
      "F.host",
      "G.pool_chat",
      "G.no_pool_hosts",
      "G.self_no_hosts",
      "G.bad_key",
      "G.model_not_found",
      "G.too_many_messages",
      "H.usage",
      "I.ops_notify",
    ]);
    expect(result.skipped).toEqual(["B.rate_limit", "G.no_pool_hosts", "I.ops_notify"]);
    const rateLimit = result.scenarios.find((s) => s.name === "B.rate_limit");
    expect(rateLimit?.detail).toMatch(/^rate limits not enforced/);
    expect(result.scenarios.find((s) => s.name === "E.invite_used_up")?.detail).toContain("410 invite_used_up");
    expect(result.scenarios.find((s) => s.name === "E.non_member_key")?.detail).toContain("403 forbidden");
    expect(result.scenarios.find((s) => s.name === "G.pool_chat")?.detail).toMatch(/^3 streamed \+ 2 non-stream/);
    for (const s of result.scenarios) {
      expect(s.detail).not.toMatch(/sk-neuronpool-[A-Za-z0-9]/);
      expect(s.detail).not.toMatch(/ht-neuronpool-[A-Za-z0-9]/);
      expect(s.detail).not.toContain("neuronpool_session=");
    }
  }, 120_000);

  it("skips the host-dependent scenarios with a reason under --no-host", async () => {
    const transport = await createMemoryTransport();
    const result = await runSim(transport, {
      users: 2,
      poolEvery: 2,
      ipPrefix: "203.0.113.",
      run: `n${Date.now().toString(36)}`,
      host: false,
      seedCredits: false,
    });
    const byName = new Map(result.scenarios.map((s) => [s.name, s]));
    expect(byName.get("F.host")?.ok).toBe(false);
    expect(byName.get("G.pool_chat")).toMatchObject({ ok: true, detail: expect.stringMatching(/^skipped: --no-host/) });
    expect(byName.get("H.usage")).toMatchObject({ ok: true, detail: expect.stringMatching(/^skipped: --no-host/) });
    expect(byName.get("G.no_pool_hosts")).toMatchObject({ ok: true, detail: expect.stringContaining("503 no_pool_hosts") });
    expect(result.skipped).toEqual(expect.arrayContaining(["B.rate_limit", "G.pool_chat", "H.usage"]));
    expect(result.scenarios.filter((s) => !s.ok).map((s) => s.name)).toEqual(["F.host"]);
  }, 120_000);
});

describe("--ip-spoof", () => {
  it("defaults to auto, parses on/off, and auto means loopback only", () => {
    expect(parseArgs([]).ipSpoof).toBe("auto");
    expect(parseArgs(["--ip-spoof", "off"]).ipSpoof).toBe(false);
    expect(parseArgs(["--ip-spoof", "on"]).ipSpoof).toBe(true);
    expect(isLoopbackApi("http://127.0.0.1:8800")).toBe(true);
    expect(isLoopbackApi("https://neuronpool.org")).toBe(false);
  });
});

async function createEdgeLimitedTransport(): Promise<E2eTransport> {
  const { createApp } = await import("../../apps/coordinator/src/app.ts");
  const { MemoryJobHub } = await import("../../apps/coordinator/src/jobs/job-hub.ts");
  const { MemoryNeuronpoolStore } = await import("../../apps/coordinator/src/storage/memory-store.ts");
  const { creditAccount } = await import("../../apps/coordinator/src/billing/metering.ts");
  const { fakeRateLimit } = await import("../../apps/coordinator/src/rate-limit.ts");
  const { testEnv } = await import("../../apps/coordinator/src/test-helpers.ts");
  const store = new MemoryNeuronpoolStore();
  const app = createApp({ store, jobs: new MemoryJobHub(), rateLimits: { RL_SIGNUP: fakeRateLimit(5) } });
  const env = testEnv({ STRIPE_WEBHOOK_SECRET: "whsec_test", APP_URL: "https://neuronpool.org" });
  return {
    kind: "memory",
    fetch: (path, init) => app.request(path, init, env),
    async credit(accountId, microusd) {
      await creditAccount(store, accountId, microusd, "credit_pack", `seed:sim:${accountId}`, Date.now());
    },
    async patchHost() {
      throw new Error("not used by sim-users");
    },
    listLedger: (accountId) => store.listLedger(accountId, 50),
    listPoolUsage: (poolId) => store.listPoolUsage(poolId, 0),
  };
}

async function createOpsTransport(sent: Array<Record<string, unknown>>): Promise<E2eTransport> {
  const { createApp } = await import("../../apps/coordinator/src/app.ts");
  const { MemoryJobHub } = await import("../../apps/coordinator/src/jobs/job-hub.ts");
  const { MemoryNeuronpoolStore } = await import("../../apps/coordinator/src/storage/memory-store.ts");
  const { fakeRateLimit } = await import("../../apps/coordinator/src/rate-limit.ts");
  const { testEnv } = await import("../../apps/coordinator/src/test-helpers.ts");
  const store = new MemoryNeuronpoolStore();
  const app = createApp({ store, jobs: new MemoryJobHub(), rateLimits: { RL_SIGNUP: fakeRateLimit(10_000) } });
  const email = {
    send: async (message: unknown) => {
      sent.push(message as Record<string, unknown>);
      return { messageId: "msg_1" };
    },
  };
  const env = testEnv({ OPS_KEY: "ops-secret", NOTIFY_FROM: "ops@example.com", EMAIL: email as unknown as NonNullable<Bindings["EMAIL"]> });
  return {
    kind: "memory",
    fetch: (path, init) => app.request(path, init, env),
    async credit() {},
    async patchHost() {
      throw new Error("not used by sim-users");
    },
    listLedger: (accountId) => store.listLedger(accountId, 50),
    listPoolUsage: (poolId) => store.listPoolUsage(poolId, 0),
  };
}

describe("sim-users ops delivery check (NEURONPOOL_OPS_KEY)", () => {
  it("runs the negatives with the key, and the live send only with a mailbox", async () => {
    const sent: Array<Record<string, unknown>> = [];
    const result = await runSim(await createOpsTransport(sent), {
      users: 2,
      poolEvery: 2,
      ipPrefix: "203.0.113.",
      run: `o${Date.now().toString(36)}`,
      host: false,
      seedCredits: false,
      opsKey: "ops-secret",
      opsEmail: "ops@example.com",
    });
    const ops = result.scenarios.find((s) => s.name === "I.ops_notify");
    expect(ops).toMatchObject({ ok: true, detail: expect.stringContaining("test mail sent via cloudflare") });
    expect(ops?.detail).toContain("wrong key → 401, bad address → 400");
    expect(sent).toHaveLength(1);
    expect(sent[0]?.to).toBe("ops@example.com");
    expect(result.skipped).not.toContain("I.ops_notify");

    const quiet: Array<Record<string, unknown>> = [];
    const negativesOnly = await runSim(await createOpsTransport(quiet), {
      users: 2,
      poolEvery: 2,
      ipPrefix: "203.0.113.",
      run: `p${Date.now().toString(36)}`,
      host: false,
      seedCredits: false,
      opsKey: "ops-secret",
    });
    expect(negativesOnly.scenarios.find((s) => s.name === "I.ops_notify")).toMatchObject({
      ok: true,
      detail: expect.stringContaining("live send skipped"),
    });
    expect(quiet).toEqual([]);
  }, 120_000);
});

describe("sim-users at the edge (shared IP, RL_SIGNUP 5/min)", () => {
  const edge = (users: number, run: string) => ({ users, poolEvery: 2, ipPrefix: "203.0.113.", run, host: false, seedCredits: false, ipSpoof: false });

  it("--users 2 keeps all three signup negatives running for real; the burst's 429 is the 6th attempt", async () => {
    const result = await runSim(await createEdgeLimitedTransport(), edge(2, `e${Date.now().toString(36)}`));
    const byName = new Map(result.scenarios.map((s) => [s.name, s]));
    expect(byName.get("B.password_short")).toMatchObject({ ok: true, detail: expect.stringContaining("400 password_short") });
    expect(byName.get("B.terms_required")).toMatchObject({ ok: true, detail: expect.stringContaining("400 terms_required") });
    expect(byName.get("B.email_taken")).toMatchObject({ ok: true, detail: expect.stringContaining("409 email_taken") });
    expect(byName.get("B.rate_limit")).toMatchObject({
      ok: true,
      detail: expect.stringMatching(/^429 rate_limited at burst attempt 4 \(edge-enforced, shared IP\)/),
    });
    expect(result.skipped.filter((name) => name.startsWith("B."))).toEqual([]);
    expect(result.scenarios.filter((s) => !s.ok).map((s) => s.name)).toEqual(["F.host"]);
  }, 120_000);

  it("above that ceiling the probes the shared limit beats skip with a reason instead of failing", async () => {
    const result = await runSim(await createEdgeLimitedTransport(), edge(5, `f${Date.now().toString(36)}`));
    const byName = new Map(result.scenarios.map((s) => [s.name, s]));
    expect(byName.get("B.password_short")).toMatchObject({
      ok: true,
      detail: expect.stringMatching(/^short-password probe hit the shared-IP signup limit/),
    });
    expect(byName.get("B.terms_required")).toMatchObject({ ok: true, detail: expect.stringMatching(/^terms probe hit the shared-IP signup limit/) });
    expect(byName.get("B.email_taken")).toMatchObject({
      ok: true,
      detail: expect.stringMatching(/^duplicate-email probe hit the shared-IP signup limit/),
    });
    expect(byName.get("B.rate_limit")).toMatchObject({ ok: true, detail: expect.stringMatching(/^429 rate_limited at burst attempt 4 \(edge-enforced/) });
    expect(result.skipped).toEqual(expect.arrayContaining(["B.password_short", "B.terms_required", "B.email_taken"]));
    expect(result.scenarios.filter((s) => !s.ok).map((s) => s.name)).toEqual(["F.host"]);
  }, 120_000);
});
