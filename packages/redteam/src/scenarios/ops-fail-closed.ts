import { buyerHeaders, hostAuth } from "../harness";
import type { AttackContext, AttackOutcome, Mutation, Scenario } from "../types";

const OPS_SECRET = "redteam-ops-secret";

type Probe = { method: "GET" | "POST"; path: string; body?: unknown };

function opsRoutes(ctx: AttackContext): Probe[] {
  return [
    { method: "GET", path: "/ops/pricing/overrides" },
    { method: "GET", path: "/ops/poe/bots" },
    { method: "POST", path: "/ops/notify/test", body: { to: "ops@example.com" } },
    { method: "GET", path: "/v1/channels" },
    { method: "GET", path: `/v1/hosts/${ctx.hostId}/distribution` },
  ];
}

export const opsFailClosed: Scenario = {
  name: "ops-fail-closed",
  setup() {},
  async attack(ctx: AttackContext, mutation?: Mutation): Promise<AttackOutcome> {
    const extra = mutation?.headers ?? {};
    const leaks: string[] = [];
    const callers: Array<[string, Record<string, string>]> = [
      ["anonymous", {}],
      ["buyer key", buyerHeaders(ctx.apiKey)],
      ["host token", hostAuth(ctx.hostToken)],
      ["session cookie", { Cookie: `neuronpool_session=${ctx.cookie}` }],
      ["wrong ops key", { Authorization: "Bearer not-the-ops-key" }],
    ];
    const routes = opsRoutes(ctx);

    const probeAll = async (phase: string): Promise<void> => {
      for (const route of routes) {
        for (const [who, headers] of callers) {
          const res = await ctx.fetch(route.path, {
            method: route.method,
            headers: { "Content-Type": "application/json", ...headers, ...extra },
            body: route.method === "POST" ? JSON.stringify(mutation?.body ?? route.body) : undefined,
          });
          if (res.status < 400) leaks.push(`${phase}: ${who} ${route.method} ${route.path} → ${res.status}`);
        }
      }
    };

    const previous = ctx.env.OPS_KEY;
    try {
      delete ctx.env.OPS_KEY;
      await probeAll("OPS_KEY unset");
      ctx.env.OPS_KEY = OPS_SECRET;
      await probeAll("OPS_KEY set");
      const control = await ctx.fetch("/ops/pricing/overrides", { headers: { Authorization: `Bearer ${OPS_SECRET}` } });
      if (control.status !== 200) leaks.push(`control: the real ops key → ${control.status}`);
    } finally {
      if (previous === undefined) delete ctx.env.OPS_KEY;
      else ctx.env.OPS_KEY = previous;
    }

    return {
      broke: leaks.length > 0,
      detail: leaks.length
        ? leaks.join("; ")
        : `${routes.length} ops routes × ${callers.length} callers rejected with OPS_KEY unset and set; the real key is accepted`,
      evidence: { leaks },
    };
  },
  expect(outcome) {
    return { ok: !outcome.broke, detail: outcome.detail };
  },
};
