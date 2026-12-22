import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";

export const migrationsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "migrations");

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

export async function startD1(): Promise<{ mf: Miniflare; d1: D1Database }> {
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: "export default { fetch() { return new Response('ok'); } };",
      d1Databases: { DB: ":memory:" },
    }),
  );
  const d1 = (await mf.getD1Database("DB")) as unknown as D1Database;
  for (const stmt of migrationStatements()) await d1.exec(stmt);
  return { mf, d1 };
}

const D1_MOST_BINDS = 100;
const D1_LONGEST_STATEMENT = 100_000;

type Cell = string | number | bigint | Uint8Array | null;

function cell(value: unknown): Cell {
  if (value === undefined) throw new Error("D1_TYPE_ERROR: Type 'undefined' not supported for value 'undefined'");
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "bigint" || value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  throw new Error(`D1_TYPE_ERROR: Type '${typeof value}' not supported`);
}

export async function startSqlite(): Promise<{ d1: D1Database; close(): void }> {
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(":memory:");
  for (const stmt of migrationStatements()) db.exec(stmt);
  const changes = db.prepare("SELECT changes() AS n, last_insert_rowid() AS id");
  const execute = (sql: string, binds: Cell[]) => {
    if (binds.length > D1_MOST_BINDS) throw new Error(`D1_ERROR: too many SQL variables (${binds.length})`);
    if (sql.length > D1_LONGEST_STATEMENT) throw new Error(`D1_ERROR: statement too long (${sql.length})`);
    const statement = db.prepare(sql);
    if (statement.columns().length > 0) {
      const results = statement.all(...binds) as Record<string, unknown>[];
      const after = changes.get() as { n: number; id: number };
      return { success: true as const, results, meta: { changes: /^\s*(INSERT|UPDATE|DELETE|REPLACE)/i.test(sql) ? Number(after.n) : 0, last_row_id: Number(after.id), duration: 0 } };
    }
    const done = statement.run(...binds);
    return { success: true as const, results: [] as Record<string, unknown>[], meta: { changes: Number(done.changes), last_row_id: Number(done.lastInsertRowid), duration: 0 } };
  };
  const prepared = (sql: string, binds: Cell[] = []) => ({
    sql,
    binds,
    bind: (...values: unknown[]) => prepared(sql, values.map(cell)),
    all: async () => execute(sql, binds),
    run: async () => execute(sql, binds),
    first: async (column?: string) => {
      const row = execute(sql, binds).results[0] ?? null;
      return column ? (row ? (row[column] ?? null) : null) : row;
    },
    raw: async () => execute(sql, binds).results.map((row) => Object.values(row)),
  });
  const d1 = {
    prepare: (sql: string) => prepared(sql),
    batch: async (statements: Array<{ sql: string; binds: Cell[] }>) => {
      db.exec("BEGIN");
      try {
        const results = statements.map((statement) => execute(statement.sql, statement.binds));
        db.exec("COMMIT");
        return results;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    exec: async (sql: string) => {
      db.exec(sql);
      return { count: 1, duration: 0 };
    },
  };
  return { d1: d1 as unknown as D1Database, close: () => db.close() };
}
