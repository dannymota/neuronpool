import { type App, type AppDeps } from "../http";
import { bearerMatches } from "../ops-auth";

const DEFAULT_CHANNELS_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

function intParam(raw: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(raw ?? "", 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

export function registerChannelsRoutes(app: App, deps: AppDeps) {
  app.get("/v1/channels", async (c) => {
    const opsKey = c.env.OPS_KEY;
    if (!opsKey) return c.json({ error: "ops_unconfigured" }, 503);
    if (!bearerMatches(c.req.header("Authorization"), opsKey)) return c.json({ error: "unauthorized" }, 401);

    const now = deps.now?.() ?? Date.now();
    const since = intParam(c.req.query("since"), now - DEFAULT_CHANNELS_WINDOW_MS);
    const channels = await c.get("store").channelUsage(since);
    return c.json({
      window: { since, until: now },
      channels: channels.map((ch) => ({
        channel: ch.channel,
        keys: ch.keys,
        jobs: ch.jobs,
        prompt_tokens: ch.prompt_tokens,
        completion_tokens: ch.completion_tokens,
        total_tokens: ch.prompt_tokens + ch.completion_tokens,
        spend_microusd: ch.spend_microusd,
      })),
    });
  });
}
