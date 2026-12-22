import { accountFromCookie, accountFromManagingKey, readBody, type App, type AppDeps } from "../http";
import { applyReferralCode, getOrCreateReferralCode } from "../billing/referral";
import type { NeuronpoolStore } from "../storage/store";

async function authAccount(
  c: Parameters<typeof accountFromCookie>[0] & { req: { header: (n: string) => string | undefined } },
  store: NeuronpoolStore,
  now: number,
) {
  return (await accountFromCookie(c, now)) ?? (await accountFromManagingKey(store, c.req.header("Authorization")));
}

export function registerReferralRoutes(app: App, deps: AppDeps) {
  app.post("/v1/referral/register", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = await authAccount(c, store, now);
    if (!account) return c.json({ error: "unauthorized" }, 401);
    const row = await getOrCreateReferralCode(store, account.id, now);
    return c.json({ code: row.code, created_at: row.created_at });
  });

  app.post("/v1/referral/apply", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = await authAccount(c, store, now);
    if (!account) return c.json({ error: "unauthorized" }, 401);
    const body = await readBody(c);
    const code = typeof body.code === "string" ? body.code : "";
    const result = await applyReferralCode(store, account.id, code, now);
    if (!result.ok) {
      const status = result.error === "unknown_code" ? 404 : result.error === "self_referral" ? 400 : 409;
      return c.json({ error: result.error }, status);
    }
    return c.json({ applied: true, code: result.referral.code });
  });

  app.get("/v1/referral/stats", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = await authAccount(c, store, now);
    if (!account) return c.json({ error: "unauthorized" }, 401);
    return c.json(await store.referralStats(account.id));
  });
}
