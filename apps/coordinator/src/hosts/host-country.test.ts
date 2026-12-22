import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { D1Store } from "../storage/d1-store";
import { MemoryNeuronpoolStore } from "../storage/memory-store";
import type { NeuronpoolStore } from "../storage/store";
import type { Host } from "../types";

const migrationsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "migrations");

function migrationStatements(): string[] {
  const files = readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const statements: string[] = [];
  for (const file of files) {
    const sql = readFileSync(path.join(migrationsDir, file), "utf8");
    const stripped = sql
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    for (const stmt of stripped.split(";")) {
      const clean = stmt.replace(/\s+/g, " ").trim();
      if (clean) statements.push(clean);
    }
  }
  return statements;
}

function hostRow(accountId: string, overrides: Partial<Host> = {}): Host {
  return {
    id: "host_geo",
    account_id: accountId,
    os: "linux",
    hostname: "box-01",
    runner: "llamacpp",
    models_json: '["llamacpp"]',
    last_heartbeat_at: 10_000,
    created_at: 1_000,
    updated_at: 1_000,
    ...overrides,
  };
}

describe.each(["memory", "d1"] as const)("%s host country_code", (kind) => {
  let store: NeuronpoolStore;
  let mf: Miniflare | undefined;

  beforeAll(async () => {
    if (kind === "memory") {
      store = new MemoryNeuronpoolStore();
      return;
    }
    mf = new Miniflare(
      convertV4MiniflareOptions({
        modules: true,
        script: "export default { fetch() { return new Response('ok'); } }",
        d1Databases: { DB: "neuronpool-db" },
      }),
    );
    const db = await mf.getD1Database("DB");
    for (const stmt of migrationStatements()) await db.exec(stmt);
    store = new D1Store(db);
  });

  afterAll(async () => {
    await mf?.dispose();
  });

  beforeEach(async () => {
    if (kind === "memory") store = new MemoryNeuronpoolStore();
    else {
      const db = await mf!.getD1Database("DB");
      await db.exec("DELETE FROM hosts");
      await db.exec("DELETE FROM accounts");
      store = new D1Store(db);
    }
  });

  it("persists country_code and keeps it when a re-register omits it", async () => {
    const account = await store.createAccount("geo@example.com", "pw-hash", 1_000);
    await store.upsertHost(hostRow(account.id, { country_code: "DE" }));
    expect((await store.getHost("host_geo"))?.country_code).toBe("DE");
    await store.upsertHost(hostRow(account.id, { hostname: "renamed" }));
    expect(await store.getHost("host_geo")).toMatchObject({ hostname: "renamed", country_code: "DE" });
  });
});
