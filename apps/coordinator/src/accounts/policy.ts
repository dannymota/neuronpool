import { isTrustLevel, trustMeets } from "@neuronpool/shared";
import type { NeuronpoolStore } from "../storage/store";
import {
  parseKeyScopes,
  type ApiKey,
  type ChatMessage,
  type Org,
  type OrgPolicyRow,
  type PoolRoutingMode,
  type TrustLevel,
} from "../types";

export const POLICY_JOB_ERRORS = ["model_not_allowed", "policy_denied", "scope_denied", "dlp_blocked"] as const;
export type PolicyJobError = (typeof POLICY_JOB_ERRORS)[number];

export const POLICY_ROUTES: readonly PoolRoutingMode[] = ["pool", "self", "public", "prefer-pool"];
export const DLP_ACTIONS = ["block", "redact", "log"] as const;
export type DlpAction = (typeof DLP_ACTIONS)[number];

export const KEY_SCOPE_CHAT = "chat";
export const KEY_SCOPE_EMBEDDINGS = "embeddings";
export const KEY_SCOPE_MANAGE = "manage";
export const KEY_USES = [KEY_SCOPE_CHAT, KEY_SCOPE_EMBEDDINGS, "pictures", "speech", "transcription", "video"] as const;
export type KeyUse = (typeof KEY_USES)[number];
export const MANAGING_KEY_SCOPES: string[] = [KEY_SCOPE_MANAGE, ...KEY_USES];
const USE_OF_KIND: Record<string, KeyUse> = { image: "pictures", speech: "speech", stt: "transcription", video: "video" };

export function useOf(kind: string | null | undefined): KeyUse {
  return USE_OF_KIND[kind ?? "chat"] ?? KEY_SCOPE_CHAT;
}

export type DlpRule = {
  id: string;
  pattern: string;
  action: DlpAction;
};

export type DlpConfig = {
  rules?: DlpRule[];
  classifier_url?: string | null;
  fail_closed?: boolean;
  timeout_ms?: number;
  builtin_action?: DlpAction;
};

export type OrgPolicyDoc = {
  models?: { allow?: string[] };
  routes?: { allow?: PoolRoutingMode[] };
  min_trust?: TrustLevel;
  max_tokens?: number;
  max_rpm?: number;
  retention_days?: number | null;
  dlp?: DlpConfig;
};

export type PolicyAuditEvent = {
  type: "policy.denied" | "dlp.hit";
  org_id: string | null;
  key_id: string;
  policy_version: number | null;
  reason?: string;
  rule_id?: string;
};

export type PolicyRequest = {
  model: string;
  route: PoolRoutingMode;
  maxTokens: number;
  messages: ChatMessage[];
  endpoint: KeyUse;
  poolId?: string | null;
  hostTrust?: TrustLevel | null;
  inPool?: boolean;
};

export type PolicyDecision =
  | { allow: true; messages: ChatMessage[]; events: PolicyAuditEvent[] }
  | { allow: false; code: PolicyJobError; reason: string; events: PolicyAuditEvent[] };

export type DlpHit = { rule_id: string; action: DlpAction };

export type DlpHookResult = {
  action: "allow" | "block" | "redact";
  hits: DlpHit[];
  messages: ChatMessage[];
};

export type DlpHook = {
  inspect(input: { messages: ChatMessage[]; dlp: DlpConfig | undefined }): Promise<DlpHookResult>;
};

export type PolicyContext = {
  key: ApiKey;
  routeMode?: PoolRoutingMode;
  dlp?: DlpHook;
  endpoint?: KeyUse;
  rules?: CompanyRules;
};

export function isPolicyJobError(error: string): error is PolicyJobError {
  return (POLICY_JOB_ERRORS as readonly string[]).includes(error);
}

export function isValidKeyScope(scope: string): boolean {
  if (scope === KEY_SCOPE_MANAGE || (KEY_USES as readonly string[]).includes(scope)) return true;
  return /^pool:[A-Za-z0-9_-]+$/.test(scope);
}

export function isPoolScope(scope: string): boolean {
  return scope.startsWith("pool:") && scope.length > 5;
}

export function poolIdFromScope(scope: string): string | null {
  return isPoolScope(scope) ? scope.slice(5) : null;
}

function isDlpAction(value: unknown): value is DlpAction {
  return typeof value === "string" && (DLP_ACTIONS as readonly string[]).includes(value);
}

function isPolicyRoute(value: unknown): value is PoolRoutingMode {
  return typeof value === "string" && (POLICY_ROUTES as readonly string[]).includes(value);
}

export function parseOrgPolicyDoc(input: unknown): { ok: true; doc: OrgPolicyDoc } | { ok: false; error: string } {
  const root = unwrapDoc(input);
  if (root == null) return { ok: false, error: "invalid_policy" };
  const doc: OrgPolicyDoc = {};

  if (root.models !== undefined) {
    if (!isPlainObject(root.models)) return { ok: false, error: "invalid_policy" };
    const allow = root.models.allow;
    if (allow !== undefined) {
      if (!isStringArray(allow)) return { ok: false, error: "invalid_policy" };
      doc.models = { allow };
    } else {
      doc.models = {};
    }
  }

  if (root.routes !== undefined) {
    if (!isPlainObject(root.routes)) return { ok: false, error: "invalid_policy" };
    const allow = root.routes.allow;
    if (allow !== undefined) {
      if (!Array.isArray(allow) || !allow.every(isPolicyRoute)) return { ok: false, error: "invalid_policy" };
      doc.routes = { allow: allow as PoolRoutingMode[] };
    } else {
      doc.routes = {};
    }
  }

  if (root.min_trust !== undefined) {
    if (!isTrustLevel(root.min_trust)) return { ok: false, error: "invalid_policy" };
    doc.min_trust = root.min_trust;
  }

  if (root.max_tokens !== undefined) {
    if (!Number.isInteger(root.max_tokens) || (root.max_tokens as number) < 1) return { ok: false, error: "invalid_policy" };
    doc.max_tokens = root.max_tokens as number;
  }

  if (root.max_rpm !== undefined) {
    if (!Number.isInteger(root.max_rpm) || (root.max_rpm as number) < 1) return { ok: false, error: "invalid_policy" };
    doc.max_rpm = root.max_rpm as number;
  }

  if (root.retention_days !== undefined) {
    if (root.retention_days === null) doc.retention_days = null;
    else if (!Number.isInteger(root.retention_days) || (root.retention_days as number) < 0) {
      return { ok: false, error: "invalid_policy" };
    } else {
      doc.retention_days = root.retention_days as number;
    }
  }

  if (root.dlp !== undefined) {
    const dlp = parseDlpConfig(root.dlp);
    if (!dlp) return { ok: false, error: "invalid_policy" };
    doc.dlp = dlp;
  }

  return { ok: true, doc };
}

const RULE_NAMES: Record<string, readonly string[]> = {
  "": ["models", "routes", "min_trust", "max_tokens", "max_rpm", "retention_days", "dlp"],
  models: ["allow"],
  routes: ["allow"],
  dlp: ["rules", "classifier_url", "fail_closed", "timeout_ms", "builtin_action"],
};

function lettersApart(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, at) => at);
  for (let i = 1; i <= a.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= b.length; j += 1) next.push(Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)));
    row = next;
  }
  return row[b.length]!;
}

export function unknownRule(input: unknown): string | null {
  const root = unwrapDoc(input);
  if (!root) return null;
  for (const [group, names] of Object.entries(RULE_NAMES)) {
    const part = group ? root[group] : root;
    if (!isPlainObject(part)) continue;
    const odd = Object.keys(part).find((name) => !names.includes(name));
    if (odd === undefined) continue;
    const shown = odd.length > 40 ? `${odd.slice(0, 40)}…` : odd;
    const [near] = [...names].sort((a, b) => lettersApart(odd.slice(0, 40), a) - lettersApart(odd.slice(0, 40), b));
    const meant = near && lettersApart(odd.slice(0, 40), near) <= 3 ? ` Did you mean "${near}"?` : "";
    return `Unknown rule "${shown}"${group ? ` in "${group}"` : ""}.${meant}`;
  }
  return null;
}

function unwrapDoc(input: unknown): Record<string, unknown> | null {
  if (!isPlainObject(input)) return null;
  if (isPlainObject(input.doc)) return input.doc;
  return input;
}

function parseDlpConfig(raw: unknown): DlpConfig | null {
  if (!isPlainObject(raw)) return null;
  const dlp: DlpConfig = {};
  if (raw.rules !== undefined) {
    if (!Array.isArray(raw.rules)) return null;
    const rules: DlpRule[] = [];
    for (const item of raw.rules) {
      if (!isPlainObject(item) || typeof item.id !== "string" || !item.id || typeof item.pattern !== "string") return null;
      if (!isDlpAction(item.action)) return null;
      if (!safeDlpPattern(item.pattern) || rules.length >= DLP_MAX_RULES) return null;
      rules.push({ id: item.id, pattern: item.pattern, action: item.action });
    }
    dlp.rules = rules;
  }
  if (raw.classifier_url !== undefined) {
    if (raw.classifier_url === null) dlp.classifier_url = null;
    else if (typeof raw.classifier_url !== "string") return null;
    else dlp.classifier_url = raw.classifier_url;
  }
  if (raw.fail_closed !== undefined) {
    if (typeof raw.fail_closed !== "boolean") return null;
    dlp.fail_closed = raw.fail_closed;
  }
  if (raw.timeout_ms !== undefined) {
    if (!Number.isInteger(raw.timeout_ms) || (raw.timeout_ms as number) < 1) return null;
    dlp.timeout_ms = raw.timeout_ms as number;
  }
  if (raw.builtin_action !== undefined) {
    if (!isDlpAction(raw.builtin_action)) return null;
    dlp.builtin_action = raw.builtin_action;
  }
  return dlp;
}

export function parseOrgPolicyRow(row: OrgPolicyRow | null): { version: number; doc: OrgPolicyDoc; unreadable?: true } | null {
  if (!row) return null;
  try {
    const parsed = parseOrgPolicyDoc(JSON.parse(row.doc_json));
    if (!parsed.ok) return { version: row.version, doc: {}, unreadable: true };
    return { version: row.version, doc: parsed.doc };
  } catch {
    return { version: row.version, doc: {}, unreadable: true };
  }
}

export type CompanyRules = { org: Org | null; version: number | null; doc: OrgPolicyDoc; unreadable?: boolean };

const NO_RULES: CompanyRules = { org: null, version: null, doc: {} };

export function poolsOnly(doc: OrgPolicyDoc | null | undefined): boolean {
  const allow = doc?.routes?.allow ?? [];
  return allow.length > 0 && allow.every((route) => route === "pool");
}

export async function companyRules(store: Pick<NeuronpoolStore, "getOrg" | "getOrgPolicy">, orgId: string | null | undefined): Promise<CompanyRules> {
  if (!orgId) return NO_RULES;
  const [org, row] = await Promise.all([store.getOrg(orgId), store.getOrgPolicy(orgId)]);
  const parsed = parseOrgPolicyRow(row);
  const doc = parsed?.doc ?? {};
  return { org: org && poolsOnly(doc) ? { ...org, strict_pool: 1 } : org, version: parsed?.version ?? null, doc, unreadable: parsed?.unreadable ?? false };
}

export async function rulesForKey(store: Pick<NeuronpoolStore, "getOrg" | "getOrgPolicy" | "getPool">, key: Pick<ApiKey, "org_id" | "pool_id">): Promise<CompanyRules> {
  const orgId = key.org_id ?? (key.pool_id ? (await store.getPool(key.pool_id))?.org_id : null);
  return companyRules(store, orgId);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string");
}

function deny(
  code: PolicyJobError,
  reason: string,
  base: { org_id: string | null; key_id: string; policy_version: number | null },
  extra: PolicyAuditEvent[] = [],
): PolicyDecision {
  return {
    allow: false,
    code,
    reason,
    events: [{ type: "policy.denied", ...base, reason }, ...extra],
  };
}

export async function checkPolicy(opts: {
  store: NeuronpoolStore;
  key: ApiKey;
  request: PolicyRequest;
  dlp?: DlpHook;
  rules?: CompanyRules;
}): Promise<PolicyDecision> {
  const { store, key, request } = opts;
  const rules = opts.rules ?? (await rulesForKey(store, key));
  const doc = rules.doc;
  const base = { org_id: rules.org?.id ?? key.org_id ?? null, key_id: key.id, policy_version: rules.version };

  const allow = doc.models?.allow;
  if (allow && !allow.includes(request.model)) {
    return deny("model_not_allowed", "model_not_allowed", base);
  }

  const routes = doc.routes?.allow;
  const answeredInPool = request.inPool === true && routes?.includes("pool");
  if (routes && routes.length > 0 && !routes.includes(request.route) && !answeredInPool) {
    return deny("policy_denied", "route", base);
  }

  if (doc.max_tokens != null && request.maxTokens > doc.max_tokens) {
    return deny("policy_denied", "max_tokens", base);
  }

  if (doc.min_trust && request.hostTrust !== undefined && request.hostTrust !== null) {
    if (!trustMeets(request.hostTrust, doc.min_trust)) {
      return deny("policy_denied", "min_trust", base);
    }
  }

  const scopeDenial = checkKeyScopes(key, request);
  if (scopeDenial) return deny(scopeDenial.code, scopeDenial.reason, base);

  const hook = opts.dlp ?? defaultDlpHook;
  const dlpResult = await hook.inspect({ messages: request.messages, dlp: doc.dlp });
  const dlpEvents: PolicyAuditEvent[] = dlpResult.hits.map((hit) => ({
    type: "dlp.hit" as const,
    ...base,
    reason: hit.action,
    rule_id: hit.rule_id,
  }));
  if (dlpResult.action === "block") {
    return deny("dlp_blocked", "dlp", base, dlpEvents);
  }
  return { allow: true, messages: dlpResult.messages, events: dlpEvents };
}

function checkKeyScopes(key: ApiKey, request: PolicyRequest): { code: PolicyJobError; reason: string } | null {
  const scopes = parseKeyScopes(key.scopes);
  if (scopes.length === 0) return null;

  if (!scopes.includes(request.endpoint) && !scopes.includes(KEY_SCOPE_MANAGE)) {
    return { code: "scope_denied", reason: "scope" };
  }

  const poolIds = scopes.map(poolIdFromScope).filter((id): id is string => Boolean(id));
  if (poolIds.length > 0) {
    if (request.route === "public" || request.route === "self") {
      return { code: "scope_denied", reason: "pool" };
    }
    const target = request.poolId ?? key.pool_id ?? null;
    if (!target || !poolIds.includes(target)) {
      return { code: "scope_denied", reason: "pool" };
    }
  }
  return null;
}

const REDACTED = "[REDACTED]";

export function luhnOk(digits: string): boolean {
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (n < 0 || n > 9) return false;
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

const PAN_RE = /\b(?:\d[ -]*?){13,19}\b/g;
const SSN_RE = /\b\d{3}-\d{2}-\d{4}\b/g;
const API_KEY_RE = /\b(?:sk-neuronpool-[A-Za-z0-9]+|ht-neuronpool-[A-Za-z0-9]+|sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16})\b/g;

type BuiltinKind = "builtin:pan" | "builtin:ssn" | "builtin:api_key";

function findBuiltinHits(text: string, action: DlpAction): Array<{ rule_id: BuiltinKind; start: number; end: number; action: DlpAction }> {
  const hits: Array<{ rule_id: BuiltinKind; start: number; end: number; action: DlpAction }> = [];
  for (const match of text.matchAll(new RegExp(PAN_RE.source, "g"))) {
    const raw = match[0];
    const digits = raw.replace(/\D/g, "");
    if (luhnOk(digits) && match.index != null) {
      hits.push({ rule_id: "builtin:pan", start: match.index, end: match.index + raw.length, action });
    }
  }
  for (const match of text.matchAll(new RegExp(SSN_RE.source, "g"))) {
    if (match.index != null) {
      hits.push({ rule_id: "builtin:ssn", start: match.index, end: match.index + match[0].length, action });
    }
  }
  for (const match of text.matchAll(new RegExp(API_KEY_RE.source, "g"))) {
    if (match.index != null) {
      hits.push({ rule_id: "builtin:api_key", start: match.index, end: match.index + match[0].length, action });
    }
  }
  return hits;
}

function applyRedactions(text: string, spans: Array<{ start: number; end: number }>): string {
  if (spans.length === 0) return text;
  const ordered = [...spans].sort((a, b) => a.start - b.start);
  const merged: Array<{ start: number; end: number }> = [];
  for (const span of ordered) {
    const last = merged[merged.length - 1];
    if (last && span.start <= last.end) last.end = Math.max(last.end, span.end);
    else merged.push({ ...span });
  }
  let out = "";
  let cursor = 0;
  for (const span of merged) {
    out += text.slice(cursor, span.start) + REDACTED;
    cursor = span.end;
  }
  return out + text.slice(cursor);
}

function worstAction(hits: DlpHit[]): "allow" | "block" | "redact" {
  if (hits.some((h) => h.action === "block")) return "block";
  if (hits.some((h) => h.action === "redact")) return "redact";
  return "allow";
}

export const DLP_MAX_RULES = 50;
export const DLP_MAX_PATTERN = 200;
export const DLP_BUDGET_MS = 250;
export const DLP_TIME_RULE = "time_limit";

export function safeDlpPattern(pattern: string): boolean {
  if (!pattern || pattern.length > DLP_MAX_PATTERN || /\\[1-9]|\\k</.test(pattern)) return false;
  try {
    new RegExp(pattern);
  } catch {
    return false;
  }
  const open: Array<{ varies: boolean; optional: boolean }> = [];
  const braces = (at: number) => /^\{\d+(,\d*)?\}/.exec(pattern.slice(at))?.[0] ?? "";
  const unbounded = (at: number) => pattern[at] === "+" || pattern[at] === "*" || /^\{\d+,\}/.test(pattern.slice(at));
  for (let at = 0; at < pattern.length; at += 1) {
    const char = pattern[at]!;
    const group = open.at(-1);
    if (char === "\\") at += 1;
    else if (char === "[") {
      for (at += 1; at < pattern.length && pattern[at] !== "]"; at += 1) if (pattern[at] === "\\") at += 1;
    } else if (char === "(") open.push({ varies: false, optional: false });
    else if (char === ")") {
      const closed = open.pop();
      const next = at + 1;
      const repeated = unbounded(next) || braces(next) !== "";
      if (closed && repeated && (closed.varies || (closed.optional && unbounded(next)))) return false;
      const parent = open.at(-1);
      if (parent && closed && (closed.varies || repeated)) parent.varies = true;
      if (parent && closed?.optional) parent.optional = true;
    } else if (!group) continue;
    else if (char === "|" || unbounded(at) || braces(at).includes(",")) group.varies = true;
    else if (char === "?" && !"(+*?}".includes(pattern[at - 1] ?? "(")) group.optional = true;
  }
  return true;
}

export type DlpHookOptions = {
  fetch?: typeof fetch;
  now?: () => number;
};

export function createRegexDlpHook(opts: DlpHookOptions = {}): DlpHook {
  const fetchImpl = opts.fetch;
  return {
    async inspect({ messages, dlp }): Promise<DlpHookResult> {
      if (!dlp) return { action: "allow", hits: [], messages };
      const builtinAction = dlp.builtin_action ?? "redact";
      const hits: DlpHit[] = [];
      const next = messages.map((m) => ({ ...m }));

      const rules = (dlp.rules ?? []).slice(0, DLP_MAX_RULES).flatMap((rule) => (safeDlpPattern(rule.pattern) ? [{ rule, re: new RegExp(rule.pattern, "g") }] : []));
      const clock = opts.now ?? Date.now;
      const started = clock();
      let late = false;
      const cleaned = (text: string): string => {
        const spans: Array<{ start: number; end: number }> = [];
        for (const hit of findBuiltinHits(text, builtinAction)) {
          hits.push({ rule_id: hit.rule_id, action: hit.action });
          if (hit.action === "redact") spans.push({ start: hit.start, end: hit.end });
        }
        for (const { rule, re } of rules) {
          if (late) break;
          for (const match of text.matchAll(re)) {
            if (match.index == null) continue;
            hits.push({ rule_id: rule.id, action: rule.action });
            if (rule.action === "redact") spans.push({ start: match.index, end: match.index + match[0].length });
          }
          late = clock() - started > DLP_BUDGET_MS;
        }
        return spans.length > 0 ? applyRedactions(text, spans) : text;
      };

      for (let i = 0; i < next.length; i++) {
        const content: unknown = next[i]?.content;
        if (typeof content === "string") {
          const text = cleaned(content);
          if (text !== content) next[i] = { ...next[i]!, content: text };
        } else if (Array.isArray(content)) {
          const parts = content.map((part: unknown) => {
            if (!isPlainObject(part) || typeof part.text !== "string") return part;
            const text = cleaned(part.text);
            return text === part.text ? part : { ...part, text };
          });
          next[i] = { ...next[i]!, content: parts as unknown as ChatMessage["content"] };
        }
      }

      if (late) return { action: "block", hits: [...hits, { rule_id: DLP_TIME_RULE, action: "block" }], messages };

      if (dlp.classifier_url && fetchImpl) {
        const classified = await callClassifier(fetchImpl, dlp, next);
        hits.push(...classified);
      } else if (dlp.classifier_url && !fetchImpl) {
        const classified = await callClassifier(fetch, dlp, next);
        hits.push(...classified);
      }

      const action = worstAction(hits);
      return { action, hits, messages: next };
    },
  };
}

async function callClassifier(fetchImpl: typeof fetch, dlp: DlpConfig, messages: ChatMessage[]): Promise<DlpHit[]> {
  const url = dlp.classifier_url;
  if (!url) return [];
  const timeoutMs = dlp.timeout_ms ?? 2000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: messages.map((m) => ({ role: m.role, content: m.content })) }),
      signal: controller.signal,
    });
    if (!res.ok) {
      return dlp.fail_closed ? [{ rule_id: "classifier:error", action: "block" }] : [];
    }
    const body = (await res.json()) as {
      action?: string;
      hits?: Array<{ rule_id?: string; action?: string }>;
    };
    const hits: DlpHit[] = [];
    if (Array.isArray(body.hits)) {
      for (const hit of body.hits) {
        const action = isDlpAction(hit.action) ? hit.action : "log";
        hits.push({ rule_id: hit.rule_id || "classifier", action });
      }
    } else if (body.action === "block" || body.action === "redact" || body.action === "log") {
      hits.push({ rule_id: "classifier", action: body.action });
    }
    return hits;
  } catch {
    return dlp.fail_closed ? [{ rule_id: "classifier:timeout", action: "block" }] : [];
  } finally {
    clearTimeout(timer);
  }
}

export const defaultDlpHook: DlpHook = createRegexDlpHook();
