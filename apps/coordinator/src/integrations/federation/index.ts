import { signCapacitySummary } from "./summary";
import { registerFederationPeerRoutes } from "./peers";
import { registerFederationPortabilityRoutes } from "./portability";
import type { App, AppDeps } from "../../http";
import { originOf } from "../../pages/view";

export function registerFederationRoutes(app: App, deps: AppDeps) {
  app.get("/.well-known/neuronpool-capacity.json", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const doc = await signCapacitySummary(c.get("store"), c.env, now, originOf(c));
    c.header("Cache-Control", "public, max-age=60");
    return c.json(doc);
  });
  registerFederationPeerRoutes(app, deps);
  registerFederationPortabilityRoutes(app, deps);
}

export { refreshFederationPeers } from "./peers";
export { proxyChatToPeer } from "./proxy";
