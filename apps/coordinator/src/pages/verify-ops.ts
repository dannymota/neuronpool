import { computerName } from "../hosts/name";
import { prefersHtml, type App, type AppDeps } from "../http";
import { hostNotifyCopy } from "../notifications/templates/host-copy";
import type { VerifyHostStats } from "../types";
import Ops from "@/pages/ops";
import { appPage, opsAccessPage } from "./view";
import { VERIFIABLE_INFERENCE_DOC_URL } from "./docs";
import { bearerMatches } from "../ops-auth";

export { VERIFIABLE_INFERENCE_DOC_URL };

export function verifyOpsPageHtml(stats: Array<VerifyHostStats & { hostname?: string | null }>): string {
  return appPage(
    "ops",
    Ops,
    {
      title: "Answer Checks",
      intro: "Network answers re-checked on another computer. Counts only, never the words.",
      columns: ["Computer", "Model", "Checked", "Passed", "Mismatched", "Unchecked"],
      rows: stats.map((row) => [
        hostNotifyCopy(row.hostname, row.host_id),
        row.model,
        String(row.n),
        String(row.pass),
        { text: String(row.mismatch), bad: row.mismatch > 0 },
        { text: String(row.unverifiable), bad: row.unverifiable > 0 },
      ]),
      empty: "No Answers Checked",
    },
    "Answer Checks",
  );
}

export function registerVerifyOpsRoutes(app: App, _deps: AppDeps) {
  app.get("/ops/verify", async (c) => {
    const opsKey = c.env.OPS_KEY;
    if (!opsKey) {
      if (prefersHtml(c)) {
        c.header("Cache-Control", "no-store");
        return c.html(opsAccessPage("ops_unconfigured"), 503);
      }
      return c.json({ error: "ops_unconfigured" }, 503);
    }
    if (!bearerMatches(c.req.header("Authorization"), opsKey)) {
      if (prefersHtml(c)) {
        c.header("Cache-Control", "no-store");
        return c.html(opsAccessPage("unauthorized"), 401);
      }
      return c.json({ error: "unauthorized" }, 401);
    }
    const store = c.get("store");
    const stats = await store.listVerifyStats();
    const names = new Map<string, string | null>();
    for (const row of stats) {
      if (names.has(row.host_id)) continue;
      const host = await store.getHost(row.host_id);
      names.set(row.host_id, host ? computerName(host) : null);
    }
    return c.html(
      verifyOpsPageHtml(stats.map((row) => ({ ...row, hostname: names.get(row.host_id) }))),
    );
  });
}
