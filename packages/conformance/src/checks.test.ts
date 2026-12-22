import { describe, expect, it } from "vitest";
import { createApp } from "../../../apps/coordinator/src/app";
import { MemoryJobHub } from "../../../apps/coordinator/src/jobs/job-hub";
import { MemoryNeuronpoolStore } from "../../../apps/coordinator/src/storage/memory-store";
import { creditAccount } from "../../../apps/coordinator/src/billing/metering";
import { sessionCookie, testEnv } from "../../../apps/coordinator/src/test-helpers";
import {
  checkHostToken,
  checkJobErrorContract,
  checkTiming,
  formatResults,
  newContext,
  runConformance,
  summarize,
  type Fetcher,
} from "./checks";

function makeHarness(now: () => number = () => 1_700_000_000_000) {
  const store = new MemoryNeuronpoolStore();
  const jobs = new MemoryJobHub();
  const app = createApp({ store, jobs, now });
  const env = testEnv();
  const fetch: Fetcher = async (path, init) => app.request(path, init, env);
  return { app, store, jobs, env, fetch, now };
}

async function bootstrap(app: ReturnType<typeof createApp>, env: ReturnType<typeof testEnv>) {
  const res = await app.request(
    "/v1/auth/signup",
    { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ email: "host@example.com", password: "password1234", accepted_terms: true }) },
    env,
  );
  const cookie = sessionCookie(res);
  const account = (await res.json<{ account: { id: string } }>()).account;
  const tokRes = await app.request("/v1/host-tokens", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
  const hostToken = (await tokRes.json<{ token: string }>()).token;
  const keyRes = await app.request("/v1/api-keys", { method: "POST", headers: { Cookie: `neuronpool_session=${cookie}` } }, env);
  const apiKey = (await keyRes.json<{ key: string }>()).key;
  return { accountId: account.id, cookie, hostToken, apiKey };
}

describe("conformance registration checks", () => {
  it("passes register→heartbeat against the reference coordinator", async () => {
    const h = makeHarness();
    const { hostToken } = await bootstrap(h.app, h.env);
    const results = await runConformance({ fetch: h.fetch, hostToken });

    const failed = results.filter((r) => r.status === "fail");
    expect(failed, formatResults(results)).toEqual([]);
    expect(summarize(results).ok).toBe(true);
    expect(results.find((r) => r.name === "health")?.status).toBe("pass");
    expect(results.find((r) => r.name === "register")?.status).toBe("pass");
    expect(results.find((r) => r.name === "heartbeat")?.status).toBe("pass");
    expect(results.find((r) => r.name === "hosts-list")?.status).toBe("pass");
  });

  it("fails register when the host token is unknown", async () => {
    const h = makeHarness();
    const results = await runConformance({ fetch: h.fetch, hostToken: "ht-neuronpool-unknowntoken" });
    expect(results.find((r) => r.name === "register")?.status).toBe("fail");
    expect(results.find((r) => r.name === "heartbeat")?.status).toBe("fail");
  });

  it("flags a malformed host token before any request", () => {
    expect(checkHostToken("not-a-token").status).toBe("fail");
    expect(checkHostToken("ht-neuronpool-abc").status).toBe("pass");
  });
});

describe("conformance job + timing checks", () => {
  it("asserts the protocol timing constants (15s/45s/120s/180s)", () => {
    const timing = checkTiming();
    expect(timing.every((r) => r.status === "pass"), formatResults(timing)).toBe(true);
    expect(timing.map((r) => r.name)).toEqual([
      "timing-heartbeat-interval",
      "timing-offline-threshold",
      "timing-lease-duration",
      "timing-job-wait",
    ]);
  });

  it("checks the unknown-job error contract for every job endpoint", async () => {
    const h = makeHarness();
    const { hostToken } = await bootstrap(h.app, h.env);
    const contract = await checkJobErrorContract({ fetch: h.fetch, hostToken });
    expect(contract.map((r) => r.name)).toEqual([
      "job-start-contract",
      "job-push-contract",
      "job-complete-contract",
      "job-fail-contract",
    ]);
    expect(contract.every((r) => r.status === "pass"), formatResults(contract)).toBe(true);
  });

  it("reports lease-empty and skips the lifecycle without a buyer key", async () => {
    const h = makeHarness();
    const { hostToken } = await bootstrap(h.app, h.env);
    const results = await runConformance({ fetch: h.fetch, hostToken });
    expect(summarize(results).ok, formatResults(results)).toBe(true);
    expect(results.find((r) => r.name === "lease-empty")?.status).toBe("pass");
    for (const n of ["lease-job", "job-start", "job-push", "job-complete", "job-fail"]) {
      expect(results.find((r) => r.name === n)?.status, n).toBe("skip");
    }
  });

  it("passes the full job lifecycle when the buyer key is funded", async () => {
    const now = 1_700_000_000_000;
    const h = makeHarness(() => now);
    const { accountId, hostToken, apiKey } = await bootstrap(h.app, h.env);
    await creditAccount(h.store, accountId, 1_000_000, "credit_pack", "seed:conformance", now);

    const results = await runConformance({
      fetch: h.fetch,
      hostToken,
      apiKey,
      now: () => now,
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      leaseDelayMs: 5,
      leaseAttempts: 200,
    });

    const failed = results.filter((r) => r.status === "fail");
    expect(failed, formatResults(results)).toEqual([]);
    for (const n of [
      "lease-empty",
      "lease-job",
      "lease-timing",
      "job-start",
      "job-push",
      "job-complete",
      "job-fail",
    ]) {
      expect(results.find((r) => r.name === n)?.status, `${n}\n${formatResults(results)}`).toBe("pass");
    }
  });

  it("newContext honors overrides", () => {
    const ctx = newContext({ fetch: async () => new Response(), hostToken: "ht-neuronpool-x", os: "macos", runner: "mlx", models: ["mlx"] });
    expect(ctx).toMatchObject({ os: "macos", runner: "mlx", models: ["mlx"] });
  });
});

describe("buyer test-job routing", () => {
  it("routes buyer test jobs to the suite's own host by default so an untrusted new host can serve them", async () => {
    const { buyerRouteHeaders } = await import("./checks");
    expect(buyerRouteHeaders({})).toEqual({ "X-NeuronPool-Route": "self" });
    expect(buyerRouteHeaders({ route: "self" })).toEqual({ "X-NeuronPool-Route": "self" });
    expect(buyerRouteHeaders({ route: "public" })).toEqual({});
  });
});
