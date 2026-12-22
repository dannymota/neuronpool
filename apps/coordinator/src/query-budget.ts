import { AsyncLocalStorage } from "node:async_hooks";

export const QUERIES_A_TICK = 900;

type Spent = { queries: number };

const spending = new AsyncLocalStorage<Spent>();

const ASKS = new Set(["run", "all", "first", "raw"]);

export function onQueryBudget<T>(run: () => Promise<T>): Promise<T> {
  return spending.run({ queries: 0 }, run);
}

export function queriesSpent(): number {
  return spending.getStore()?.queries ?? 0;
}

export function queryShare(): () => boolean {
  const spent = spending.getStore();
  if (!spent) return () => false;
  const stopAt = spent.queries + Math.max(0, QUERIES_A_TICK - spent.queries) / 2;
  return () => spent.queries >= stopAt;
}

function spend(): void {
  const spent = spending.getStore();
  if (spent) spent.queries += 1;
}

export function countedDatabase(db: D1Database): D1Database {
  const inside = new WeakMap<object, D1PreparedStatement>();
  const counted = (statement: D1PreparedStatement): D1PreparedStatement => {
    const outside = new Proxy(statement, {
      get(target, name) {
        const value: unknown = Reflect.get(target, name);
        if (typeof value !== "function") return value;
        if (name === "bind") return (...values: unknown[]) => counted(target.bind(...values));
        return (...given: unknown[]) => {
          if (ASKS.has(String(name))) spend();
          return value.apply(target, given);
        };
      },
    });
    inside.set(outside, statement);
    return outside;
  };
  return new Proxy(db, {
    get(target, name) {
      if (name === "prepare") return (sql: string) => counted(target.prepare(sql));
      if (name === "batch") {
        return (statements: D1PreparedStatement[]) => {
          spend();
          return target.batch(statements.map((one) => inside.get(one) ?? one));
        };
      }
      return Reflect.get(target, name) as unknown;
    },
  });
}
