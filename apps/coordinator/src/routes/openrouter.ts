import type { App, AppDeps } from "../http";
import { buildOpenRouterModelDocument } from "../integrations/openrouter";

export function registerOpenRouterRoutes(app: App, deps: AppDeps) {
  app.get("/openrouter/models", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const doc = await buildOpenRouterModelDocument(c.get("store"), now);
    c.header("Cache-Control", "public, max-age=60");
    return c.json(doc);
  });
}
