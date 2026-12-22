import { beforeEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../app";
import { MemoryJobHub } from "../jobs/job-hub";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import { seeded, signup, testEnv } from "../test-helpers";

beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => {});
});

describe("two people who change a company's rules", () => {
  it.each(Array.from({ length: 25 }, (_, at) => 8101 + at))("a reload never blames someone else, and a real overlap is always caught (seed %i)", async (seed) => {
    const random = seeded(seed);
    const store = new MemoryNeuronpoolStore();
    let now = Date.UTC(2026, 11, 22, 12);
    const env = testEnv();
    const app = createApp({ store, jobs: new MemoryJobHub(), now: () => now });
    const { cookie } = await signup(app, env, `rules-${seed}@example.com`);
    const headers = { Cookie: `neuronpool_session=${cookie}`, Origin: "https://neuronpool.example.test" };
    const made = (await (await app.request("/v1/orgs", { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ name: "Acme" }) }, env)).json()) as { org: { id: string } };
    const save = (prior: string, doc: string) =>
      app.request("/org/policy", { method: "POST", redirect: "manual", headers: { ...headers, "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ org: made.org.id, prior, doc }).toString() }, env);
    let kept = "{}";
    let last: { prior: string; doc: string } | null = null;
    const opened = ["{}", "{}"];
    for (let step = 0; step < 16; step += 1) {
      now += 60_000;
      const who = random() < 0.5 ? 0 : 1;
      if (last && random() < 0.35) {
        const res = await save(last.prior, last.doc);
        expect([200, 302], `step ${step}`).toContain(res.status);
        if (res.status === 302) expect(res.headers.get("location")).toContain("flash=policy_saved");
      } else if (random() < 0.4) opened[who] = kept;
      else {
        const doc = JSON.stringify({ retention_days: Math.floor(random() * 8) });
        const res = await save(opened[who]!, doc);
        const fresh = opened[who] === kept || doc === kept;
        expect(res.status === 409, `step ${step}: ${await res.clone().text().then((text) => text.slice(0, 80))}`).toBe(!fresh);
        if (fresh) {
          last = { prior: opened[who]!, doc };
          kept = doc;
          opened[who] = doc;
        }
      }
      const policy = (await (await app.request(`/v1/orgs/${made.org.id}/policy`, { headers }, env)).json()) as { policy: { doc: { retention_days?: number } } | null };
      expect(policy.policy?.doc.retention_days).toBe((JSON.parse(kept) as { retention_days?: number }).retention_days);
    }
  });
});
