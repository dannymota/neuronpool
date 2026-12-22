import { accountFromApiKey, accountFromCookie, type App, type AppDeps } from "../http";
import { getVerificationReceipt } from "../jobs/verify";

export function registerVerificationReceiptRoutes(app: App, deps: AppDeps) {
  app.get("/v1/jobs/:id/verification", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account =
      (await accountFromCookie(c, now)) ?? (await accountFromApiKey(store, c.req.header("Authorization")));
    if (!account) return c.json({ error: "unauthorized" }, 401);
    const job = await store.getJob(c.req.param("id"));
    if (!job || job.buyer_account_id !== account.id) return c.json({ error: "not_found" }, 404);
    const receipt = await getVerificationReceipt(store, job.id, c.env);
    if (!receipt) return c.json({ error: "not_found" }, 404);
    return c.json(receipt);
  });
}
