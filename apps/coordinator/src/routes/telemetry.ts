import { isAirGapped } from "../env";
import { readBody, type App, type AppDeps } from "../http";
import { rateLimit, resolveRateLimit } from "../rate-limit";
import { acceptTelemetry, writeTelemetryPoint } from "../hosts/telemetry";

export function registerTelemetryRoutes(app: App, deps: AppDeps) {
  app.post("/v1/telemetry", async (c) => {
    const { binding, windowSec } = resolveRateLimit(deps, c.env, "RL_JOIN");
    const rl = await rateLimit(binding, `telemetry:${c.req.header("CF-Connecting-IP") ?? "anon"}`, windowSec);
    if (!rl.allowed) {
      c.header("Retry-After", String(rl.retryAfterSec));
      return c.json({ error: "rate_limited" }, 429);
    }
    const accepted = acceptTelemetry(await readBody(c));
    if (!accepted) return c.json({ error: "invalid_payload" }, 400);
    if (isAirGapped(c.env)) {
      return c.json({ ok: true, stored: false, reason: "air_gapped" }, 200);
    }
    writeTelemetryPoint(c.env.AE, accepted);
    return c.json({ ok: true, stored: true });
  });
}
