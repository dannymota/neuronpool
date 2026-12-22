import { hostRamGb, recommendForHost } from "../jobs/demand";
import { computerFrom, isComputer, type App, type AppDeps } from "../http";

export function registerRecommendationsRoutes(app: App, deps: AppDeps) {
  app.get("/v1/host/recommendations", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const computer = await computerFrom(store, c.req.header("Authorization"));
    if (!computer) return c.json({ error: "unauthorized" }, 401);

    const hostId = (c.req.query("host_id") ?? "").trim();
    let host = hostId ? await store.getHost(hostId) : null;
    if (hostId && (!host || !isComputer(computer, host))) return c.json({ error: "unknown_host" }, 404);
    if (!host) {
      const owned = (await store.listHosts(computer.account.id)).filter((h) => h.revoked_at == null);
      owned.sort((a, b) => (b.last_heartbeat_at ?? 0) - (a.last_heartbeat_at ?? 0) || (a.id < b.id ? -1 : 1));
      host = owned[0] ?? null;
    }
    if (!host) return c.json({ error: "unknown_host" }, 404);
    if (host.revoked_at != null) return c.json({ error: "host_revoked" }, 403);

    const recommendations = await recommendForHost(store, host, now);
    return c.json({
      host_id: host.id,
      ram_gb: hostRamGb(host.hardware_json),
      recommendations,
    });
  });
}
