import { normalizeEmail } from "../crypto";
import type { App } from "../http";
import { log } from "../log";
import { deliverEmail, emailTransport } from "../notifications/notify";
import { bearerMatches } from "../ops-auth";

export function registerNotifyOpsRoutes(app: App) {
  app.post("/ops/notify/test", async (c) => {
    const opsKey = c.env.OPS_KEY;
    if (!opsKey) return c.json({ error: "ops_unconfigured" }, 503);
    if (!bearerMatches(c.req.header("Authorization"), opsKey)) return c.json({ error: "unauthorized" }, 401);

    const raw: unknown = await c.req.json().catch(() => null);
    const body = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
    const to = typeof body.to === "string" ? normalizeEmail(body.to) : null;
    if (!to?.ok) return c.json({ error: "invalid_to" }, 400);

    const transport = emailTransport(c.env);
    if (!transport) return c.json({ error: "email_unconfigured" }, 503);

    const name = c.env.APP_NAME ?? "NeuronPool";
    const origin = (c.env.APP_URL ?? "").replace(/\/$/, "");
    const text = [
      `This is a test message from ${name} (${origin}).`,
      "",
      `Transport: ${transport}.`,
      "If you can read this, owner notifications and ALERT_EMAIL alerts can be delivered to this address.",
      "",
    ].join("\n");
    const result = await deliverEmail(c.env, { to: to.email, subject: `${name} test e-mail`, text });
    log("info", "notify.test", {
      transport,
      status: result.ok ? "sent" : "failed",
      ...(result.ok ? {} : { error: result.error }),
    });
    if (!result.ok) {
      if (result.error === "air_gapped") return c.json({ sent: false, transport, error: "air_gapped" }, 503);
      return c.json({ sent: false, transport, error: "send_failed", detail: result.error }, 502);
    }
    return c.json({ sent: true, transport });
  });
}
