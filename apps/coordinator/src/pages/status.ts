import type { App, AppDeps } from "../http";
import Status, { type StatusProps } from "@/pages/status";
import { computeNetworkSlo, type ModelSlo, type NetworkSlo } from "../network/slo";
import { countCopy, modelCopy, originOf, shareCopy, sitePage, waitCopy } from "./view";
import { timeCopy } from "../time-zone";

export const INCIDENTS_KEYS = ["incidents.md", "incidents.json"] as const;

export const INCIDENT_STATUSES = ["investigating", "identified", "monitoring", "resolved"] as const;
export type IncidentStatus = (typeof INCIDENT_STATUSES)[number];

export type StatusIncident = {
  title: string;
  status: IncidentStatus;
  started_at: number | null;
  resolved_at: number | null;
  body: string;
};

export type ModelHealth = "operational" | "degraded" | "unavailable";

function isIncidentStatus(value: string): value is IncidentStatus {
  return (INCIDENT_STATUSES as readonly string[]).includes(value);
}

function coerceStatus(raw: unknown): IncidentStatus {
  const s = String(raw ?? "")
    .toLowerCase()
    .trim();
  return isIncidentStatus(s) ? s : "investigating";
}

function coerceTime(raw: unknown): number | null {
  if (raw == null || raw === "") return null;
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  const n = Date.parse(String(raw));
  return Number.isFinite(n) ? n : null;
}

function normalizeIncident(raw: unknown): StatusIncident | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const row = raw as Record<string, unknown>;
  const title = String(row.title ?? "").trim();
  if (!title) return null;
  return {
    title,
    status: coerceStatus(row.status),
    started_at: coerceTime(row.started_at ?? row.started),
    resolved_at: coerceTime(row.resolved_at ?? row.resolved),
    body: String(row.body ?? "").trim(),
  };
}

function parseJsonIncidents(raw: string): StatusIncident[] | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { incidents?: unknown }).incidents)
        ? (parsed as { incidents: unknown[] }).incidents
        : null;
    if (!list) return [];
    return list.map(normalizeIncident).filter((row): row is StatusIncident => row != null);
  } catch {
    return null;
  }
}

function parseMarkdownSection(section: string): StatusIncident | null {
  const lines = section.split("\n");
  let title = "";
  const meta: Record<string, string> = {};
  const bodyLines: string[] = [];
  let inBody = false;
  for (const line of lines) {
    const heading = line.match(/^#{1,2}\s+(.+)\s*$/);
    if (heading && !title) {
      title = heading[1]!.trim();
      continue;
    }
    const kv = !inBody ? line.match(/^(status|started|started_at|resolved|resolved_at)\s*:\s*(.*)$/i) : null;
    if (kv) {
      meta[kv[1]!.toLowerCase()] = kv[2]!.trim();
      continue;
    }
    if (!inBody && line.trim() === "" && bodyLines.length === 0) continue;
    inBody = true;
    bodyLines.push(line);
  }
  if (!title) return null;
  return {
    title,
    status: coerceStatus(meta.status),
    started_at: coerceTime(meta.started ?? meta.started_at),
    resolved_at: coerceTime(meta.resolved ?? meta.resolved_at),
    body: bodyLines.join("\n").trim(),
  };
}

function parseMarkdownIncidents(raw: string): StatusIncident[] {
  const chunks = raw
    .split(/^\s*---\s*$/m)
    .flatMap((chunk) => chunk.split(/^(?=#{1,2}\s+)/m))
    .map((s) => s.trim())
    .filter(Boolean);
  return chunks.map(parseMarkdownSection).filter((row): row is StatusIncident => row != null);
}

export function parseIncidents(raw: string, sourceKey: string): StatusIncident[] {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  const looksJson = sourceKey.endsWith(".json") || trimmed.startsWith("{") || trimmed.startsWith("[");
  if (looksJson) {
    const json = parseJsonIncidents(trimmed);
    if (json) return json;
    if (sourceKey.endsWith(".json")) return [];
  }
  return parseMarkdownIncidents(trimmed);
}

export function isCurrentIncident(incident: StatusIncident): boolean {
  return incident.status !== "resolved" && incident.resolved_at == null;
}

export function modelHealth(model: ModelSlo): ModelHealth {
  if (model.online_hosts <= 0) return "unavailable";
  const window = model.windows["7d"];
  if (window.success_rate != null && !window.meets_success_slo) return "degraded";
  return "operational";
}

const INCIDENT_STATUS_COPY: Record<IncidentStatus, string> = {
  investigating: "Investigating",
  identified: "Cause found",
  monitoring: "Fixed, monitoring",
  resolved: "Fixed",
};

type IncidentsR2 = {
  get(key: string): Promise<{ text(): Promise<string> } | null>;
};

async function loadIncidentsFromR2(r2: IncidentsR2 | undefined | null): Promise<StatusIncident[]> {
  if (!r2) return [];
  for (const key of INCIDENTS_KEYS) {
    try {
      const obj = await r2.get(key);
      if (!obj) continue;
      const text = await obj.text();
      if (!text || !text.trim()) continue;
      return parseIncidents(text, key);
    } catch {
    }
  }
  return [];
}

const HEALTH_COPY: Record<ModelHealth, { tone: "on" | "off" | "bad"; state: string }> = {
  operational: { tone: "on", state: "Answering" },
  degraded: { tone: "bad", state: "Degraded" },
  unavailable: { tone: "off", state: "Offline" },
};

const HEALTH_ORDER: Record<ModelHealth, number> = { degraded: 0, operational: 1, unavailable: 2 };

function headline(slo: NetworkSlo, open: StatusIncident[]): Pick<StatusProps, "state" | "title" | "text"> {
  if (open.length > 0) return { state: "bad", title: open.length === 1 ? "Incident in Progress" : `${open.length} Incidents in Progress`, text: "Fix underway. Details below." };
  const pools = "Pools run on their own computers. Not affected.";
  const missing = slo.models.filter((model) => modelHealth(model) === "unavailable").length;
  if (slo.online_hosts === 0 || missing === slo.models.length) return { state: "good", title: "Pools Operational", text: "No network computers online. Pools not affected." };
  if (slo.models.some((model) => modelHealth(model) === "degraded")) return { state: "some", title: "Some Models Degraded", text: pools };
  if (missing > 0) return { state: "good", title: "All Systems Operational", text: `${countCopy(slo.models.length - missing, "model")} online on the network. ${pools}` };
  return { state: "good", title: "All Systems Operational", text: "Every model online." };
}

export function statusView(opts: { slo: NetworkSlo; incidents: StatusIncident[] }): StatusProps {
  const { slo, incidents } = opts;
  const open = incidents.filter(isCurrentIncident);
  const week = slo.windows["7d"];
  const models = slo.models
    .filter((model) => model.online_hosts > 0 || model.windows["30d"].success_rate != null)
    .sort((a, b) => HEALTH_ORDER[modelHealth(a)] - HEALTH_ORDER[modelHealth(b)]);
  return {
    ...headline(slo, open),
    figures: [
      { label: "Network computers online", value: slo.online_hosts.toLocaleString("en-US") },
      ...(week.success_rate == null ? [] : [{ label: "Requests answered, 7 days", value: shareCopy(week.success_rate) }]),
      { label: "Models on the network", value: slo.models.filter((model) => modelHealth(model) !== "unavailable").length.toLocaleString("en-US") },
    ],
    models: models.map((model) => ({
      id: model.model,
      name: modelCopy(model.model),
      ...HEALTH_COPY[modelHealth(model)],
      computers: model.online_hosts,
      week: shareCopy(model.windows["7d"].success_rate),
      month: shareCopy(model.windows["30d"].success_rate),
      wait: waitCopy(model.windows["7d"].latency.p95_ms),
    })),
    incidents: [...open, ...incidents.filter((incident) => !isCurrentIncident(incident))].map((incident) => ({
      title: incident.title,
      state: INCIDENT_STATUS_COPY[incident.status],
      open: isCurrentIncident(incident),
      when: [incident.started_at, incident.resolved_at]
        .filter((at): at is number => at != null)
        .map(timeCopy)
        .join(" to "),
      body: incident.body,
    })),
  };
}

export function statusPageHtml(opts: { slo: NetworkSlo; incidents: StatusIncident[]; origin: string }): string {
  return sitePage("status", Status, statusView(opts), {
    title: "Status",
    description: "Current NeuronPool status: network computers online, models available and open incidents.",
    path: "/status",
    origin: opts.origin,
  });
}

export function registerStatusPage(app: App, deps: AppDeps) {
  app.get("/status", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const slo = await computeNetworkSlo(c.get("store"), now);
    const incidents = await loadIncidentsFromR2(c.env.LOGPROBS ?? null);
    c.header("Cache-Control", "public, max-age=60");
    return c.html(statusPageHtml({ slo, incidents, origin: originOf(c) }));
  });
}
