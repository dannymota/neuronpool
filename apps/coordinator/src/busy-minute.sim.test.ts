import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import worker from "./index";
import { countedDatabase, onQueryBudget, queriesSpent } from "./query-budget";
import { startD1, startSqlite } from "./test-d1";
import { testEnv } from "./test-helpers";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));

const START = Date.UTC(2026, 11, 21, 9);
const MINUTE = 60_000;
const D1_MOST_QUERIES = 1_000;
const WAITING = 900;
const SILENT = 400;

function watched(d1: D1Database) {
  const seen = { queries: 0 };
  const watch = (statement: D1PreparedStatement): D1PreparedStatement => {
    const ask = (name: "all" | "run" | "first") => (...given: unknown[]) => {
      seen.queries += 1;
      return (statement[name] as (...values: unknown[]) => unknown)(...given);
    };
    return { ...statement, bind: (...values: unknown[]) => watch(statement.bind(...values)), all: ask("all"), run: ask("run"), first: ask("first") } as unknown as D1PreparedStatement;
  };
  const db = {
    prepare: (sql: string) => watch(d1.prepare(sql)),
    batch: (statements: D1PreparedStatement[]) => {
      seen.queries += 1;
      return d1.batch(statements);
    },
  } as unknown as D1Database;
  return { db, seen };
}

describe("a minute of upkeep with a long backlog, simulated", () => {
  beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"] }));
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("never asks the database for more than one run may, and finishes the backlog over the next minutes", async () => {
    const { d1, close } = await startSqlite();
    try {
      const people = JSON.stringify(Array.from({ length: SILENT }, (_, at) => `p${String(at).padStart(4, "0")}`));
      const questions = JSON.stringify(Array.from({ length: WAITING }, (_, at) => ({ id: `q${at}`, who: `p${String(at % SILENT).padStart(4, "0")}` })));
      await d1.prepare("INSERT INTO accounts (id, email, password_hash, created_at, updated_at) SELECT value, value || '@example.com', 'x', 1, 1 FROM json_each(?)").bind(people).run();
      await d1.prepare("INSERT INTO ledger_entries (id, account_id, amount_microusd, reason, idempotency_key, created_at) SELECT 'credit:' || value, value, 1000000, 'credit_pack', 'credit:' || value, 1 FROM json_each(?)").bind(people).run();
      await d1.prepare("INSERT INTO hosts (id, account_id, os, hostname, runner, models_json, last_heartbeat_at, created_at, updated_at) SELECT 'h:' || value, value, 'linux', value, 'llamacpp', '[]', ?, 1, 1 FROM json_each(?)").bind(START - 90 * MINUTE, people).run();
      await d1.prepare("INSERT INTO jobs (id, buyer_account_id, status, model, kind, stream, request_json, created_at, updated_at) SELECT value ->> 'id', value ->> 'who', 'queued', 'small', 'chat', 0, '{}', ?, ? FROM json_each(?)").bind(START - 120 * MINUTE, START - 120 * MINUTE, questions).run();
      await d1.prepare("INSERT INTO ledger_entries (id, account_id, amount_microusd, reason, job_id, idempotency_key, created_at) SELECT 'hold:' || (value ->> 'id'), value ->> 'who', -100, 'job_reserve', value ->> 'id', 'job:' || (value ->> 'id') || ':reserve', ? FROM json_each(?)").bind(START - 120 * MINUTE, questions).run();

      const mails: string[] = [];
      vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
        mails.push(...(JSON.parse(String(init.body)) as { to: string[] }).to);
        return Response.json({ id: "1" });
      });
      const { db, seen } = watched(d1);
      const env = testEnv({ DB: db, NOTIFY_FROM: "NeuronPool <hello@example.test>", RESEND_API_KEY: "re_test", NOTIFY_UNSUBSCRIBE_SECRET: "secret" });
      const spent: number[] = [];
      for (let minute = 0; minute < 30; minute++) {
        vi.setSystemTime(START + minute * MINUTE);
        seen.queries = 0;
        await worker.scheduled({ scheduledTime: START + minute * MINUTE } as ScheduledController, env, {} as ExecutionContext);
        spent.push(seen.queries);
      }
      if (process.env.SIM_SHOW) console.log(spent.join(" "));
      expect(Math.max(...spent)).toBeLessThan(D1_MOST_QUERIES);
      expect(await d1.prepare("SELECT status, COUNT(*) AS n FROM jobs WHERE buyer_account_id LIKE 'p%' GROUP BY status").all().then(({ results }) => results)).toEqual([{ status: "failed", n: WAITING }]);
      expect(await d1.prepare("SELECT MIN(total) AS least, MAX(total) AS most FROM (SELECT SUM(amount_microusd) AS total FROM ledger_entries WHERE account_id LIKE 'p%' GROUP BY account_id)").first()).toEqual({ least: 1_000_000, most: 1_000_000 });
      expect([...mails].sort()).toEqual((JSON.parse(people) as string[]).map((id) => `${id}@example.com`));
    } finally {
      close();
    }
  }, 120_000);

  it("counts a batch once and gives the real database its own statements", async () => {
    const { mf, d1 } = await startD1();
    try {
      const db = countedDatabase(d1);
      await onQueryBudget(async () => {
        const [one, two] = await db.batch<{ n: number }>([db.prepare("SELECT ? AS n").bind(1), db.prepare("SELECT 2 AS n")]);
        expect([one!.results, two!.results]).toEqual([[{ n: 1 }], [{ n: 2 }]]);
        expect(await db.prepare("SELECT ? AS n").bind(3).first("n")).toBe(3);
        expect(queriesSpent()).toBe(2);
      });
    } finally {
      await mf.dispose();
    }
  });
});
