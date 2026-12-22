import type { EdrProvider, LibraryError, LibraryState, ModelKind, Posture, TokenLogprob, TrainingError, TrainingMethod, TrustLevel } from "@neuronpool/shared";
import type { RateLimitBinding } from "./rate-limit";

export type { EdrProvider, TrustLevel } from "@neuronpool/shared";

export type Bindings = {
  DB: D1Database;
  JOB_BRIDGE: DurableObjectNamespace;
  ACCOUNT_LOCK?: DurableObjectNamespace;
  TRAINING_ROOM?: DurableObjectNamespace;
  COMPUTER_LINK?: DurableObjectNamespace;
  APP_NAME: string;
  APP_URL: string;
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  STRIPE_MODE?: "test" | "live";
  PAYOUT_FEE_BPS?: string;
  MAX_COMPUTERS_PER_ACCOUNT?: string;
  GITHUB_TOKEN?: string;
  RL_SIGNUP?: RateLimitBinding;
  RL_CHECKOUT?: RateLimitBinding;
  RL_API?: RateLimitBinding;
  RL_LEASE?: RateLimitBinding;
  RL_JOIN?: RateLimitBinding;
  RL_LOGIN?: RateLimitBinding;
  RL_DEVICE?: RateLimitBinding;
  RELEASE_PUBKEY?: string;
  STATS_KV?: KVNamespace;
  POE_ACCESS_KEY?: string;
  CANARY_KV?: KVNamespace;
  OPS_KEY?: string;
  HF_BILLING_TOKEN?: string;
  TIME_ZONE?: string;
  AIR_GAPPED?: string;
  ALLOW_PRIVATE_ADDRESSES?: string;
  SEARCH_INDEX?: string;
  OUTSIDE?: Fetcher;
  SERVER_STATE?: Fetcher;
  POOL_LIMITS?: string;
  SIEM_WEBHOOK_URL?: string;
  SIEM_HEC_TOKEN?: string;
  EDR_KMS_KEY?: string;
  LOGPROBS?: R2Bucket;
  FILES?: R2Bucket;
  VERIFY_BUDGET_BPS?: string;
  COORDINATOR_SIGNING_KEY?: string;
  USDC_ONRAMP_WEBHOOK_SECRET?: string;
  USDC_ONRAMP_APP_ID?: string;
  USDC_DESTINATION_ADDRESS?: string;
  USDC_ONRAMP_HOST?: string;
  USDC_ONRAMP_URL?: string;
  DISCORD_PUBLIC_KEY?: string;
  AE?: AnalyticsEngineDataset;
  ALERT_WEBHOOK_URL?: string;
  ALERT_EMAIL?: string;
  CHAIN_RPC_URL?: string;
  CHAIN_RECEIPTS_ADDRESS?: string;
  CHAIN_FROM_ADDRESS?: string;
  USDC_CONTRACT_ADDRESS?: string;
  EMAIL?: SendEmail;
  RESEND_API_KEY?: string;
  NOTIFY_UNSUBSCRIBE_SECRET?: string;
  NOTIFY_FROM?: string;
  FEDERATION_ADMIN_TOKEN?: string;
  FEDERATION_KEY?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
};

export const BILLING_MODES = ["prepaid", "invoice"] as const;
export type BillingMode = (typeof BILLING_MODES)[number];

export function normalizeBillingMode(value: unknown): BillingMode {
  return value === "invoice" ? "invoice" : "prepaid";
}

export function normalizeMonthlyCap(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.floor(n);
}

export const INVOICE_USAGE_REASONS = ["reserve", "release", "inference", "inference_refund"] as const;
export const HOLD_CARRIES_OVER_MS = 2 * 60 * 60_000;


export type Account = {
  id: string;
  email: string;
  password_hash: string;
  stripe_customer_id: string | null;
  stripe_connect_id: string | null;
  connect_payouts_ready: number;
  auto_payout: number;
  usdc_payout: number;
  usdc_wallet: string | null;
  notify_email: number;
  billing_mode: BillingMode;
  monthly_cap_microusd: number;
  created_at: number;
  updated_at: number;
  deletion_requested_at?: number | null;
  deletion_finalize_at?: number | null;
  deletion_finalized_at?: number | null;
  google_sub?: string | null;
  terms_version?: string | null;
  terms_accepted_at?: number | null;
};

export function isInvoiceAccount(account: Pick<Account, "billing_mode"> | null | undefined): boolean {
  return account?.billing_mode === "invoice";
}

export type Session = {
  id: string;
  account_id: string;
  expires_at: number;
  created_at: number;
  browser?: string | null;
  used_at?: number | null;
  renews?: number;
};

export type PasswordReset = { id: string; account_id: string; expires_at: number; created_at: number };

export const API_KEY_CHANNELS = [
  "openrouter",
  "hf",
  "poe",
  "kilo",
  "requesty",
  "direct",
] as const;
export type ApiKeyChannel = (typeof API_KEY_CHANNELS)[number];

export const isReseller = (key: Pick<ApiKey, "channel">): boolean => (key.channel ?? "direct") !== "direct";

export function isApiKeyChannel(value: unknown): value is ApiKeyChannel {
  return typeof value === "string" && (API_KEY_CHANNELS as readonly string[]).includes(value);
}

export type ApiKey = {
  id: string;
  account_id: string;
  name: string;
  prefix: string;
  ending?: string | null;
  key_hash: string;
  created_at: number;
  revoked_at: number | null;
  rpm?: number | null;
  tpm?: number | null;
  pool_id?: string | null;
  org_id?: string | null;
  scopes?: string[];
  allow_shadow?: number;
  channel?: ApiKeyChannel;
  min_trust?: TrustLevel;
};

export type HostToken = {
  id: string;
  account_id: string;
  prefix: string;
  ending?: string | null;
  name?: string | null;
  token_hash: string;
  created_at: number;
  revoked_at: number | null;
  org_id?: string | null;
  pool_ids?: string | null;
  frozen_at?: number | null;
};

export type Host = {
  id: string;
  account_id: string;
  os: "linux" | "macos" | "windows";
  hostname: string;
  called?: string | null;
  runner: string;
  models_json: string;
  resident_models_json?: string | null;
  hardware_json?: string | null;
  arch?: string | null;
  sign_pubkey?: string | null;
  seal_pubkey?: string | null;
  prev_sign_pubkey?: string | null;
  prev_seal_pubkey?: string | null;
  prev_key_valid_until?: number | null;
  trust_level?: TrustLevel;
  sell_idle?: number;
  ttft_ewma_ms?: number | null;
  tps_ewma?: number | null;
  reputation?: number;
  probation?: number;
  quarantined?: number;
  canary_passes?: number;
  success_count?: number;
  max_concurrency?: number;
  revoked_at?: number | null;
  org_id?: string | null;
  edr_provider?: EdrProvider | null;
  edr_device_id?: string | null;
  edr_score?: number | null;
  edr_verified_at?: number | null;
  unverifiable?: number;
  country_code?: string | null;
  library_rev?: number | null;
  library_run?: number | null;
  library_seq?: number | null;
  token_id?: string | null;
  last_heartbeat_at: number | null;
  paused_at?: number | null;
  paused_reason?: string | null;
  paused_until?: number | null;
  created_at: number;
  updated_at: number;
};

export type HostModel = {
  host_id: string;
  model_id: string;
  alias: string | null;
  name: string;
  repo: string;
  quant: string | null;
  make?: string | null;
  kind: ModelKind;
  size_bytes: number;
  files_json: string;
  state: LibraryState;
  done_bytes: number;
  error: LibraryError | null;
  attempt: number;
  created_at: number;
  updated_at: number;
};

export type TrainingStatus = "running" | "finishing" | "done" | "stopped" | "failed";

export type Training = {
  id: string;
  account_id: string;
  pool_id: string | null;
  name: string;
  method: TrainingMethod;
  base_name: string;
  plan_json: string;
  goal_json: string;
  status: TrainingStatus;
  progress: number;
  error: TrainingError | null;
  result_json: string | null;
  model_id: string | null;
  created_at: number;
  updated_at: number;
  finished_at: number | null;
};

export type TrainingComputer = { training_id: string; host_id: string; account_id: string; added_at: number };
export type TrainingRound = { training_id: string; number: number; closed_at: number; record_json: string };

export type RoundSummary = { number: number; at: number; seconds: number | null; check: number | null; loss: number | null; parts: number };

export type HostRoutingLoad = {
  host_id: string;
  in_flight: number;
  held?: number;
  last_assigned_at: number | null;
};

export type HostChallenge = {
  id: string;
  host_id: string;
  nonce: string;
  issued_at: number;
  answered_at: number | null;
  ok: number | null;
};

export type ChallengePosture = Posture;

export type BlessedBuild = {
  sha256: string;
  version: string;
  platform: string;
  rekor_uuid: string | null;
  released_at: number;
  revoked_at: number | null;
};

export type ReleaseManifest = {
  version: string;
  manifest_json: string;
  signature: string;
  ingested_at: number;
};

export type Job = {
  id: string;
  buyer_account_id: string;
  host_id: string | null;
  status: "queued" | "leased" | "running" | "completed" | "failed" | "expired";
  model: string;
  stream: number;
  request_json: string;
  result_json: string | null;
  error: string | null;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  gross_microusd: number | null;
  refunded_microusd?: number;
  lease_expires_at: number | null;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
  started_at?: number | null;
  attempt?: number;
  pool_id?: string | null;
  billable?: number;
  assigned_host_id?: string | null;
  org_id?: string | null;
  unverifiable?: number;
  logprobs_blob_key?: string | null;
  logprobs_blob?: string | null;
  verify_status?: string | null;
  verify_mismatch_count?: number;
  commitment?: string | null;
  kind?: JobKind;
  media_units?: number | null;
  ask_price?: string | null;
  erase_at?: number | null;
  earlier_parts?: string | null;
  most_prompt_tokens?: number | null;
  most_completion_tokens?: number | null;
  key_id?: string | null;
  progress?: number | null;
};

export type AnswerPart = { host_id: string; completion_tokens: number };

export function earlierParts(job: Pick<Job, "earlier_parts">): AnswerPart[] {
  if (!job.earlier_parts) return [];
  try {
    const parsed: unknown = JSON.parse(job.earlier_parts);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((part): part is AnswerPart => typeof part?.host_id === "string" && Number.isSafeInteger(part?.completion_tokens) && part.completion_tokens > 0);
  } catch {
    return [];
  }
}

export type StaleJobCuts = { silent: number; waited: number; mediaQueued: number; tooOld: number; mediaTooOld: number; now: number };

export type { TokenLogprob };

export type Verifier = {
  host_id: string;
  account_id: string;
  artifact_sha256: string;
  backend: string;
  quant: string | null;
  last_heartbeat_at: number | null;
  created_at: number;
  updated_at: number;
};

export type VerifyJob = {
  id: string;
  job_id: string;
  host_id: string;
  verifier_host_id: string | null;
  model: string;
  verdict: "pending" | "pass" | "mismatch" | "unverifiable" | null;
  positions_k: number;
  agreement: number | null;
  kl: number | null;
  created_at: number;
  resolved_at: number | null;
  request_json?: string | null;
  positions_json?: string | null;
  leased_at?: number | null;
  attempts?: number;
  shadow_id?: string | null;
};

export type VerifyHostStats = {
  host_id: string;
  model: string;
  n: number;
  pass: number;
  mismatch: number;
  unverifiable: number;
};

export type ShadowVerdict = "pass" | "mismatch" | "unanswered";

export type ShadowJob = {
  id: string;
  source_job_id: string;
  host_id: string;
  kind: "canary" | "duplicate";
  verdict: ShadowVerdict | null;
  created_at: number;
  resolved_at: number | null;
  probe_job_id?: string | null;
  expected?: string | null;
  channel_key?: string | null;
  request_json?: string | null;
};

export type PoolUsageTotals = {
  account_id: string;
  jobs: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
};

export type PoolAnswers = { pool_id: string; host_id: string; jobs: number };

export type PoolUsage = {
  id: string;
  pool_id: string | null;
  account_id: string;
  host_id: string | null;
  model: string;
  prompt_tokens: number;
  completion_tokens: number;
  created_at: number;
};

export type LedgerEntry = {
  id: string;
  account_id: string;
  amount_microusd: number;
  reason: string;
  job_id: string | null;
  idempotency_key: string;
  created_at: number;
  note?: string | null;
};

export type UsageSummary = {
  jobs: number;
  prompt_tokens: number;
  completion_tokens: number;
  spend_microusd: number;
};

export type HostEarnedJob = {
  id: string;
  host_id: string;
  model: string;
  completed_at: number;
  total_tokens: number;
  earned_microusd: number;
  pool: boolean;
};
export type HostEarningsSummary = {
  totals: { jobs: number; total_tokens: number; earned_microusd: number };
  jobs: HostEarnedJob[];
};

export type ChannelUsage = {
  channel: string;
  keys: number;
  jobs: number;
  prompt_tokens: number;
  completion_tokens: number;
  spend_microusd: number;
};

export type JobReliability = {
  model: string;
  completed: number;
  failed: number;
};

export type JobLatency = {
  model: string | null;
  samples: number;
  p50_ms: number | null;
  p95_ms: number | null;
};

export type JobLatencySample = {
  model: string;
  latency_ms: number;
};

export type Invoice = {
  id: string;
  account_id: string;
  stripe_invoice_id: string | null;
  amount_microusd: number;
  currency: string;
  status: string;
  description: string | null;
  hosted_invoice_url: string | null;
  created_at: number;
  updated_at: number;
  paid_at: number | null;
};

export type PurchaseHold = {
  id: string;
  account_id: string;
  amount_microusd: number;
  expires_at: number;
  created_at: number;
};

export const INVOICE_RUN_STATUSES = ["issued", "skipped_zero"] as const;
export type InvoiceRunStatus = (typeof INVOICE_RUN_STATUSES)[number];

export type InvoiceRun = {
  account_id: string;
  month_key: string;
  amount_microusd: number;
  stripe_invoice_id: string | null;
  status: InvoiceRunStatus;
  created_at: number;
};

export type PoolRoutingMode = "pool" | "self" | "public" | "prefer-pool";
export type PoolRole = "owner" | "admin" | "member";

export type Pool = {
  id: string;
  owner_account_id: string;
  name: string;
  routing_mode: PoolRoutingMode;
  allow_public_spend: number;
  org_id?: string | null;
  daily_token_quota?: number;
  member_daily_tokens?: number;
  max_concurrency?: number;
  split_mode?: "host_owner" | "pro_rata_tokens";
  created_at: number;
  updated_at: number;
};

export const ORG_PLANS = ["community", "team", "enterprise"] as const;
export type OrgPlan = (typeof ORG_PLANS)[number];

export const ORG_ROLES = ["owner", "admin", "member", "auditor"] as const;
export type OrgRole = (typeof ORG_ROLES)[number];

export function isOrgRole(value: unknown): value is OrgRole {
  return typeof value === "string" && (ORG_ROLES as readonly string[]).includes(value);
}

export const ORG_REGIONS = ["us", "eu", "auto"] as const;
export type OrgRegion = (typeof ORG_REGIONS)[number];

export function isOrgRegion(value: unknown): value is OrgRegion {
  return typeof value === "string" && (ORG_REGIONS as readonly string[]).includes(value);
}

export const ISO_COUNTRY_CODES: ReadonlySet<string> = new Set(
  (
    "AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ " +
    "BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ " +
    "CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ " +
    "DE DJ DK DM DO DZ EC EE EG EH ER ES ET FI FJ FK FM FO FR " +
    "GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY " +
    "HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP " +
    "KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY " +
    "MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ " +
    "NA NC NE NF NG NI NL NO NP NR NU NZ OM " +
    "PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW " +
    "SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ " +
    "TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ UA UG UM US UY UZ " +
    "VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW"
  ).split(" "),
);

export function isCountryCode(value: unknown): value is string {
  return typeof value === "string" && ISO_COUNTRY_CODES.has(value);
}

export function normalizeCountryCodes(input: unknown): string[] | null {
  if (input === null || input === undefined) return [];
  const raw: unknown[] = Array.isArray(input)
    ? input
    : typeof input === "string"
      ? input.split(/[\s,;]+/)
      : [input];
  const codes: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string") return null;
    const code = entry.trim().toUpperCase();
    if (!code) continue;
    if (!isCountryCode(code)) return null;
    if (!codes.includes(code)) codes.push(code);
  }
  return codes;
}

export type Org = {
  id: string;
  slug: string;
  name: string;
  plan: OrgPlan;
  region: string | null;
  allowed_countries_json?: string | null;
  strict_pool?: number;
  created_at: number;
};

export type OrgMember = {
  org_id: string;
  account_id: string;
  role: OrgRole;
  created_at: number;
};

export const SSO_TYPES = ["oidc", "saml"] as const;
export type SsoType = (typeof SSO_TYPES)[number];

export function isSsoType(value: unknown): value is SsoType {
  return typeof value === "string" && (SSO_TYPES as readonly string[]).includes(value);
}

export type OrgSsoConfig = {
  org_id: string;
  type: SsoType;
  issuer: string | null;
  client_id: string | null;
  client_secret: string | null;
  domain: string | null;
  enforced: number;
  idp_metadata_xml: string | null;
  idp_cert: string | null;
  created_at: number;
  updated_at: number;
  pending_domain?: string | null;
  domain_token?: string | null;
  domain_verified_at?: number | null;
};

export function ssoDomainVerifyName(domain: string): string {
  return `_neuronpool-verify.${domain}`;
}

export function ssoDomainVerifyValue(token: string): string {
  return `neuronpool-domain-verification=${token}`;
}

export type PublicOrgSsoConfig = {
  org_id: string;
  type: SsoType;
  issuer: string | null;
  client_id: string | null;
  domain: string | null;
  enforced: boolean;
  has_client_secret: boolean;
  has_idp_cert: boolean;
  domain_verified: boolean;
  pending_domain: string | null;
  domain_verification: { name: string; value: string } | null;
};

export function toPublicSsoConfig(row: OrgSsoConfig): PublicOrgSsoConfig {
  const pending = row.pending_domain ?? null;
  return {
    org_id: row.org_id,
    type: row.type,
    issuer: row.issuer,
    client_id: row.client_id,
    domain: row.domain,
    enforced: row.enforced === 1,
    has_client_secret: Boolean(row.client_secret),
    has_idp_cert: Boolean(row.idp_cert),
    domain_verified: Boolean(row.domain),
    pending_domain: pending,
    domain_verification:
      pending && row.domain_token
        ? { name: ssoDomainVerifyName(pending), value: ssoDomainVerifyValue(row.domain_token) }
        : null,
  };
}

export type SsoState = {
  id: string;
  org_id: string;
  nonce: string;
  code_verifier: string;
  expires_at: number;
  created_at: number;
};

export type SsoTicket = {
  id: string;
  org_id: string;
  request_id: string;
  email: string;
  next: string | null;
  expires_at: number;
};

export type AuthKind = "signup" | "login";

export type OAuthState = {
  id: string;
  kind: AuthKind;
  nonce: string;
  code_verifier: string;
  next: string | null;
  expires_at: number;
  created_at: number;
};

export type ScimToken = {
  org_id: string;
  token_hash: string;
  prefix: string;
  created_at: number;
};

export type ScimUser = {
  id: string;
  org_id: string;
  account_id: string;
  user_name: string;
  external_id: string | null;
  active: number;
  role_due?: number;
  created_at: number;
  updated_at: number;
};

export type ScimGroup = {
  id: string;
  org_id: string;
  display_name: string;
  created_at: number;
  updated_at: number;
};

export type AuditEvent = {
  id: string;
  org_id: string | null;
  actor_type: string;
  actor_id: string;
  action: string;
  target_type: string;
  target_id: string | null;
  ip: string | null;
  ua: string | null;
  meta_json: string;
  ts: number;
  prev_hash: string;
  hash: string;
};

export type AuditSiemState = {
  id: string;
  last_exported_id: string | null;
  last_exported_ts: number;
  last_ok_at: number | null;
  last_error: string | null;
  fail_count: number;
  backoff_until: number;
};

export type OrgEdrConfig = {
  org_id: string;
  provider: EdrProvider;
  config_enc: string;
  min_score: number;
  min_trust: TrustLevel;
  enabled: number;
  created_at: number;
  updated_at: number;
};

export type OrgPolicyRow = {
  org_id: string;
  version: number;
  doc_json: string;
  updated_at: number;
};

export const ORG_MODEL_VISIBILITIES = ["private", "public"] as const;
export type OrgModelVisibility = (typeof ORG_MODEL_VISIBILITIES)[number];

export function isOrgModelVisibility(value: unknown): value is OrgModelVisibility {
  return typeof value === "string" && (ORG_MODEL_VISIBILITIES as readonly string[]).includes(value);
}

export type OrgModel = {
  org_id: string;
  model_id: string;
  artifacts_json: string;
  context_length: number;
  visibility: OrgModelVisibility;
};

export function isOrgModelId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value);
}

export function parseKeyScopes(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((s): s is string => typeof s === "string" && s.length > 0);
  if (typeof value === "string" && value.trim()) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (Array.isArray(parsed)) return parsed.filter((s): s is string => typeof s === "string" && s.length > 0);
    } catch {
      return [];
    }
  }
  return [];
}

export type PoolMember = {
  pool_id: string;
  account_id: string;
  role: PoolRole;
  created_at: number;
  spends_credits?: number;
};

export type PoolInviteRole = Exclude<PoolRole, "owner">;

export type PoolInvite = {
  id: string;
  pool_id: string;
  code: string;
  role: PoolInviteRole;
  max_uses: number | null;
  uses: number;
  expires_at: number | null;
  created_by: string;
  created_at: number;
  revoked_at: number | null;
};

export type PublicAccount = {
  id: string;
  email: string;
  stripe_customer_id: string | null;
  stripe_connect_id: string | null;
  connect_payouts_ready: boolean;
  created_at: number;
};

export function toPublicAccount(account: Account): PublicAccount {
  return {
    id: account.id,
    email: account.email,
    stripe_customer_id: account.stripe_customer_id,
    stripe_connect_id: account.stripe_connect_id,
    connect_payouts_ready: account.connect_payouts_ready === 1,
    created_at: account.created_at,
  };
}

export type ChatToolCall = {
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
};

export type ChatMessage = {
  role: string;
  content: string;
  tool_calls?: ChatToolCall[];
  tool_call_id?: string;
  name?: string;
};

export type ChatTool = {
  type: string;
  function?: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
};

export type ChatToolChoice = string | { type: string; function?: { name: string } };

export type ChatResponseFormat = {
  type: string;
  json_schema?: Record<string, unknown>;
};

export type ChatStreamOptions = { include_usage?: boolean };

export const JOB_KINDS = ["chat", "image", "stt", "speech", "video"] as const;
export type JobKind = (typeof JOB_KINDS)[number];

export type ChatRequest = {
  model?: string;
  messages: ChatMessage[];
  stream?: boolean;
  max_tokens?: number;
  max_completion_tokens?: number;
  temperature?: number;
  top_p?: number;
  top_k?: number;
  stop?: string | string[];
  presence_penalty?: number;
  frequency_penalty?: number;
  reasoning_effort?: string;
  tools?: ChatTool[];
  tool_choice?: ChatToolChoice;
  parallel_tool_calls?: boolean;
  response_format?: ChatResponseFormat;
  stream_options?: ChatStreamOptions;
  embedding?: boolean;
  input?: string | string[];
  kind?: JobKind;
  prompt?: string;
  n?: number;
  size?: string;
  audio_b64?: string;
  filename?: string;
  language?: string;
  duration_seconds?: number;
  audio_id?: string;
  voice?: string;
  speed?: number;
  steps?: number;
  guidance?: number;
  seconds?: number;
  seed?: number;
  negative_prompt?: string;
  output_format?: string;
};

export type OpenRouterMeasure = { value: number; unit: string };

export type OpenRouterPrice = { type: string; unit: string; cost_usd: string };

export type OpenRouterParamDescriptor =
  | { type: "range"; min: number; max: number; unit?: string; default?: number }
  | { type: "integer"; min: number; max: number; unit?: string; default?: number }
  | { type: "boolean" }
  | { type: "enum"; values: Array<string | number> };

export type OpenRouterTextInputModality = {
  type: "text";
  supported_inputs: { max_context_length: OpenRouterMeasure; max_prompt_length?: OpenRouterMeasure };
  pricing: OpenRouterPrice[];
};

export type OpenRouterTokenCapacity = { type: "completion"; unit: "token"; per: "minute"; value: number };
export type OpenRouterRequestCapacity = { type: "concurrency"; unit: "request"; value: number };

export type OpenRouterTextOutputModality = {
  type: "text";
  max_length: OpenRouterMeasure;
  streaming: boolean;
  supported_parameters: Record<string, OpenRouterParamDescriptor>;
  pricing: OpenRouterPrice[];
  capacity?: OpenRouterTokenCapacity[];
};

export type OpenRouterEmbeddingsOutputModality = {
  type: "embeddings";
  supported_parameters: Record<string, OpenRouterParamDescriptor>;
};

export type OpenRouterQuantization =
  | "int4"
  | "int8"
  | "fp4"
  | "mxfp4"
  | "nvfp4"
  | "fp6"
  | "fp8"
  | "mxfp8"
  | "fp16"
  | "bf16"
  | "fp32";

export type OpenRouterDatacenter = {
  country_code: string;
  region: string;
};

export type OpenRouterModel = {
  schema_version: "2.4";
  id: string;
  name: string;
  hugging_face_id?: string;
  created: number;
  quantization: OpenRouterQuantization | null;
  input_modalities: OpenRouterTextInputModality[];
  output_modalities: (OpenRouterTextOutputModality | OpenRouterEmbeddingsOutputModality)[];
  is_ready: boolean;
  capacity?: OpenRouterRequestCapacity[];
  openrouter: { slug: string };
  datacenters: OpenRouterDatacenter[];
  deployment_region: "global";
};

export type OpenRouterModelDocument = { data: OpenRouterModel[] };

export type PoeBot = {
  bot: string;
  model: string;
  account_id: string;
  enabled: number;
  created_at: number;
  updated_at: number;
};

export type PoeMessageRole = "system" | "user" | "bot";

export type PoeProtocolMessage = {
  role: PoeMessageRole;
  content: string;
  content_type?: string;
};

export type PoeQueryRequest = {
  version?: string;
  type: "query";
  query: PoeProtocolMessage[];
  user_id?: string;
  conversation_id?: string;
  message_id?: string;
  temperature?: number;
};

export type PoeSettingsRequest = { version?: string; type: "settings" };

export type PoeReportRequest = {
  version?: string;
  type: "report_feedback" | "report_error";
};

export type PoeRequest = PoeQueryRequest | PoeSettingsRequest | PoeReportRequest | { version?: string; type: string };

export type PoeSettingsResponse = {
  allow_attachments: boolean;
  introduction_message: string;
  server_bot_dependencies: Record<string, number>;
  cost_label: string;
  enforce_author_role_alternation: boolean;
  enable_multi_bot_chat_prompting: boolean;
};

export type HostStatsDaily = {
  host_id: string;
  model: string;
  day: number;
  n_jobs: number;
  length_sum: number;
  length_sum_sq: number;
  refusal_n: number;
  json_fail_n: number;
  json_checked_n: number;
  logprob_sum: number;
  logprob_n: number;
  canary_n: number;
  canary_mismatch_n: number;
  penalized: number;
  updated_at: number;
};

export type ModelDemand = {
  model: string;
  hour: number;
  requests: number;
  unmet: number;
  queue_depth: number;
  turned_away?: number;
  updated_at: number;
};

export type PricingPolicy = {
  id: string;
  target_ratio: number;
  max_change_bps: number;
  min_prompt_microusd: number;
  max_prompt_microusd: number;
  min_completion_microusd: number;
  max_completion_microusd: number;
  enabled: number;
  last_run_at: number;
  updated_at: number;
};

export type PricingOverride = {
  model_id: string;
  prompt_microusd: number | null;
  completion_microusd: number | null;
  frozen: number;
  updated_at: number;
};

export type PricingChange = {
  id: string;
  model_id: string;
  old_prompt_microusd: number;
  new_prompt_microusd: number;
  old_completion_microusd: number;
  new_completion_microusd: number;
  median_prompt_microusd: number | null;
  median_completion_microusd: number | null;
  reason: string;
  created_at: number;
};
export type ReferralCode = {
  account_id: string;
  code: string;
  created_at: number;
};

export type Referral = {
  referee_id: string;
  referrer_id: string;
  code: string;
  applied_at: number;
  credited_at: number | null;
};

export type ReferralStats = {
  code: string | null;
  referrals: number;
  credited: number;
  credits_earned_microusd: number;
  applied_code: string | null;
};

export type ChainReceiptDay = {
  day: string;
  root: string;
  tx_hash: string | null;
  leaf_count: number;
  created_at: number;
};

export type ChainReceiptPart = {
  day: string;
  part: number;
  root: string;
  leaf_count: number;
  last_at: number;
  last_id: string;
};

export const SHADOW_BUYER_EMAIL = "shadow-sampler@invalid";

export type Place = { at: number; id: string };

export type QuestionLine = Pick<Job, "id" | "model" | "status" | "prompt_tokens" | "completion_tokens" | "gross_microusd" | "refunded_microusd" | "created_at" | "completed_at" | "pool_id" | "host_id" | "kind" | "media_units">;

export type PublicQuestion = Pick<Job, "status" | "model" | "created_at" | "completed_at" | "host_id">;

export type ModelUsage = UsageSummary & { model: string };

export type DayUsage = ModelUsage & { day: number };

export type PoolSize = { people: number; computers: number; online: number };

export type OrgModelUsage = UsageSummary & { model: string; inside: boolean };

export type LedgerPage = { rows: LedgerEntry[]; next: number | null };

export type UpkeepMark = { at: number; id: string };
export type FinishedAnswer = Pick<Job, "id" | "host_id" | "status" | "model" | "created_at" | "completed_at" | "completion_tokens" | "request_json" | "result_json">;
export type ReceiptAnswer = Pick<Job, "id" | "commitment" | "gross_microusd" | "created_at">;
export type DemandCount = { model: string; hour: number; requests: number; unmet: number; open: number };

export type ChainReceiptLeaf = {
  job_id: string;
  day: string;
  leaf_hash: string;
  leaf_index: number;
  commitment: string;
  settle_amount: number;
};

export type UsdcDeposit = {
  tx_hash: string;
  account_id: string;
  amount_microusd: number;
  chain: string;
  asset: string;
  provider: string;
  webhook_json: string;
  created_at: number;
};

export type DiscordLink = {
  discord_user_id: string;
  account_id: string;
  pool_id: string | null;
  created_at: number;
  updated_at: number;
};

export type DeviceCodeStatus = "pending" | "approved" | "denied" | "expired" | "used";

export type DeviceCode = {
  device_code: string;
  user_code: string;
  account_id: string | null;
  status: DeviceCodeStatus;
  expires_at: number;
  interval_s: number;
  last_polled_at: number | null;
  created_at: number;
  pool_ids?: string | null;
  hostname?: string | null;
  replaces?: string | null;
};

export type FederationPeer = {
  id: string;
  url: string;
  name: string | null;
  coordinator_id: string | null;
  pubkey: string | null;
  federation_key: string | null;
  share_bps: number;
  last_fetched_at: number | null;
  last_error: string | null;
  created_at: number;
  updated_at: number;
};

export type FederationSummary = {
  peer_id: string;
  coordinator_id: string;
  payload_json: string;
  signature: string;
  fetched_at: number;
};

export type FederationSettlement = {
  id: string;
  peer_id: string;
  job_id: string | null;
  model: string;
  prompt_tokens: number;
  completion_tokens: number;
  gross_microusd: number;
  peer_share_microusd: number;
  created_at: number;
};
