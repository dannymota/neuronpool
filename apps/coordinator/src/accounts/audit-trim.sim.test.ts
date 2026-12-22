import { describe, expect, it } from "vitest";
import { createApp } from "../app";
import { MemoryJobHub } from "../jobs/job-hub";
import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { NeuronpoolStore } from "../storage/store";
import { startSqlite } from "../test-d1";
import { seeded, signup, testEnv } from "../test-helpers";
import type { AuditEvent } from "../types";
import { AUDIT_REFUSED_EVERY_MS, AUDIT_UA_MAX, pushSiemBatch, recordAudit, verifyAuditChain } from "./audit";
import { AUDIT_ORG_RETENTION_MS, AUDIT_OTHER_RETENTION_MS, runRetentionPurge } from "./retention";

const DAY = 24 * 60 * 60 * 1000;
const START = 1_800_000_000_000;
const ORGS = ["org-a", "org-b", "org-c"];
const CHAINS: Array<string | null> = [null, ...ORGS];
const SEEDS = Array.from({ length: Number(process.env.SIM_SEEDS ?? 40) }, (_, at) => 2_501 + at);

async function chain(store: NeuronpoolStore, orgId: string | null): Promise<AuditEvent[]> {
  const all: AuditEvent[] = [];
  for (;;) {
    const last = all.at(-1);
    const page = await store.listAuditLog({ orgId, limit: 500, ...(last ? { afterTs: last.ts, afterId: last.id } : {}) });
    all.push(...page);
    if (page.length < 500) return all;
  }
}

describe("old audit rows", () => {
  it.each(SEEDS)("are deleted on time and the rest still proves itself (seed %i)", async (seed) => {
    const random = seeded(seed);
    const { d1, close } = await startSqlite();
    try {
      const real = new D1Store(d1);
      const twin = new MemoryNeuronpoolStore();
      const stores: NeuronpoolStore[] = [real, twin];
      for (const store of stores) for (const id of ORGS) await store.createOrg({ id, slug: id, name: id, plan: "community", region: null, created_at: START });
      let now = START;
      let made = 0;
      const alive = new Map<string, { org: string | null; ts: number }>();
      const exported: string[] = [];
      let sentAt = 0;
      const siem = (store: NeuronpoolStore, into: string[] | null) => {
        sentAt = now;
        return pushSiemBatch({
          store,
          env: { SIEM_WEBHOOK_URL: "https://siem.example.test/in" },
          now,
          fetch: (async (_url: unknown, init: { body: string }) => {
            if (into) for (const event of (JSON.parse(init.body) as { events: Array<{ id: string }> }).events) into.push(event.id);
            return new Response("ok");
          }) as unknown as typeof fetch,
        });
      };
      const add = async (count: number, spread: number) => {
        const times = Array.from({ length: count }, () => Math.max(sentAt + 1, now - Math.floor(random() * spread))).sort((a, b) => a - b);
        for (const ts of times) {
          const org = CHAINS[Math.floor(random() * CHAINS.length)]!;
          const id = `event-${seed}-${String((made += 1)).padStart(6, "0")}`;
          const input = { id, org_id: org, actor_id: `actor-${Math.floor(random() * 9)}`, action: random() < 0.5 ? "auth.login" : "org.update", target_type: "account", ip: "203.0.113.9", ua: "check", meta: { status: 200 }, ts };
          const rows = await Promise.all(stores.map((store) => recordAudit(store, input)));
          expect(rows[1]!.hash, id).toBe(rows[0]!.hash);
          alive.set(id, { org, ts: rows[0]!.ts });
        }
      };

      await add(150 + Math.floor(random() * 700), 800 * DAY);
      for (let tick = 0; tick < 6; tick += 1) {
        if (random() < 0.6) await siem(real, exported);
        const purged = await Promise.all(stores.map((store) => runRetentionPurge({ store, now, hourly: true })));
        expect(purged[1]!.audit, `seed ${seed} tick ${tick}`).toBe(purged[0]!.audit);
        for (const [id, event] of alive) if (event.ts < now - (event.org == null ? AUDIT_OTHER_RETENTION_MS : AUDIT_ORG_RETENTION_MS)) alive.delete(id);
        for (const org of CHAINS) {
          const where = `seed ${seed} tick ${tick} chain ${org}`;
          const [kept, mirrored] = await Promise.all(stores.map((store) => chain(store, org)));
          const expected = [...alive].filter(([, event]) => event.org === org).map(([id]) => id);
          expect(kept!.map((event) => event.id).sort(), where).toEqual(expected.sort());
          expect(mirrored!.map((event) => event.hash), where).toEqual(kept!.map((event) => event.hash));
          const anchors = await Promise.all(stores.map((store) => store.getAuditAnchor(org)));
          expect(anchors[1], where).toBe(anchors[0]);
          expect(await verifyAuditChain(kept!, anchors[0]), where).toEqual({ ok: true });
          if (kept!.length > 1) {
            expect((await verifyAuditChain(kept!.slice(1), anchors[0])).ok, where).toBe(false);
            expect((await verifyAuditChain([...kept!.slice(0, 1), ...kept!.slice(2)], anchors[0])).ok, where).toBe(kept!.length === 2);
          }
        }
        now += Math.floor(random() * 250 * DAY);
        if (random() < 0.8) await add(Math.floor(random() * 60), 20 * DAY);
      }
      for (let pass = 0; pass < 20 && (await siem(real, exported)).sent > 0; pass += 1);
      expect(new Set(exported).size, `seed ${seed}`).toBe(exported.length);
      for (const id of alive.keys()) expect(exported, `seed ${seed}`).toContain(id);
      const left = await d1.prepare("SELECT COUNT(*) AS n FROM audit_log").first<{ n: number }>();
      expect(left!.n, `seed ${seed}`).toBe(alive.size);
    } finally {
      await close();
    }
  });

  it.concurrent.each(SEEDS.slice(0, 12))("refused sign-ins from one address add one row an hour (seed %i)", async (seed) => {
    const random = seeded(seed);
    const { d1, close } = await startSqlite();
    try {
      let now = START;
      const store = new D1Store(d1);
      const env = testEnv();
      const app = createApp({ store, jobs: new MemoryJobHub(), now: () => now });
      const known = `known-${seed}@example.com`;
      await signup(app, env, known, "a-long-enough-password");
      const before = (await d1.prepare("SELECT COUNT(*) AS n FROM audit_log").first<{ n: number }>())!.n;
      const addresses = Array.from({ length: 2 + Math.floor(random() * 4) }, (_, at) => `198.51.100.${at + 1}`);
      const hours = new Set<string>();
      let good = 0;
      let refused = 0;
      const first = new Map<string, number>();
      for (let step = 0; step < 220; step += 1) {
        now += Math.floor(random() * 90_000);
        const address = addresses[Math.floor(random() * addresses.length)]!;
        const right = random() < 0.05;
        const email = right || random() < 0.3 ? known : `nobody-${step}@example.com`;
        const res = await app.request(
          "/v1/auth/login",
          { method: "POST", headers: { "Content-Type": "application/json", "CF-Connecting-IP": address, "User-Agent": "x".repeat(200 + Math.floor(random() * 60_000)) }, body: JSON.stringify({ email, password: right ? "a-long-enough-password" : "wrong-password" }) },
          env,
        );
        if (res.status === 200) good += 1;
        if (res.status !== 401) continue;
        refused += 1;
        const since = first.get(address);
        if (since === undefined || now - since > AUDIT_REFUSED_EVERY_MS) {
          first.set(address, now);
          hours.add(`${address}@${now}`);
        }
      }
      expect(refused, `seed ${seed}`).toBeGreaterThan(60);
      const rows = (await d1.prepare("SELECT action, actor_type, ip, LENGTH(ua) AS ua, json_extract(meta_json, '$.status') AS status FROM audit_log ORDER BY ts, id").all<{ action: string; actor_type: string; ip: string; ua: number; status: number }>()).results.slice(before);
      const kept = rows.filter((row) => row.status === 401);
      expect(kept.length, `seed ${seed}`).toBe(hours.size);
      expect(rows.filter((row) => row.status === 200).length, `seed ${seed}`).toBe(good);
      for (const row of rows) expect(row.ua, `seed ${seed}`).toBeLessThanOrEqual(AUDIT_UA_MAX);
    } finally {
      await close();
    }
  }, 90_000);
});
