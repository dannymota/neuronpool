import {
  AUDIT_PAGE_DEFAULT,
  AUDIT_PAGE_MAX,
  AUDIT_CSV_HEADER,
  auditCsvRows,
  auditEventPublic,
  loadAuditChain,
  verifyAuditChain,
} from "../accounts/audit";
import { accountFromManagingKey, accountFromCookie, type App, type AppDeps } from "../http";
import type { AuditListOpts, NeuronpoolStore } from "../storage/store";
import type { Account, OrgRole } from "../types";

async function authAccount(
  c: Parameters<typeof accountFromCookie>[0] & { req: { header: (n: string) => string | undefined } },
  store: NeuronpoolStore,
  now: number,
): Promise<Account | null> {
  return (await accountFromCookie(c, now)) ?? (await accountFromManagingKey(store, c.req.header("Authorization")));
}

function canReadAudit(role: OrgRole): boolean {
  return role === "owner" || role === "admin" || role === "auditor";
}

function auditFile(store: NeuronpoolStore, filter: AuditListOpts, format: "csv" | "jsonl", most: number): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let left = most;
  let afterId = filter.afterId;
  let first = true;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const limit = Math.min(left, AUDIT_PAGE_MAX);
      const events = limit > 0 ? await store.listAuditLog({ ...filter, afterId, limit }) : [];
      const emails = format === "csv" ? await store.emailsOf(events.flatMap((event) => [event.actor_id, ...(event.target_id ? [event.target_id] : [])])) : new Map<string, string>();
      const lines = format === "csv" ? [...(first ? [AUDIT_CSV_HEADER] : []), ...auditCsvRows(events, emails)] : events.map((event) => JSON.stringify(auditEventPublic(event)));
      first = false;
      if (lines.length > 0) controller.enqueue(encoder.encode(`${lines.join("\n")}\n`));
      left -= events.length;
      afterId = events.at(-1)?.id;
      if (events.length < limit || left <= 0) controller.close();
    },
  });
}

export function registerAuditRoutes(app: App, deps: AppDeps) {
  app.get("/v1/orgs/:id/audit/verify", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = await authAccount(c, store, now);
    if (!account) return c.json({ error: "unauthorized" }, 401);

    const org = await store.getOrg(c.req.param("id"));
    const membership = org ? await store.getOrgMembership(org.id, account.id) : null;
    if (!org || !membership) return c.json({ error: "not_found" }, 404);
    if (!canReadAudit(membership.role)) return c.json({ error: "forbidden" }, 403);

    const events = await loadAuditChain(store, org.id);
    const verified = await verifyAuditChain(events, await store.getAuditAnchor(org.id));
    if (verified.ok) return c.json({ ok: true, events: events.length });
    return c.json({ ok: false, broken_at: verified.broken_at, events: events.length }, 409);
  });

  app.get("/v1/orgs/:id/audit", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const store = c.get("store");
    const account = await authAccount(c, store, now);
    if (!account) return c.json({ error: "unauthorized" }, 401);

    const org = await store.getOrg(c.req.param("id"));
    const membership = org ? await store.getOrgMembership(org.id, account.id) : null;
    if (!org || !membership) return c.json({ error: "not_found" }, 404);
    if (!canReadAudit(membership.role)) return c.json({ error: "forbidden" }, 403);

    const after = c.req.query("after") || undefined;
    const action = c.req.query("action") || undefined;
    const actor = c.req.query("actor") || undefined;
    const newest = c.req.query("order") === "desc";
    const parsedLimit = Number.parseInt(c.req.query("limit") ?? "", 10);
    const asked = Number.isFinite(parsedLimit) ? Math.max(parsedLimit, 1) : null;
    const format = (c.req.query("format") ?? "json").toLowerCase();
    const filter = { orgId: org.id, action, actorId: actor, newest };

    if (format === "csv" || format === "jsonl") {
      const lines = auditFile(store, { ...filter, afterId: after }, format, asked ?? Infinity);
      return new Response(lines, {
        headers: {
          "content-type": format === "csv" ? "text/csv; charset=utf-8" : "application/x-ndjson; charset=utf-8",
          "content-disposition": `attachment; filename="audit-${org.id}.${format}"`,
        },
      });
    }
    const limit = Math.min(asked ?? AUDIT_PAGE_DEFAULT, AUDIT_PAGE_MAX);
    const events = await store.listAuditLog({ ...filter, afterId: after, limit });
    const next = events.length === limit ? events[events.length - 1]?.id ?? null : null;
    return c.json({ events: events.map(auditEventPublic), next });
  });
}
