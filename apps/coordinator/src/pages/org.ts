import { EDR_PROVIDERS, isEdrProvider, type EdrProvider } from "@neuronpool/shared";
import type { Context } from "hono";
import { normalizeEmail } from "../crypto";
import { adapterFor, defaultEdrHttpClient } from "../hosts/edr";
import { outsideAddress, outsideFetch } from "../outside";
import { openEdrConfig, sealEdrConfig } from "../hosts/edr/crypto";
import type { EdrSecretConfig, EdrVerifyReason, EdrVerifyResult } from "../hosts/edr/types";
import { CATALOG_SEED, parseOrgArtifacts } from "../catalog";
import { accountFromCookie, givenName, readBody, visitorHeaders, textOf, type App, type AppDeps, type Change, type Vars } from "../http";
import { parseOrgPolicyDoc, POLICY_ROUTES, poolsOnly, unknownRule, type OrgPolicyDoc } from "../accounts/policy";
import { normalizeOrgRegion, parseAllowedCountries } from "../jobs/routing";
import type { NeuronpoolStore } from "../storage/store";
import {
  isOrgRole,
  isSsoType,
  type Account,
  type AuditEvent,
  type Bindings,
  type Org,
  type OrgMember,
  type OrgModel,
  type OrgRole,
  type PublicOrgSsoConfig,
} from "../types";
import OrgScreen, { type OrgView } from "@/pages/org";
import { stashNewSecret, takeNewSecret } from "./dashboard-data";
import { flashCopy, roleCopy } from "./html";
import { loginRedirect, ssoStartPath } from "./account";
import { appPage, countCopy, messagePage } from "./view";
import { dayCopy, timeCopy } from "../time-zone";

function jsonPretty(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

async function api(app: App, c: OrgContext, path: string, method: string, body?: unknown): Promise<Response> {
  const headers = visitorHeaders(c);
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return app.request(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }, c.env);
}

async function jsonBody<T>(res: Response): Promise<T> {
  try {
    return (await res.json()) as T;
  } catch {
    return {} as T;
  }
}

const ORG_FLASH: Record<string, string> = {
  saved: "Saved.",
  created: "Organization created.",
  invited: "Added.",
  role_updated: "Role changed.",
  removed: "Removed.",
  already_member: "Already a member. Change the role in the list.",
  member_not_found: "Already removed.",
  sso_saved: "Company sign-in saved.",
  edr_saved: "Device security saved.",
  policy_saved: "Rules saved.",
  forbidden: "Owners and admins only.",
  not_found: "Organization unavailable.",
  unknown_account: "No account with that email. They sign up first.",
  invalid_role: "Choose a different role.",
  invalid_name: "Enter a name.",
  last_owner: "Add another owner first.",
  left: "Left the organization.",
  invalid_policy: "Invalid rules. Check and save again.",
  policy_conflict: "Rules changed while you were editing. Yours are below. Check and save again.",
  missing_credentials: "Enter your security software’s client ID and secret.",
  edr_not_configured: "Save your security software’s details first.",
  edr_key_missing: "Device security not saved. EDR_KMS_KEY must be 32 random bytes in base64.",
  sso_not_configured: "Save your company sign-in first.",
  invalid_type: "Choose OIDC or SAML.",
  invalid_oidc: "Enter the issuer and the client ID.",
  issuer_unreachable: "No answer at that issuer address. Check and save again.",
  issuer_mismatch: "Issuer address mismatch. Copy it exactly from your provider’s settings.",
  address_refused: "Enter a public address that starts with https://.",
  secret_again: "Enter the client secret again to use a different address.",
  invalid_saml: "Paste your provider’s certificate.",
  saml_certificate_unreadable: "Certificate unreadable. Paste it whole, from BEGIN to END.",
  saml_metadata_unreadable: "No sign-in address in that metadata. Paste the provider’s whole file.",
  email_invalid: "Enter a full email address, such as sam@acme.com.",
  unauthorized: "Sign in again to continue.",
  invalid_account: "Account not usable here.",
  slug_taken: "Name taken. Try another.",
  slug_generation_failed: "Try another name.",
  domain_taken: "Domain already in use.",
  sso_untested: "Sign out, sign in with company sign-in, then turn this on.",
  owner_only: "Sign-in settings: owners only.",
  token_exists: "Token already in use.",
  scim_off: "Automatic accounts off. Existing accounts stay.",
  domain_verified: "Domain verified. Company sign-in ready.",
  domain_unverified: "Record not found. Check again in a few minutes.",
  domain_check_offline: "This server has no internet. Whoever runs it can approve the domain.",
  dns_unavailable: "Record check failed. Try again.",
  no_pending_domain: "Save a domain first.",
  invalid_domain: "Enter a domain, such as acme.com.",
  invalid_countries: "Use two-letter country codes, such as DE, FR, NL.",
  model_saved: "Model saved. Computers download it automatically.",
  model_removed: "Model removed.",
  model_not_found: "Model already removed.",
  invalid_model_id: "Use letters, numbers, dots and dashes, such as acme-helper-8b.",
  model_id_conflict: "Name used by a public model. Try acme-helper-8b.",
  invalid_context_length: "Enter a whole number of tokens.",
  invalid_visibility: "Choose who sees the model.",
  invalid_artifacts: "Each file needs an https url, 64-character sha256 and size in bytes.",
};

const EDR_REASON_COPY: Record<EdrVerifyReason, string> = {
  ok: "Computer passed.",
  not_configured: "Client ID, secret or tenant ID missing. Add above and save.",
  no_device_id: "Enter a device ID.",
  unknown_device: "Device unknown to your security software.",
  sensor_offline: "Security software offline on this computer.",
  facts_mismatch: "Name or system mismatch with your security software.",
  low_score: "Score below your minimum.",
  auth_failed: "Client ID or secret rejected.",
  provider_error: "Security software didn’t answer. Try again.",
};

const EDR_PROVIDER_COPY: Record<EdrProvider, string> = {
  falcon: "CrowdStrike Falcon",
  defender: "Microsoft Defender",
  sentinelone: "SentinelOne",
};

const TARGET_TYPE_COPY: Record<string, string> = {
  account: "Account",
  session: "Sign-in",
  api_key: "Key",
  host_token: "Computer key",
  host: "Computer",
  pool: "Pool",
  pool_invite: "Invite",
  training: "Training",
  org: "Organization",
  scim_user: "Person",
  scim_group: "Group",
  invoice: "Invoice",
  device: "Device",
  federation_peer: "Partner",
  release: "Release",
  discord_user: "Discord account",
  model: "Model",
};

const ACTION_COPY: Record<string, string> = {
  "auth.signup": "Signed up",
  "auth.login": "Signed in",
  "auth.logout": "Signed out",
  "auth.sso": "Signed in, company sign-in",
  "account.delete": "Deleted an account",
  "device.approve": "Connected a computer",
  "device.token": "Connected a computer",
  "host.revoke": "Removed a computer",
  "host.rename": "Renamed a computer",
  "host.sell_idle": "Changed computer access",
  "host_token.create": "Created a computer key",
  "host_token.revoke": "Removed a computer key",
  "key.create": "Created a key",
  "key.revoke": "Removed a key",
  "org.key.scopes": "Changed key access",
  "pool.create": "Created a pool",
  "pool.update": "Changed a pool",
  "pool.delete": "Deleted a pool",
  "pool.join": "Joined a pool",
  "pool.import": "Imported a pool",
  "pool.invite.create": "Created an invite link",
  "pool.invite.revoke": "Turned off an invite link",
  "pool.host.add": "Added a computer to a pool",
  "pool.host.remove": "Removed a computer from a pool",
  "pool.member.update": "Changed a pool role",
  "pool.member.remove": "Removed someone from a pool",
  "pool.split_mode": "Changed pool earnings split",
  "training.start": "Started a training",
  "training.share": "Shared a trained model",
  "training.finish": "Finished a training early",
  "training.stop": "Stopped a training",
  "training.remove": "Removed a training",
  "training.computers": "Changed training computers",
  "org.create": "Created the organization",
  "org.update": "Changed settings",
  "org.member.add": "Added someone",
  "org.member.update": "Changed a role",
  "org.member.remove": "Removed someone",
  "org.sso.update": "Changed company sign-in",
  "org.sso.verify_domain": "Verified an email domain",
  "org.pilot.update": "Changed pilot details",
  "org.edr.update": "Changed device security",
  "org.policy.update": "Changed the rules",
  "org.model.update": "Saved a model",
  "org.model.delete": "Removed a model",
  "org.scim.token": "Created an automatic accounts token",
  "org.scim.token.remove": "Turned off automatic accounts",
  "org.scim.user.create": "Account added automatically",
  "org.scim.user.patch": "Account changed automatically",
  "org.scim.user.replace": "Account changed automatically",
  "org.scim.user.delete": "Account turned off automatically",
  "org.scim.group.create": "Group added automatically",
  "org.scim.group.patch": "Group changed automatically",
  "org.scim.group.replace": "Group changed automatically",
  "org.scim.group.delete": "Group removed automatically",
  "policy.denied": "Stopped a request",
  "dlp.hit": "Found private details in a request",
  "billing.checkout": "Started a payment",
  "billing.cashout": "Moved earnings out",
  "billing.invoice": "Created an invoice",
  "billing.connect": "Set up payouts",
  "billing.auto_payout": "Changed automatic payouts",
  "billing.usdc_payout": "Changed payout method",
};

const PERSONAL_ACTION = /^(auth\.(signup|login|logout)|account\.|billing\.|policy\.denied|dlp\.)/;
const ORG_CODES = Object.keys(ACTION_COPY).filter((code) => !PERSONAL_ACTION.test(code));
const ORG_ACTIONS = [...new Set(ORG_CODES.map((code) => ACTION_COPY[code]!))].sort().map((label) => ({ value: ORG_CODES.filter((code) => ACTION_COPY[code] === label).join(","), label }));

type OrgPage = "settings" | "members" | "sso" | "scim" | "edr" | "policy" | "models" | "audit";
type OrgContext = Context<{ Bindings: Bindings; Variables: Vars }>;

export type OrgViewer = {
  org: Org;
  membership: { role: OrgRole };
  account: Account;
  canManage: boolean;
  readonly: boolean;
};

const TABS: Array<{ id: OrgPage | "pilot"; label: string }> = [
  { id: "settings", label: "Settings" },
  { id: "members", label: "People" },
  { id: "policy", label: "Rules" },
  { id: "models", label: "Models" },
  { id: "sso", label: "Sign-In" },
  { id: "scim", label: "Accounts" },
  { id: "edr", label: "Devices" },
  { id: "audit", label: "Activity" },
  { id: "pilot", label: "Savings" },
];

export function canManageOrg(role: OrgRole): boolean {
  return role === "owner" || role === "admin";
}

export function orgPath(path: string, orgId: string, extra: Record<string, string | undefined> = {}): string {
  const q = new URLSearchParams();
  q.set("org", orgId);
  for (const [key, value] of Object.entries(extra)) {
    if (value) q.set(key, value);
  }
  return `${path}?${q.toString()}`;
}

export function auditApiQuery(input: {
  action?: string;
  actor?: string;
  after?: string;
  limit?: string;
  format?: string;
  order?: "desc";
}): string {
  const q = new URLSearchParams();
  if (input.action) q.set("action", input.action);
  if (input.actor) q.set("actor", input.actor);
  if (input.after) q.set("after", input.after);
  if (input.limit) q.set("limit", input.limit);
  if (input.format) q.set("format", input.format);
  if (input.order) q.set("order", input.order);
  return q.toString();
}

function orgFlashCopy(code: string): string {
  return ORG_FLASH[code] ?? flashCopy(code);
}

export function orgPage(
  c: OrgContext,
  opts: {
    title: string;
    page: OrgPage | "pilot";
    user: { email: string };
    org: Org | null;
    role: OrgRole | null;
    readonly: boolean;
    flash?: string;
    flashText?: string;
    flashKind?: "ok" | "bad";
    view: OrgView;
  },
): string {
  const { org } = opts;
  const tabs = TABS.filter((tab) => tab.id !== "edr" || c.env.EDR_KMS_KEY);
  return appPage(
    "org",
    OrgScreen,
    {
      user: { email: opts.user.email },
      flash: opts.flash ? { text: opts.flashText ?? orgFlashCopy(opts.flash), ok: opts.flashKind !== "bad" } : null,
      org: org ? { id: org.id, name: org.name } : null,
      role: opts.role ? roleCopy(opts.role) : null,
      canManage: !opts.readonly,
      tabs: org ? tabs.map((tab) => ({ href: orgPath(`/org/${tab.id}`, org.id), label: tab.label, current: tab.id === opts.page })) : [],
      view: opts.view,
    },
    org ? `${opts.title}, ${org.name}` : opts.title,
  );
}

function noOrgHtml(c: OrgContext, page: OrgPage, user: { email: string }): string {
  return orgPage(c, { title: "Organization", page, user, org: null, role: null, readonly: false, view: { kind: "none" } });
}

export function orgNotFoundHtml(user: { email: string }): string {
  return messagePage({
    title: "Organization Not Found",
    text: "Deleted, or you’re not a member. Ask an admin to add you.",
    href: "/dashboard",
    label: "Home",
    user,
  });
}

async function resolveOrg(
  store: NeuronpoolStore,
  account: Account,
  orgParam: string | undefined,
): Promise<{ org: Org; membership: { role: OrgRole } } | { org: null; membership: null } | "forbidden"> {
  if (orgParam) {
    const org = (await store.getOrg(orgParam)) ?? (await store.getOrgBySlug(orgParam));
    const membership = org ? await store.getOrgMembership(org.id, account.id) : null;
    if (!org || !membership) return "forbidden";
    return { org, membership };
  }
  const orgs = await store.listOrgsForAccount(account.id);
  if (orgs.length === 0) return { org: null, membership: null };
  const org = orgs[0]!;
  const membership = await store.getOrgMembership(org.id, account.id);
  if (!membership) return { org: null, membership: null };
  return { org, membership };
}

function rolesFor(actor: OrgRole, target: OrgRole): OrgRole[] {
  if (actor === "owner") return ["owner", "admin", "member", "auditor"];
  if (actor === "admin") {
    if (target === "owner" || target === "admin") return [target];
    return ["member", "auditor"];
  }
  return [target];
}

function canRemoveOrgMember(
  viewerRole: OrgRole,
  viewerId: string,
  target: Pick<OrgMember, "account_id" | "role">,
  ownerCount: number,
): boolean {
  if (target.account_id === viewerId) return !(target.role === "owner" && ownerCount <= 1);
  if (viewerRole !== "owner" && viewerRole !== "admin") return false;
  if (target.role === "owner") return viewerRole === "owner" && ownerCount > 1;
  if (viewerRole === "admin" && target.role === "admin") return false;
  return true;
}

function canPatchOrgMemberRole(
  viewerRole: OrgRole,
  viewerId: string,
  target: Pick<OrgMember, "account_id" | "role">,
  ownerCount: number,
): boolean {
  if (!canManageOrg(viewerRole)) return false;
  if (target.account_id === viewerId && target.role === "owner" && ownerCount <= 1) return false;
  const options = rolesFor(viewerRole, target.role);
  return options.some((r) => r !== target.role);
}

const REGIONS = [
  { value: "", label: "Any country" },
  { value: "us", label: "The United States only" },
  { value: "eu", label: "The EU and EEA only" },
];

function applyStrictPool(doc: OrgPolicyDoc | null, strict: boolean): OrgPolicyDoc {
  const next: OrgPolicyDoc = { ...(doc ?? {}) };
  if (strict) next.routes = { allow: ["pool"] };
  else if (poolsOnly(doc)) next.routes = { allow: [...POLICY_ROUTES] };
  return next;
}

function settingsView(opts: { org: Org; strictPool: boolean; orgs: Org[] }): OrgView {
  const saved = normalizeOrgRegion(opts.org.region);
  const region = saved === "auto" ? "" : saved;
  return {
    kind: "settings",
    name: opts.org.name,
    slug: opts.org.slug,
    created: dayCopy(opts.org.created_at),
    region,
    regions: REGIONS,
    countries: parseAllowedCountries(opts.org.allowed_countries_json)?.join(", ") ?? "",
    poolOnly: opts.strictPool,
    orgs: opts.orgs.map((org) => ({ href: orgPath("/org/settings", org.id), name: org.name, current: org.id === opts.org.id })),
  };
}

type MemberRow = OrgMember & { email: string };

function roleOptions(roles: OrgRole[]) {
  return roles.map((role) => ({ value: role, label: roleCopy(role) }));
}

function membersView(opts: { viewer: OrgViewer; members: MemberRow[] }): OrgView {
  const { viewer, members } = opts;
  const viewerId = viewer.account.id;
  const viewerRole = viewer.membership.role;
  const ownerCount = members.filter((m) => m.role === "owner").length;
  return {
    kind: "members",
    inviteRoles: roleOptions(rolesFor(viewerRole, "member")),
    members: members.map((m) => ({
      id: m.account_id,
      email: m.email,
      role: roleCopy(m.role),
      joined: dayCopy(m.created_at),
      me: m.account_id === viewerId,
      roles: canPatchOrgMemberRole(viewerRole, viewerId, m, ownerCount) ? roleOptions(rolesFor(viewerRole, m.role).filter((role) => role !== m.role)) : [],
      canRemove: canRemoveOrgMember(viewerRole, viewerId, m, ownerCount),
    })),
  };
}

function ssoView(opts: { org: Org; sso: PublicOrgSsoConfig | null }): OrgView {
  const cfg = opts.sso;
  const record = cfg?.domain_verification;
  return {
    kind: "sso",
    saved: Boolean(cfg),
    type: cfg?.type === "saml" ? "saml" : "oidc",
    domain: cfg?.domain ?? cfg?.pending_domain ?? "",
    verified: Boolean(cfg?.domain),
    pending: cfg?.pending_domain && record ? { domain: cfg.pending_domain, name: record.name, value: record.value } : null,
    enforced: Boolean(cfg?.enforced),
    issuer: cfg?.issuer ?? "",
    clientId: cfg?.client_id ?? "",
    hasSecret: Boolean(cfg?.has_client_secret),
    hasCert: Boolean(cfg?.has_idp_cert),
    testHref: ssoStartPath(opts.org.slug, orgPath("/org/sso", opts.org.id)),
    metadataHref: `/sso/${encodeURIComponent(opts.org.slug)}/saml/metadata`,
  };
}

function scimView(opts: { configured: boolean; prefix: string | null; createdAt?: number | null; token?: string }): OrgView {
  return {
    kind: "scim",
    configured: opts.configured,
    prefix: opts.prefix,
    created: opts.createdAt != null ? dayCopy(opts.createdAt) : null,
    token: opts.token ?? null,
  };
}

function edrView(opts: { provider: EdrProvider | null; minScore: number; configured: boolean; verify?: EdrVerifyResult | { error: string } }): OrgView {
  const { verify } = opts;
  let result: { ok: boolean; text: string } | null = null;
  if (verify && "error" in verify) result = { ok: false, text: orgFlashCopy(verify.error) };
  else if (verify) {
    const text = verify.verified ? EDR_REASON_COPY.ok : (EDR_REASON_COPY[verify.reason] ?? EDR_REASON_COPY.provider_error);
    result = { ok: verify.verified, text: verify.score != null ? `${text} Score: ${verify.score}.` : text };
  }
  return {
    kind: "edr",
    providers: EDR_PROVIDERS.map((provider) => ({ value: provider, label: EDR_PROVIDER_COPY[provider] })),
    provider: opts.provider ?? "falcon",
    minScore: opts.minScore,
    configured: opts.configured,
    result,
  };
}

type PolicyHistory = { rows: Array<{ id: string; when: string; who: string }>; hidden: boolean };

async function policyHistory(app: App, c: OrgContext, orgId: string): Promise<PolicyHistory> {
  const res = await api(app, c, `/v1/orgs/${orgId}/audit?${auditApiQuery({ action: "org.policy.update", limit: "20", order: "desc" })}`, "GET");
  const body = await jsonBody<{ events?: ShownEvent[] }>(res);
  const names = await namesIn(c.get("store"), body.events ?? []);
  return {
    rows: (body.events ?? []).map((event) => ({ id: event.id, when: timeCopy(event.ts), who: names.get(event.actor_id) ?? shortId(event.actor_id) })),
    hidden: res.status === 403,
  };
}

async function rulesAround(app: App, c: OrgContext, orgId: string): Promise<{ models: OrgModel[]; history: PolicyHistory; managed: boolean }> {
  const store = c.get("store");
  const [models, history, devices] = await Promise.all([store.listOrgModels(orgId), policyHistory(app, c, orgId), store.getOrgEdrConfig(orgId)]);
  return { models, history, managed: devices?.enabled === 1 };
}

function policyView(opts: {
  managed: boolean;
  updatedAt: number | null;
  doc: OrgPolicyDoc | null;
  models: OrgModel[];
  history: PolicyHistory;
  prior?: string;
  savedDoc?: string;
  draft?: string;
}): OrgView {
  return {
    kind: "policy",
    doc: (opts.doc ?? {}) as Extract<OrgView, { kind: "policy" }>["doc"],
    prior: jsonPretty(opts.doc ?? {}),
    draft: opts.draft ?? null,
    updated: opts.updatedAt ? timeCopy(opts.updatedAt) : null,
    models: [...new Set([...CATALOG_SEED.map((model) => model.id), ...opts.models.map((model) => model.model_id)])],
    managed: opts.managed,
    history: opts.history.rows,
    historyHidden: opts.history.hidden,
    change: opts.prior && opts.savedDoc && opts.prior !== opts.savedDoc ? { before: opts.prior, after: opts.savedDoc } : null,
  };
}

function bytesCopy(size: number): string {
  if (size >= 1e9) return `${(size / 1e9).toFixed(1)} GB`;
  if (size >= 1e6) return `${Math.round(size / 1e6)} MB`;
  if (size >= 1e3) return `${Math.round(size / 1e3)} kB`;
  return `${size} B`;
}

function modelsView(models: OrgModel[]): OrgView {
  return {
    kind: "models",
    models: models.map((model) => {
      const artifacts = parseOrgArtifacts(model.artifacts_json);
      const files = (["gguf", "mlx"] as const).filter((kind) => artifacts[kind]).map((kind) => `${kind}, ${bytesCopy(artifacts[kind]!.size)}`);
      return {
        id: model.model_id,
        context: countCopy(model.context_length, "token"),
        visibility: model.visibility === "public" ? "Everyone" : "Only us",
        weights: files.join("; ") || "Files needed",
      };
    }),
  };
}

function parseAuditVerify(
  res: Response,
  body: { ok?: unknown; events?: unknown; broken_at?: unknown },
): { ok: boolean; events: number; broken_at: string | null } | null {
  if (res.status !== 200 && res.status !== 409) return null;
  if (typeof body.ok !== "boolean") return null;
  const events = typeof body.events === "number" && Number.isFinite(body.events) ? body.events : 0;
  const brokenAt = typeof body.broken_at === "string" && body.broken_at ? body.broken_at : null;
  return { ok: body.ok, events, broken_at: brokenAt };
}

function auditView(opts: {
  org: Org;
  filters: { action: string; actor: string; after: string; limit: string };
  events: ShownEvent[];
  names: Map<string, string>;
  next: string | null;
  chain: { ok: boolean; events: number; broken_at?: string | null } | null;
  exports: { csv: string; jsonl: string };
}): OrgView {
  const { chain } = opts;
  return {
    kind: "audit",
    hidden: false,
    filters: { action: opts.filters.action, actor: opts.filters.actor, limit: opts.filters.limit },
    exports: opts.exports,
    older: opts.next ? orgPath("/org/audit", opts.org.id, { ...opts.filters, after: opts.next }) : null,
    newest: opts.filters.after ? orgPath("/org/audit", opts.org.id, { action: opts.filters.action, actor: opts.filters.actor, limit: opts.filters.limit }) : null,
    actions: ORG_ACTIONS,
    intact: chain
      ? chain.ok
        ? { ok: true, text: `Complete and unchanged, ${countCopy(chain.events, "entry", "entries")}` }
        : { ok: false, text: `An entry was changed or removed${chain.broken_at ? `, near ${shortId(chain.broken_at)}` : ""}. Download the log and compare it with your own copy.` }
      : null,
    events: opts.events.map((event) => ({
      id: event.id,
      when: timeCopy(event.ts),
      what: [ACTION_COPY[event.action] ?? event.action, changeCopy(event.meta)].filter(Boolean).join(": "),
      code: event.action,
      who: opts.names.get(event.actor_id) ?? shortId(event.actor_id),
      whoId: event.actor_id,
      target: [TARGET_TYPE_COPY[event.target_type] ?? event.target_type, event.target_id ? (opts.names.get(event.target_id) ?? shortId(event.target_id)) : null].filter(Boolean).join(" "),
      targetId: event.target_id ?? "",
    })),
  };
}

const FIELD_COPY: Record<string, string> = {
  name: "name",
  slug: "short name",
  region: "region",
  allowed_countries: "countries",
  strict_pool: "own computers only",
  routing_mode: "who answers",
  allow_public_spend: "network use",
  member_daily_tokens: "daily limit per member",
};

type ShownEvent = Omit<AuditEvent, "meta_json"> & { meta: Change };

function changeCopy(meta: Change): string {
  if (typeof meta.role === "string") return meta.was && meta.was !== meta.role ? `${roleCopy(meta.was)} to ${roleCopy(meta.role)}` : roleCopy(meta.role);
  if (typeof meta.on === "boolean") return meta.on ? "on" : "off";
  if (typeof meta.version === "number") return `version ${meta.version}`;
  if (typeof meta.fields === "string") return meta.fields.split(", ").flatMap((name) => FIELD_COPY[name] ?? []).join(", ");
  return "";
}

function shortId(id: string): string {
  return /^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(id) || /^[0-9a-f]{24,}$/i.test(id) ? id.slice(0, 8) : id;
}

async function namesIn(store: NeuronpoolStore, events: ShownEvent[]): Promise<Map<string, string>> {
  const emails = await store.emailsOf(events.flatMap((event) => [event.actor_id, ...(event.target_id ? [event.target_id] : [])]));
  return new Map([...emails].map(([id, email]) => [id, email.endsWith("@invalid.invalid") ? "Deleted account" : email]));
}

function samePolicyText(priorRaw: string, doc: OrgPolicyDoc): boolean {
  try {
    return JSON.stringify(JSON.parse(priorRaw)) === JSON.stringify(doc);
  } catch {
    return false;
  }
}

async function loadPolicy(store: NeuronpoolStore, orgId: string): Promise<{
  version: number | null;
  updatedAt: number | null;
  doc: OrgPolicyDoc | null;
}> {
  const row = await store.getOrgPolicy(orgId);
  if (!row) return { version: null, updatedAt: null, doc: null };
  const parsed = parseOrgPolicyDoc(safeJson(row.doc_json));
  return { version: row.version, updatedAt: row.updated_at, doc: parsed.ok ? parsed.doc : {} };
}

function safeJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

const OWNER_PAGES: ReadonlySet<OrgPage> = new Set<OrgPage>(["sso", "scim"]);

async function requireViewer(
  c: OrgContext,
  deps: AppDeps,
  page: OrgPage,
): Promise<
  | { kind: "redirect"; res: Response }
  | { kind: "html"; res: Response }
  | { kind: "empty"; account: Account; html: string }
  | { kind: "ok"; account: Account; viewer: OrgViewer }
> {
  const now = deps.now?.() ?? Date.now();
  const account = await accountFromCookie(c, now);
  const dest = c.req.query("org") ? `${pagePath(page)}?org=${c.req.query("org")}` : pagePath(page);
  if (!account) return { kind: "redirect", res: c.redirect(loginRedirect(dest)) };
  const resolved = await resolveOrg(c.get("store"), account, c.req.query("org") ?? undefined);
  if (resolved === "forbidden") {
    return { kind: "html", res: c.html(orgNotFoundHtml({ email: account.email }), 404) };
  }
  if (!resolved.org || !resolved.membership) {
    return { kind: "empty", account, html: noOrgHtml(c, page, { email: account.email }) };
  }
  const role = resolved.membership.role;
  const canManage = OWNER_PAGES.has(page) ? role === "owner" : canManageOrg(role);
  return {
    kind: "ok",
    account,
    viewer: {
      org: resolved.org,
      membership: { role },
      account,
      canManage,
      readonly: !canManage,
    },
  };
}

function cameFrom(c: OrgContext, page: OrgPage): string {
  const from = c.req.header("Referer") ?? "";
  const org = URL.canParse(from) ? new URL(from).searchParams.get("org") : null;
  return org ? `${pagePath(page)}?org=${encodeURIComponent(org)}` : pagePath(page);
}

function pagePath(page: OrgPage): string {
  return `/org/${page}`;
}

async function memberRows(store: NeuronpoolStore, orgId: string): Promise<MemberRow[]> {
  const members = await store.listOrgMembers(orgId);
  const emails = await store.emailsOf(members.map((member) => member.account_id));
  return members.map((member) => ({ ...member, email: emails.get(member.account_id) ?? member.account_id }));
}

export function registerOrgPages(app: App, deps: AppDeps) {
  app.get("/org/settings", async (c) => {
    const gate = await requireViewer(c, deps, "settings");
    if (gate.kind === "redirect" || gate.kind === "html") return gate.res;
    const flash = c.req.query("flash") ?? undefined;
    const flashKind = flash && !["saved", "created", "left"].includes(flash) ? "bad" : "ok";
    if (gate.kind === "empty") {
      return c.html(
        orgPage(c, {
          title: "Organization",
          page: "settings",
          user: { email: gate.account.email },
          org: null,
          role: null,
          readonly: false,
          flash,
          flashKind,
          view: { kind: "create", regions: REGIONS },
        }),
      );
    }
    const { viewer } = gate;
    const policy = await loadPolicy(c.get("store"), viewer.org.id);
    const orgs = await c.get("store").listOrgsForAccount(viewer.account.id);
    return c.html(
      orgPage(c, {
        title: "Organization",
        page: "settings",
        user: { email: viewer.account.email },
        org: viewer.org,
        role: viewer.membership.role,
        readonly: viewer.readonly,
        flash,
        flashKind,
        view: settingsView({ org: viewer.org, strictPool: poolsOnly(policy.doc), orgs }),
      }),
    );
  });

  app.post("/org/settings", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const account = await accountFromCookie(c, now);
    if (!account) return c.redirect(loginRedirect(cameFrom(c, "settings")));
    const body = await readBody(c);
    const orgId = textOf(body, "org").trim();
    const name = givenName(body.name);
    const slug = textOf(body, "slug").trim();
    const region = textOf(body, "region").trim();
    const strict = body.strict_pool === "1" || body.strict_pool === "on" || body.strict_pool === true;

    if (!orgId) {
      const created = await api(app, c, "/v1/orgs", "POST", {
        name,
        slug: slug || undefined,
        region: region || null,
      });
      const createdBody = await jsonBody<{ org?: { id: string }; error?: string }>(created);
      if (!created.ok || !createdBody.org) {
        return c.html(
          orgPage(c, {
            title: "Organization",
            page: "settings",
            user: { email: account.email },
            org: null,
            role: null,
            readonly: false,
            flash: createdBody.error ?? "invalid_name",
            flashKind: "bad",
            view: { kind: "create", regions: REGIONS },
          }),
          400,
        );
      }
      if (strict) {
        const current = await loadPolicy(c.get("store"), createdBody.org.id);
        await api(app, c, `/v1/orgs/${createdBody.org.id}/policy`, "PUT", applyStrictPool(current.doc, true));
      }
      return c.redirect(orgPath("/org/settings", createdBody.org.id, { flash: "created" }));
    }

    const resolved = await resolveOrg(c.get("store"), account, orgId);
    if (resolved === "forbidden" || !resolved.org) return c.html(orgNotFoundHtml({ email: account.email }), 404);
    if (!canManageOrg(resolved.membership.role)) {
      return c.redirect(orgPath("/org/settings", resolved.org.id, { flash: "forbidden" }));
    }
    const patched = await api(app, c, `/v1/orgs/${resolved.org.id}`, "PATCH", {
      name,
      region: region || null,
      ...(body.allowed_countries !== undefined ? { allowed_countries: textOf(body, "allowed_countries") } : {}),
    });
    const patchedBody = await jsonBody<{ error?: string }>(patched);
    if (!patched.ok) {
      return c.redirect(orgPath("/org/settings", resolved.org.id, { flash: patchedBody.error ?? "invalid_name" }));
    }
    const current = await loadPolicy(c.get("store"), resolved.org.id);
    if (poolsOnly(current.doc) !== strict) {
      await api(app, c, `/v1/orgs/${resolved.org.id}/policy`, "PUT", applyStrictPool(current.doc, strict));
    }
    return c.redirect(orgPath("/org/settings", resolved.org.id, { flash: "saved" }));
  });

  app.get("/org/members", async (c) => {
    const gate = await requireViewer(c, deps, "members");
    if (gate.kind === "redirect" || gate.kind === "html") return gate.res;
    if (gate.kind === "empty") return c.html(gate.html);
    const members = await memberRows(c.get("store"), gate.viewer.org.id);
    const flash = c.req.query("flash") ?? undefined;
    const flashKind = flash && ["invited", "role_updated", "removed"].includes(flash) ? "ok" : flash ? "bad" : "ok";
    return c.html(
      orgPage(c, {
        title: "People",
        page: "members",
        user: { email: gate.viewer.account.email },
        org: gate.viewer.org,
        role: gate.viewer.membership.role,
        readonly: gate.viewer.readonly,
        flash,
        flashKind,
        view: membersView({ viewer: gate.viewer, members }),
      }),
    );
  });

  app.post("/org/members", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const account = await accountFromCookie(c, now);
    if (!account) return c.redirect(loginRedirect(cameFrom(c, "members")));
    const body = await readBody(c);
    const orgId = textOf(body, "org").trim();
    const resolved = await resolveOrg(c.get("store"), account, orgId);
    if (resolved === "forbidden" || !resolved.org) return c.html(orgNotFoundHtml({ email: account.email }), 404);
    const intent = (textOf(body, "intent") || "invite");
    if (intent === "invite") {
      if (!canManageOrg(resolved.membership.role)) {
        return c.redirect(orgPath("/org/members", resolved.org.id, { flash: "forbidden" }));
      }
      const parsed = normalizeEmail(textOf(body, "email"));
      if (!parsed.ok) return c.redirect(orgPath("/org/members", resolved.org.id, { flash: parsed.error }));
      const target = await c.get("store").getAccountByEmail(parsed.email);
      if (!target) return c.redirect(orgPath("/org/members", resolved.org.id, { flash: "unknown_account" }));
      const role = body.role === undefined ? "member" : body.role;
      if (!isOrgRole(role)) return c.redirect(orgPath("/org/members", resolved.org.id, { flash: "invalid_role" }));
      const res = await api(app, c, `/v1/orgs/${resolved.org.id}/members`, "POST", { account_id: target.id, role });
      const resBody = await jsonBody<{ error?: string }>(res);
      if (!res.ok) return c.redirect(orgPath("/org/members", resolved.org.id, { flash: resBody.error ?? "forbidden" }));
      return c.redirect(orgPath("/org/members", resolved.org.id, { flash: "invited" }));
    }
    const targetId = textOf(body, "account_id").trim();
    if (!targetId) return c.redirect(orgPath("/org/members", resolved.org.id, { flash: "unknown_account" }));
    const isSelf = targetId === account.id;
    if (intent === "role") {
      if (!canManageOrg(resolved.membership.role)) {
        return c.redirect(orgPath("/org/members", resolved.org.id, { flash: "forbidden" }));
      }
      const role = body.role;
      if (!isOrgRole(role)) return c.redirect(orgPath("/org/members", resolved.org.id, { flash: "invalid_role" }));
      const res = await api(app, c, `/v1/orgs/${resolved.org.id}/members/${targetId}`, "PATCH", { role });
      const resBody = await jsonBody<{ error?: string }>(res);
      if (!res.ok) return c.redirect(orgPath("/org/members", resolved.org.id, { flash: resBody.error ?? "forbidden" }));
      return c.redirect(orgPath("/org/members", resolved.org.id, { flash: "role_updated" }));
    }
    if (!isSelf && !canManageOrg(resolved.membership.role)) {
      return c.redirect(orgPath("/org/members", resolved.org.id, { flash: "forbidden" }));
    }
    const res = await api(app, c, `/v1/orgs/${resolved.org.id}/members/${targetId}`, "DELETE");
    const resBody = await jsonBody<{ error?: string }>(res);
    if (!res.ok) return c.redirect(orgPath("/org/members", resolved.org.id, { flash: resBody.error ?? "forbidden" }));
    if (isSelf) return c.redirect("/org/settings?flash=left");
    return c.redirect(orgPath("/org/members", resolved.org.id, { flash: "removed" }));
  });

  app.get("/org/sso", async (c) => {
    const gate = await requireViewer(c, deps, "sso");
    if (gate.kind === "redirect" || gate.kind === "html") return gate.res;
    if (gate.kind === "empty") return c.html(gate.html);
    const flash = c.req.query("flash") ?? undefined;
    const cfgRes = await api(app, c, `/v1/orgs/${gate.viewer.org.id}/sso`, "GET");
    const cfgBody = await jsonBody<{ sso: PublicOrgSsoConfig | null }>(cfgRes);
    return c.html(
      orgPage(c, {
        title: "Sign-In",
        page: "sso",
        user: { email: gate.viewer.account.email },
        org: gate.viewer.org,
        role: gate.viewer.membership.role,
        readonly: gate.viewer.readonly,
        flash,
        flashKind: flash === "sso_saved" || flash === "domain_verified" ? "ok" : flash ? "bad" : "ok",
        view: ssoView({ org: gate.viewer.org, sso: cfgBody.sso ?? null }),
      }),
    );
  });

  app.post("/org/sso", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const account = await accountFromCookie(c, now);
    if (!account) return c.redirect(loginRedirect(cameFrom(c, "sso")));
    const body = await readBody(c);
    const resolved = await resolveOrg(c.get("store"), account, textOf(body, "org").trim());
    if (resolved === "forbidden" || !resolved.org) return c.html(orgNotFoundHtml({ email: account.email }), 404);
    if (resolved.membership.role !== "owner") {
      return c.redirect(orgPath("/org/sso", resolved.org.id, { flash: "owner_only" }));
    }
    if (!isSsoType(body.type)) return c.redirect(orgPath("/org/sso", resolved.org.id, { flash: "invalid_type" }));
    const payload: Record<string, unknown> = {
      type: body.type,
      domain: textOf(body, "domain").trim() || null,
      enforced: body.enforced === "1" || body.enforced === "on" || body.enforced === true,
    };
    if (body.type === "oidc") {
      payload.issuer = textOf(body, "issuer").trim();
      payload.client_id = textOf(body, "client_id").trim();
      const secret = textOf(body, "client_secret");
      if (secret) payload.client_secret = secret;
    } else {
      const cert = textOf(body, "idp_cert").trim();
      if (cert) payload.idp_cert = cert;
      const xml = textOf(body, "idp_metadata_xml").trim();
      if (xml) payload.idp_metadata_xml = xml;
    }
    const res = await api(app, c, `/v1/orgs/${resolved.org.id}/sso`, "PUT", payload);
    const resBody = await jsonBody<{ error?: string }>(res);
    if (!res.ok) return c.redirect(orgPath("/org/sso", resolved.org.id, { flash: resBody.error ?? "invalid_type" }));
    return c.redirect(orgPath("/org/sso", resolved.org.id, { flash: "sso_saved" }));
  });

  app.post("/org/sso/verify-domain", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const account = await accountFromCookie(c, now);
    if (!account) return c.redirect(loginRedirect(cameFrom(c, "sso")));
    const body = await readBody(c);
    const resolved = await resolveOrg(c.get("store"), account, textOf(body, "org").trim());
    if (resolved === "forbidden" || !resolved.org) return c.html(orgNotFoundHtml({ email: account.email }), 404);
    if (resolved.membership.role !== "owner") {
      return c.redirect(orgPath("/org/sso", resolved.org.id, { flash: "owner_only" }));
    }
    const res = await api(app, c, `/v1/orgs/${resolved.org.id}/sso/verify-domain`, "POST", {});
    const resBody = await jsonBody<{ error?: string }>(res);
    if (!res.ok) return c.redirect(orgPath("/org/sso", resolved.org.id, { flash: resBody.error ?? "domain_unverified" }));
    return c.redirect(orgPath("/org/sso", resolved.org.id, { flash: "domain_verified" }));
  });

  app.get("/org/scim", async (c) => {
    const gate = await requireViewer(c, deps, "scim");
    if (gate.kind === "redirect" || gate.kind === "html") return gate.res;
    if (gate.kind === "empty") return c.html(gate.html);
    const flash = c.req.query("flash") ?? undefined;
    const made = takeNewSecret(c, gate.viewer.account.id, "scim");
    if (made) c.header("Cache-Control", "no-store");
    const cfgRes = await api(app, c, `/v1/orgs/${gate.viewer.org.id}/scim`, "GET");
    const cfgBody = await jsonBody<{ configured: boolean; prefix: string | null; created_at: number | null }>(cfgRes);
    return c.html(
      orgPage(c, {
        title: "Accounts",
        page: "scim",
        user: { email: gate.viewer.account.email },
        org: gate.viewer.org,
        role: gate.viewer.membership.role,
        readonly: gate.viewer.readonly,
        flash,
        flashKind: flash === "scim_off" ? "ok" : "bad",
        view: scimView({
          token: made?.secret.startsWith(`${gate.viewer.org.id}.`) ? made.secret.slice(gate.viewer.org.id.length + 1) : undefined,
          configured: Boolean(cfgBody.configured),
          prefix: cfgBody.prefix ?? null,
          createdAt: cfgBody.created_at ?? null,
        }),
      }),
    );
  });

  app.post("/org/scim", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const account = await accountFromCookie(c, now);
    if (!account) return c.redirect(loginRedirect(cameFrom(c, "scim")));
    const body = await readBody(c);
    const resolved = await resolveOrg(c.get("store"), account, textOf(body, "org").trim());
    if (resolved === "forbidden" || !resolved.org) return c.html(orgNotFoundHtml({ email: account.email }), 404);
    if (resolved.membership.role !== "owner") {
      return c.redirect(orgPath("/org/scim", resolved.org.id, { flash: "owner_only" }));
    }
    const path = `/v1/orgs/${resolved.org.id}/scim/token`;
    if (body.intent === "off") {
      const off = await api(app, c, path, "DELETE");
      const offBody = await jsonBody<{ error?: string }>(off);
      return c.redirect(orgPath("/org/scim", resolved.org.id, { flash: off.ok || off.status === 404 ? "scim_off" : (offBody.error ?? "owner_only") }));
    }
    const res = await api(app, c, path, "POST", { replace: body.replace === "1" });
    const resBody = await jsonBody<{ token?: string; error?: string }>(res);
    if (!res.ok || !resBody.token) {
      return c.redirect(orgPath("/org/scim", resolved.org.id, { flash: resBody.error ?? "owner_only" }));
    }
    stashNewSecret(c, "scim", account.id, `${resolved.org.id}.${resBody.token}`);
    return c.redirect(orgPath("/org/scim", resolved.org.id), 303);
  });

  app.get("/org/edr", async (c) => {
    const gate = await requireViewer(c, deps, "edr");
    if (gate.kind === "redirect" || gate.kind === "html") return gate.res;
    if (gate.kind === "empty") return c.html(gate.html);
    if (!c.env.EDR_KMS_KEY) return c.redirect(orgPath("/org/settings", gate.viewer.org.id));
    const flash = c.req.query("flash") ?? undefined;
    const cfg = await c.get("store").getOrgEdrConfig(gate.viewer.org.id);
    return c.html(
      orgPage(c, {
        title: "Devices",
        page: "edr",
        user: { email: gate.viewer.account.email },
        org: gate.viewer.org,
        role: gate.viewer.membership.role,
        readonly: gate.viewer.readonly,
        flash,
        flashKind: flash === "edr_saved" ? "ok" : flash ? "bad" : "ok",
        view: edrView({
          provider: cfg?.provider ?? "falcon",
          minScore: cfg?.min_score ?? 0,
          configured: Boolean(cfg),
        }),
      }),
    );
  });

  app.post("/org/edr", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const account = await accountFromCookie(c, now);
    if (!account) return c.redirect(loginRedirect(cameFrom(c, "edr")));
    const body = await readBody(c);
    const resolved = await resolveOrg(c.get("store"), account, textOf(body, "org").trim());
    if (resolved === "forbidden" || !resolved.org) return c.html(orgNotFoundHtml({ email: account.email }), 404);
    if (!canManageOrg(resolved.membership.role)) {
      return c.redirect(orgPath("/org/edr", resolved.org.id, { flash: "forbidden" }));
    }
    const kms = c.env.EDR_KMS_KEY;
    if (!kms) return c.redirect(orgPath("/org/settings", resolved.org.id));
    const providerRaw = (textOf(body, "provider") || "falcon");
    if (!isEdrProvider(providerRaw)) return c.redirect(orgPath("/org/edr", resolved.org.id, { flash: "missing_credentials" }));
    const existing = await c.get("store").getOrgEdrConfig(resolved.org.id);
    const opened = existing ? await openEdrConfig(existing.config_enc, kms) : null;
    const secret: EdrSecretConfig = { ...(opened ?? {}) };
    const baseUrl = textOf(body, "base_url").trim();
    const clientId = textOf(body, "client_id").trim();
    const clientSecret = textOf(body, "client_secret");
    const tenantId = textOf(body, "tenant_id").trim();
    if (baseUrl && !outsideAddress(baseUrl, c.env)) return c.redirect(orgPath("/org/edr", resolved.org.id, { flash: "address_refused" }));
    if (baseUrl && baseUrl !== opened?.base_url && opened?.client_secret && !clientSecret) return c.redirect(orgPath("/org/edr", resolved.org.id, { flash: "secret_again" }));
    if (baseUrl) secret.base_url = baseUrl;
    if (clientId) secret.client_id = clientId;
    if (clientSecret) secret.client_secret = clientSecret;
    if (tenantId) secret.extra = { ...(secret.extra ?? {}), tenant_id: tenantId };
    if (!existing && !secret.client_id && !secret.client_secret) {
      return c.redirect(orgPath("/org/edr", resolved.org.id, { flash: "missing_credentials" }));
    }
    const configEnc = await sealEdrConfig(secret, kms);
    if (!configEnc) return c.redirect(orgPath("/org/edr", resolved.org.id, { flash: "edr_key_missing" }));
    const minScore = Number.parseInt((textOf(body, "min_score") || "0"), 10);
    await c.get("store").upsertOrgEdrConfig({
      org_id: resolved.org.id,
      provider: providerRaw,
      config_enc: configEnc,
      min_score: Number.isFinite(minScore) ? Math.min(100, Math.max(0, minScore)) : existing?.min_score ?? 0,
      min_trust: existing?.min_trust ?? "software",
      enabled: 1,
      created_at: existing?.created_at ?? now,
      updated_at: now,
    });
    return c.redirect(orgPath("/org/edr", resolved.org.id, { flash: "edr_saved" }));
  });

  app.post("/org/edr/verify", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const account = await accountFromCookie(c, now);
    if (!account) return c.redirect(loginRedirect(cameFrom(c, "edr")));
    const body = await readBody(c);
    const resolved = await resolveOrg(c.get("store"), account, textOf(body, "org").trim());
    if (resolved === "forbidden" || !resolved.org) return c.html(orgNotFoundHtml({ email: account.email }), 404);
    const viewer: OrgViewer = {
      org: resolved.org,
      membership: { role: resolved.membership.role },
      account,
      canManage: canManageOrg(resolved.membership.role),
      readonly: !canManageOrg(resolved.membership.role),
    };
    const cfg = await c.get("store").getOrgEdrConfig(resolved.org.id);
    const page = (verify?: EdrVerifyResult | { error: string }) =>
      orgPage(c, {
        title: "Devices",
        page: "edr",
        user: { email: account.email },
        org: resolved.org,
        role: resolved.membership.role,
        readonly: viewer.readonly,
        view: edrView({
          provider: cfg?.provider ?? "falcon",
          minScore: cfg?.min_score ?? 0,
          configured: Boolean(cfg),
          verify,
        }),
      });
    if (!cfg) return c.html(page({ error: "edr_not_configured" }));
    if (!viewer.canManage) return c.redirect(orgPath("/org/edr", resolved.org.id, { flash: "forbidden" }));
    const secret = await openEdrConfig(cfg.config_enc, c.env.EDR_KMS_KEY);
    const adapter = adapterFor(cfg.provider);
    if (!secret || !adapter) return c.html(page({ error: "edr_key_missing" }));
    const result = await adapter.verifyDevice({
      deviceId: textOf(body, "device_id").trim(),
      facts: { hostname: textOf(body, "hostname").trim() || null, os: textOf(body, "os").trim() || null },
      config: { provider: cfg.provider, min_score: cfg.min_score, ...secret },
      http: deps.edrHttp ?? defaultEdrHttpClient(outsideFetch(c.env, deps.outsideFetch)),
      now,
    });
    return c.html(page(result));
  });

  app.get("/org/policy", async (c) => {
    const gate = await requireViewer(c, deps, "policy");
    if (gate.kind === "redirect" || gate.kind === "html") return gate.res;
    if (gate.kind === "empty") return c.html(gate.html);
    const flash = c.req.query("flash") ?? undefined;
    const store = c.get("store");
    const orgId = gate.viewer.org.id;
    const [policy, around] = await Promise.all([loadPolicy(store, orgId), rulesAround(app, c, orgId)]);
    return c.html(
      orgPage(c, {
        title: "Rules",
        page: "policy",
        user: { email: gate.viewer.account.email },
        org: gate.viewer.org,
        role: gate.viewer.membership.role,
        readonly: gate.viewer.readonly,
        flash,
        flashKind: flash === "policy_saved" ? "ok" : flash ? "bad" : "ok",
        view: policyView({ updatedAt: policy.updatedAt, doc: policy.doc, ...around }),
      }),
    );
  });

  app.post("/org/policy", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const account = await accountFromCookie(c, now);
    if (!account) return c.redirect(loginRedirect(cameFrom(c, "policy")));
    const body = await readBody(c);
    const resolved = await resolveOrg(c.get("store"), account, textOf(body, "org").trim());
    if (resolved === "forbidden" || !resolved.org) return c.html(orgNotFoundHtml({ email: account.email }), 404);
    const viewer: OrgViewer = {
      org: resolved.org,
      membership: { role: resolved.membership.role },
      account,
      canManage: canManageOrg(resolved.membership.role),
      readonly: !canManageOrg(resolved.membership.role),
    };
    const prior = textOf(body, "prior");
    const raw = textOf(body, "doc");
    const renderInvalid = async (code: string, told?: string) => {
      const [policy, around] = await Promise.all([loadPolicy(c.get("store"), resolved.org.id), rulesAround(app, c, resolved.org.id)]);
      return c.html(
        orgPage(c, {
          title: "Rules",
          page: "policy",
          user: { email: account.email },
          org: resolved.org,
          role: resolved.membership.role,
          readonly: viewer.readonly,
          flash: code,
          flashText: told,
          flashKind: "bad",
          view: policyView({ updatedAt: policy.updatedAt, doc: policy.doc, ...around, draft: raw }),
        }),
        code === "policy_conflict" ? 409 : 400,
      );
    };
    if (!viewer.canManage) return c.redirect(orgPath("/org/policy", resolved.org.id, { flash: "forbidden" }));
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      return renderInvalid("invalid_policy");
    }
    const parsed = parseOrgPolicyDoc(parsedJson);
    if (!parsed.ok) return renderInvalid("invalid_policy");
    const odd = unknownRule(parsedJson);
    if (odd) return renderInvalid("unknown_rule", odd);
    if (prior.trim()) {
      const latest = await loadPolicy(c.get("store"), resolved.org.id);
      if (!samePolicyText(prior, latest.doc ?? {})) {
        if (samePolicyText(JSON.stringify(parsed.doc), latest.doc ?? {})) return c.redirect(orgPath("/org/policy", resolved.org.id, { flash: "policy_saved" }));
        return renderInvalid("policy_conflict");
      }
    }
    const res = await api(app, c, `/v1/orgs/${resolved.org.id}/policy`, "PUT", parsed.doc);
    const resBody = await jsonBody<{ error?: string; policy?: { doc: OrgPolicyDoc; version: number; updated_at: number } }>(res);
    if (!res.ok || !resBody.policy) return renderInvalid(resBody.error ?? "invalid_policy");
    const around = await rulesAround(app, c, resolved.org.id);
    return c.html(
      orgPage(c, {
        title: "Rules",
        page: "policy",
        user: { email: account.email },
        org: resolved.org,
        role: resolved.membership.role,
        readonly: false,
        flash: "policy_saved",
        view: policyView({
          updatedAt: resBody.policy.updated_at,
          doc: resBody.policy.doc,
          ...around,
          prior,
          savedDoc: jsonPretty(resBody.policy.doc),
        }),
      }),
    );
  });

  app.get("/org/models", async (c) => {
    const gate = await requireViewer(c, deps, "models");
    if (gate.kind === "redirect" || gate.kind === "html") return gate.res;
    if (gate.kind === "empty") return c.html(gate.html);
    const flash = c.req.query("flash") ?? undefined;
    const models = await c.get("store").listOrgModels(gate.viewer.org.id);
    return c.html(
      orgPage(c, {
        title: "Models",
        page: "models",
        user: { email: gate.viewer.account.email },
        org: gate.viewer.org,
        role: gate.viewer.membership.role,
        readonly: gate.viewer.readonly,
        flash,
        flashKind: flash === "model_saved" || flash === "model_removed" ? "ok" : flash ? "bad" : "ok",
        view: modelsView(models),
      }),
    );
  });

  app.post("/org/models", async (c) => {
    const now = deps.now?.() ?? Date.now();
    const account = await accountFromCookie(c, now);
    if (!account) return c.redirect(loginRedirect(cameFrom(c, "models")));
    const body = await readBody(c);
    const resolved = await resolveOrg(c.get("store"), account, textOf(body, "org").trim());
    if (resolved === "forbidden" || !resolved.org) return c.html(orgNotFoundHtml({ email: account.email }), 404);
    const back = (flash: string) => c.redirect(orgPath("/org/models", resolved.org.id, { flash }));
    if (!canManageOrg(resolved.membership.role)) return back("forbidden");
    const modelId = textOf(body, "model_id").trim();
    if (!modelId) return back("invalid_model_id");
    if ((textOf(body, "intent") || "save") === "remove") {
      const res = await api(app, c, `/v1/orgs/${resolved.org.id}/models/${encodeURIComponent(modelId)}`, "DELETE");
      if (res.status === 404) return back("model_not_found");
      if (!res.ok) return back((await jsonBody<{ error?: string }>(res)).error ?? "forbidden");
      return back("model_removed");
    }
    const payload: Record<string, unknown> = {
      context_length: textOf(body, "context_length").trim(),
      visibility: (textOf(body, "visibility") || "private"),
    };
    const rawArtifacts = textOf(body, "artifacts").trim();
    if (rawArtifacts) {
      try {
        payload.artifacts = JSON.parse(rawArtifacts);
      } catch {
        return back("invalid_artifacts");
      }
    }
    const res = await api(app, c, `/v1/orgs/${resolved.org.id}/models/${encodeURIComponent(modelId)}`, "PUT", payload);
    const resBody = await jsonBody<{ error?: string }>(res);
    if (!res.ok) return back(resBody.error ?? "invalid_model_id");
    return back("model_saved");
  });

  app.get("/org/audit", async (c) => {
    const gate = await requireViewer(c, deps, "audit");
    if (gate.kind === "redirect" || gate.kind === "html") return gate.res;
    if (gate.kind === "empty") return c.html(gate.html);
    const filters = {
      action: (c.req.query("action") ?? "").trim(),
      actor: (c.req.query("actor") ?? "").trim(),
      after: (c.req.query("after") ?? "").trim(),
      limit: (c.req.query("limit") ?? "100").trim() || "100",
    };
    const actor = filters.actor.includes("@") ? ((await c.get("store").getAccountByEmail(filters.actor.toLowerCase()))?.id ?? filters.actor) : filters.actor;
    const qs = auditApiQuery({ ...filters, actor, order: "desc" });
    const listPath = `/v1/orgs/${gate.viewer.org.id}/audit${qs ? `?${qs}` : ""}`;
    const verifyPath = `/v1/orgs/${gate.viewer.org.id}/audit/verify`;
    const [res, verifyRes] = await Promise.all([api(app, c, listPath, "GET"), api(app, c, verifyPath, "GET")]);
    const resBody = await jsonBody<{ events?: ShownEvent[]; next?: string | null; error?: string }>(res);
    const names = await namesIn(c.get("store"), resBody.events ?? []);
    names.set(gate.viewer.org.id, gate.viewer.org.name);
    if (res.status === 403) {
      return c.html(
        orgPage(c, {
          title: "Activity",
          page: "audit",
          user: { email: gate.viewer.account.email },
          org: gate.viewer.org,
          role: gate.viewer.membership.role,
          readonly: false,
          view: { kind: "audit", hidden: true },
        }),
      );
    }
    const verifyBody = await jsonBody<{ ok?: unknown; events?: unknown; broken_at?: unknown }>(verifyRes);
    const exportBase = `/v1/orgs/${gate.viewer.org.id}/audit`;
    return c.html(
      orgPage(c, {
        title: "Activity",
        page: "audit",
        user: { email: gate.viewer.account.email },
        org: gate.viewer.org,
        role: gate.viewer.membership.role,
        readonly: false,
        view: auditView({
          org: gate.viewer.org,
          filters,
          events: resBody.events ?? [],
          names,
          next: resBody.next ?? null,
          chain: parseAuditVerify(verifyRes, verifyBody),
          exports: {
            csv: `${exportBase}?${auditApiQuery({ action: filters.action, actor, format: "csv" })}`,
            jsonl: `${exportBase}?${auditApiQuery({ action: filters.action, actor, format: "jsonl" })}`,
          },
        }),
      }),
    );
  });
}
