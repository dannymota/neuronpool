import { mintArtifactGrant, parseOrgArtifacts, pickArtifact } from "../catalog";
import { hostFromToken, type App, type AppDeps } from "../http";

export function registerCatalogRoutes(app: App, deps: AppDeps) {
  app.get("/v1/catalog/:id/artifacts", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = await hostFromToken(store, c.req.header("Authorization"));
    if (!account) return c.json({ error: "unauthorized" }, 401);

    const modelId = c.req.param("id");
    const platform = (c.req.query("platform") ?? "gguf").trim() || "gguf";
    const hostId = c.req.query("host_id")?.trim() || "";

    const orgIds = await orgIdsForHostAccount(store, account.id, hostId);
    if (orgIds.length === 0) return c.json({ error: "not_found" }, 404);

    for (const orgId of orgIds) {
      const overlay = await store.getOrgModel(orgId, modelId);
      if (!overlay) continue;
      const artifact = pickArtifact(parseOrgArtifacts(overlay.artifacts_json), platform);
      if (!artifact) return c.json({ error: "artifact_unavailable", reason: "no_file" }, 404);
      const grant = mintArtifactGrant(artifact, now);
      return "unavailable" in grant ? c.json({ error: "artifact_unavailable", reason: grant.unavailable }, 404) : c.json(grant);
    }
    return c.json({ error: "not_found" }, 404);
  });
}

async function orgIdsForHostAccount(
  store: {
    getHost(id: string): Promise<{ account_id: string; org_id?: string | null } | null>;
    listHosts(accountId?: string): Promise<Array<{ org_id?: string | null }>>;
    listOrgsForAccount(accountId: string): Promise<Array<{ id: string }>>;
    getOrgMembership(orgId: string, accountId: string): Promise<{ role: string } | null>;
  },
  accountId: string,
  hostId: string,
): Promise<string[]> {
  const ids = new Set<string>();
  const addIfMember = async (orgId: string | null | undefined) => {
    if (!orgId) return;
    const m = await store.getOrgMembership(orgId, accountId);
    if (m && m.role !== "auditor") ids.add(orgId);
  };
  if (hostId) {
    const host = await store.getHost(hostId);
    if (!host || host.account_id !== accountId) return [];
    await addIfMember(host.org_id);
  }
  if (ids.size === 0) {
    for (const host of await store.listHosts(accountId)) await addIfMember(host.org_id);
    for (const org of await store.listOrgsForAccount(accountId)) await addIfMember(org.id);
  }
  return [...ids];
}
