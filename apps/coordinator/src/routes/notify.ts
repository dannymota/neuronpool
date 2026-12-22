import { askUnsubscribeHtml, unsubscribeHtml, verifyUnsubscribeToken } from "../notifications/notify";
import { accountFromCookie, readBody, sentByPage, type App, type AppDeps } from "../http";
import { loginRedirect } from "../pages/account";

const SETTINGS = "/dashboard/settings";
export function registerNotifyRoutes(app: App, deps: AppDeps) {
  app.on(["GET", "POST"], "/notify/unsubscribe", async (c) => {
    c.header("Cache-Control", "no-store");
    const token = c.req.query("token") ?? "";
    const verified = await verifyUnsubscribeToken(token, c.env);
    const store = c.get("store");
    const account = verified.ok ? await store.getAccountById(verified.accountId) : null;
    if (!account) return c.html(unsubscribeHtml(false), 400);
    const now = deps.now?.() ?? Date.now();
    const viewer = await accountFromCookie(c, now);
    const owner = viewer?.id === account.id ? { email: viewer.email } : null;
    if (c.req.method === "GET" && account.notify_email !== 0) return c.html(askUnsubscribeHtml(token, owner));
    if (account.notify_email !== 0) await store.updateAccount(account.id, { notify_email: 0 }, now);
    return c.html(unsubscribeHtml(true, owner));
  });

  app.post("/v1/account/notify-email", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const account = await accountFromCookie(c, now);
    const page = sentByPage(c);
    if (!account) return page ? c.redirect(loginRedirect(SETTINGS)) : c.json({ error: "unauthorized" }, 401);
    const body = await readBody(c);
    const enabled = body.enabled === "1" || body.enabled === 1 || body.enabled === true;
    await c.get("store").updateAccount(account.id, { notify_email: enabled ? 1 : 0 }, now);
    if (!page) return c.json({ notify_email: enabled });
    return c.redirect(`${SETTINGS}?flash=${enabled ? "notify_email_on" : "notify_email_off"}`);
  });
}
