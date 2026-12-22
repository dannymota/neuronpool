import { SESSION_COOKIE } from "@neuronpool/shared";
import type { Context } from "hono";
import { changePassword, finishReset, resetsByEmail, sendReset, signInsOf } from "../accounts/sign-ins";
import { normalizeEmail, parseCookie } from "../crypto";
import { accountFromCookie, following, readBody, textOf, type App, type AppDeps, type Vars } from "../http";
import { outsideFetch } from "../outside";
import { log } from "../log";
import { passwordPage } from "../pages/account";
import { messagePage } from "../pages/view";
import { rateLimit, resolveRateLimit } from "../rate-limit";
import type { Bindings } from "../types";

export function registerSignInRoutes(app: App, deps: AppDeps) {
  const clock = () => deps.now?.() ?? Date.now();

  const waitFor = async (c: Context<{ Bindings: Bindings; Variables: Vars }>, ...names: string[]): Promise<number | null> => {
    const { binding, windowSec } = resolveRateLimit(deps, c.env, "RL_LOGIN");
    for (const name of names) {
      const { allowed, retryAfterSec } = await rateLimit(binding, name, windowSec);
      if (allowed) continue;
      c.header("Retry-After", String(retryAfterSec));
      return retryAfterSec;
    }
    return null;
  };

  app.get("/v1/account/sign-ins", async (c) => {
    const now = clock();
    const account = await accountFromCookie(c, now);
    if (!account) return c.json({ error: "unauthorized" }, 401);
    return c.json({ sign_ins: await signInsOf(c.get("store"), account.id, c.req.header("Cookie"), now) });
  });

  app.delete("/v1/account/sign-ins/:id", async (c) => {
    const account = await accountFromCookie(c, clock());
    if (!account) return c.json({ error: "unauthorized" }, 401);
    return (await c.get("store").endSession(account.id, c.req.param("id"))) ? c.json({ ok: true }) : c.json({ error: "not_found" }, 404);
  });

  app.post("/v1/account/sign-ins/end-others", async (c) => {
    const account = await accountFromCookie(c, clock());
    if (!account) return c.json({ error: "unauthorized" }, 401);
    return c.json({ ended: await c.get("store").endOtherSessions(account.id, parseCookie(c.req.header("Cookie") ?? null, SESSION_COOKIE)) });
  });

  app.post("/v1/account/password", async (c) => {
    const now = clock();
    const account = await accountFromCookie(c, now);
    if (!account) return c.json({ error: "unauthorized" }, 401);
    if ((await waitFor(c, `password:${account.id}`)) !== null) return c.json({ error: "rate_limited" }, 429);
    const body = await readBody(c);
    const given = { current: textOf(body, "current_password"), next: textOf(body, "new_password") };
    const problem = await changePassword(c.get("store"), account, given, parseCookie(c.req.header("Cookie") ?? null, SESSION_COOKIE), now);
    return problem ? c.json({ error: problem }, problem === "sso_required" || problem === "wrong_password" ? 403 : 400) : c.json({ ok: true });
  });

  app.get("/forgot", (c) => (resetsByEmail(c.env) ? c.html(passwordPage({ kind: "forgot" })) : c.notFound()));

  app.post("/forgot", async (c) => {
    if (!resetsByEmail(c.env)) return c.notFound();
    const given = textOf(await readBody(c), "email");
    const email = normalizeEmail(given);
    if (!email.ok) return c.html(passwordPage({ kind: "forgot", error: email.error, email: given }), 400);
    if ((await waitFor(c, `ip:${c.req.header("CF-Connecting-IP") ?? "anon"}`, `reset:${email.email}`)) !== null) return c.html(passwordPage({ kind: "forgot", error: "login_rate_limited", email: given }), 429);
    following(c).keep(sendReset(c.get("store"), c.env, email.email, clock(), outsideFetch(c.env, deps.outsideFetch)).catch((error) => log("error", "password.reset_failed", { error: String(error) })));
    return c.html(messagePage({ title: "Check Your Email", text: "If that address has an account, a link is on its way. It works once, for one hour.", href: "/login", label: "Sign in" }));
  });

  app.get("/reset", async (c) => {
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    const token = c.req.query("token") ?? "";
    const open = token && (await c.get("store").findPasswordReset(token, clock()));
    return open ? c.html(passwordPage({ kind: "reset", token })) : c.html(passwordPage({ kind: "forgot", error: "reset_expired" }), 410);
  });

  app.post("/reset", async (c) => {
    c.header("Cache-Control", "no-store");
    const body = await readBody(c);
    const token = textOf(body, "token");
    if ((await waitFor(c, `ip:${c.req.header("CF-Connecting-IP") ?? "anon"}`)) !== null) return c.html(passwordPage({ kind: "reset", token, error: "login_rate_limited" }), 429);
    const problem = await finishReset(c.get("store"), token, textOf(body, "new_password"), clock());
    if (problem === "password_short") return c.html(passwordPage({ kind: "reset", token, error: problem }), 400);
    if (problem) return c.html(passwordPage({ kind: "forgot", error: problem }), 410);
    return c.html(messagePage({ title: "Password Changed", text: "Every browser is signed out. Sign in with the new password.", href: "/login", label: "Sign in" }));
  });
}
