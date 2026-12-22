import { summarizeLatency } from "../network/latency";
import type { Pause } from "../hosts/pause";
import { FIRST_WORDS_MOST_MS, FIRST_WORDS_WEIGHT, SPEED_MEMORY, type HostSpeed, type SpeedAudience } from "../jobs/speed";
import { HOST_CASHABLE_LEDGER_REASONS, HOST_FORFEIT_REASON, HOST_EARN_HELD_REASON, HOST_HELD_LEDGER_REASONS, OFFLINE_AFTER_MS, USD_MICRO, hostOnline, modelsMatch, REFUSED, trustRank, type LibraryReport } from "@neuronpool/shared";
import { CATALOG_SEED, type CatalogModel } from "../catalog";
import { DEFAULT_PRICING_POLICY } from "../billing/pricing-policy";
import { randomId, sha256Hex } from "../crypto";
import { applyEvent, ewma, REPUTATION_START, type ReputationEvent } from "../hosts/reputation";
import { HOST_FIELDS } from "./store";
import type { AuditListOpts, HoldLimit, HostFields, JobPatch, JobUpdateGuard, PoolPatch,
  ReportOrder, EarningReleased, EarningTakenBack, NeuronpoolStore, UpkeepRun, PayoutKind, PoolWorkNote, PoolWorkShare } from "./store";
import { poolHasRoom } from "../pools/pool-quota";
import { PAYOUT_KEY_PREFIX, SAML_ASSERTION_KEPT_MS, standsBack } from "./store";
import { hashAuditRow, lastOfEachChain, nextAuditTs } from "../accounts/audit";
import {
  DEFAULT_POOL_DAILY_TOKEN_QUOTA,
  DEFAULT_POOL_MAX_CONCURRENCY,
  DEFAULT_POOL_MEMBER_DAILY_TOKENS,
  POOL_IN_FLIGHT_STATUSES,
} from "../pools/pool-quota";
import { normalizePoolSplitMode } from "../billing/pool-split";
import { DEFAULT_API_KEY_RPM, DEFAULT_API_KEY_TPM } from "../rate-limit";
import { normalizeUserCode } from "../accounts/device";
import { HOLD_CARRIES_OVER_MS, INVOICE_USAGE_REASONS, normalizeBillingMode, normalizeMonthlyCap, parseKeyScopes, SHADOW_BUYER_EMAIL } from "../types";
import type {
  HostModel,
  Training,
  TrainingComputer,
  RoundSummary,
  TrainingRound,
  HostEarningsSummary,
  Account,
  ApiKey,
  AuditEvent,
  AuditSiemState,
  BlessedBuild,
  ChannelUsage,
  Host,
  HostChallenge,
  HostRoutingLoad,
  HostToken,
  Invoice,
  InvoiceRun,
  PurchaseHold,
  Job,
  JobLatency,
  JobLatencySample,
  JobReliability,
  LedgerEntry,
  Org,
  OrgEdrConfig,
  OrgMember,
  OrgModel,
  OrgPolicyRow,
  OrgRole,
  OrgSsoConfig,
  ScimGroup,
  ScimToken,
  ScimUser,
  SsoState,
  SsoTicket,
  OAuthState,
  PoeBot,
  Pool,
  PoolInvite,
  PoolMember,
  PoolRole,
  PoolAnswers,
  PoolUsage,
  PoolUsageTotals,
  ReleaseManifest,
  HostStatsDaily,
  ModelDemand,
  PricingChange,
  PricingOverride,
  PricingPolicy,
  Referral,
  ReferralCode,
  ReferralStats,
  UsdcDeposit,
  ChainReceiptDay,
  ChainReceiptLeaf,
  ChainReceiptPart,
  DemandCount,
  FinishedAnswer,
  ReceiptAnswer,
  UpkeepMark,
  LedgerPage,
  OrgModelUsage,
  Place,
  PublicQuestion,
  QuestionLine,
  DiscordLink,
  DeviceCode,
  FederationPeer,
  FederationSettlement,
  FederationSummary,
  PasswordReset,
  Session,
  ShadowJob,
  ShadowVerdict,
  TrustLevel,
  DayUsage,
  PoolSize,
  UsageSummary,
  Verifier,
  VerifyHostStats,
  VerifyJob,
  StaleJobCuts,
} from "../types";

function clone<T>(row: T): T {
  return structuredClone(row);
}

const oldestFirst = (a: Pick<Job, "created_at" | "id">, b: Pick<Job, "created_at" | "id">) => a.created_at - b.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const isAfter = (job: Pick<Job, "created_at" | "id">, mark: UpkeepMark) => job.created_at > mark.at || (job.created_at === mark.at && job.id > mark.id);

type Dated = { created_at: number; id: string };
const newestFirst = (a: Dated, b: Dated) => b.created_at - a.created_at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
const isBefore = (place: Place, before?: Place) => !before || place.at < before.at || (place.at === before.at && place.id < before.id);

export class MemoryNeuronpoolStore implements NeuronpoolStore {
  accounts = new Map<string, Account>();
  accountsByEmail = new Map<string, string>();
  accountsByGoogleSub = new Map<string, string>();
  oauthStates = new Map<string, OAuthState>();
  passwordResets = new Map<string, PasswordReset>();
  sessions = new Map<string, Session>();
  apiKeys = new Map<string, ApiKey>();
  apiKeysByHash = new Map<string, string>();
  hostTokens = new Map<string, HostToken>();
  hostTokensByHash = new Map<string, string>();
  hosts = new Map<string, Host>();
  jobs = new Map<string, Job>();
  shadowJobs = new Map<string, ShadowJob>();
  ledger: LedgerEntry[] = [];
  ledgerByKey = new Map<string, LedgerEntry>();
  stripeEvents = new Map<string, { id: string; type: string; processed_at: number; payload_json: string }>();
  invoices = new Map<string, Invoice>();
  purchaseHolds = new Map<string, PurchaseHold>();
  invoiceRuns = new Map<string, InvoiceRun>();
  models = new Map<string, CatalogModel>();
  poeBots = new Map<string, PoeBot>();
  orgs = new Map<string, Org>();
  orgMembers = new Map<string, OrgMember>();
  orgSso = new Map<string, OrgSsoConfig>();
  ssoStates = new Map<string, SsoState>();
  ssoTickets = new Map<string, SsoTicket>();
  samlAssertions = new Map<string, { assertion_id: string; org_id: string; seen_at: number }>();
  scimTokens = new Map<string, ScimToken>();
  scimUsers = new Map<string, ScimUser>();
  scimGroups = new Map<string, ScimGroup>();
  scimGroupMembers = new Map<string, { group_id: string; user_id: string }>();
  orgEdr = new Map<string, OrgEdrConfig>();
  orgPolicies = new Map<string, OrgPolicyRow>();
  orgModels = new Map<string, OrgModel>();
  verifiers = new Map<string, Verifier>();
  verifyJobs = new Map<string, VerifyJob>();
  pools = new Map<string, Pool>();
  poolMembers = new Map<string, PoolMember>();
  poolHosts = new Map<string, { pool_id: string; host_id: string; created_at: number }>();
  poolInvites = new Map<string, PoolInvite>();
  poolDepartures = new Map<string, number>();
  poolUsage: PoolUsage[] = [];
  poolSplitRuns = new Map<string, number>();
  poolWork = new Map<string, { pool_id: string; account_id: string; day: number; answers: number }>();
  poolDailyTokens = new Map<string, number>();
  poolMemberDailyTokens = new Map<string, number>();
  blessedBuilds = new Map<string, BlessedBuild>();
  releaseManifests = new Map<string, ReleaseManifest>();
  hostChallenges = new Map<string, HostChallenge>();
  hostStatsDaily = new Map<string, HostStatsDaily>();
  modelDemand = new Map<string, ModelDemand>();
  private turnedAway = new Map<string, { model: string; hour: number; accounts: Set<string> }>();
  pricingPolicy: PricingPolicy | null = null;
  pricingOverrides = new Map<string, PricingOverride>();
  pricingChanges: PricingChange[] = [];
  referralCodes = new Map<string, ReferralCode>();
  referrals = new Map<string, Referral>();
  usdcDeposits = new Map<string, UsdcDeposit>();
  receiptDays = new Map<string, ChainReceiptDay>();
  receiptLeaves = new Map<string, ChainReceiptLeaf>();
  discordLinks = new Map<string, DiscordLink>();
  deviceCodes = new Map<string, DeviceCode>();
  deviceCodesByUser = new Map<string, string>();
  federationPeers = new Map<string, FederationPeer>();
  federationSummaries = new Map<string, FederationSummary>();
  federationSettlements: FederationSettlement[] = [];
  auditLog: AuditEvent[] = [];
  auditById = new Map<string, AuditEvent>();
  siemState: AuditSiemState | null = null;

  constructor() {
    for (const model of CATALOG_SEED) this.models.set(model.id, { ...model });
  }

  async createAccount(email: string, passwordHash: string, now: number, termsVersion?: string | null): Promise<Account> {
    if (this.accountsByEmail.has(email)) throw Object.assign(new Error("email_taken"), { code: "email_taken" });
    const row: Account = {
      id: randomId(),
      email,
      password_hash: passwordHash,
      stripe_customer_id: null,
      stripe_connect_id: null,
      connect_payouts_ready: 0,
      auto_payout: 0,
      usdc_payout: 0,
      usdc_wallet: null,
      notify_email: 1,
      billing_mode: "prepaid",
      monthly_cap_microusd: 0,
      created_at: now,
      updated_at: now,
      deletion_requested_at: null,
      deletion_finalize_at: null,
      deletion_finalized_at: null,
      google_sub: null,
      terms_version: termsVersion ?? null,
      terms_accepted_at: termsVersion ? now : null,
    };
    this.accounts.set(row.id, row);
    this.accountsByEmail.set(email, row.id);
    return clone(row);
  }

  async getAccountByEmail(email: string): Promise<Account | null> {
    const id = this.accountsByEmail.get(email);
    return id ? clone(this.accounts.get(id)!) : null;
  }

  async getAccountByGoogleSub(googleSub: string): Promise<Account | null> {
    const id = this.accountsByGoogleSub.get(googleSub);
    return id ? clone(this.accounts.get(id)!) : null;
  }

  async emailsOf(accountIds: readonly string[]): Promise<Map<string, string>> {
    return new Map([...new Set(accountIds)].flatMap((id) => (this.accounts.has(id) ? [[id, this.accounts.get(id)!.email] as const] : [])));
  }

  async getAccountById(id: string): Promise<Account | null> {
    const row = this.accounts.get(id);
    return row ? clone(row) : null;
  }

  async updateAccount(id: string, patch: Partial<Account>, now: number): Promise<Account | null> {
    const row = this.accounts.get(id);
    if (!row) return null;
    if (patch.email !== undefined && patch.email !== row.email) {
      const owner = this.accountsByEmail.get(patch.email);
      if (owner && owner !== id) throw Object.assign(new Error("email_taken"), { code: "email_taken" });
    }
    if (patch.google_sub !== undefined && patch.google_sub !== (row.google_sub ?? null)) {
      if (patch.google_sub != null) {
        const owner = this.accountsByGoogleSub.get(patch.google_sub);
        if (owner && owner !== id) throw Object.assign(new Error("google_taken"), { code: "google_taken" });
      }
    }
    if (patch.email !== undefined && patch.email !== row.email) {
      this.accountsByEmail.delete(row.email);
      this.accountsByEmail.set(patch.email, id);
    }
    if (patch.google_sub !== undefined && patch.google_sub !== (row.google_sub ?? null)) {
      if (row.google_sub) this.accountsByGoogleSub.delete(row.google_sub);
      if (patch.google_sub) this.accountsByGoogleSub.set(patch.google_sub, id);
    }
    Object.assign(row, patch, { updated_at: now });
    row.google_sub = row.google_sub ?? null;
    row.billing_mode = normalizeBillingMode(row.billing_mode);
    row.monthly_cap_microusd = normalizeMonthlyCap(row.monthly_cap_microusd);
    row.auto_payout = row.auto_payout ?? 0;
    row.usdc_payout = row.usdc_payout ?? 0;
    row.usdc_wallet = row.usdc_wallet ?? null;
    row.notify_email = row.notify_email === 0 ? 0 : 1;
    return clone(row);
  }

  async listPayoutDue(kind: PayoutKind, week: string, minMicrousd: number, limit: number): Promise<Account[]> {
    const due: Account[] = [];
    const sorted = [...this.accounts.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    for (const a of sorted) {
      if (due.length >= Math.max(0, limit)) break;
      const ready = kind === "stripe" ? a.auto_payout === 1 && a.stripe_connect_id != null && a.connect_payouts_ready === 1 : a.usdc_payout === 1 && a.usdc_wallet != null;
      if (!ready) continue;
      if (await this.getLedgerByKey(`${PAYOUT_KEY_PREFIX[kind]}${a.id}:${week}`)) continue;
      if ((await this.getBalance(a.id, HOST_CASHABLE_LEDGER_REASONS)) < minMicrousd) continue;
      due.push(clone(a));
    }
    return due;
  }

  async listUnsettledJobs(completedBefore: number, limit: number): Promise<Job[]> {
    return [...this.jobs.values()]
      .filter((j) => j.status === "completed" && (j.billable ?? 1) === 1 && j.gross_microusd == null && (j.completed_at ?? 0) <= completedBefore)
      .sort((a, b) => (a.completed_at ?? 0) - (b.completed_at ?? 0))
      .slice(0, limit)
      .map(clone);
  }

  async claimReceiptDay(row: ChainReceiptDay): Promise<boolean> {
    if (this.receiptDays.has(row.day)) return false;
    this.receiptDays.set(row.day, { ...row });
    return true;
  }

  async getReceiptDay(day: string): Promise<ChainReceiptDay | null> {
    const row = this.receiptDays.get(day);
    return row ? clone(row) : null;
  }

  async setReceiptDayTxHash(day: string, txHash: string): Promise<ChainReceiptDay | null> {
    const row = this.receiptDays.get(day);
    if (!row) return null;
    row.tx_hash = txHash;
    return clone(row);
  }

  async getReceiptLeafByJob(jobId: string): Promise<ChainReceiptLeaf | null> {
    const row = this.receiptLeaves.get(jobId);
    return row ? clone(row) : null;
  }

  async listReceiptAnswers(from: number, to: number, after: UpkeepMark, limit: number): Promise<ReceiptAnswer[]> {
    return [...this.jobs.values()]
      .filter((job) => job.status === "completed" && Boolean(job.commitment) && job.created_at < to && isAfter(job, after))
      .filter((job) => (job.completed_at ?? job.created_at) >= from && (job.completed_at ?? job.created_at) < to)
      .sort(oldestFirst)
      .slice(0, limit)
      .map(clone);
  }

  async addReceiptPart(part: ChainReceiptPart, leaves: ChainReceiptLeaf[]): Promise<boolean> {
    const key = `${part.day}\0${part.part}`;
    if (this.receiptParts.has(key)) return false;
    this.receiptParts.set(key, { ...part });
    for (const leaf of leaves) this.receiptLeaves.set(leaf.job_id, { ...leaf });
    return true;
  }

  async listReceiptParts(day: string): Promise<ChainReceiptPart[]> {
    return [...this.receiptParts.values()]
      .filter((part) => part.day === day)
      .sort((a, b) => a.part - b.part)
      .map(clone);
  }

  async finishReceiptDay(day: string, root: string, leafCount: number): Promise<ChainReceiptDay | null> {
    const row = this.receiptDays.get(day);
    if (!row || row.root !== "") return null;
    row.root = root;
    row.leaf_count = leafCount;
    return clone(row);
  }

  async listReceiptLeaves(day: string, from = 0, to = Number.MAX_SAFE_INTEGER): Promise<ChainReceiptLeaf[]> {
    return [...this.receiptLeaves.values()]
      .filter((leaf) => leaf.day === day && leaf.leaf_index >= from && leaf.leaf_index < to)
      .sort((a, b) => a.leaf_index - b.leaf_index)
      .map(clone);
  }

  async listPendingInvoiceAccounts(monthKey: string, limit = 500): Promise<Account[]> {
    return [...this.accounts.values()]
      .filter((a) => a.billing_mode === "invoice" && !this.invoiceRuns.has(`${a.id}\u0000${monthKey}`))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(0, Math.max(0, limit))
      .map(clone);
  }

  async claimInvoiceMonth(row: InvoiceRun): Promise<boolean> {
    const key = `${row.account_id}\u0000${row.month_key}`;
    if (this.invoiceRuns.has(key)) return false;
    this.invoiceRuns.set(key, { ...row });
    return true;
  }

  async getInvoiceRun(accountId: string, monthKey: string): Promise<InvoiceRun | null> {
    const row = this.invoiceRuns.get(`${accountId}\u0000${monthKey}`);
    return row ? clone(row) : null;
  }

  async holdPurchase(row: PurchaseHold, capMicrousd: number): Promise<boolean> {
    for (const [id, hold] of this.purchaseHolds) if (hold.expires_at <= row.created_at) this.purchaseHolds.delete(id);
    const bought = this.ledger.filter((e) => e.account_id === row.account_id && e.reason === "credit_pack").reduce((sum, e) => sum + e.amount_microusd, 0);
    if ((await this.purchasesUnderway(row.account_id, row.created_at)) + bought + row.amount_microusd > capMicrousd) return false;
    this.purchaseHolds.set(row.id, { ...row });
    return true;
  }

  async extendPurchaseHold(id: string, expiresAt: number): Promise<void> {
    const hold = this.purchaseHolds.get(id);
    if (hold) hold.expires_at = expiresAt;
  }

  async releasePurchaseHold(id: string): Promise<void> {
    this.purchaseHolds.delete(id);
  }

  async purchasesUnderway(accountId: string, now: number): Promise<number> {
    const held = [...this.purchaseHolds.values()].filter((hold) => hold.account_id === accountId && hold.expires_at > now).reduce((sum, hold) => sum + hold.amount_microusd, 0);
    const invoiced = [...this.invoices.values()].filter((invoice) => invoice.account_id === accountId && (invoice.status === "draft" || invoice.status === "open")).reduce((sum, invoice) => sum + invoice.amount_microusd, 0);
    return held + invoiced;
  }

  async invoicedTotal(accountId: string): Promise<number> {
    return [...this.invoiceRuns.values()].filter((r) => r.account_id === accountId && r.status === "issued").reduce((sum, r) => sum + r.amount_microusd, 0);
  }

  async getInvoiceRunByStripeId(stripeInvoiceId: string): Promise<InvoiceRun | null> {
    const row = [...this.invoiceRuns.values()].find((r) => r.stripe_invoice_id === stripeInvoiceId);
    return row ? clone(row) : null;
  }

  async listAccountsPendingDeletion(now: number, limit = 500): Promise<Account[]> {
    return [...this.accounts.values()]
      .filter(
        (a) =>
          a.deletion_requested_at != null &&
          a.deletion_finalized_at == null &&
          a.deletion_finalize_at != null &&
          a.deletion_finalize_at <= now,
      )
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(0, Math.max(0, limit))
      .map(clone);
  }

  async useSession(id: string, usedAt: number, expiresAt: number): Promise<void> {
    const row = this.sessions.get(await sha256Hex(id));
    if (!row) return;
    row.used_at = usedAt;
    row.expires_at = Math.max(row.expires_at, expiresAt);
  }

  async listSessions(accountId: string, now: number, limit: number): Promise<Session[]> {
    const used = (row: Session) => row.used_at ?? row.created_at;
    return [...this.sessions]
      .map(([id, row]) => ({ ...clone(row), id }))
      .filter((row) => row.account_id === accountId && row.expires_at >= now)
      .sort((a, b) => used(b) - used(a) || (a.id < b.id ? -1 : 1))
      .slice(0, limit);
  }

  async endSession(accountId: string, storedId: string): Promise<boolean> {
    return this.sessions.get(storedId)?.account_id === accountId && this.sessions.delete(storedId);
  }

  async endOtherSessions(accountId: string, keep: string | null): Promise<number> {
    const kept = keep ? await sha256Hex(keep) : null;
    const ending = [...this.sessions].filter(([id, row]) => row.account_id === accountId && id !== kept);
    for (const [id] of ending) this.sessions.delete(id);
    return ending.length;
  }

  async putPasswordReset(row: PasswordReset): Promise<void> {
    this.passwordResets.set(await sha256Hex(row.id), { ...row });
  }

  async findPasswordReset(id: string, now: number): Promise<PasswordReset | null> {
    const row = this.passwordResets.get(await sha256Hex(id));
    return row && row.expires_at > now ? { ...row, id } : null;
  }

  async takePasswordReset(id: string, now: number): Promise<PasswordReset | null> {
    const stored = await sha256Hex(id);
    const row = this.passwordResets.get(stored);
    this.passwordResets.delete(stored);
    return row && row.expires_at > now ? { ...row, id } : null;
  }

  async endPasswordResets(accountId: string): Promise<void> {
    for (const [id, reset] of this.passwordResets) if (reset.account_id === accountId) this.passwordResets.delete(id);
  }

  async createSession(accountId: string, now: number, ttlMs: number, about?: { browser: string | null; renews: boolean }): Promise<Session> {
    const row: Session = { id: randomId(), account_id: accountId, expires_at: now + ttlMs, created_at: now, browser: about?.browser ?? null, used_at: now, renews: about?.renews ? 1 : 0 };
    this.sessions.set(await sha256Hex(row.id), { ...row });
    return clone(row);
  }

  async getSession(id: string): Promise<Session | null> {
    const row = this.sessions.get(await sha256Hex(id));
    return row ? { ...clone(row), id } : null;
  }

  async openSession(id: string): Promise<{ session: Session; account: Account } | null> {
    const session = await this.getSession(id);
    const account = session && (await this.getAccountById(session.account_id));
    return session && account ? { session, account } : null;
  }

  async deleteSession(id: string): Promise<void> {
    this.sessions.delete(await sha256Hex(id));
  }

  async createApiKey(row: Omit<ApiKey, "revoked_at">): Promise<ApiKey> {
    const full: ApiKey = {
      ...row,
      rpm: row.rpm === undefined ? DEFAULT_API_KEY_RPM : row.rpm,
      tpm: row.tpm === undefined ? DEFAULT_API_KEY_TPM : row.tpm,
      pool_id: row.pool_id ?? null,
      org_id: row.org_id ?? null,
      allow_shadow: row.allow_shadow ?? 0,
      channel: row.channel ?? "direct",
      scopes: parseKeyScopes(row.scopes),
      min_trust: row.min_trust ?? "software",
      revoked_at: null,
    };
    this.apiKeys.set(full.id, full);
    this.apiKeysByHash.set(full.key_hash, full.id);
    return clone(full);
  }

  async listApiKeys(accountId: string): Promise<ApiKey[]> {
    return [...this.apiKeys.values()].filter((k) => k.account_id === accountId).sort(newestFirst).map(clone);
  }

  async openApiKey(hash: string): Promise<{ key: ApiKey; account: Account } | null> {
    const key = await this.findApiKeyByHash(hash);
    const account = key && (await this.getAccountById(key.account_id));
    return key && account ? { key, account } : null;
  }

  async openHostToken(hash: string): Promise<{ token: HostToken; account: Account } | null> {
    const token = await this.findHostTokenByHash(hash);
    const account = token && (await this.getAccountById(token.account_id));
    return token && account ? { token, account } : null;
  }

  async findApiKeyByHash(hash: string): Promise<ApiKey | null> {
    const id = this.apiKeysByHash.get(hash);
    const row = id ? this.apiKeys.get(id) : undefined;
    if (!row || row.revoked_at) return null;
    if (row.org_id) {
      const member = await this.getOrgMembership(row.org_id, row.account_id);
      if (!member || member.role === "auditor") return null;
    }
    return clone(row);
  }

  async setApiKeyLimits(id: string, rpm: number | null, tpm: number | null): Promise<ApiKey | null> {
    const row = this.apiKeys.get(id);
    if (!row) return null;
    row.rpm = rpm;
    row.tpm = tpm;
    return clone(row);
  }

  async revokeApiKey(id: string, accountId: string, now: number): Promise<boolean> {
    const row = this.apiKeys.get(id);
    if (!row || row.account_id !== accountId || row.revoked_at !== null) return false;
    row.revoked_at = now;
    return true;
  }

  async revokeOldKeysNamed(name: string, before: number, now: number): Promise<number> {
    const old = [...this.apiKeys.values()].filter((key) => key.name === name && key.created_at < before && key.revoked_at === null);
    for (const key of old) key.revoked_at = now;
    return old.length;
  }

  async retireHostToken(id: string, now: number): Promise<boolean> {
    const token = this.hostTokens.get(id);
    if (!token || !token.name || token.org_id || token.revoked_at !== null) return false;
    if ([...this.hosts.values()].some((host) => host.account_id === token.account_id && host.token_id === id && (host.revoked_at ?? null) === null)) return false;
    token.revoked_at = now;
    return true;
  }

  async createHostToken(row: Omit<HostToken, "revoked_at">): Promise<HostToken> {
    const full: HostToken = { ...row, revoked_at: null };
    this.hostTokens.set(full.id, full);
    this.hostTokensByHash.set(full.token_hash, full.id);
    return clone(full);
  }

  async listHostTokens(accountId: string): Promise<HostToken[]> {
    return [...this.hostTokens.values()].filter((k) => k.account_id === accountId).sort(newestFirst).map(clone);
  }

  async findHostTokenByHash(hash: string): Promise<HostToken | null> {
    const id = this.hostTokensByHash.get(hash);
    const row = id ? this.hostTokens.get(id) : undefined;
    if (!row || row.revoked_at) return null;
    return clone(row);
  }

  async revokeHostToken(id: string, accountId: string, now: number): Promise<boolean> {
    const row = this.hostTokens.get(id);
    if (!row || row.account_id !== accountId || row.revoked_at !== null) return false;
    row.revoked_at = now;
    return true;
  }

  async upsertHost(row: Host): Promise<Host> {
    const existing = this.hosts.get(row.id);
    if (existing && (existing.account_id !== row.account_id || (existing.revoked_at ?? null) !== null)) return clone(existing);
    const normalized: Host = {
      ...row,
      hardware_json: row.hardware_json ?? null,
      arch: row.arch ?? null,
      sign_pubkey: existing?.sign_pubkey ?? row.sign_pubkey ?? null,
      seal_pubkey: existing?.seal_pubkey ?? row.seal_pubkey ?? null,
      trust_level: row.trust_level ?? "none",
      sell_idle: row.sell_idle ?? existing?.sell_idle ?? 0,
      max_concurrency: row.max_concurrency ?? 1,
      ttft_ewma_ms: existing ? (existing.ttft_ewma_ms ?? null) : (row.ttft_ewma_ms ?? null),
      tps_ewma: existing ? (existing.tps_ewma ?? null) : (row.tps_ewma ?? null),
      reputation: existing ? (existing.reputation ?? REPUTATION_START) : (row.reputation ?? REPUTATION_START),
      probation: existing ? (existing.probation ?? 1) : (row.probation ?? 1),
      quarantined: existing ? (existing.quarantined ?? 0) : (row.quarantined ?? 0),
      canary_passes: existing ? (existing.canary_passes ?? 0) : (row.canary_passes ?? 0),
      success_count: existing ? (existing.success_count ?? 0) : (row.success_count ?? 0),
      revoked_at: existing ? (existing.revoked_at ?? null) : (row.revoked_at ?? null),
      prev_sign_pubkey: existing ? (existing.prev_sign_pubkey ?? null) : (row.prev_sign_pubkey ?? null),
      prev_seal_pubkey: existing ? (existing.prev_seal_pubkey ?? null) : (row.prev_seal_pubkey ?? null),
      prev_key_valid_until: existing ? (existing.prev_key_valid_until ?? null) : (row.prev_key_valid_until ?? null),
      org_id: row.org_id ?? existing?.org_id ?? null,
      edr_provider: row.edr_provider ?? null,
      edr_device_id: row.edr_device_id ?? null,
      edr_score: existing ? (existing.edr_score ?? null) : (row.edr_score ?? null),
      edr_verified_at: existing ? (existing.edr_verified_at ?? null) : (row.edr_verified_at ?? null),
      unverifiable: existing ? (existing.unverifiable ?? 0) : (row.unverifiable ?? 0),
      resident_models_json: row.resident_models_json ?? null,
      country_code: row.country_code ?? existing?.country_code ?? null,
      called: existing?.called ?? null,
      library_rev: existing ? (existing.library_rev ?? null) : null,
      token_id: existing?.token_id ?? null,
      paused_at: existing ? (existing.paused_at ?? null) : (row.paused_at ?? null),
      paused_reason: existing?.paused_reason ?? null,
      paused_until: existing?.paused_until ?? null,
      created_at: existing?.created_at ?? row.created_at,
    };
    this.hosts.set(normalized.id, normalized);
    return clone(normalized);
  }

  async setHostFields(id: string, fields: HostFields, now: number): Promise<Host | null> {
    const row = this.hosts.get(id);
    if (!row || (row.revoked_at ?? null) !== null) return null;
    for (const name of HOST_FIELDS) if (fields[name] !== undefined) Object.assign(row, { [name]: fields[name] });
    row.updated_at = now;
    return clone(row);
  }

  async revokeHost(id: string, accountId: string, now: number): Promise<boolean> {
    const row = this.hosts.get(id);
    if (!row || row.account_id !== accountId || (row.revoked_at ?? null) !== null) return false;
    row.revoked_at = now;
    row.last_heartbeat_at = null;
    row.prev_sign_pubkey = null;
    row.prev_seal_pubkey = null;
    row.prev_key_valid_until = null;
    row.updated_at = now;
    const token = row.token_id ? this.hostTokens.get(row.token_id) : undefined;
    const shared = [...this.hosts.values()].some((host) => host.account_id === accountId && host.token_id === row.token_id && (host.revoked_at ?? null) === null);
    if (token && token.account_id === accountId && !token.org_id && token.revoked_at === null && !shared) token.revoked_at = now;
    for (const [key, link] of this.poolHosts) if (link.host_id === id) this.poolHosts.delete(key);
    return true;
  }

  async rotateHostKeys(
    hostId: string,
    next: { sign_pubkey: string; seal_pubkey: string },
    now: number,
    graceMs: number,
  ): Promise<Host | null> {
    const row = this.hosts.get(hostId);
    if (!row) return null;
    row.prev_sign_pubkey = row.sign_pubkey ?? null;
    row.prev_seal_pubkey = row.seal_pubkey ?? null;
    row.prev_key_valid_until = now + graceMs;
    row.sign_pubkey = next.sign_pubkey;
    row.seal_pubkey = next.seal_pubkey;
    row.updated_at = now;
    return clone(row);
  }

  private hostSpeedRows = new Map<string, { host_id: string; model: string; audience: SpeedAudience; tokens: number; ms: number; first_ms: number | null }>();
  private hostAskers = new Map<string, number>();
  private upkeepMarks = new Map<string, UpkeepMark>();
  private receiptParts = new Map<string, ChainReceiptPart>();

  private speedRow(job: Job) {
    const probed = [...this.shadowJobs.values()].some((test) => test.probe_job_id === job.id);
    const audience: SpeedAudience = ((job.billable ?? 1) === 1 && job.org_id == null) || probed ? "public" : "private";
    const key = `${job.host_id}\u0000${job.model}\u0000${audience}`;
    const row = this.hostSpeedRows.get(key) ?? { host_id: job.host_id!, model: job.model, audience, tokens: 0, ms: 0, first_ms: null };
    this.hostSpeedRows.set(key, row);
    return row;
  }

  async recordSpeed(jobId: string, tokens: number): Promise<void> {
    const job = this.jobs.get(jobId);
    if (!job || job.status !== "completed" || (job.kind ?? "chat") !== "chat" || job.host_id == null || job.started_at == null || job.completed_at == null || job.earlier_parts != null) return;
    const row = this.speedRow(job);
    row.tokens = row.tokens * SPEED_MEMORY + tokens;
    row.ms = row.ms * SPEED_MEMORY + Math.max(1, job.completed_at - job.started_at);
  }

  async recordFirstWords(jobId: string, now: number): Promise<void> {
    const job = this.jobs.get(jobId);
    if (!job || job.host_id == null || job.started_at == null) return;
    const row = this.speedRow(job);
    const waited = Math.min(FIRST_WORDS_MOST_MS, Math.max(0, now - job.started_at));
    row.first_ms = waited * FIRST_WORDS_WEIGHT + (row.first_ms ?? waited) * (1 - FIRST_WORDS_WEIGHT);
  }

  async hostSpeeds(audience: SpeedAudience, only?: { model: string; hostIds: readonly string[] }): Promise<HostSpeed[]> {
    return [...this.hostSpeedRows.values()]
      .filter((row) => row.audience === audience && (!only || (row.model === only.model && only.hostIds.includes(row.host_id))))
      .map((row) => ({ host_id: row.host_id, model: row.model, tps: row.ms > 0 ? (row.tokens * 1000) / row.ms : null, first_ms: row.first_ms }));
  }

  async firstAnswerToday(hostId: string, accountId: string, day: number): Promise<boolean> {
    const key = `${hostId}\u0000${accountId}\u0000${day}`;
    if (this.hostAskers.has(key)) return false;
    this.hostAskers.set(key, day);
    return true;
  }

  async purgeHostAskers(beforeDay: number): Promise<void> {
    for (const [key, day] of this.hostAskers) if (day < beforeDay) this.hostAskers.delete(key);
  }

  async applyHostEvent(hostId: string, event: ReputationEvent, opts: { confirmed?: boolean }, now: number): Promise<{ host: Host; quarantinedNow: boolean } | null> {
    const row = this.hosts.get(hostId);
    if (!row) return null;
    const next = applyEvent(row, event, { ageMs: now - row.created_at, confirmed: event === "mismatch" && opts.confirmed === true });
    const quarantinedNow = (row.quarantined ?? 0) !== 1 && next.quarantined === 1;
    Object.assign(row, next, { updated_at: now });
    return { host: clone(row), quarantinedNow };
  }

  async listHostsDueForTest(onlineSince: number, testedSince: number, limit: number): Promise<Host[]> {
    const last = new Map<string, number>();
    for (const test of this.shadowJobs.values()) last.set(test.host_id, Math.max(last.get(test.host_id) ?? 0, test.created_at));
    return [...this.hosts.values()]
      .filter(
        (h) =>
          h.revoked_at == null &&
          (h.quarantined ?? 0) !== 1 &&
          (h.last_heartbeat_at ?? 0) >= onlineSince &&
          ((h.unverifiable ?? 0) === 1 || ((h.probation ?? 1) === 1 && ((h.sell_idle ?? 0) === 1 || this.verifiers.has(h.id)))) &&
          !((last.get(h.id) ?? Number.NEGATIVE_INFINITY) > testedSince),
      )
      .sort((a, b) => (last.get(a.id) ?? -1) - (last.get(b.id) ?? -1) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(0, Math.max(0, limit))
      .map(clone);
  }

  async countCheckerAccounts(model: string, onlineSince: number): Promise<number> {
    const accounts = new Set<string>();
    const needle = JSON.stringify(model);
    for (const checker of this.verifiers.values()) {
      const h = this.hosts.get(checker.host_id);
      if (!h || h.revoked_at != null || (h.quarantined ?? 0) === 1 || (h.probation ?? 1) !== 0 || (h.unverifiable ?? 0) === 1) continue;
      if ((h.last_heartbeat_at ?? 0) >= onlineSince && h.models_json.includes(needle)) accounts.add(checker.account_id);
    }
    return accounts.size;
  }

  async updateHostReputation(
    hostId: string,
    patch: Partial<Pick<Host, "reputation" | "probation" | "quarantined" | "canary_passes" | "success_count">>,
    now: number,
  ): Promise<Host | null> {
    const row = this.hosts.get(hostId);
    if (!row) return null;
    if (patch.reputation !== undefined) row.reputation = patch.reputation;
    if (patch.probation !== undefined) row.probation = patch.probation;
    if (patch.quarantined !== undefined) row.quarantined = patch.quarantined;
    if (patch.canary_passes !== undefined) row.canary_passes = patch.canary_passes;
    if (patch.success_count !== undefined) row.success_count = patch.success_count;
    row.updated_at = now;
    return clone(row);
  }

  async updateHostEdr(
    hostId: string,
    patch: Partial<Pick<Host, "edr_score" | "edr_verified_at" | "trust_level">>,
    now: number,
  ): Promise<Host | null> {
    const row = this.hosts.get(hostId);
    if (!row) return null;
    if (patch.edr_score !== undefined) row.edr_score = patch.edr_score;
    if (patch.edr_verified_at !== undefined) row.edr_verified_at = patch.edr_verified_at;
    if (patch.trust_level !== undefined) row.trust_level = patch.trust_level;
    row.updated_at = now;
    return clone(row);
  }

  async getHost(id: string): Promise<Host | null> {
    const row = this.hosts.get(id);
    return row ? clone(row) : null;
  }

  async listHosts(accountId?: string): Promise<Host[]> {
    return [...this.hosts.values()].filter((h) => !accountId || h.account_id === accountId).sort(newestFirst).map(clone);
  }

  async countLiveHosts(accountId: string): Promise<number> {
    return [...this.hosts.values()].filter((h) => h.account_id === accountId && h.revoked_at == null).length;
  }

  async heartbeat(hostId: string, now: number, modelsJson?: string, residentModelsJson?: string, pause?: Pause | null, countryCode?: string | null): Promise<Host | null> {
    const row = this.hosts.get(hostId);
    if (!row || (row.revoked_at ?? null) !== null) return null;
    row.last_heartbeat_at = now;
    row.updated_at = now;
    if (pause !== undefined) {
      row.paused_at = pause ? (row.paused_at ?? now) : null;
      row.paused_reason = pause?.reason ?? null;
      row.paused_until = pause?.until ?? null;
    }
    if (modelsJson) row.models_json = modelsJson;
    if (residentModelsJson !== undefined) row.resident_models_json = residentModelsJson;
    if (countryCode) row.country_code = countryCode;
    return clone(row);
  }

  async createPoolJob(row: Job, most: number): Promise<Job | null> {
    const asking = new Map<string, number>();
    for (const job of this.jobs.values()) if (job.pool_id === row.pool_id && ["queued", "leased", "running"].includes(job.status)) asking.set(job.buyer_account_id, (asking.get(job.buyer_account_id) ?? 0) + 1);
    return poolHasRoom(asking, row.buyer_account_id, most) ? this.createJob(row) : null;
  }

  async createHeldJob(row: Job, hold: LedgerEntry, limit: HoldLimit): Promise<Job | null> {
    const held = limit.kind === "month" ? this.holdIfMonthlyCap(hold, limit.adds, limit.from, limit.to) : this.holdIfBalance(hold, limit.least, limit.reasons);
    return held ? this.createJob(row) : null;
  }

  async createJob(row: Job): Promise<Job> {
    const full: Job = {
      ...row,
      pool_id: row.pool_id ?? null,
      billable: row.billable ?? 1,
      assigned_host_id: row.assigned_host_id ?? null,
      org_id: row.org_id ?? null,
      unverifiable: row.unverifiable ?? 0,
      logprobs_blob_key: row.logprobs_blob_key ?? null,
      logprobs_blob: row.logprobs_blob ?? null,
      verify_status: row.verify_status ?? null,
      verify_mismatch_count: row.verify_mismatch_count ?? 0,
      commitment: row.commitment ?? null,
      kind: row.kind ?? "chat",
      media_units: row.media_units ?? null,
      ask_price: row.ask_price ?? null,
      erase_at: row.erase_at ?? null,
      started_at: row.started_at ?? null,
      key_id: row.key_id ?? null,
    };
    this.jobs.set(full.id, { ...full });
    return clone(full);
  }

  async getJob(id: string): Promise<Job | null> {
    const row = this.jobs.get(id);
    return row ? clone(row) : null;
  }

  async latestPublicQuestion(): Promise<PublicQuestion | null> {
    const [latest] = [...this.jobs.values()].filter((job) => job.status === "completed" && (job.billable ?? 1) === 1 && !job.org_id).sort(newestFirst);
    return latest ? { status: latest.status, model: latest.model, created_at: latest.created_at, completed_at: latest.completed_at, host_id: latest.host_id } : null;
  }

  async listJobsByIds(ids: readonly string[]): Promise<Job[]> {
    const out: Job[] = [];
    const seen = new Set<string>();
    for (const id of ids) {
      if (seen.has(id)) continue;
      seen.add(id);
      const row = this.jobs.get(id);
      if (row) out.push(clone(row));
    }
    return out;
  }

  private mayTake(j: Job, host: Host): boolean {
    if (host.revoked_at != null) return false;
    if (j.org_id != null) {
      const owner = this.orgMembers.get(`${j.org_id}\u0000${host.account_id}`);
      const known = this.orgModels.has(`${j.org_id}\u0000${j.model}`) && this.orgMembers.has(`${j.org_id}\u0000${j.buyer_account_id}`);
      if (host.org_id !== j.org_id || !owner || owner.role === "auditor" || !known) return false;
    }
    if (j.pool_id != null) return this.poolHosts.has(`${j.pool_id}\u0000${host.id}`);
    if ((j.billable ?? 1) === 0) return j.org_id != null || host.account_id === j.buyer_account_id || [...this.shadowJobs.values()].some((s) => s.probe_job_id === j.id);
    return (host.quarantined ?? 0) !== 1 && (host.unverifiable ?? 0) !== 1 && (j.org_id != null || ((host.sell_idle ?? 0) === 1 && host.account_id !== j.buyer_account_id));
  }

  async hostsThatMayTake(jobId: string, ids: readonly string[] | null, heardSince: number): Promise<Host[]> {
    const job = this.jobs.get(jobId);
    if (!job) return [];
    const hosts = ids ? [...new Set(ids)].flatMap((id) => this.hosts.get(id) ?? []) : [...this.hosts.values()];
    return hosts.filter((host) => (host.last_heartbeat_at ?? 0) >= heardSince && this.mayTake(job, host)).map(clone);
  }

  async leaseNextJob(hostId: string, now: number, leaseMs: number, offlineAfterMs: number): Promise<Job | null> {
    const host = this.hosts.get(hostId);
    if (!host || !host.last_heartbeat_at || now - host.last_heartbeat_at > offlineAfterMs) return null;
    const inFlight = [...this.jobs.values()].filter(
      (j) => j.host_id === hostId && (j.status === "leased" || j.status === "running"),
    ).length;
    if (inFlight >= (host.max_concurrency ?? 1)) return null;
    const queued = [...this.jobs.values()]
      .filter((j) => j.status === "queued")
      .sort((a, b) => Number(standsBack(a, now)) - Number(standsBack(b, now)) || oldestFirst(a, b));
    let advertised: string[] = [];
    try {
      advertised = JSON.parse(host.models_json) as string[];
    } catch {
      advertised = [];
    }
    const canServe = (j: Job): boolean =>
      (j.assigned_host_id == null ? j.org_id == null : j.assigned_host_id === hostId) && this.mayTake(j, host);
    const job = queued.find((j) => modelsMatch(advertised, j.model) && canServe(j));
    if (!job) return null;
    job.status = "leased";
    job.host_id = hostId;
    job.attempt = (job.attempt ?? 0) + 1;
    job.lease_expires_at = now + leaseMs;
    job.updated_at = now;
    job.started_at = now;
    return clone(job);
  }

  async updateJob(id: string, patch: JobPatch, now: number, expected?: JobUpdateGuard): Promise<Job | null> {
    const row = this.jobs.get(id);
    if (!row) return null;
    if (expected && "heldBy" in expected && (row.host_id !== expected.heldBy || (row.status !== "leased" && row.status !== "running"))) return null;
    if (expected && "waitingFor" in expected && (row.assigned_host_id !== expected.waitingFor || row.status !== "queued")) return null;
    if (expected && "unfinished" in expected && (row.status === "completed" || row.status === "expired" || (row.status === "failed" && row.gross_microusd != null))) return null;
    Object.assign(row, Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined)), { updated_at: now });
    return clone(row);
  }

  async expireStaleJobs(now: number): Promise<number> {
    let n = 0;
    const probeIds = new Set([...this.shadowJobs.values()].map((s) => s.probe_job_id).filter(Boolean));
    for (const job of this.jobs.values()) {
      if (probeIds.has(job.id)) continue;
      if ((job.status === "leased" || (job.status === "running" && job.stream === 0)) && job.lease_expires_at && job.lease_expires_at < now) {
        job.status = "queued";
        job.host_id = null;
        job.lease_expires_at = null;
        job.error = null;
        job.updated_at = now;
        job.completed_at = null;
        n++;
      }
    }
    return n;
  }

  async hostLeft(hostId: string, now: number): Promise<void> {
    const row = this.hosts.get(hostId);
    if (row?.last_heartbeat_at != null) row.last_heartbeat_at = Math.min(row.last_heartbeat_at, now - OFFLINE_AFTER_MS - 1);
  }

  async renewLease(jobId: string, heldBy: string, until: number): Promise<void> {
    const job = this.jobs.get(jobId);
    if (job?.status === "running" && job.host_id === heldBy) job.lease_expires_at = Math.max(job.lease_expires_at ?? 0, until);
  }

  async jobsHeldBy(hostId: string): Promise<Job[]> {
    return [...this.jobs.values()].filter((job) => job.host_id === hostId && (job.status === "leased" || job.status === "running")).map(clone);
  }

  async renewHostLeases(hostId: string, now: number, leaseMs: number, holding?: readonly string[]): Promise<number> {
    let n = 0;
    for (const job of this.jobs.values()) {
      const live = (job.lease_expires_at == null || job.lease_expires_at >= now) && (!holding || holding.includes(job.id));
      if (job.host_id === hostId && (job.status === "leased" || job.status === "running") && live) {
        job.lease_expires_at = now + leaseMs;
        job.updated_at = now;
        n++;
      }
    }
    return n;
  }

  async failJobIfOpen(id: string, error: string, now: number): Promise<Job | null> {
    const job = this.jobs.get(id);
    if (!job || (job.status !== "queued" && job.status !== "leased" && job.status !== "running")) return null;
    job.status = "failed";
    job.error = error;
    job.completed_at = now;
    job.lease_expires_at = null;
    job.updated_at = now;
    return { ...job };
  }

  async listStaleJobs(cuts: StaleJobCuts, limit: number): Promise<Job[]> {
    const media = (j: Job) => j.kind === "image" || j.kind === "speech" || j.kind === "video" || j.kind === "stt";
    return [...this.jobs.values()]
      .filter((j) => (j.status === "queued" || j.status === "leased" || j.status === "running") && j.created_at < cuts.waited)
      .filter((j) => !(media(j) && j.status === "queued" && j.created_at > cuts.mediaQueued))
      .filter((j) => (j.status === "queued" && j.updated_at < cuts.waited) || (j.lease_expires_at != null && j.lease_expires_at < (j.status === "running" ? cuts.silent : cuts.now)) || j.created_at < (media(j) ? cuts.mediaTooOld : cuts.tooOld))
      .sort(oldestFirst)
      .slice(0, limit)
      .map((j) => ({ ...j }));
  }

  async releaseFailedHold(jobId: string, now: number): Promise<boolean> {
    const job = this.jobs.get(jobId);
    if (!job || job.status !== "failed") return false;
    if (job.gross_microusd == null) job.gross_microusd = 0;
    const reserved = this.ledgerByKey.get(`job:${jobId}:reserve`);
    if (!reserved) return false;
    return this.insertLedger({
      id: randomId(),
      account_id: reserved.account_id,
      amount_microusd: -reserved.amount_microusd,
      reason: "release",
      job_id: jobId,
      idempotency_key: `job:${jobId}:release`,
      created_at: now,
      note: null,
    });
  }

  async listFailedJobsHolding(failedBefore: number, limit: number): Promise<string[]> {
    return [...this.jobs.values()]
      .filter((j) => j.status === "failed" && (j.billable ?? 1) === 1 && j.gross_microusd == null && j.updated_at < failedBefore)
      .sort((a, b) => a.updated_at - b.updated_at)
      .slice(0, limit)
      .map((j) => j.id);
  }

  private addLedger(row: LedgerEntry): boolean {
    if (this.ledgerByKey.has(row.idempotency_key)) return false;
    const full = { ...row, note: row.note ?? null };
    this.ledger.push(full);
    this.ledgerByKey.set(full.idempotency_key, full);
    return true;
  }

  async takeBackEarnings(rows: readonly EarningTakenBack[]): Promise<{ taken: Set<string>; refunded: Set<string> }> {
    const taken = new Set(rows.filter((row) => this.addLedger(row.forfeit)).map((row) => row.held_id));
    const canceled = (row: EarningTakenBack) => {
      const entry = this.ledgerByKey.get(row.forfeit.idempotency_key);
      return entry?.reason === HOST_FORFEIT_REASON && entry.amount_microusd < 0;
    };
    const refunded = new Set(rows.filter((row) => row.refund && canceled(row) && this.addLedger(row.refund)).map((row) => row.held_id));
    for (const id of new Set(rows.flatMap((row) => row.refund?.job_id ?? []))) {
      const job = this.jobs.get(id);
      const back = this.ledger.filter((entry) => entry.idempotency_key.startsWith(`job:${id}:refund`) && entry.idempotency_key !== `job:${id}:refund:recount`).reduce((sum, entry) => sum + entry.amount_microusd, 0);
      if (job) job.refunded_microusd = Math.min(job.gross_microusd ?? 0, back);
    }
    return { taken, refunded };
  }

  async releaseEarnings(rows: readonly EarningReleased[]): Promise<Set<string>> {
    const wanted = new Map<string, number>();
    for (const { out } of rows) wanted.set(out.account_id, (wanted.get(out.account_id) ?? 0) - out.amount_microusd);
    const reasons = new Set<string>(HOST_HELD_LEDGER_REASONS);
    const left = new Map([...wanted.keys()].map((id) => [id, this.ledger.filter((entry) => entry.account_id === id && reasons.has(entry.reason)).reduce((sum, entry) => sum + entry.amount_microusd, 0)]));
    for (const { out, into } of rows) if (left.get(out.account_id)! <= 0 && !this.ledgerByKey.has(out.idempotency_key)) this.addLedger({ ...into, amount_microusd: 0, reason: HOST_FORFEIT_REASON });
    const covered = new Set([...wanted].filter(([id, total]) => left.get(id)! >= total).map(([id]) => id));
    for (const { out, into } of rows) if (covered.has(out.account_id) && !this.ledgerByKey.has(into.idempotency_key)) this.addLedger(out);
    return new Set(
      rows
        .filter(({ out, into }) => {
          const debit = this.ledgerByKey.get(out.idempotency_key);
          return debit !== undefined && this.addLedger({ ...into, account_id: debit.account_id, job_id: debit.job_id, amount_microusd: -debit.amount_microusd });
        })
        .map((row) => row.held_id),
    );
  }

  async settleLedger(jobId: string, rows: LedgerEntry[], gross: number, now: number, work: PoolWorkNote | null = null): Promise<void> {
    if (work && this.jobs.get(jobId)?.gross_microusd == null) await this.notePoolWork(work.host_id, work.day);
    for (const row of rows) this.addLedger(row);
    const job = this.jobs.get(jobId);
    if (job) Object.assign(job, { gross_microusd: gross, updated_at: now });
  }

  async hostIdsWithRoom(ids: readonly string[] | null, heardSince: number): Promise<string[]> {
    const busy = new Map((await this.hostRoutingLoad()).map((row) => [row.host_id, row.in_flight]));
    const asked = ids ? new Set(ids) : null;
    return [...this.hosts.values()]
      .filter((host) => (!asked || asked.has(host.id)) && (host.last_heartbeat_at ?? 0) >= heardSince && host.paused_at == null && host.revoked_at == null)
      .filter((host) => (busy.get(host.id) ?? 0) < Math.max(1, Math.floor(host.max_concurrency ?? 1)))
      .map((host) => host.id);
  }

  async eraseDueWords(now: number, limit: number): Promise<number> {
    const due = [...this.jobs.values()]
      .filter((job) => job.erase_at != null && job.erase_at <= now && (job.status === "completed" || job.status === "failed"))
      .sort((a, b) => a.erase_at! - b.erase_at!)
      .slice(0, limit);
    for (const job of due) Object.assign(job, { request_json: '{"purged":true}', result_json: null, logprobs_blob: null, erase_at: null });
    return due.length;
  }

  async purgeJobs(scrubBefore: number, deleteBefore: number, limit: number): Promise<{ scrubbed: number; deleted: number; more: boolean }> {
    const total = { scrubbed: 0, deleted: 0, more: false };
    for (const status of ["completed", "failed"] as const) {
      const ended = [...this.jobs.values()].filter((job) => job.status === status).sort(oldestFirst);
      const doomed = ended.filter((job) => job.created_at < deleteBefore).slice(0, limit);
      for (const job of doomed) {
        for (const [id, check] of this.verifyJobs) if (check.job_id === job.id) this.verifyJobs.delete(id);
        for (const [id, test] of this.shadowJobs) if (test.source_job_id === job.id) this.shadowJobs.delete(id);
        this.jobs.delete(job.id);
      }
      const worded = ended
        .filter((job) => job.created_at >= deleteBefore && job.created_at < scrubBefore)
        .filter((job) => job.request_json !== '{"purged":true}' || job.result_json != null || job.logprobs_blob != null)
        .slice(0, limit);
      for (const job of worded) Object.assign(job, { request_json: '{"purged":true}', result_json: null, logprobs_blob: null });
      total.deleted += doomed.length;
      total.scrubbed += worded.length;
      total.more ||= doomed.length === limit || worded.length === limit;
    }
    return total;
  }

  async hostRoutingLoad(ids?: readonly string[]): Promise<HostRoutingLoad[]> {
    const asked = ids ? new Set(ids) : null;
    const load = new Map<string, { in_flight: number; held: number; last_assigned_at: number | null }>();
    const ensure = (id: string) => {
      let entry = load.get(id);
      if (!entry) {
        entry = { in_flight: 0, held: 0, last_assigned_at: null };
        load.set(id, entry);
      }
      return entry;
    };
    for (const job of this.jobs.values()) {
      if ((job.status === "leased" || job.status === "running") && job.host_id) {
        ensure(job.host_id).in_flight++;
        ensure(job.host_id).held++;
      } else if (job.status === "queued" && job.assigned_host_id) {
        ensure(job.assigned_host_id).in_flight++;
      }
      if (job.assigned_host_id) {
        const entry = ensure(job.assigned_host_id);
        if (entry.last_assigned_at == null || job.created_at > entry.last_assigned_at) {
          entry.last_assigned_at = job.created_at;
        }
      }
    }
    return [...load.entries()].filter(([host_id]) => !asked || asked.has(host_id)).map(([host_id, v]) => ({ host_id, in_flight: v.in_flight, held: v.held, last_assigned_at: v.last_assigned_at }));
  }

  async queueDepth(model: string): Promise<number> {
    const probeIds = new Set([...this.shadowJobs.values()].map((s) => s.probe_job_id).filter(Boolean));
    let n = 0;
    for (const job of this.jobs.values()) {
      if (probeIds.has(job.id)) continue;
      if (job.model === model && (job.billable ?? 1) === 1 && (job.status === "queued" || job.status === "leased" || job.status === "running")) n++;
    }
    return n;
  }

  async listJobsForAccount(accountId: string, since: number, limit: number, before?: Place): Promise<QuestionLine[]> {
    return [...this.jobs.values()]
      .filter((job) => job.buyer_account_id === accountId && job.created_at >= since && isBefore({ at: job.created_at, id: job.id }, before))
      .sort(newestFirst)
      .slice(0, Math.max(0, limit))
      .map(({ id, model, status, prompt_tokens, completion_tokens, gross_microusd, refunded_microusd, created_at, completed_at, pool_id, host_id, kind, media_units }) => ({ id, model, status, prompt_tokens, completion_tokens, gross_microusd, refunded_microusd: refunded_microusd ?? 0, created_at, completed_at, pool_id: pool_id ?? null, host_id, kind: kind ?? "chat", media_units: media_units ?? null }));
  }

  async createShadowJob(row: ShadowJob): Promise<ShadowJob> {
    const full: ShadowJob = {
      ...row,
      verdict: row.verdict ?? null,
      resolved_at: row.resolved_at ?? null,
      probe_job_id: row.probe_job_id ?? null,
      expected: row.expected ?? null,
      channel_key: row.channel_key ?? null,
      request_json: row.request_json ?? null,
    };
    this.shadowJobs.set(full.id, full);
    return clone(full);
  }

  async getShadowJob(id: string): Promise<ShadowJob | null> {
    const row = this.shadowJobs.get(id);
    return row ? clone(row) : null;
  }

  async getShadowJobByProbeJob(jobId: string): Promise<ShadowJob | null> {
    for (const row of this.shadowJobs.values()) if (row.probe_job_id === jobId) return clone(row);
    return null;
  }

  async resolveShadowJob(id: string, verdict: ShadowVerdict, now: number): Promise<ShadowJob | null> {
    const row = this.shadowJobs.get(id);
    if (!row || row.verdict != null) return null;
    row.verdict = verdict;
    row.resolved_at = now;
    return clone(row);
  }

  async listShadowJobsForHost(hostId: string, limit: number): Promise<ShadowJob[]> {
    return [...this.shadowJobs.values()]
      .filter((s) => s.host_id === hostId)
      .sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0))
      .slice(0, Math.max(0, limit))
      .map(clone);
  }

  private hostStatsKey(hostId: string, model: string, day: number): string {
    return `${hostId}\0${model}\0${day}`;
  }

  async upkeepMark(name: string): Promise<UpkeepMark> {
    return { ...(this.upkeepMarks.get(name) ?? { at: 0, id: "" }) };
  }

  async listFinishedAnswers(after: UpkeepMark, before: number, limit: number): Promise<FinishedAnswer[]> {
    return [...this.jobs.values()]
      .filter((job) => job.status === "completed" && job.host_id != null && (job.billable ?? 1) === 1 && job.org_id == null && !job.earlier_parts && (job.kind ?? "chat") === "chat")
      .filter((job) => job.created_at < before && isAfter(job, after))
      .sort(oldestFirst)
      .slice(0, limit)
      .map(clone);
  }

  async addHostStats(rows: HostStatsDaily[], name: string, from: UpkeepMark, to: UpkeepMark): Promise<boolean> {
    const mark = this.upkeepMarks.get(name) ?? { at: 0, id: "" };
    if (mark.at !== from.at || mark.id !== from.id) return false;
    this.upkeepMarks.set(name, { ...to });
    for (const row of rows) {
      const key = this.hostStatsKey(row.host_id, row.model, row.day);
      const held = this.hostStatsDaily.get(key);
      if (!held) {
        this.hostStatsDaily.set(key, { ...row });
        continue;
      }
      for (const field of ["n_jobs", "length_sum", "length_sum_sq", "refusal_n", "json_fail_n", "json_checked_n", "logprob_sum", "logprob_n"] as const) held[field] += row[field];
      held.updated_at = row.updated_at;
    }
    return true;
  }

  async countHostTests(day: number, until: number, now: number): Promise<void> {
    const counts = new Map<string, HostStatsDaily>();
    for (const test of this.shadowJobs.values()) {
      if (test.created_at < day || test.created_at >= until || (test.verdict !== "pass" && test.verdict !== "mismatch")) continue;
      const model = (this.jobs.get(test.probe_job_id ?? "") ?? this.jobs.get(test.source_job_id))?.model ?? "_canary";
      const key = this.hostStatsKey(test.host_id, model, day);
      const row = counts.get(key) ?? { host_id: test.host_id, model, day, n_jobs: 0, length_sum: 0, length_sum_sq: 0, refusal_n: 0, json_fail_n: 0, json_checked_n: 0, logprob_sum: 0, logprob_n: 0, canary_n: 0, canary_mismatch_n: 0, penalized: 0, updated_at: now };
      row.canary_n += 1;
      if (test.verdict === "mismatch") row.canary_mismatch_n += 1;
      counts.set(key, row);
    }
    for (const [key, row] of counts) {
      const held = this.hostStatsDaily.get(key);
      this.hostStatsDaily.set(key, held ? { ...held, canary_n: row.canary_n, canary_mismatch_n: row.canary_mismatch_n, updated_at: now } : row);
    }
  }

  async listHostStatsForDay(day: number): Promise<HostStatsDaily[]> {
    return [...this.hostStatsDaily.values()]
      .filter((row) => row.day === day)
      .sort((a, b) => (a.model === b.model ? (a.host_id < b.host_id ? -1 : 1) : a.model < b.model ? -1 : 1))
      .map(clone);
  }

  async claimExtraTest(hostId: string, day: number, most: number, now: number): Promise<boolean> {
    const [row] = [...this.hostStatsDaily.values()].filter((one) => one.host_id === hostId && one.day === day).sort((a, b) => b.penalized - a.penalized || (a.model < b.model ? -1 : 1));
    if (!row || row.penalized >= most) return false;
    row.penalized += 1;
    row.updated_at = now;
    return true;
  }

  async claimUpkeep(due: readonly UpkeepRun[]): Promise<Set<string>> {
    const claimed = due.filter(({ name, period }) => {
      const last = this.upkeepRuns.get(name) ?? -Infinity;
      return period > last || last > period + 5;
    });
    for (const { name, period } of claimed) this.upkeepRuns.set(name, period);
    return new Set(claimed.map(({ name }) => name));
  }

  async claimOfflineNotices({ silentSince, seenSince, toldBefore, now, limit }: { silentSince: number; seenSince: number; toldBefore: number; now: number; limit: number }): Promise<Host[]> {
    const due = [...this.hosts.values()]
      .filter((host) => {
        const owner = this.accounts.get(host.account_id);
        const seen = host.last_heartbeat_at ?? -1;
        return host.revoked_at == null && host.paused_at == null && seen >= seenSince && seen < silentSince && owner != null && (owner.notify_email ?? 1) === 1 && owner.deletion_requested_at == null && (this.offlineNotices.get(host.id) ?? -1) < toldBefore;
      })
      .sort((a, b) => (a.account_id === b.account_id ? (a.id < b.id ? -1 : 1) : a.account_id < b.account_id ? -1 : 1))
      .slice(0, limit);
    for (const host of due) this.offlineNotices.set(host.id, now);
    return due.map(clone);
  }

  async releaseOfflineNotices(hostIds: readonly string[]): Promise<void> {
    for (const id of hostIds) if (this.offlineNotices.has(id)) this.offlineNotices.set(id, 0);
  }

  async purgeUpkeep(demandBefore: number, statsBefore: number, poolUseBefore: number, turnedAwayBefore: number): Promise<void> {
    for (const [key, row] of this.modelDemand) if (row.hour < demandBefore) this.modelDemand.delete(key);
    for (const [key, row] of this.turnedAway) if (row.hour < turnedAwayBefore) this.turnedAway.delete(key);
    for (const [key, row] of this.hostStatsDaily) if (row.day < statsBefore) this.hostStatsDaily.delete(key);
    this.poolUsage = this.poolUsage.filter((row) => row.created_at >= poolUseBefore);
  }

  async purgeHostChallenges(before: number, limit: number): Promise<number> {
    const old = [...this.hostChallenges.values()].slice(0, limit).filter((row) => row.issued_at < before);
    for (const row of old) this.hostChallenges.delete(row.id);
    return old.length;
  }

  async getHostStatsDaily(hostId: string, model: string, day: number): Promise<HostStatsDaily | null> {
    const row = this.hostStatsDaily.get(this.hostStatsKey(hostId, model, day));
    return row ? clone(row) : null;
  }

  async listHostStatsDailyForHost(hostId: string, sinceDay: number): Promise<HostStatsDaily[]> {
    return [...this.hostStatsDaily.values()]
      .filter((r) => r.host_id === hostId && r.day >= sinceDay)
      .sort((a, b) => b.day - a.day || (a.model < b.model ? -1 : a.model > b.model ? 1 : 0))
      .map(clone);
  }

  async listHostStatsDailyForModel(model: string, sinceDay: number): Promise<HostStatsDaily[]> {
    return [...this.hostStatsDaily.values()]
      .filter((r) => r.model === model && r.day >= sinceDay)
      .sort((a, b) => b.day - a.day || (a.host_id < b.host_id ? -1 : a.host_id > b.host_id ? 1 : 0))
      .map(clone);
  }

  async usageForAccount(accountId: string, since: number): Promise<UsageSummary> {
    const summary: UsageSummary = { jobs: 0, prompt_tokens: 0, completion_tokens: 0, spend_microusd: 0 };
    for (const j of this.jobs.values()) {
      if (j.buyer_account_id !== accountId || j.created_at < since || j.status !== "completed") continue;
      summary.jobs += 1;
      summary.prompt_tokens += j.prompt_tokens ?? 0;
      summary.completion_tokens += j.completion_tokens ?? 0;
      summary.spend_microusd += (j.gross_microusd ?? 0) - (j.refunded_microusd ?? 0);
    }
    return summary;
  }

  async usageByDay(accountId: string, since: number, offset: number): Promise<DayUsage[]> {
    const rows = new Map<string, DayUsage>();
    for (const j of this.jobs.values()) {
      if (j.buyer_account_id !== accountId || j.created_at < since || j.status !== "completed") continue;
      const day = Math.floor((j.created_at + offset) / 86_400_000);
      const row = rows.get(`${day} ${j.model}`) ?? { model: j.model, day, jobs: 0, prompt_tokens: 0, completion_tokens: 0, spend_microusd: 0 };
      row.jobs += 1;
      row.prompt_tokens += j.prompt_tokens ?? 0;
      row.completion_tokens += j.completion_tokens ?? 0;
      row.spend_microusd += (j.gross_microusd ?? 0) - (j.refunded_microusd ?? 0);
      rows.set(`${day} ${j.model}`, row);
    }
    return [...rows.values()].sort((a, b) => a.day - b.day || (a.model < b.model ? -1 : 1));
  }

  async hostEarningsForAccount(accountId: string, since: number, limit: number, before?: Place): Promise<HostEarningsSummary> {
    const hostIds = new Set([...this.hosts.values()].filter((h) => h.account_id === accountId).map((h) => h.id));
    const held = this.ledger.filter(
      (e) => e.account_id === accountId && e.reason === HOST_EARN_HELD_REASON && e.amount_microusd > 0,
    );
    const done = (j: Job) => j.completed_at ?? j.updated_at;
    const served = [...this.jobs.values()]
      .filter((j) => j.host_id != null && hostIds.has(j.host_id) && j.status === "completed" && done(j) >= since)
      .sort((a, b) => done(b) - done(a) || (a.id < b.id ? 1 : -1));
    const tokens = (j: Job) => (j.prompt_tokens ?? 0) + (j.completion_tokens ?? 0);
    return {
      totals: {
        jobs: served.length,
        total_tokens: served.reduce((n, j) => n + tokens(j), 0),
        earned_microusd: held.filter((e) => e.created_at >= since).reduce((n, e) => n + e.amount_microusd, 0),
      },
      jobs: served.filter((j) => isBefore({ at: done(j), id: j.id }, before)).slice(0, Math.max(0, limit)).map((j) => ({
        id: j.id,
        host_id: j.host_id!,
        model: j.model,
        completed_at: done(j),
        total_tokens: tokens(j),
        earned_microusd: held.filter((e) => e.job_id === j.id).reduce((n, e) => n + e.amount_microusd, 0),
        pool: j.pool_id != null,
      })),
    };
  }

  async usageForOrg(orgId: string, since: number): Promise<UsageSummary> {
    const members = new Set(
      [...this.orgMembers.values()].filter((m) => m.org_id === orgId).map((m) => m.account_id),
    );
    const summary: UsageSummary = { jobs: 0, prompt_tokens: 0, completion_tokens: 0, spend_microusd: 0 };
    for (const j of this.jobs.values()) {
      if (!members.has(j.buyer_account_id) || j.created_at < since || j.status !== "completed") continue;
      summary.jobs += 1;
      summary.prompt_tokens += j.prompt_tokens ?? 0;
      summary.completion_tokens += j.completion_tokens ?? 0;
      summary.spend_microusd += (j.gross_microusd ?? 0) - (j.refunded_microusd ?? 0);
    }
    return summary;
  }

  async listHostsForOrg(orgId: string): Promise<Host[]> {
    const members = new Set(
      [...this.orgMembers.values()].filter((m) => m.org_id === orgId).map((m) => m.account_id),
    );
    return [...this.hosts.values()]
      .filter((h) => (h.org_id ?? null) === orgId || members.has(h.account_id))
      .sort(newestFirst)
      .map(clone);
  }

  async orgUsageByModel(orgId: string, since: number): Promise<OrgModelUsage[]> {
    const members = new Set([...this.orgMembers.values()].filter((member) => member.org_id === orgId).map((member) => member.account_id));
    const ours = new Set((await this.listHostsForOrg(orgId)).map((host) => host.id));
    const groups = new Map<string, OrgModelUsage>();
    for (const job of this.jobs.values()) {
      if (!members.has(job.buyer_account_id) || job.created_at < since || job.status !== "completed") continue;
      const inside = job.host_id !== null && ours.has(job.host_id);
      const key = `${job.model} ${Number(inside)}`;
      const group = groups.get(key) ?? { model: job.model, inside, jobs: 0, prompt_tokens: 0, completion_tokens: 0, spend_microusd: 0 };
      group.jobs += 1;
      group.prompt_tokens += job.prompt_tokens ?? 0;
      group.completion_tokens += job.completion_tokens ?? 0;
      group.spend_microusd += (job.gross_microusd ?? 0) - (job.refunded_microusd ?? 0);
      groups.set(key, group);
    }
    return [...groups.values()].sort((a, b) => (a.model === b.model ? Number(a.inside) - Number(b.inside) : a.model < b.model ? -1 : 1));
  }

  async channelUsage(since: number): Promise<ChannelUsage[]> {
    const acctChannel = new Map<string, string>();
    const keysByChannel = new Map<string, number>();
    for (const key of this.apiKeys.values()) {
      const channel = key.channel ?? "direct";
      keysByChannel.set(channel, (keysByChannel.get(channel) ?? 0) + 1);
      const current = acctChannel.get(key.account_id);
      if (current === undefined || channel < current) acctChannel.set(key.account_id, channel);
    }

    const agg = new Map<string, Omit<ChannelUsage, "channel" | "keys">>();
    for (const j of this.jobs.values()) {
      if (j.created_at < since || j.status !== "completed") continue;
      const channel = acctChannel.get(j.buyer_account_id);
      if (channel === undefined) continue;
      const row = agg.get(channel) ?? { jobs: 0, prompt_tokens: 0, completion_tokens: 0, spend_microusd: 0 };
      row.jobs += 1;
      row.prompt_tokens += j.prompt_tokens ?? 0;
      row.completion_tokens += j.completion_tokens ?? 0;
      row.spend_microusd += (j.gross_microusd ?? 0) - (j.refunded_microusd ?? 0);
      agg.set(channel, row);
    }

    return [...keysByChannel.entries()]
      .map(([channel, keys]) => {
        const row = agg.get(channel) ?? { jobs: 0, prompt_tokens: 0, completion_tokens: 0, spend_microusd: 0 };
        return { channel, keys, ...row };
      })
      .sort((a, b) => (a.channel < b.channel ? -1 : a.channel > b.channel ? 1 : 0));
  }

  async reliabilityByModel(since: number): Promise<JobReliability[]> {
    const byModel = new Map<string, { completed: number; failed: number }>();
    for (const j of this.jobs.values()) {
      if (j.created_at < since) continue;
      if (j.status !== "completed" && j.status !== "failed") continue;
      if (j.billable !== 1 || j.error?.startsWith(REFUSED) || j.error === "audio_format_unsupported") continue;
      const row = byModel.get(j.model) ?? { completed: 0, failed: 0 };
      if (j.status === "completed") row.completed += 1;
      else row.failed += 1;
      byModel.set(j.model, row);
    }
    return [...byModel.entries()]
      .map(([model, counts]) => ({ model, completed: counts.completed, failed: counts.failed }))
      .sort((a, b) => (a.model < b.model ? -1 : a.model > b.model ? 1 : 0));
  }

  async latencyByModel(since: number): Promise<JobLatency[]> {
    const rows: JobLatencySample[] = [];
    for (const j of this.jobs.values()) {
      if (j.created_at < since) continue;
      if (j.status !== "completed" || j.billable !== 1) continue;
      if (j.completed_at == null) continue;
      const latency = j.completed_at - j.created_at;
      if (latency < 0) continue;
      rows.push({ model: j.model, latency_ms: latency });
    }
    return summarizeLatency(rows);
  }

  async insertLedger(row: LedgerEntry): Promise<boolean> {
    if (this.ledgerByKey.has(row.idempotency_key)) return false;
    const full = { ...row, note: row.note ?? null };
    this.ledger.push(full);
    this.ledgerByKey.set(full.idempotency_key, full);
    return true;
  }

  async insertLedgerIfBalance(row: LedgerEntry, minBalance: number, reasons: readonly string[]): Promise<boolean> {
    return this.holdIfBalance(row, minBalance, reasons);
  }

  private holdIfBalance(row: LedgerEntry, minBalance: number, reasons: readonly string[]): boolean {
    if (this.ledgerByKey.has(row.idempotency_key)) return false;
    const balance = this.ledger
      .filter((e) => e.account_id === row.account_id && (!reasons.length || reasons.includes(e.reason)))
      .reduce((sum, e) => sum + e.amount_microusd, 0);
    if (balance < minBalance) return false;
    const full = { ...row, note: row.note ?? null };
    this.ledger.push(full);
    this.ledgerByKey.set(full.idempotency_key, full);
    return true;
  }

  private heldBefore(e: LedgerEntry, fromTs: number): boolean {
    return e.reason === "release" && e.created_at < fromTs + HOLD_CARRIES_OVER_MS && (this.ledgerByKey.get(`job:${e.job_id}:reserve`)?.created_at ?? fromTs) < fromTs;
  }

  private monthInvoiceUsageSync(accountId: string, fromTs: number, toTs: number): number {
    return this.ledger
      .filter(
        (e) =>
          e.account_id === accountId &&
          (INVOICE_USAGE_REASONS as readonly string[]).includes(e.reason) &&
          e.created_at >= fromTs &&
          e.created_at < toTs &&
          !this.heldBefore(e, fromTs),
      )
      .reduce((sum, e) => sum - e.amount_microusd, 0);
  }

  async monthInvoiceUsage(accountId: string, fromTs: number, toTs: number): Promise<number> {
    return this.monthInvoiceUsageSync(accountId, fromTs, toTs);
  }

  async monthInferenceDebits(accountId: string, fromTs: number, toTs: number): Promise<number> {
    return this.ledger
      .filter(
        (e) =>
          e.account_id === accountId &&
          (e.reason === "inference" || e.reason === "inference_refund") &&
          e.created_at >= fromTs &&
          e.created_at < toTs,
      )
      .reduce((sum, e) => sum - e.amount_microusd, 0);
  }

  async insertLedgerIfMonthlyCap(row: LedgerEntry, estimateMicrousd: number, fromTs: number, toTs: number): Promise<boolean> {
    return this.holdIfMonthlyCap(row, estimateMicrousd, fromTs, toTs);
  }

  private holdIfMonthlyCap(row: LedgerEntry, estimateMicrousd: number, fromTs: number, toTs: number): boolean {
    if (this.ledgerByKey.has(row.idempotency_key)) return false;
    const account = this.accounts.get(row.account_id);
    if (!account || account.billing_mode !== "invoice") return false;
    const cap = normalizeMonthlyCap(account.monthly_cap_microusd);
    if (cap > 0) {
      const used = this.monthInvoiceUsageSync(row.account_id, fromTs, toTs);
      if (used + estimateMicrousd > cap) return false;
    }
    const full = { ...row, note: row.note ?? null };
    this.ledger.push(full);
    this.ledgerByKey.set(full.idempotency_key, full);
    return true;
  }

  async getBalance(accountId: string, reasons?: readonly string[]): Promise<number> {
    return this.ledger
      .filter((e) => e.account_id === accountId && (!reasons || reasons.includes(e.reason)))
      .reduce((sum, e) => sum + e.amount_microusd, 0);
  }

  async listLedger(accountId: string, limit = 50, reasons: readonly string[] = []): Promise<LedgerEntry[]> {
    return this.ledger
      .filter((e) => e.account_id === accountId && (reasons.length === 0 || reasons.includes(e.reason)))
      .sort(newestFirst)
      .slice(0, limit)
      .map(clone);
  }

  async ledgerPage(accountId: string, before: number | null, limit: number): Promise<LedgerPage> {
    const rows: LedgerEntry[] = [];
    let at = Math.min(before ?? this.ledger.length, this.ledger.length);
    while (at > 0 && rows.length < limit) {
      at -= 1;
      if (this.ledger[at]!.account_id === accountId) rows.push(clone(this.ledger[at]!));
    }
    return { rows, next: rows.length < limit ? null : at };
  }

  async getLedgerByKey(idempotencyKey: string): Promise<LedgerEntry | null> {
    const row = this.ledgerByKey.get(idempotencyKey);
    return row ? clone(row) : null;
  }

  async ledgerAmounts(idempotencyKeys: readonly string[]): Promise<Map<string, number>> {
    return new Map(idempotencyKeys.flatMap((key) => (this.ledgerByKey.has(key) ? [[key, this.ledgerByKey.get(key)!.amount_microusd] as const] : [])));
  }

  async listOpenCashouts(createdAtOnOrBefore: number, limit: number, reason = "cashout"): Promise<LedgerEntry[]> {
    return this.ledger
      .filter((e) => e.reason === reason && e.created_at <= createdAtOnOrBefore && !this.ledgerByKey.has(`${e.idempotency_key}:sent`) && !this.ledgerByKey.has(`${e.idempotency_key}:reverse`))
      .sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : 1))
      .slice(0, limit)
      .map(clone);
  }

  async listHeldEarningsForHost(hostId: string, limit: number): Promise<LedgerEntry[]> {
    const released = new Set(this.ledger.map((e) => e.idempotency_key));
    return this.ledger
      .filter(
        (e) =>
          e.reason === HOST_EARN_HELD_REASON &&
          e.amount_microusd > 0 &&
          e.job_id != null &&
          this.jobs.get(e.job_id)?.host_id === hostId &&
          !released.has(`held:${e.id}:earn`),
      )
      .sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(0, Math.max(0, limit))
      .map(clone);
  }

  async forfeitHeld(accountId: string, note: string, now: number): Promise<number> {
    const open = this.ledger.filter(
      (e) => e.account_id === accountId && e.reason === HOST_EARN_HELD_REASON && e.amount_microusd > 0 && !this.ledgerByKey.has(`held:${e.id}:earn`) && !this.ledgerByKey.has(`held:${e.id}:release`),
    );
    for (const e of open) {
      await this.insertLedger({ id: crypto.randomUUID(), account_id: accountId, amount_microusd: -e.amount_microusd, reason: HOST_FORFEIT_REASON, job_id: e.job_id, idempotency_key: `held:${e.id}:earn`, created_at: now, note });
    }
    return this.ledger.filter((e) => e.account_id === accountId && e.reason === HOST_FORFEIT_REASON && e.note === note).reduce((sum, e) => sum - e.amount_microusd, 0);
  }

  async listHeldEarningsForJob(jobId: string): Promise<LedgerEntry[]> {
    return this.ledger
      .filter((e) => e.job_id === jobId && e.reason === HOST_EARN_HELD_REASON && e.amount_microusd > 0 && !this.ledgerByKey.has(`held:${e.id}:earn`))
      .sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map(clone);
  }

  async listHeldEarnings(createdAtOnOrBefore: number, limit = 500): Promise<LedgerEntry[]> {
    const released = new Set(this.ledger.map((e) => e.idempotency_key));
    return this.ledger
      .filter(
        (e) =>
          e.reason === HOST_EARN_HELD_REASON &&
          e.amount_microusd > 0 &&
          e.created_at <= createdAtOnOrBefore &&
          !released.has(`held:${e.id}:earn`),
      )
      .sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(0, Math.max(0, limit))
      .map(clone);
  }

  async recordStripeEvent(id: string, type: string, payloadJson: string, now: number): Promise<boolean> {
    if (this.stripeEvents.has(id)) return false;
    this.stripeEvents.set(id, { id, type, processed_at: now, payload_json: payloadJson });
    return true;
  }

  async createInvoice(row: Invoice): Promise<Invoice> {
    if (row.stripe_invoice_id && [...this.invoices.values()].some((i) => i.stripe_invoice_id === row.stripe_invoice_id)) {
      throw Object.assign(new Error("invoice_exists"), { code: "invoice_exists" });
    }
    const full: Invoice = { ...row };
    this.invoices.set(full.id, full);
    return clone(full);
  }

  async getInvoice(id: string): Promise<Invoice | null> {
    const row = this.invoices.get(id);
    return row ? clone(row) : null;
  }

  async getInvoiceByStripeId(stripeInvoiceId: string): Promise<Invoice | null> {
    const row = [...this.invoices.values()].find((i) => i.stripe_invoice_id === stripeInvoiceId);
    return row ? clone(row) : null;
  }

  async listInvoices(accountId: string, limit = 50, before?: Place): Promise<Invoice[]> {
    return [...this.invoices.values()]
      .filter((invoice) => invoice.account_id === accountId && isBefore({ at: invoice.created_at, id: invoice.id }, before))
      .sort(newestFirst)
      .slice(0, limit)
      .map(clone);
  }

  async updateInvoice(id: string, patch: Partial<Invoice>, now: number): Promise<Invoice | null> {
    const row = this.invoices.get(id);
    if (!row) return null;
    Object.assign(row, patch, { id: row.id, updated_at: now });
    return clone(row);
  }

  async getModel(id: string): Promise<CatalogModel | null> {
    const row = this.models.get(id);
    return row ? clone(row) : null;
  }

  async listEnabledModels(): Promise<CatalogModel[]> {
    return [...this.models.values()]
      .filter((m) => m.enabled === 1)
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map(clone);
  }

  async getPoeBot(bot: string): Promise<PoeBot | null> {
    const row = this.poeBots.get(bot);
    return row ? clone(row) : null;
  }

  async listPoeBots(): Promise<PoeBot[]> {
    return [...this.poeBots.values()].sort((a, b) => (a.bot < b.bot ? -1 : a.bot > b.bot ? 1 : 0)).map(clone);
  }

  async upsertPoeBot(row: PoeBot): Promise<PoeBot> {
    this.poeBots.set(row.bot, { ...row });
    return clone(row);
  }

  async createOrg(row: Org): Promise<Org> {
    if ([...this.orgs.values()].some((o) => o.slug === row.slug)) {
      throw Object.assign(new Error("slug_taken"), { code: "slug_taken" });
    }
    const full: Org = {
      ...row,
      plan: row.plan ?? "community",
      region: row.region ?? null,
      allowed_countries_json: row.allowed_countries_json ?? null,
      strict_pool: row.strict_pool ?? 0,
    };
    this.orgs.set(full.id, full);
    return clone(full);
  }

  async getOrg(id: string): Promise<Org | null> {
    const row = this.orgs.get(id);
    return row ? clone(row) : null;
  }

  async getOrgBySlug(slug: string): Promise<Org | null> {
    const row = [...this.orgs.values()].find((o) => o.slug === slug);
    return row ? clone(row) : null;
  }

  async listOrgsForAccount(accountId: string): Promise<Org[]> {
    const orgIds = [...this.orgMembers.values()].filter((m) => m.account_id === accountId).map((m) => m.org_id);
    return orgIds
      .map((id) => this.orgs.get(id))
      .filter((o): o is Org => Boolean(o))
      .sort(newestFirst)
      .map(clone);
  }

  async updateOrg(id: string, patch: Partial<Org>): Promise<Org | null> {
    const row = this.orgs.get(id);
    if (!row) return null;
    Object.assign(row, patch, { id: row.id });
    return clone(row);
  }

  async addOrgMember(row: OrgMember): Promise<OrgMember> {
    const key = `${row.org_id}\u0000${row.account_id}`;
    const existing = this.orgMembers.get(key);
    if (existing) return clone(existing);
    const full: OrgMember = { ...row };
    this.orgMembers.set(key, full);
    return clone(full);
  }

  async getOrgMembership(orgId: string, accountId: string): Promise<OrgMember | null> {
    const row = this.orgMembers.get(`${orgId}\u0000${accountId}`);
    return row ? clone(row) : null;
  }

  async orgRolesOf(accountId: string): Promise<Map<string, OrgRole>> {
    return new Map([...this.orgMembers.values()].filter((member) => member.account_id === accountId).map((member) => [member.org_id, member.role]));
  }

  async listOrgMembers(orgId: string): Promise<OrgMember[]> {
    return [...this.orgMembers.values()]
      .filter((m) => m.org_id === orgId)
      .sort((a, b) => a.created_at - b.created_at || (a.account_id < b.account_id ? -1 : a.account_id > b.account_id ? 1 : 0))
      .map(clone);
  }

  async setOrgMemberRole(orgId: string, accountId: string, role: OrgRole): Promise<OrgMember | null> {
    const row = this.orgMembers.get(`${orgId}\u0000${accountId}`);
    if (!row || (role !== "owner" && this.isOnlyOwner(row))) return null;
    row.role = role;
    return clone(row);
  }

  private isOnlyOwner(row: OrgMember): boolean {
    return row.role === "owner" && ![...this.orgMembers.values()].some((other) => other.org_id === row.org_id && other.role === "owner" && other.account_id !== row.account_id);
  }

  async removeOrgMember(orgId: string, accountId: string): Promise<boolean> {
    const row = this.orgMembers.get(`${orgId}\u0000${accountId}`);
    if (!row || this.isOnlyOwner(row)) return false;
    return this.orgMembers.delete(`${orgId}\u0000${accountId}`);
  }

  async revokeOrgApiKeys(orgId: string, accountId: string, now: number): Promise<number> {
    const open = [...this.apiKeys.values()].filter((key) => key.account_id === accountId && key.org_id === orgId && !key.revoked_at);
    for (const key of open) key.revoked_at = now;
    return open.length;
  }

  async handOverOrgHosts(orgId: string, accountId: string, now: number, keep: boolean): Promise<{ tokens: number; hosts: number; kept: boolean }> {
    const heir = !keep ? undefined : [...this.orgMembers.values()]
      .filter((m) => m.org_id === orgId && m.role === "owner" && m.account_id !== accountId)
      .sort((a, b) => a.created_at - b.created_at || (a.account_id < b.account_id ? -1 : 1))[0]?.account_id;
    let tokens = 0;
    for (const token of this.hostTokens.values()) {
      if ((token.org_id ?? null) !== orgId || token.account_id !== accountId || token.revoked_at !== null) continue;
      if (heir) {
        token.account_id = heir;
        token.frozen_at = now;
      } else token.revoked_at = now;
      tokens++;
    }
    let hosts = 0;
    for (const host of this.hosts.values()) {
      if ((host.org_id ?? null) !== orgId || host.account_id !== accountId) continue;
      if (heir) host.account_id = heir;
      else host.org_id = null;
      host.updated_at = now;
      hosts++;
    }
    return { tokens, hosts, kept: Boolean(heir) };
  }

  async countOrgOwners(orgId: string): Promise<number> {
    return [...this.orgMembers.values()].filter((m) => m.org_id === orgId && m.role === "owner").length;
  }

  async upsertOrgSsoConfig(row: OrgSsoConfig): Promise<OrgSsoConfig> {
    const full: OrgSsoConfig = {
      ...row,
      issuer: row.issuer ?? null,
      client_id: row.client_id ?? null,
      client_secret: row.client_secret ?? null,
      domain: row.domain ?? null,
      enforced: row.enforced ? 1 : 0,
      idp_metadata_xml: row.idp_metadata_xml ?? null,
      idp_cert: row.idp_cert ?? null,
      pending_domain: row.pending_domain ?? null,
      domain_token: row.domain_token ?? null,
      domain_verified_at: row.domain_verified_at ?? null,
    };
    if (full.domain && [...this.orgSso.values()].some((c) => c.org_id !== full.org_id && c.domain === full.domain)) {
      throw new Error("UNIQUE constraint failed: org_sso_config.domain");
    }
    this.orgSso.set(full.org_id, full);
    return clone(full);
  }

  async getOrgSsoConfig(orgId: string): Promise<OrgSsoConfig | null> {
    const row = this.orgSso.get(orgId);
    return row ? clone(row) : null;
  }

  async getOrgSsoConfigByDomain(domain: string): Promise<OrgSsoConfig | null> {
    const needle = domain.trim().toLowerCase();
    const row = [...this.orgSso.values()].find((c) => c.domain === needle);
    return row ? clone(row) : null;
  }

  async putSsoState(row: SsoState): Promise<SsoState> {
    this.ssoStates.set(row.id, { ...row });
    return clone(row);
  }

  async consumeSsoState(id: string, now: number): Promise<SsoState | null> {
    const row = this.ssoStates.get(id);
    if (!row) return null;
    this.ssoStates.delete(id);
    if (row.expires_at < now) return null;
    return clone(row);
  }

  async putSsoTicket(row: SsoTicket): Promise<SsoTicket> {
    this.ssoTickets.set(row.id, { ...row });
    return clone(row);
  }

  async consumeSsoTicket(id: string, now: number): Promise<SsoTicket | null> {
    const row = this.ssoTickets.get(id);
    this.ssoTickets.delete(id);
    return row && row.expires_at >= now ? clone(row) : null;
  }

  async putOAuthState(row: OAuthState): Promise<OAuthState> {
    const full: OAuthState = { ...row, next: row.next ?? null };
    this.oauthStates.set(full.id, full);
    return clone(full);
  }

  async consumeOAuthState(id: string, now: number): Promise<OAuthState | null> {
    const row = this.oauthStates.get(id);
    if (!row) return null;
    this.oauthStates.delete(id);
    if (row.expires_at < now) return null;
    return clone(row);
  }

  async purgeSignInStates(before: number, limit: number): Promise<number> {
    const seen = [...this.samlAssertions].filter(([, row]) => row.seen_at < before - SAML_ASSERTION_KEPT_MS).slice(0, limit);
    for (const [id] of seen) this.samlAssertions.delete(id);
    let purged = seen.length;
    for (const states of [this.oauthStates, this.ssoStates, this.ssoTickets, this.sessions, this.passwordResets] as Map<string, { expires_at: number }>[]) {
      const doomed = [...states]
        .filter(([, row]) => row.expires_at < before)
        .sort(([, a], [, b]) => a.expires_at - b.expires_at)
        .slice(0, limit);
      for (const [key] of doomed) states.delete(key);
      purged = Math.max(purged, doomed.length);
    }
    return purged;
  }

  async rememberSamlAssertion(assertionId: string, orgId: string, now: number): Promise<boolean> {
    if (this.samlAssertions.has(assertionId)) return false;
    this.samlAssertions.set(assertionId, { assertion_id: assertionId, org_id: orgId, seen_at: now });
    return true;
  }

  async upsertScimToken(row: ScimToken): Promise<ScimToken> {
    this.scimTokens.set(row.org_id, { ...row });
    return clone(row);
  }

  async deleteScimToken(orgId: string): Promise<boolean> {
    return this.scimTokens.delete(orgId);
  }

  async getScimToken(orgId: string): Promise<ScimToken | null> {
    const row = this.scimTokens.get(orgId);
    return row ? clone(row) : null;
  }

  async findScimTokenByHash(hash: string): Promise<ScimToken | null> {
    const row = [...this.scimTokens.values()].find((t) => t.token_hash === hash);
    return row ? clone(row) : null;
  }

  async createScimUser(row: ScimUser): Promise<ScimUser> {
    const taken = [...this.scimUsers.values()].some(
      (u) => u.org_id === row.org_id && u.user_name === row.user_name,
    );
    if (taken) throw Object.assign(new Error("user_name_taken"), { code: "user_name_taken" });
    const full: ScimUser = { ...row, external_id: row.external_id ?? null, active: row.active ? 1 : 0 };
    this.scimUsers.set(full.id, full);
    return clone(full);
  }

  async getScimUser(id: string): Promise<ScimUser | null> {
    const row = this.scimUsers.get(id);
    return row ? clone(row) : null;
  }

  async getScimUserByUserName(orgId: string, userName: string): Promise<ScimUser | null> {
    const row = [...this.scimUsers.values()].find((u) => u.org_id === orgId && u.user_name === userName);
    return row ? clone(row) : null;
  }

  async listWaitingInPool(poolId: string, accountId: string, limit: number): Promise<string[]> {
    return [...this.jobs.values()]
      .filter((job) => job.pool_id === poolId && job.buyer_account_id === accountId && job.status === "queued")
      .slice(0, limit)
      .map((job) => job.id);
  }

  async listWaitingForKey(keyId: string, limit: number): Promise<string[]> {
    return [...this.jobs.values()]
      .filter((job) => job.key_id === keyId && job.status === "queued")
      .slice(0, limit)
      .map((job) => job.id);
  }

  async listOpenVideos(limit: number): Promise<Job[]> {
    return [...this.jobs.values()]
      .filter((job) => job.kind === "video" && ["queued", "leased", "running"].includes(job.status))
      .sort((a, b) => -newestFirst(a, b))
      .slice(0, limit)
      .map(clone);
  }

  async listVideos(accountId: string, limit: number, before?: Place): Promise<Job[]> {
    return [...this.jobs.values()]
      .filter((job) => job.kind === "video" && job.buyer_account_id === accountId && job.error !== "deleted" && isBefore({ at: job.created_at, id: job.id }, before))
      .sort(newestFirst)
      .slice(0, limit)
      .map(clone);
  }

  async listScimUsers(orgId: string): Promise<ScimUser[]> {
    return [...this.scimUsers.values()]
      .filter((u) => u.org_id === orgId)
      .sort(oldestFirst)
      .map(clone);
  }

  async listScimUsersByAccount(accountId: string): Promise<ScimUser[]> {
    return [...this.scimUsers.values()].filter((u) => u.account_id === accountId).map(clone);
  }

  async updateScimUser(id: string, patch: Partial<ScimUser>, now: number): Promise<ScimUser | null> {
    const row = this.scimUsers.get(id);
    if (!row) return null;
    const name = patch.user_name ?? row.user_name;
    for (const other of this.scimUsers.values()) if (other.id !== id && other.org_id === row.org_id && other.user_name === name) throw new Error("UNIQUE constraint failed: scim_users.org_id, scim_users.user_name");
    Object.assign(row, patch, { id: row.id, org_id: row.org_id, updated_at: now });
    return clone(row);
  }

  async deleteScimUser(id: string): Promise<boolean> {
    for (const [key, m] of this.scimGroupMembers) {
      if (m.user_id === id) this.scimGroupMembers.delete(key);
    }
    return this.scimUsers.delete(id);
  }

  async createScimGroup(row: ScimGroup): Promise<ScimGroup> {
    const taken = [...this.scimGroups.values()].some(
      (g) => g.org_id === row.org_id && g.display_name === row.display_name,
    );
    if (taken) throw Object.assign(new Error("display_name_taken"), { code: "display_name_taken" });
    this.scimGroups.set(row.id, { ...row });
    return clone(row);
  }

  async getScimGroup(id: string): Promise<ScimGroup | null> {
    const row = this.scimGroups.get(id);
    return row ? clone(row) : null;
  }

  async listScimGroups(orgId: string): Promise<ScimGroup[]> {
    return [...this.scimGroups.values()]
      .filter((g) => g.org_id === orgId)
      .sort(oldestFirst)
      .map(clone);
  }

  async updateScimGroup(id: string, patch: Partial<ScimGroup>, now: number): Promise<ScimGroup | null> {
    const row = this.scimGroups.get(id);
    if (!row) return null;
    Object.assign(row, patch, { id: row.id, org_id: row.org_id, updated_at: now });
    return clone(row);
  }

  async deleteScimGroup(id: string): Promise<boolean> {
    for (const [key, m] of this.scimGroupMembers) {
      if (m.group_id === id) this.scimGroupMembers.delete(key);
    }
    return this.scimGroups.delete(id);
  }

  async setScimGroupMember(groupId: string, userId: string): Promise<boolean> {
    const key = `${groupId}\u0000${userId}`;
    if (this.scimGroupMembers.has(key)) return false;
    this.scimGroupMembers.set(key, { group_id: groupId, user_id: userId });
    return true;
  }

  async removeScimGroupMember(groupId: string, userId: string): Promise<boolean> {
    return this.scimGroupMembers.delete(`${groupId}\u0000${userId}`);
  }

  async listScimGroupMembers(groupId: string): Promise<string[]> {
    const orgId = this.scimGroups.get(groupId)?.org_id;
    return [...this.scimGroupMembers.values()].filter((m) => m.group_id === groupId && this.scimUsers.get(m.user_id)?.org_id === orgId).map((m) => m.user_id);
  }

  async listScimGroupsForUser(userId: string): Promise<ScimGroup[]> {
    const ids = [...this.scimGroupMembers.values()].filter((m) => m.user_id === userId).map((m) => m.group_id);
    return ids
      .map((id) => this.scimGroups.get(id))
      .filter((g): g is ScimGroup => g !== undefined && g.org_id === this.scimUsers.get(userId)?.org_id)
      .map(clone);
  }

  async deleteSessionsForAccount(accountId: string): Promise<number> {
    let n = 0;
    for (const [id, row] of this.sessions) {
      if (row.account_id === accountId) {
        this.sessions.delete(id);
        n++;
      }
    }
    return n;
  }

  async upsertOrgEdrConfig(row: OrgEdrConfig): Promise<OrgEdrConfig> {
    const existing = this.orgEdr.get(row.org_id);
    const full: OrgEdrConfig = {
      ...row,
      min_score: row.min_score ?? 0,
      min_trust: row.min_trust ?? "software",
      enabled: row.enabled ?? 1,
      created_at: existing ? existing.created_at : row.created_at,
    };
    this.orgEdr.set(full.org_id, full);
    return clone(full);
  }

  async getOrgEdrConfig(orgId: string): Promise<OrgEdrConfig | null> {
    const row = this.orgEdr.get(orgId);
    return row ? clone(row) : null;
  }

  async listHostsMeetingTrust(minTrust: TrustLevel, opts: { orgId?: string | null } = {}): Promise<Host[]> {
    const min = trustRank(minTrust);
    return [...this.hosts.values()]
      .filter((h) => !opts.orgId || (h.org_id ?? null) === opts.orgId)
      .filter((h) => trustRank((h.trust_level ?? "none") as TrustLevel) >= min)
      .sort(newestFirst)
      .map(clone);
  }

  async getOrgPolicy(orgId: string): Promise<OrgPolicyRow | null> {
    const row = this.orgPolicies.get(orgId);
    return row ? clone(row) : null;
  }

  async putOrgPolicy(orgId: string, docJson: string, now: number): Promise<OrgPolicyRow | null> {
    if (!this.orgs.has(orgId)) return null;
    const current = this.orgPolicies.get(orgId);
    const row: OrgPolicyRow = {
      org_id: orgId,
      version: (current?.version ?? 0) + 1,
      doc_json: docJson,
      updated_at: now,
    };
    this.orgPolicies.set(orgId, row);
    return clone(row);
  }

  async setApiKeyScopes(id: string, orgId: string, scopes: string[]): Promise<ApiKey | null> {
    const row = this.apiKeys.get(id);
    if (!row || row.org_id !== orgId) return null;
    row.scopes = parseKeyScopes(scopes);
    return clone(row);
  }

  async createPool(row: Pool): Promise<Pool> {
    const full: Pool = {
      ...row,
      org_id: row.org_id ?? null,
      daily_token_quota: row.daily_token_quota ?? DEFAULT_POOL_DAILY_TOKEN_QUOTA,
      member_daily_tokens: row.member_daily_tokens ?? DEFAULT_POOL_MEMBER_DAILY_TOKENS,
      max_concurrency: row.max_concurrency ?? DEFAULT_POOL_MAX_CONCURRENCY,
      split_mode: normalizePoolSplitMode(row.split_mode),
    };
    this.pools.set(full.id, full);
    return clone(full);
  }

  async getPool(id: string): Promise<Pool | null> {
    const row = this.pools.get(id);
    return row ? clone(row) : null;
  }

  async listPoolsForAccount(accountId: string): Promise<Pool[]> {
    const poolIds = [...this.poolMembers.values()].filter((m) => m.account_id === accountId).map((m) => m.pool_id);
    return poolIds
      .map((id) => this.pools.get(id))
      .filter((p): p is Pool => Boolean(p))
      .sort(newestFirst)
      .map(clone);
  }

  async listPools(): Promise<Pool[]> {
    return [...this.pools.values()].sort(newestFirst).map(clone);
  }

  async updatePool(id: string, patch: PoolPatch, now: number): Promise<Pool | null> {
    const row = this.pools.get(id);
    if (!row) return null;
    Object.assign(row, patch, { id: row.id, updated_at: now });
    row.split_mode = normalizePoolSplitMode(row.split_mode);
    return clone(row);
  }

  async deletePool(id: string, now: number = Date.now()): Promise<boolean> {
    if (!this.pools.has(id)) return false;
    for (const [key, invite] of this.poolInvites) if (invite.pool_id === id) this.poolInvites.delete(key);
    this.poolUsage = this.poolUsage.filter((u) => u.pool_id !== id);
    for (const k of this.apiKeys.values()) {
      if (k.pool_id !== id) continue;
      k.revoked_at ??= now;
      k.pool_id = null;
    }
    for (const job of this.jobs.values()) if (job.pool_id === id) job.pool_id = null;
    for (const link of this.discordLinks.values()) if (link.pool_id === id) link.pool_id = null;
    for (const [key, member] of this.poolMembers) if (member.pool_id === id) this.poolMembers.delete(key);
    for (const key of [...this.poolDepartures.keys()]) if (key.startsWith(`${id}\u0000`)) this.poolDepartures.delete(key);
    for (const [key, link] of this.poolHosts) if (link.pool_id === id) this.poolHosts.delete(key);
    for (const [key, row] of this.poolWork) if (row.pool_id === id) this.poolWork.delete(key);
    for (const key of [...this.poolDailyTokens.keys()]) if (key.startsWith(`${id}\u0000`)) this.poolDailyTokens.delete(key);
    for (const key of [...this.poolMemberDailyTokens.keys()]) if (key.startsWith(`${id}\u0000`)) this.poolMemberDailyTokens.delete(key);
    for (const key of [...this.poolSplitRuns.keys()]) if (key.startsWith(`${id}\u0000`)) this.poolSplitRuns.delete(key);
    this.pools.delete(id);
    return true;
  }

  async revokePoolApiKeys(poolId: string, accountId: string, now: number): Promise<number> {
    let n = 0;
    for (const k of this.apiKeys.values()) {
      if (k.pool_id === poolId && k.account_id === accountId && k.revoked_at == null) {
        k.revoked_at = now;
        n += 1;
      }
    }
    return n;
  }

  async addPoolMember(row: PoolMember): Promise<PoolMember> {
    const key = `${row.pool_id}\u0000${row.account_id}`;
    const existing = this.poolMembers.get(key);
    if (existing) return clone(existing);
    const full: PoolMember = { ...row, spends_credits: row.spends_credits ?? 0 };
    this.poolMembers.set(key, full);
    return clone(full);
  }

  private endInvitesBy(poolId: string, accountId: string, now: number): void {
    for (const invite of this.poolInvites.values()) if (invite.pool_id === poolId && invite.created_by === accountId) invite.revoked_at ??= now;
  }

  async setPoolMemberRole(poolId: string, accountId: string, role: PoolMember["role"], now: number): Promise<PoolMember | null> {
    if (role === "member") this.endInvitesBy(poolId, accountId, now);
    const row = this.poolMembers.get(`${poolId}\u0000${accountId}`);
    if (!row) return null;
    row.role = role;
    return clone(row);
  }

  async setPoolMemberSpending(poolId: string, accountId: string, spends: boolean): Promise<boolean> {
    const row = this.poolMembers.get(`${poolId}\u0000${accountId}`);
    if (row) row.spends_credits = spends ? 1 : 0;
    return Boolean(row);
  }

  async poolLeftAt(poolId: string, accountId: string): Promise<number | null> {
    return this.poolDepartures.get(`${poolId}\u0000${accountId}`) ?? null;
  }

  async passPoolOn(poolId: string, accountId: string, now: number): Promise<void> {
    const pool = this.pools.get(poolId);
    if (!pool) return;
    for (const member of this.poolMembers.values()) if (member.pool_id === poolId && member.role === "owner") member.role = "admin";
    const key = `${poolId}\u0000${accountId}`;
    this.poolMembers.set(key, { spends_credits: 0, ...this.poolMembers.get(key), pool_id: poolId, account_id: accountId, created_at: this.poolMembers.get(key)?.created_at ?? now, role: "owner" });
    pool.owner_account_id = accountId;
    pool.updated_at = now;
  }

  async removePoolMember(poolId: string, accountId: string, now: number): Promise<boolean> {
    this.endInvitesBy(poolId, accountId, now);
    this.poolDepartures.set(`${poolId}\u0000${accountId}`, now);
    for (const [key, link] of this.poolHosts) {
      if (link.pool_id === poolId && this.hosts.get(link.host_id)?.account_id === accountId) this.poolHosts.delete(key);
    }
    return this.poolMembers.delete(`${poolId}\u0000${accountId}`);
  }

  async listPoolMembers(poolId: string): Promise<PoolMember[]> {
    return [...this.poolMembers.values()]
      .filter((m) => m.pool_id === poolId)
      .sort((a, b) => a.created_at - b.created_at || (a.account_id < b.account_id ? -1 : a.account_id > b.account_id ? 1 : 0))
      .map(clone);
  }

  async getPoolMembership(poolId: string, accountId: string): Promise<PoolMember | null> {
    const row = this.poolMembers.get(`${poolId}\u0000${accountId}`);
    return row ? clone(row) : null;
  }

  async poolRolesOf(accountId: string): Promise<Map<string, PoolRole>> {
    return new Map([...this.poolMembers.values()].filter((member) => member.account_id === accountId).map((member) => [member.pool_id, member.role]));
  }

  async addPoolHost(poolId: string, hostId: string, now: number): Promise<boolean> {
    const key = `${poolId}\u0000${hostId}`;
    if (this.poolHosts.has(key)) return false;
    this.poolHosts.set(key, { pool_id: poolId, host_id: hostId, created_at: now });
    return true;
  }

  async removePoolHost(poolId: string, hostId: string): Promise<boolean> {
    return this.poolHosts.delete(`${poolId}\u0000${hostId}`);
  }

  async listPoolHosts(poolId: string): Promise<string[]> {
    return [...this.poolHosts.values()]
      .filter((link) => link.pool_id === poolId)
      .sort((a, b) => a.created_at - b.created_at || (a.host_id < b.host_id ? -1 : a.host_id > b.host_id ? 1 : 0))
      .map((link) => link.host_id);
  }

  async hostsOfPools(poolIds: readonly string[]): Promise<Map<string, string[]>> {
    const hosts = new Map<string, string[]>();
    for (const id of poolIds) hosts.set(id, await this.listPoolHosts(id));
    return hosts;
  }

  async hostsOfPoolsWith(accountId: string): Promise<Map<string, string[]>> {
    const pools = (await this.listPoolsForAccount(accountId)).map((pool) => pool.id);
    return new Map([...(await this.hostsOfPools(pools))].filter(([, hosts]) => hosts.length > 0));
  }

  async poolSizesFor(accountId: string, now: number): Promise<Map<string, PoolSize>> {
    const members = [...this.poolMembers.values()];
    const sizes = new Map<string, PoolSize>();
    for (const { pool_id } of members.filter((member) => member.account_id === accountId)) {
      const hosts = (await this.listPoolHosts(pool_id)).map((id) => this.hosts.get(id)).filter((host) => host !== undefined && host.revoked_at == null);
      sizes.set(pool_id, {
        people: members.filter((member) => member.pool_id === pool_id).length,
        computers: hosts.length,
        online: hosts.filter((host) => hostOnline(host!.last_heartbeat_at, now) && host!.paused_at == null).length,
      });
    }
    return sizes;
  }

  async sharePool(hostId: string, otherId: string): Promise<boolean> {
    const pools = new Set([...this.poolHosts.values()].filter((link) => link.host_id === hostId).map((link) => link.pool_id));
    return [...this.poolHosts.values()].some((link) => link.host_id === otherId && pools.has(link.pool_id));
  }

  async recountPoolUsage(id: string, promptTokens: number, completionTokens: number): Promise<PoolUsage | null> {
    const row = this.poolUsage.find((use) => use.id === id);
    if (!row) return null;
    const before = clone(row);
    row.prompt_tokens = promptTokens;
    row.completion_tokens = completionTokens;
    return before;
  }

  async insertPoolUsage(row: PoolUsage): Promise<PoolUsage | null> {
    if (this.poolUsage.some((use) => use.id === row.id)) return null;
    const full: PoolUsage = { ...row };
    this.poolUsage.push(full);
    return clone(full);
  }

  async sumPoolUsage(poolId: string, since: number): Promise<PoolUsageTotals[]> {
    const totals = new Map<string, PoolUsageTotals & { last: number }>();
    for (const row of this.poolUsage) {
      if (row.pool_id !== poolId || row.created_at < since) continue;
      const sum = totals.get(row.account_id) ?? { account_id: row.account_id, jobs: 0, prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, last: 0 };
      sum.jobs += 1;
      sum.prompt_tokens += row.prompt_tokens;
      sum.completion_tokens += row.completion_tokens;
      sum.total_tokens += row.prompt_tokens + row.completion_tokens;
      sum.last = Math.max(sum.last, row.created_at);
      totals.set(row.account_id, sum);
    }
    return [...totals.values()].sort((a, b) => b.last - a.last || a.account_id.localeCompare(b.account_id)).map(({ last: _last, ...sum }) => sum);
  }

  async listHostsOnline(heardSince: number, accountId?: string): Promise<Host[]> {
    return (await this.listHosts(accountId)).filter((host) => (host.last_heartbeat_at ?? 0) >= heardSince);
  }

  async listHostsByIds(ids: readonly string[]): Promise<Host[]> {
    return [...new Set(ids)].flatMap((id) => {
      const host = this.hosts.get(id);
      return host ? [clone(host)] : [];
    });
  }

  async listAccountEmails(ids: readonly string[]): Promise<Map<string, string>> {
    return new Map([...new Set(ids)].flatMap((id) => {
      const account = this.accounts.get(id);
      return account ? [[id, account.email] as const] : [];
    }));
  }

  async countPoolAnswers(poolIds: readonly string[], since: number): Promise<PoolAnswers[]> {
    const wanted = new Set(poolIds);
    const counts = new Map<string, PoolAnswers>();
    for (const row of this.poolUsage) {
      if (!row.pool_id || !row.host_id || !wanted.has(row.pool_id) || row.created_at < since) continue;
      const key = `${row.pool_id} ${row.host_id}`;
      const count = counts.get(key) ?? { pool_id: row.pool_id, host_id: row.host_id, jobs: 0 };
      count.jobs += 1;
      counts.set(key, count);
    }
    return [...counts].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, count]) => count);
  }

  async listPoolUsage(poolId: string, since: number): Promise<PoolUsage[]> {
    return this.poolUsage
      .filter((u) => u.pool_id === poolId && u.created_at >= since)
      .sort(newestFirst)
      .map(clone);
  }

  async notePoolWork(hostId: string, day: number): Promise<void> {
    const owner = this.hosts.get(hostId)?.account_id;
    if (!owner) return;
    for (const link of this.poolHosts.values()) {
      if (link.host_id !== hostId || this.pools.get(link.pool_id)?.split_mode !== "pro_rata_tokens") continue;
      const key = `${link.pool_id}\u0000${owner}\u0000${day}`;
      this.poolWork.set(key, { pool_id: link.pool_id, account_id: owner, day, answers: (this.poolWork.get(key)?.answers ?? 0) + 1 });
    }
  }

  async poolWorkShares(hostId: string, sinceDay: number): Promise<PoolWorkShare[]> {
    const mine = [...this.poolHosts.values()]
      .filter((link) => link.host_id === hostId)
      .flatMap((link) => this.pools.get(link.pool_id) ?? [])
      .filter((pool) => pool.split_mode === "pro_rata_tokens")
      .sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : 1))[0];
    if (!mine) return [];
    const owners = new Set([...this.poolHosts.values()].filter((link) => link.pool_id === mine.id).flatMap((link) => this.hosts.get(link.host_id)?.account_id ?? []));
    return [...owners].sort().map((account_id) => ({
      account_id,
      answers: [...this.poolWork.values()].filter((row) => row.pool_id === mine.id && row.account_id === account_id && row.day >= sinceDay).reduce((sum, row) => sum + row.answers, 0),
    }));
  }

  async addPoolDailyTokens(poolId: string, day: number, tokens: number): Promise<number> {
    const key = `${poolId}\u0000${day}`;
    const delta = Number.isFinite(tokens) ? Math.trunc(tokens) : 0;
    const next = Math.max(0, (this.poolDailyTokens.get(key) ?? 0) + delta);
    this.poolDailyTokens.set(key, next);
    return next;
  }

  async getPoolDailyTokens(poolId: string, day: number): Promise<number> {
    return this.poolDailyTokens.get(`${poolId}\u0000${day}`) ?? 0;
  }

  async addPoolMemberDailyTokens(poolId: string, accountId: string, day: number, tokens: number): Promise<number> {
    const key = `${poolId}\u0000${accountId}\u0000${day}`;
    const delta = Number.isFinite(tokens) ? Math.trunc(tokens) : 0;
    const next = Math.max(0, (this.poolMemberDailyTokens.get(key) ?? 0) + delta);
    this.poolMemberDailyTokens.set(key, next);
    return next;
  }

  async getPoolMemberDailyTokens(poolId: string, accountId: string, day: number): Promise<number> {
    return this.poolMemberDailyTokens.get(`${poolId}\u0000${accountId}\u0000${day}`) ?? 0;
  }

  async countPoolInFlightByAsker(poolId: string): Promise<Map<string, number>> {
    const counts = new Map<string, number>();
    for (const job of this.jobs.values()) {
      if (job.pool_id === poolId && (POOL_IN_FLIGHT_STATUSES as readonly string[]).includes(job.status)) counts.set(job.buyer_account_id, (counts.get(job.buyer_account_id) ?? 0) + 1);
    }
    return counts;
  }

  async countPoolInFlight(poolId: string): Promise<number> {
    let n = 0;
    for (const job of this.jobs.values()) {
      if (job.pool_id === poolId && (POOL_IN_FLIGHT_STATUSES as readonly string[]).includes(job.status)) n += 1;
    }
    return n;
  }

  async createPoolInvite(row: PoolInvite): Promise<PoolInvite> {
    if ([...this.poolInvites.values()].some((i) => i.code === row.code)) {
      throw Object.assign(new Error("invite_code_taken"), { code: "invite_code_taken" });
    }
    const full: PoolInvite = { ...row };
    this.poolInvites.set(full.id, full);
    return clone(full);
  }

  async getPoolInviteByCode(code: string): Promise<PoolInvite | null> {
    const row = [...this.poolInvites.values()].find((i) => i.code === code);
    return row ? clone(row) : null;
  }

  async listPoolInvites(poolId: string): Promise<PoolInvite[]> {
    return [...this.poolInvites.values()]
      .filter((i) => i.pool_id === poolId)
      .sort(newestFirst)
      .map(clone);
  }

  async revokePoolInvite(id: string, poolId: string, now: number): Promise<boolean> {
    const row = this.poolInvites.get(id);
    if (!row || row.pool_id !== poolId || row.revoked_at) return false;
    row.revoked_at = now;
    return true;
  }

  async upsertBlessedBuild(row: BlessedBuild): Promise<BlessedBuild> {
    this.blessedBuilds.set(row.sha256, { ...row });
    return clone(row);
  }

  async getBlessedBuild(sha256: string): Promise<BlessedBuild | null> {
    const row = this.blessedBuilds.get(sha256);
    return row ? clone(row) : null;
  }

  async listBlessedBuilds(): Promise<BlessedBuild[]> {
    return [...this.blessedBuilds.values()]
      .sort((a, b) => b.released_at - a.released_at || (a.sha256 < b.sha256 ? -1 : a.sha256 > b.sha256 ? 1 : 0))
      .map(clone);
  }

  async revokeBlessedBuild(sha256: string, now: number): Promise<boolean> {
    const row = this.blessedBuilds.get(sha256);
    if (!row || row.revoked_at != null) return false;
    row.revoked_at = now;
    return true;
  }

  async consumePoolInvite(code: string, joining: string, now: number): Promise<PoolInvite | null> {
    const row = [...this.poolInvites.values()].find((i) => i.code === code);
    if (!row) return null;
    if (row.revoked_at !== null) return null;
    if (row.expires_at !== null && row.expires_at <= now) return null;
    if (row.max_uses !== null && row.uses >= row.max_uses) return null;
    const member = `${row.pool_id}\u0000${joining}`;
    if (this.poolMembers.has(member)) return null;
    row.uses += 1;
    this.poolMembers.set(member, { pool_id: row.pool_id, account_id: joining, role: row.role, created_at: now });
    return clone(row);
  }

  async recordReleaseManifest(row: ReleaseManifest): Promise<ReleaseManifest> {
    this.releaseManifests.set(row.version, { ...row });
    return clone(row);
  }

  async getReleaseManifest(version: string): Promise<ReleaseManifest | null> {
    const row = this.releaseManifests.get(version);
    return row ? clone(row) : null;
  }

  async listReleaseManifests(): Promise<ReleaseManifest[]> {
    return [...this.releaseManifests.values()]
      .sort((a, b) => b.ingested_at - a.ingested_at || (a.version < b.version ? -1 : a.version > b.version ? 1 : 0))
      .map(clone);
  }

  async createHostChallenge(row: HostChallenge): Promise<HostChallenge> {
    const full: HostChallenge = {
      ...row,
      answered_at: row.answered_at ?? null,
      ok: row.ok ?? null,
    };
    this.hostChallenges.set(full.id, full);
    return clone(full);
  }

  async getHostChallenge(id: string): Promise<HostChallenge | null> {
    const row = this.hostChallenges.get(id);
    return row ? clone(row) : null;
  }

  async getLatestHostChallenge(hostId: string): Promise<HostChallenge | null> {
    const rows = [...this.hostChallenges.values()]
      .filter((c) => c.host_id === hostId)
      .sort((a, b) => b.issued_at - a.issued_at || (a.id < b.id ? 1 : -1));
    return rows.length ? clone(rows[0]!) : null;
  }

  async latestHostChallenges(hostIds: readonly string[]): Promise<Map<string, HostChallenge>> {
    const latest = new Map<string, HostChallenge>();
    for (const hostId of new Set(hostIds)) {
      const row = await this.getLatestHostChallenge(hostId);
      if (row) latest.set(hostId, row);
    }
    return latest;
  }

  async answerHostChallenge(id: string, answeredAt: number, ok: boolean): Promise<HostChallenge | null> {
    const row = this.hostChallenges.get(id);
    if (!row || row.answered_at !== null) return null;
    row.answered_at = answeredAt;
    row.ok = ok ? 1 : 0;
    return clone(row);
  }

  async listRecentHostChallenges(hostId: string, limit = 10): Promise<HostChallenge[]> {
    return [...this.hostChallenges.values()]
      .filter((c) => c.host_id === hostId)
      .sort((a, b) => b.issued_at - a.issued_at || (a.id < b.id ? 1 : -1))
      .slice(0, Math.max(0, limit))
      .map(clone);
  }

  async appendAuditLog(row: Omit<AuditEvent, "prev_hash" | "hash">): Promise<AuditEvent> {
    if (this.auditById.has(row.id)) throw Object.assign(new Error("audit_id_taken"), { code: "audit_id_taken" });
    const orgId = row.org_id ?? null;
    const before = this.auditTurn;
    let done = () => {};
    this.auditTurn = new Promise((resolve) => (done = resolve));
    await before;
    try {
      return await this.addAudit(row, orgId);
    } finally {
      done();
    }
  }

  private auditTurn: Promise<void> = Promise.resolve();

  private async addAudit(row: Omit<AuditEvent, "prev_hash" | "hash">, orgId: string | null): Promise<AuditEvent> {
    const tip = await this.latestAuditTip(orgId);
    const prev = tip?.hash ?? (await this.getAuditAnchor(orgId)) ?? "";
    const fullInput = {
      id: row.id,
      org_id: orgId,
      actor_type: row.actor_type,
      actor_id: row.actor_id,
      action: row.action,
      target_type: row.target_type,
      target_id: row.target_id ?? null,
      ip: row.ip ?? null,
      ua: row.ua ?? null,
      meta_json: row.meta_json ?? "{}",
      ts: nextAuditTs(tip?.ts, row.ts),
    };
    const hash = await hashAuditRow(fullInput, prev);
    const full: AuditEvent = { ...fullInput, prev_hash: prev, hash };
    this.auditLog.push(full);
    this.auditById.set(full.id, full);
    return clone(full);
  }

  async getAuditEvent(id: string): Promise<AuditEvent | null> {
    const row = this.auditById.get(id);
    return row ? clone(row) : null;
  }

  async listAuditLog(opts: AuditListOpts = {}): Promise<AuditEvent[]> {
    const limit = Math.min(Math.max(opts.limit ?? 100, 0), 500);
    let rows = [...this.auditLog];
    if (opts.orgId !== undefined) rows = rows.filter((e) => (e.org_id ?? null) === opts.orgId);
    if (opts.action) rows = rows.filter((e) => opts.action!.split(",").includes(e.action));
    if (opts.actorId) rows = rows.filter((e) => e.actor_id === opts.actorId);

    let afterTs = opts.afterTs;
    let afterId = opts.afterId ?? null;
    if (afterId && afterTs === undefined) {
      const after = this.auditById.get(afterId);
      if (after) afterTs = after.ts;
      else afterId = null;
    }
    const useCursor = Boolean(afterId) || (afterTs !== undefined && afterTs > 0);
    if (useCursor && afterTs !== undefined) {
      const idBound = afterId ?? "";
      rows = rows.filter((e) => (opts.newest ? e.ts < afterTs! || (e.ts === afterTs && e.id < idBound) : e.ts > afterTs! || (e.ts === afterTs && e.id > idBound)));
    }

    if (opts.untilTs !== undefined) rows = rows.filter((e) => e.ts <= opts.untilTs!);
    const way = opts.newest ? -1 : 1;
    return rows
      .sort((a, b) => way * (a.ts - b.ts || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)))
      .slice(0, limit)
      .map(clone);
  }

  async getAuditSiemState(): Promise<AuditSiemState | null> {
    return this.siemState ? clone(this.siemState) : null;
  }

  async putAuditSiemState(row: AuditSiemState): Promise<AuditSiemState> {
    this.siemState = { ...row, id: row.id || "default" };
    return clone(this.siemState);
  }

  async upsertOrgModel(row: OrgModel): Promise<OrgModel> {
    const visibility = row.visibility === "public" ? "public" : "private";
    const full: OrgModel = {
      org_id: row.org_id,
      model_id: row.model_id,
      artifacts_json: row.artifacts_json ?? "{}",
      context_length: row.context_length,
      visibility,
    };
    this.orgModels.set(`${full.org_id}\u0000${full.model_id}`, full);
    return clone(full);
  }

  async getOrgModel(orgId: string, modelId: string): Promise<OrgModel | null> {
    const row = this.orgModels.get(`${orgId}\u0000${modelId}`);
    return row ? clone(row) : null;
  }

  async listOrgModels(orgId: string): Promise<OrgModel[]> {
    return [...this.orgModels.values()]
      .filter((m) => m.org_id === orgId)
      .sort((a, b) => (a.model_id < b.model_id ? -1 : a.model_id > b.model_id ? 1 : 0))
      .map(clone);
  }

  async deleteOrgModel(orgId: string, modelId: string): Promise<boolean> {
    return this.orgModels.delete(`${orgId}\u0000${modelId}`);
  }

  async updateHostUnverifiable(hostId: string, unverifiable: number, now: number): Promise<Host | null> {
    const row = this.hosts.get(hostId);
    if (!row) return null;
    row.unverifiable = unverifiable ? 1 : 0;
    row.updated_at = now;
    return clone(row);
  }

  async upsertVerifier(row: Verifier): Promise<Verifier> {
    const full: Verifier = { ...row, quant: row.quant ?? null };
    this.verifiers.set(full.host_id, full);
    return clone(full);
  }

  async getVerifier(hostId: string): Promise<Verifier | null> {
    const row = this.verifiers.get(hostId);
    return row ? clone(row) : null;
  }

  async listVerifiers(): Promise<Verifier[]> {
    return [...this.verifiers.values()].sort((a, b) => a.host_id.localeCompare(b.host_id)).map(clone);
  }

  async createVerifyJob(row: VerifyJob): Promise<VerifyJob> {
    const full: VerifyJob = {
      ...row,
      verdict: row.verdict ?? "pending",
      positions_k: row.positions_k ?? 0,
      agreement: row.agreement ?? null,
      kl: row.kl ?? null,
      resolved_at: row.resolved_at ?? null,
      request_json: row.request_json ?? null,
      positions_json: row.positions_json ?? null,
      leased_at: row.leased_at ?? null,
      attempts: row.attempts ?? 0,
      shadow_id: row.shadow_id ?? null,
    };
    this.verifyJobs.set(full.id, full);
    return clone(full);
  }

  async getVerifyJob(id: string): Promise<VerifyJob | null> {
    const row = this.verifyJobs.get(id);
    return row ? clone(row) : null;
  }

  async listOpenVerifyJobs(limit: number): Promise<VerifyJob[]> {
    return [...this.verifyJobs.values()]
      .filter((v) => v.resolved_at == null)
      .sort((a, b) => a.created_at - b.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(0, Math.max(0, limit))
      .map(clone);
  }

  async claimVerifyJob(id: string, verifierHostId: string, now: number, staleBefore: number): Promise<boolean> {
    const row = this.verifyJobs.get(id);
    if (!row || row.resolved_at != null || (row.leased_at != null && row.leased_at >= staleBefore)) return false;
    row.verifier_host_id = verifierHostId;
    row.leased_at = now;
    row.attempts = (row.attempts ?? 0) + 1;
    return true;
  }

  async releaseVerifyJob(id: string): Promise<void> {
    const row = this.verifyJobs.get(id);
    if (!row || row.resolved_at != null) return;
    row.leased_at = null;
    row.verifier_host_id = null;
  }

  async resolveVerifyJob(
    id: string,
    verdict: "pass" | "mismatch" | "unverifiable",
    now: number,
    stats?: { agreement?: number | null; kl?: number | null; positionsK?: number },
  ): Promise<VerifyJob | null> {
    const row = this.verifyJobs.get(id);
    if (!row || row.resolved_at != null) return null;
    row.verdict = verdict;
    row.resolved_at = now;
    if (stats?.agreement !== undefined) row.agreement = stats.agreement ?? null;
    if (stats?.kl !== undefined) row.kl = stats.kl ?? null;
    if (stats?.positionsK !== undefined) row.positions_k = stats.positionsK;
    return clone(row);
  }

  async listVerifyJobsForHost(hostId: string, limit: number): Promise<VerifyJob[]> {
    return [...this.verifyJobs.values()]
      .filter((v) => v.host_id === hostId)
      .sort(newestFirst)
      .slice(0, Math.max(0, limit))
      .map(clone);
  }

  async listVerifyJobsForJob(jobId: string): Promise<VerifyJob[]> {
    return [...this.verifyJobs.values()]
      .filter((v) => v.job_id === jobId)
      .sort(newestFirst)
      .map(clone);
  }

  private modelDemandKey(model: string, hour: number): string {
    return `${model}\0${hour}`;
  }

  private forDemand(): Job[] {
    const tester = [...this.accounts.values()].find((account) => account.email === SHADOW_BUYER_EMAIL)?.id;
    return [...this.jobs.values()].filter((job) => job.buyer_account_id !== tester && job.billable === 1);
  }

  async countDemand(since: number): Promise<DemandCount[]> {
    const counts = new Map<string, DemandCount>();
    for (const job of this.forDemand()) {
      if (job.created_at < since) continue;
      const hour = Math.floor(job.created_at / 3_600_000) * 3_600_000;
      const key = `${job.model}\n${hour}`;
      const row = counts.get(key) ?? { model: job.model, hour, requests: 0, unmet: 0, open: 0 };
      row.requests += 1;
      if (job.status === "failed" || job.status === "expired") row.unmet += 1;
      else if (job.status !== "completed") row.open += 1;
      counts.set(key, row);
    }
    return [...counts.values()].sort((a, b) => (a.model === b.model ? a.hour - b.hour : a.model < b.model ? -1 : 1));
  }

  async countOpenQuestions(): Promise<Array<{ model: string; open: number }>> {
    const counts = new Map<string, number>();
    for (const job of this.forDemand()) if (job.status === "queued" || job.status === "leased" || job.status === "running") counts.set(job.model, (counts.get(job.model) ?? 0) + 1);
    return [...counts].map(([model, open]) => ({ model, open })).sort((a, b) => (a.model < b.model ? -1 : 1));
  }

  async saveModelDemand(rows: ModelDemand[]): Promise<void> {
    for (const row of rows) this.modelDemand.set(this.modelDemandKey(row.model, row.hour), { ...row });
  }

  async noteTurnedAway(model: string, hour: number, accountId: string): Promise<void> {
    const key = this.modelDemandKey(model, hour);
    const held = this.turnedAway.get(key) ?? { model, hour, accounts: new Set<string>() };
    held.accounts.add(accountId);
    this.turnedAway.set(key, held);
  }

  async pullBackHeartbeats(now: number, latest: number): Promise<void> {
    for (const host of this.hosts.values()) if ((host.last_heartbeat_at ?? 0) > latest) host.last_heartbeat_at = now;
  }

  async getModelDemand(model: string, hour: number): Promise<ModelDemand | null> {
    const row = this.modelDemand.get(this.modelDemandKey(model, hour));
    return row ? clone(row) : null;
  }

  async listModelDemandSince(sinceHour: number): Promise<ModelDemand[]> {
    const rows = new Map([...this.modelDemand].map(([key, row]) => [key, { ...row, turned_away: 0 }]));
    for (const [key, { model, hour, accounts }] of this.turnedAway) {
      rows.set(key, { ...(rows.get(key) ?? { model, hour, requests: 0, unmet: 0, queue_depth: 0, updated_at: 0 }), turned_away: accounts.size });
    }
    return [...rows.values()]
      .filter((r) => r.hour >= sinceHour)
      .sort((a, b) => b.hour - a.hour || (a.model < b.model ? -1 : a.model > b.model ? 1 : 0))
      .map(clone);
  }

  async updateModelPrices(id: string, inputMicrousd: number, outputMicrousd: number): Promise<CatalogModel | null> {
    const row = this.models.get(id);
    if (!row) return null;
    row.input_microusd_per_token = inputMicrousd;
    row.output_microusd_per_token = outputMicrousd;
    return clone(row);
  }

  async getPricingPolicy(): Promise<PricingPolicy> {
    return clone(this.pricingPolicy ?? DEFAULT_PRICING_POLICY);
  }

  async putPricingPolicy(row: PricingPolicy): Promise<PricingPolicy> {
    const full: PricingPolicy = { ...row, id: row.id || "default" };
    this.pricingPolicy = full;
    return clone(full);
  }

  async claimPricingRun(seen: PricingPolicy, now: number): Promise<boolean> {
    if ((this.pricingPolicy ?? DEFAULT_PRICING_POLICY).last_run_at !== seen.last_run_at) return false;
    this.pricingPolicy = { ...(this.pricingPolicy ?? seen), id: seen.id || "default", last_run_at: now, updated_at: now };
    return true;
  }

  async getPricingOverride(modelId: string): Promise<PricingOverride | null> {
    const row = this.pricingOverrides.get(modelId);
    return row ? clone(row) : null;
  }

  async putPricingOverride(row: PricingOverride): Promise<PricingOverride> {
    const full: PricingOverride = {
      model_id: row.model_id,
      prompt_microusd: row.prompt_microusd ?? null,
      completion_microusd: row.completion_microusd ?? null,
      frozen: row.frozen ? 1 : 0,
      updated_at: row.updated_at,
    };
    this.pricingOverrides.set(full.model_id, full);
    return clone(full);
  }

  async listPricingOverrides(): Promise<PricingOverride[]> {
    return [...this.pricingOverrides.values()]
      .sort((a, b) => (a.model_id < b.model_id ? -1 : a.model_id > b.model_id ? 1 : 0))
      .map(clone);
  }

  async insertPricingChange(row: PricingChange): Promise<PricingChange> {
    const full: PricingChange = {
      ...row,
      median_prompt_microusd: row.median_prompt_microusd ?? null,
      median_completion_microusd: row.median_completion_microusd ?? null,
    };
    this.pricingChanges.push(full);
    return clone(full);
  }

  async listPricingChanges(modelId?: string, limit = 100): Promise<PricingChange[]> {
    const cap = Math.min(Math.max(limit, 0), 500);
    return this.pricingChanges
      .filter((r) => (modelId ? r.model_id === modelId : true))
      .sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(0, cap)
      .map(clone);
  }

  async listVerifyStats(): Promise<VerifyHostStats[]> {
    const map = new Map<string, VerifyHostStats>();
    for (const job of this.jobs.values()) {
      if (!job.host_id) continue;
      if (job.status !== "completed" && (job.unverifiable ?? 0) !== 1 && !job.verify_status) continue;
      if (job.status !== "completed") continue;
      const key = `${job.host_id}\u0000${job.model}`;
      const row = map.get(key) ?? { host_id: job.host_id, model: job.model, n: 0, pass: 0, mismatch: 0, unverifiable: 0 };
      row.n += 1;
      if ((job.unverifiable ?? 0) === 1 || job.verify_status === "unverifiable") row.unverifiable += 1;
      else if (job.verify_status === "pass") row.pass += 1;
      else if (job.verify_status === "mismatch") row.mismatch += 1;
      map.set(key, row);
    }
    for (const v of this.verifyJobs.values()) {
      if (v.verdict !== "pass" && v.verdict !== "mismatch") continue;
      const key = `${v.host_id}\u0000${v.model}`;
      const row = map.get(key) ?? { host_id: v.host_id, model: v.model, n: 0, pass: 0, mismatch: 0, unverifiable: 0 };
      if (v.verdict === "pass") {
      }
      map.set(key, row);
    }
    return [...map.values()].sort((a, b) => a.host_id.localeCompare(b.host_id) || a.model.localeCompare(b.model));
  }

  async getReferralCode(accountId: string): Promise<ReferralCode | null> {
    const row = this.referralCodes.get(accountId);
    return row ? clone(row) : null;
  }

  async getReferralCodeByCode(code: string): Promise<ReferralCode | null> {
    const row = [...this.referralCodes.values()].find((r) => r.code === code);
    return row ? clone(row) : null;
  }

  async createReferralCode(row: ReferralCode): Promise<ReferralCode> {
    if (this.referralCodes.has(row.account_id)) {
      throw Object.assign(new Error("referral_exists"), { code: "referral_exists" });
    }
    if ([...this.referralCodes.values()].some((r) => r.code === row.code)) {
      throw Object.assign(new Error("referral_code_taken"), { code: "referral_code_taken" });
    }
    const full: ReferralCode = { ...row };
    this.referralCodes.set(full.account_id, full);
    return clone(full);
  }

  async applyReferral(row: Referral): Promise<Referral | null> {
    if (this.referrals.has(row.referee_id)) return null;
    const full: Referral = { ...row, credited_at: row.credited_at ?? null };
    this.referrals.set(full.referee_id, full);
    return clone(full);
  }

  async getReferralByReferee(refereeId: string): Promise<Referral | null> {
    const row = this.referrals.get(refereeId);
    return row ? clone(row) : null;
  }

  async listReferralsByReferrer(referrerId: string): Promise<Referral[]> {
    return [...this.referrals.values()]
      .filter((r) => r.referrer_id === referrerId)
      .sort((a, b) => a.applied_at - b.applied_at || (a.referee_id < b.referee_id ? -1 : 1))
      .map(clone);
  }

  async markReferralCredited(refereeId: string, now: number): Promise<Referral | null> {
    const row = this.referrals.get(refereeId);
    if (!row || row.credited_at != null) return null;
    row.credited_at = now;
    return clone(row);
  }

  async referralStats(accountId: string): Promise<ReferralStats> {
    const own = this.referralCodes.get(accountId);
    const applied = this.referrals.get(accountId);
    const referred = [...this.referrals.values()].filter((r) => r.referrer_id === accountId);
    const credited = referred.filter((r) => r.credited_at != null).length;
    return {
      code: own?.code ?? null,
      referrals: referred.length,
      credited,
      credits_earned_microusd: credited * 2 * USD_MICRO,
      applied_code: applied?.code ?? null,
    };
  }

  async recordUsdcDeposit(row: UsdcDeposit): Promise<boolean> {
    const txHash = row.tx_hash.trim().toLowerCase();
    if (this.usdcDeposits.has(txHash)) return false;
    const full: UsdcDeposit = { ...row, tx_hash: txHash };
    this.usdcDeposits.set(txHash, full);
    return true;
  }

  async getUsdcDeposit(txHash: string): Promise<UsdcDeposit | null> {
    const row = this.usdcDeposits.get(txHash.trim().toLowerCase());
    return row ? clone(row) : null;
  }

  async upsertDiscordLink(row: DiscordLink): Promise<DiscordLink> {
    const existing = this.discordLinks.get(row.discord_user_id);
    const full: DiscordLink = {
      discord_user_id: row.discord_user_id,
      account_id: row.account_id,
      pool_id: row.pool_id ?? null,
      created_at: existing?.created_at ?? row.created_at,
      updated_at: row.updated_at,
    };
    this.discordLinks.set(full.discord_user_id, full);
    return clone(full);
  }

  async getDiscordLinkByUserId(discordUserId: string): Promise<DiscordLink | null> {
    const row = this.discordLinks.get(discordUserId);
    return row ? clone(row) : null;
  }

  async getDiscordLinkByAccountId(accountId: string): Promise<DiscordLink | null> {
    const matches = [...this.discordLinks.values()].filter((l) => l.account_id === accountId);
    matches.sort((a, b) => b.updated_at - a.updated_at || (a.discord_user_id < b.discord_user_id ? -1 : 1));
    const row = matches[0];
    return row ? clone(row) : null;
  }

  async createDeviceCode(row: DeviceCode): Promise<DeviceCode> {
    const userCode = normalizeUserCode(row.user_code);
    if (this.deviceCodes.has(row.device_code)) {
      throw Object.assign(new Error("device_code_taken"), { code: "device_code_taken" });
    }
    if (this.deviceCodesByUser.has(userCode)) {
      throw Object.assign(new Error("user_code_taken"), { code: "user_code_taken" });
    }
    const full: DeviceCode = {
      ...row,
      user_code: userCode,
      account_id: row.account_id ?? null,
      last_polled_at: row.last_polled_at ?? null,
    };
    this.deviceCodes.set(full.device_code, full);
    this.deviceCodesByUser.set(userCode, full.device_code);
    return clone(full);
  }

  async getDeviceCode(deviceCode: string): Promise<DeviceCode | null> {
    const row = this.deviceCodes.get(deviceCode);
    return row ? clone(row) : null;
  }

  async getDeviceCodeByUserCode(userCode: string): Promise<DeviceCode | null> {
    const id = this.deviceCodesByUser.get(normalizeUserCode(userCode));
    const row = id ? this.deviceCodes.get(id) : undefined;
    return row ? clone(row) : null;
  }

  async approveDeviceCode(userCode: string, accountId: string, now: number, poolIds: readonly string[] = []): Promise<DeviceCode | null> {
    const row = await this.getDeviceCodeByUserCode(userCode);
    if (!row) return null;
    if (row.expires_at <= now) return null;
    if (row.status === "approved" && row.account_id === accountId) return clone(this.deviceCodes.get(row.device_code)!);
    if (row.status !== "pending") return null;
    const stored = this.deviceCodes.get(row.device_code);
    if (!stored) return null;
    stored.account_id = accountId;
    stored.status = "approved";
    stored.pool_ids = JSON.stringify(poolIds);
    return clone(stored);
  }

  async denyDeviceCode(userCode: string, now: number): Promise<DeviceCode | null> {
    const row = await this.getDeviceCodeByUserCode(userCode);
    const stored = row && this.deviceCodes.get(row.device_code);
    if (!stored || stored.status !== "pending" || stored.expires_at <= now) return null;
    stored.status = "denied";
    return clone(stored);
  }

  async consumeDeviceCode(deviceCode: string, now: number): Promise<DeviceCode | null> {
    const row = this.deviceCodes.get(deviceCode);
    if (!row || row.status !== "approved" || row.expires_at <= now) return null;
    row.status = "used";
    return clone(row);
  }

  async recordDeviceCodePoll(deviceCode: string, now: number): Promise<DeviceCode | null> {
    const row = this.deviceCodes.get(deviceCode);
    if (!row) return null;
    row.last_polled_at = now;
    return clone(row);
  }

  async expireDeviceCode(deviceCode: string, now: number): Promise<boolean> {
    const row = this.deviceCodes.get(deviceCode);
    if (!row || row.expires_at > now) return false;
    if (row.status !== "pending" && row.status !== "approved") return false;
    row.status = "expired";
    return true;
  }

  async purgeDeviceCodes(before: number, limit: number): Promise<number> {
    const doomed = [...this.deviceCodes.values()]
      .filter((row) => row.expires_at < before)
      .sort((a, b) => a.expires_at - b.expires_at)
      .slice(0, limit);
    for (const row of doomed) {
      this.deviceCodes.delete(row.device_code);
      this.deviceCodesByUser.delete(row.user_code);
    }
    return doomed.length;
  }

  async upsertFederationPeer(row: FederationPeer): Promise<FederationPeer> {
    const full: FederationPeer = {
      ...row,
      name: row.name ?? null,
      coordinator_id: row.coordinator_id ?? null,
      pubkey: row.pubkey ?? null,
      federation_key: row.federation_key ?? null,
      share_bps: row.share_bps ?? 8000,
      last_fetched_at: row.last_fetched_at ?? null,
      last_error: row.last_error ?? null,
    };
    this.federationPeers.set(full.id, full);
    return clone(full);
  }

  async getFederationPeer(id: string): Promise<FederationPeer | null> {
    const row = this.federationPeers.get(id);
    return row ? clone(row) : null;
  }

  async listFederationPeers(): Promise<FederationPeer[]> {
    return [...this.federationPeers.values()].sort(oldestFirst).map(clone);
  }

  async updateFederationPeer(id: string, patch: Partial<FederationPeer>, now: number): Promise<FederationPeer | null> {
    const row = this.federationPeers.get(id);
    if (!row) return null;
    Object.assign(row, patch, { id: row.id, created_at: row.created_at, updated_at: now });
    return clone(row);
  }

  async deleteFederationPeer(id: string): Promise<boolean> {
    this.federationSummaries.delete(id);
    this.federationSettlements = this.federationSettlements.filter((s) => s.peer_id !== id);
    return this.federationPeers.delete(id);
  }

  async putFederationSummary(row: FederationSummary): Promise<FederationSummary> {
    const full: FederationSummary = { ...row };
    this.federationSummaries.set(full.peer_id, full);
    return clone(full);
  }

  async getFederationSummary(peerId: string): Promise<FederationSummary | null> {
    const row = this.federationSummaries.get(peerId);
    return row ? clone(row) : null;
  }

  async insertFederationSettlement(row: FederationSettlement): Promise<FederationSettlement> {
    const full: FederationSettlement = { ...row };
    this.federationSettlements.push(full);
    return clone(full);
  }

  async listFederationSettlements(peerId?: string): Promise<FederationSettlement[]> {
    return this.federationSettlements
      .filter((s) => (peerId ? s.peer_id === peerId : true))
      .sort(oldestFirst)
      .map(clone);
  }

  private auditAnchors = new Map<string, string>();

  async getAuditAnchor(orgId: string | null): Promise<string | null> {
    return this.auditAnchors.get(orgId ?? "") ?? null;
  }

  async purgeAuditLog(orgBefore: number, otherBefore: number, limit: number, _now: number): Promise<number> {
    const rows = this.auditLog
      .filter((event) => event.ts < (event.org_id == null ? otherBefore : orgBefore))
      .sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : 1))
      .slice(0, limit);
    for (const { chain, hash } of lastOfEachChain(rows)) this.auditAnchors.set(chain, hash);
    const gone = new Set(rows.map((row) => row.id));
    this.auditLog = this.auditLog.filter((event) => !gone.has(event.id));
    for (const id of gone) this.auditById.delete(id);
    return rows.length;
  }

  async auditSeen(action: string, actorType: string, ip: string | null, since: number): Promise<boolean> {
    return this.auditLog.some((event) => event.ts >= since && event.org_id == null && event.action === action && event.actor_type === actorType && (event.ip ?? null) === ip);
  }

  private async latestAuditTip(orgId: string | null): Promise<{ hash: string; ts: number } | null> {
    const rows = this.auditLog
      .filter((e) => (e.org_id ?? null) === orgId)
      .sort((a, b) => b.ts - a.ts || (a.id < b.id ? 1 : -1));
    const tip = rows[0];
    return tip ? { hash: tip.hash, ts: tip.ts } : null;
  }

  private hostModels = new Map<string, HostModel>();
  private trainings = new Map<string, Training>();
  private trainingComputers = new Map<string, TrainingComputer>();
  private trainingRounds = new Map<string, TrainingRound>();
  private upkeepRuns = new Map<string, number>();
  private offlineNotices = new Map<string, number>();

  async listHostModels(hostIds: readonly string[]): Promise<HostModel[]> {
    const wanted = new Set(hostIds);
    return [...this.hostModels.values()]
      .filter((row) => wanted.has(row.host_id))
      .sort((a, b) => a.created_at - b.created_at || (a.model_id < b.model_id ? -1 : 1))
      .map(clone);
  }

  async getHostModel(hostId: string, modelId: string): Promise<HostModel | null> {
    const row = this.hostModels.get(`${hostId}|${modelId}`);
    return row ? clone(row) : null;
  }

  async findHostModel(modelId: string): Promise<HostModel | null> {
    const row = [...this.hostModels.values()].find((item) => item.model_id === modelId);
    return row ? clone(row) : null;
  }

  async putHostModel(row: HostModel): Promise<void> {
    this.hostModels.set(`${row.host_id}|${row.model_id}`, clone(row));
  }

  async putHostModels(rows: readonly HostModel[]): Promise<void> {
    for (const row of rows) {
      await this.putHostModel(row);
      await this.bumpHostLibrary(row.host_id);
    }
  }

  async removeHostModel(hostId: string, modelId: string): Promise<boolean> {
    return this.hostModels.delete(`${hostId}|${modelId}`);
  }

  async removeModelEverywhere(modelId: string): Promise<string[]> {
    const held = [...this.hostModels.entries()].filter(([, row]) => row.model_id === modelId);
    for (const [key] of held) this.hostModels.delete(key);
    return held.map(([, row]) => row.host_id).sort();
  }

  async activeTrainingHosts(hostIds: readonly string[]): Promise<string[]> {
    const asked = new Set(hostIds);
    const busy = [...this.trainingComputers.values()].filter((row) => asked.has(row.host_id) && ["running", "finishing"].includes(this.trainings.get(row.training_id)?.status ?? ""));
    return [...new Set(busy.map((row) => row.host_id))].sort();
  }

  async reportHostModels(hostId: string, reports: readonly LibraryReport[], now: number, order?: ReportOrder | null): Promise<void> {
    if (reports.length === 0) return;
    const host = this.hosts.get(hostId);
    if (order && host) {
      const newer = host.library_run == null || host.library_seq == null || order.run > host.library_run || (order.run === host.library_run && order.seq > host.library_seq);
      if (!newer) return;
      host.library_run = order.run;
      host.library_seq = order.seq;
    }
    for (const report of reports) {
      const row = this.hostModels.get(`${hostId}|${report.id}`);
      if (row) Object.assign(row, { state: report.state, done_bytes: report.done, error: report.error, updated_at: now, ...(row.make && report.size ? { size_bytes: report.size } : {}) });
    }
  }

  async setHostLibrary(hostId: string, managed: boolean): Promise<void> {
    const row = this.hosts.get(hostId);
    if (row) row.library_rev = managed ? (row.library_rev ?? 0) : null;
  }

  async setHostToken(hostId: string, tokenId: string): Promise<void> {
    const row = this.hosts.get(hostId);
    if (row) row.token_id = tokenId;
  }

  async bumpHostLibrary(hostId: string): Promise<number> {
    const row = this.hosts.get(hostId);
    if (row?.library_rev == null) return 0;
    row.library_rev += 1;
    return row.library_rev;
  }

  async createTraining(row: Training): Promise<Training> {
    await this.startTraining(row, Number.MAX_SAFE_INTEGER);
    return clone(row);
  }

  async startTraining(row: Training, mostActive: number): Promise<boolean> {
    const active = [...this.trainings.values()].filter((held) => held.account_id === row.account_id && ["running", "finishing"].includes(held.status));
    if (active.length >= mostActive) return false;
    this.trainings.set(row.id, clone(row));
    return true;
  }

  async getTraining(id: string): Promise<Training | null> {
    const row = this.trainings.get(id);
    return row ? clone(row) : null;
  }

  async findTrainingByModel(modelId: string): Promise<Training | null> {
    const row = [...this.trainings.values()].find((item) => item.model_id === modelId);
    return row ? clone(row) : null;
  }

  async updateTraining(id: string, patch: Partial<Omit<Training, "id">>): Promise<Training | null> {
    const row = this.trainings.get(id);
    if (!row) return null;
    Object.assign(row, patch);
    return clone(row);
  }

  async deleteTraining(id: string): Promise<boolean> {
    for (const [key, row] of this.trainingComputers) if (row.training_id === id) this.trainingComputers.delete(key);
    for (const [key, row] of this.trainingRounds) if (row.training_id === id) this.trainingRounds.delete(key);
    return this.trainings.delete(id);
  }

  async listActiveTrainingsInPool(poolId: string): Promise<Training[]> {
    return [...this.trainings.values()].filter((row) => row.pool_id === poolId && (row.status === "running" || row.status === "finishing")).map(clone);
  }

  async listOwnTrainings(accountId: string): Promise<Training[]> {
    return [...this.trainings.values()].filter((row) => row.account_id === accountId).sort(newestFirst).map(clone);
  }

  async listTrainingsEnded(since: number, limit: number): Promise<Training[]> {
    return [...this.trainings.values()]
      .filter((row) => (row.status === "done" || row.status === "failed") && row.updated_at >= since && (row.finished_at ?? 0) >= since)
      .sort((a, b) => a.finished_at! - b.finished_at! || (a.id < b.id ? -1 : 1))
      .slice(0, limit)
      .map(clone);
  }

  async listTrainingsForAccount(accountId: string, limit: number): Promise<Training[]> {
    const pools = new Set((await this.listPoolsForAccount(accountId)).map((pool) => pool.id));
    return [...this.trainings.values()]
      .filter((row) => row.account_id === accountId || (row.pool_id !== null && pools.has(row.pool_id)))
      .sort((a, b) => b.created_at - a.created_at || (a.id < b.id ? 1 : -1))
      .slice(0, limit)
      .map(clone);
  }

  async listForgottenTrainings(before: number, limit: number): Promise<Training[]> {
    return [...this.trainings.values()]
      .filter((row) => (row.status === "running" || row.status === "finishing") && row.updated_at < before)
      .sort((a, b) => a.updated_at - b.updated_at)
      .slice(0, limit)
      .map((row) => ({ ...row }));
  }

  async addTrainingComputer(row: TrainingComputer): Promise<void> {
    this.trainingComputers.set(`${row.training_id}|${row.host_id}`, clone(row));
  }

  async removeTrainingComputer(trainingId: string, hostId: string): Promise<boolean> {
    return this.trainingComputers.delete(`${trainingId}|${hostId}`);
  }

  async listTrainingComputers(trainingId: string): Promise<TrainingComputer[]> {
    return [...this.trainingComputers.values()].filter((row) => row.training_id === trainingId).sort((a, b) => a.added_at - b.added_at || (a.host_id < b.host_id ? -1 : 1)).map(clone);
  }

  async activeTrainingForHost(hostId: string): Promise<Training | null> {
    const active = [...this.trainingComputers.values()]
      .filter((row) => row.host_id === hostId)
      .flatMap((row) => this.trainings.get(row.training_id) ?? [])
      .filter((row) => row.status === "running" || row.status === "finishing")
      .sort(oldestFirst);
    return active[0] ? clone(active[0]) : null;
  }

  async putTrainingRound(row: TrainingRound, kept: number): Promise<void> {
    this.trainingRounds.set(`${row.training_id}|${row.number}`, clone(row));
    for (const [key, old] of this.trainingRounds) if (old.training_id === row.training_id && old.number <= row.number - kept) this.trainingRounds.delete(key);
  }

  async listRoundSummaries(trainingId: string, limit: number): Promise<RoundSummary[]> {
    return [...this.trainingRounds.values()]
      .filter((row) => row.training_id === trainingId)
      .sort((a, b) => b.number - a.number)
      .slice(0, limit)
      .map((row) => {
        const { seconds = null, check = null, loss = null, chunks } = JSON.parse(row.record_json) as Partial<RoundSummary> & { chunks?: unknown[] };
        return { number: row.number, at: row.closed_at, seconds, check, loss, parts: chunks?.length ?? 0 };
      });
  }

  async getTrainingRound(trainingId: string, number: number): Promise<TrainingRound | null> {
    const row = this.trainingRounds.get(`${trainingId}|${number}`);
    return row ? clone(row) : null;
  }
}
