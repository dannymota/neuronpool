import { getModel } from "../catalog";
import { following, prepareChatJob, type App, type AppDeps, type ChatJobError } from "../http";
import { waitWithFailover } from "../jobs/failover";
import { bearerMatches } from "../ops-auth";
import { poeErrorStream, poeQueryToChat, poeSettingsResponse, translatePoeStream } from "../integrations/poe";
import type { PoeQueryRequest, PoeRequest } from "../types";

const PIPELINE_ERRORS: Record<ChatJobError, string> = {
  no_messages: "no_messages",
  model_not_found: "model_not_found",
  no_sight: "no_sight",
  insufficient_credits: "insufficient_credits",
  invoice_cap: "invoice_cap",
  no_hosts: "no_hosts",
  pool_busy: "The pool is answering as many questions as it can. Try again in a few seconds.",
  overloaded: "overloaded",
};

export function registerPoeRoutes(app: App, deps: AppDeps) {
  app.post("/poe/bots/:bot", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");

    const configured = c.env.POE_ACCESS_KEY;
    if (!configured) return c.json({ error: "poe_unconfigured" }, 503);
    if (!bearerMatches(c.req.header("Authorization"), configured)) return c.json({ error: "unauthorized" }, 401);

    const bot = await store.getPoeBot(c.req.param("bot"));
    if (!bot || bot.enabled !== 1) return c.json({ error: "bot_not_found" }, 404);
    const model = await getModel(store, bot.model);
    if (!model) return c.json({ error: "model_not_found" }, 404);

    const body = (await c.req.json().catch(() => ({}))) as PoeRequest;
    switch (body.type) {
      case "settings":
        return c.json(poeSettingsResponse(model));

      case "report_feedback":
      case "report_error":
        return c.json({});

      case "query": {
        const account = await store.getAccountById(bot.account_id);
        if (!account) return poeErrorStream("bot_unavailable");
        const chat = poeQueryToChat(bot.model, body as PoeQueryRequest);
        const prepared = await prepareChatJob(store, account, chat, now);
        if (!prepared.ok) return poeErrorStream(PIPELINE_ERRORS[prepared.error]);
        const upstream = await waitWithFailover({ ...following(c), store, jobs: c.get("jobs"), jobId: prepared.jobId, stream: true, model: bot.model, ttftMs: deps.firstTokenDeadlineMs, now: () => deps.now?.() ?? Date.now() });
        return translatePoeStream(upstream);
      }

      default:
        return c.json({});
    }
  });
}
