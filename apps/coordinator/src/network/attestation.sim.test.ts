import { OFFLINE_AFTER_MS } from "@neuronpool/shared";
import { describe, expect, it } from "vitest";
import { shownToStrangers } from "../hosts/sharing";
import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { NeuronpoolStore } from "../storage/store";
import { startSqlite } from "../test-d1";
import { seeded } from "../test-helpers";
import { ATTESTATION_PAGE, attestationPage, loadProviderAttestation, toPublicHostAttestation } from "./public-stats";

const NOW = 1_800_000_000_000;
const STATEMENTS_MOST = 4;

async function fill(seed: number, store: NeuronpoolStore, computers: number) {
  const random = seeded(seed);
  for (let at = 0; at < computers; at++) {
    const id = `c${seed}_${String(at).padStart(5, "0")}`;
    const online = random() < 0.8;
    await store.upsertHost({
      id,
      account_id: "owner",
      os: random() < 0.5 ? "linux" : "macos",
      hostname: id,
      runner: "llamacpp",
      models_json: "[]",
      sell_idle: random() < 0.85 ? 1 : 0,
      trust_level: random() < 0.5 ? "software" : "none",
      last_heartbeat_at: online ? NOW - Math.floor(random() * OFFLINE_AFTER_MS) : NOW - OFFLINE_AFTER_MS - 1 - Math.floor(random() * 1_000_000),
      created_at: NOW - 86_400_000,
      updated_at: NOW,
    });
    const asked = Math.floor(random() * 4);
    for (let n = 0; n < asked; n++) {
      const issued = NOW - Math.floor(random() * 3) * 60_000;
      await store.createHostChallenge({ id: `${id}_q${n}`, host_id: id, nonce: "n", issued_at: issued, answered_at: random() < 0.6 ? issued + 500 : null, ok: null });
    }
  }
}

async function oneByOne(store: NeuronpoolStore) {
  const hosts = (await store.listHosts()).filter((host) => shownToStrangers(host, NOW));
  const rows = await Promise.all(hosts.map(async (host) => toPublicHostAttestation(host, await store.getLatestHostChallenge(host.id), null)));
  return rows.sort((a, b) => (a.host < b.host ? -1 : 1));
}

describe("the public list of sharing computers", () => {
  it.each([1_701, 1_702, 1_703, 1_704, 1_705, 1_706])("matches a computer-by-computer read with a fixed number of statements (seed %i)", async (seed) => {
    const computers = [0, 1, 40, 300, 1_200, 2_500][seed - 1_701]!;
    const { d1, close } = await startSqlite();
    try {
      await d1.prepare("INSERT INTO accounts (id, email, password_hash, created_at, updated_at) VALUES ('owner', 'owner@example.com', 'x', 0, 0)").run();
      let statements = 0;
      const counted = new Proxy(d1, {
        get(target, name) {
          const real = Reflect.get(target, name, target) as unknown;
          if (name === "prepare")
            return (sql: string) => {
              statements += 1;
              return target.prepare(sql);
            };
          return typeof real === "function" ? (real as (...a: unknown[]) => unknown).bind(target) : real;
        },
      });
      const plain = new D1Store(d1);
      await fill(seed, plain, computers);
      const memory = new MemoryNeuronpoolStore();
      await fill(seed, memory, computers);
      const listed = await loadProviderAttestation(new D1Store(counted), NOW);
      expect(statements, `${computers} computers`).toBeLessThanOrEqual(STATEMENTS_MOST);
      expect(listed).toEqual(await oneByOne(plain));
      expect(listed).toEqual(await loadProviderAttestation(memory, NOW));
      if (computers > 100) expect(listed.length).toBeGreaterThan(computers / 2);

      const size = [undefined, 1, 7, 250, 5_000][seed % 5];
      const walked: string[] = [];
      let after: string | undefined;
      for (let pages = 0; pages < 10_000; pages++) {
        const page = attestationPage(listed, after, size);
        expect(page.rows.length).toBeLessThanOrEqual(Math.min(size ?? ATTESTATION_PAGE, ATTESTATION_PAGE));
        walked.push(...page.rows.map((row) => row.host));
        if (!page.next) break;
        after = page.next;
      }
      expect(walked).toEqual(listed.map((row) => row.host));
    } finally {
      close();
    }
  }, 120_000);
});
