import type { Pause } from "../hosts/pause";
import type { HostSpeed, SpeedAudience } from "../jobs/speed";
import type { LibraryReport } from "@neuronpool/shared";
import type { CatalogModel } from "../catalog";
import type { ReputationEvent } from "../hosts/reputation";
import type {
  Account,
  ApiKey,
  AuditEvent,
  AuditSiemState,
  BlessedBuild,
  ChannelUsage,
  Host,
  HostChallenge,
  HostModel,
  HostToken,
  Invoice,
  InvoiceRun,
  PurchaseHold,
  Job,
  JobLatency,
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
  Training,
  TrainingComputer,
  RoundSummary,
  TrainingRound,
  Pool,
  PoolInvite,
  PoolMember,
  PoolRole,
  PoolAnswers,
  PoolUsage,
  PoolUsageTotals,
  ReleaseManifest,
  HostStatsDaily,
  JobReliability,
  ModelDemand,
  PricingChange,
  PricingOverride,
  PricingPolicy,
  PasswordReset,
  Session,
  ShadowJob,
  ShadowVerdict,
  TrustLevel,
  DayUsage,
  PoolSize,
  UsageSummary,
  HostEarningsSummary,
  HostRoutingLoad,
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
  Verifier,
  VerifyHostStats,
  VerifyJob,
  StaleJobCuts,
} from "../types";

export type AuditListOpts = {
  untilTs?: number;
  orgId?: string | null;
  afterId?: string | null;
  afterTs?: number;
  action?: string | null;
  actorId?: string | null;
  limit?: number;
  newest?: boolean;
};

export type ReportOrder = { run: number; seq: number };

export const JOB_FIELDS = [
  "host_id",
  "status",
  "model",
  "stream",
  "request_json",
  "result_json",
  "error",
  "prompt_tokens",
  "completion_tokens",
  "gross_microusd",
  "refunded_microusd",
  "lease_expires_at",
  "completed_at",
  "assigned_host_id",
  "org_id",
  "unverifiable",
  "logprobs_blob_key",
  "logprobs_blob",
  "verify_status",
  "verify_mismatch_count",
  "commitment",
  "kind",
  "media_units",
  "started_at",
  "earlier_parts",
  "most_prompt_tokens",
  "most_completion_tokens",
  "progress",
] as const satisfies ReadonlyArray<keyof Job>;

export type JobPatch = Partial<Pick<Job, (typeof JOB_FIELDS)[number]>>;

export type PoolPatch = Partial<Omit<Pool, "id" | "org_id" | "created_at" | "updated_at">>;

export type JobUpdateGuard = { heldBy: string } | { waitingFor: string } | { unfinished: true };

export type PayoutKind = "stripe" | "usdc";

export type PoolWorkShare = { account_id: string; answers: number };

export const POOL_FIRST_MS = 30_000;
export const standsBack = (job: Pick<Job, "billable" | "created_at">, now: number): boolean => job.billable === 1 && job.created_at > now - POOL_FIRST_MS;
export const PAYOUT_KEY_PREFIX: Record<PayoutKind, string> = { stripe: "payout:", usdc: "payout_usdc:" };

export const HOST_FIELDS = ["trust_level", "sell_idle", "edr_provider", "edr_device_id", "called"] as const;
export type HostFields = Partial<Pick<Host, (typeof HOST_FIELDS)[number]>>;

export type PoolWorkNote = { host_id: string; day: number };
export type EarningTakenBack = { held_id: string; forfeit: LedgerEntry; refund: LedgerEntry | null };
export type EarningReleased = { held_id: string; out: LedgerEntry; into: LedgerEntry };

export type HoldLimit = { kind: "balance"; least: number; reasons: readonly string[] } | { kind: "month"; adds: number; from: number; to: number };

export type NeuronpoolStore = {
  createAccount(email: string, passwordHash: string, now: number, termsVersion?: string | null): Promise<Account>;
  getAccountByEmail(email: string): Promise<Account | null>;
  emailsOf(accountIds: readonly string[]): Promise<Map<string, string>>;
  getAccountByGoogleSub(googleSub: string): Promise<Account | null>;
  getAccountById(id: string): Promise<Account | null>;
  updateAccount(id: string, patch: Partial<Account>, now: number): Promise<Account | null>;
  listPayoutDue(kind: PayoutKind, week: string, minMicrousd: number, limit: number): Promise<Account[]>;
  listUnsettledJobs(completedBefore: number, limit: number): Promise<Job[]>;
  listReceiptAnswers(from: number, to: number, after: UpkeepMark, limit: number): Promise<ReceiptAnswer[]>;
  claimReceiptDay(row: ChainReceiptDay): Promise<boolean>;
  getReceiptDay(day: string): Promise<ChainReceiptDay | null>;
  setReceiptDayTxHash(day: string, txHash: string): Promise<ChainReceiptDay | null>;
  addReceiptPart(part: ChainReceiptPart, leaves: ChainReceiptLeaf[]): Promise<boolean>;
  listReceiptParts(day: string): Promise<ChainReceiptPart[]>;
  finishReceiptDay(day: string, root: string, leafCount: number): Promise<ChainReceiptDay | null>;
  getReceiptLeafByJob(jobId: string): Promise<ChainReceiptLeaf | null>;
  listReceiptLeaves(day: string, from?: number, to?: number): Promise<ChainReceiptLeaf[]>;
  listPendingInvoiceAccounts(monthKey: string, limit?: number): Promise<Account[]>;
  claimInvoiceMonth(row: InvoiceRun): Promise<boolean>;
  getInvoiceRun(accountId: string, monthKey: string): Promise<InvoiceRun | null>;
  getInvoiceRunByStripeId(stripeInvoiceId: string): Promise<InvoiceRun | null>;
  invoicedTotal(accountId: string): Promise<number>;
  holdPurchase(row: PurchaseHold, capMicrousd: number): Promise<boolean>;
  extendPurchaseHold(id: string, expiresAt: number): Promise<void>;
  releasePurchaseHold(id: string): Promise<void>;
  purchasesUnderway(accountId: string, now: number): Promise<number>;
  listAccountsPendingDeletion(now: number, limit?: number): Promise<Account[]>;

  createSession(accountId: string, now: number, ttlMs: number, about?: { browser: string | null; renews: boolean }): Promise<Session>;
  useSession(id: string, usedAt: number, expiresAt: number): Promise<void>;
  listSessions(accountId: string, now: number, limit: number): Promise<Session[]>;
  endSession(accountId: string, storedId: string): Promise<boolean>;
  endOtherSessions(accountId: string, keep: string | null): Promise<number>;
  putPasswordReset(row: PasswordReset): Promise<void>;
  findPasswordReset(id: string, now: number): Promise<PasswordReset | null>;
  takePasswordReset(id: string, now: number): Promise<PasswordReset | null>;
  endPasswordResets(accountId: string): Promise<void>;
  getSession(id: string): Promise<Session | null>;
  openSession(id: string): Promise<{ session: Session; account: Account } | null>;
  deleteSession(id: string): Promise<void>;

  createApiKey(row: Omit<ApiKey, "revoked_at">): Promise<ApiKey>;
  listApiKeys(accountId: string): Promise<ApiKey[]>;
  findApiKeyByHash(hash: string): Promise<ApiKey | null>;
  openApiKey(hash: string): Promise<{ key: ApiKey; account: Account } | null>;
  revokeApiKey(id: string, accountId: string, now: number): Promise<boolean>;
  revokeOldKeysNamed(name: string, before: number, now: number): Promise<number>;
  setApiKeyLimits(id: string, rpm: number | null, tpm: number | null): Promise<ApiKey | null>;

  channelUsage(since: number): Promise<ChannelUsage[]>;

  createHostToken(row: Omit<HostToken, "revoked_at">): Promise<HostToken>;
  listHostTokens(accountId: string): Promise<HostToken[]>;
  findHostTokenByHash(hash: string): Promise<HostToken | null>;
  openHostToken(hash: string): Promise<{ token: HostToken; account: Account } | null>;
  revokeHostToken(id: string, accountId: string, now: number): Promise<boolean>;
  retireHostToken(id: string, now: number): Promise<boolean>;

  upsertHost(row: Host): Promise<Host>;
  setHostFields(id: string, fields: HostFields, now: number): Promise<Host | null>;
  getHost(id: string): Promise<Host | null>;
  listHosts(accountId?: string): Promise<Host[]>;
  countLiveHosts(accountId: string): Promise<number>;

  revokeHost(id: string, accountId: string, now: number): Promise<boolean>;

  rotateHostKeys(
    hostId: string,
    next: { sign_pubkey: string; seal_pubkey: string },
    now: number,
    graceMs: number,
  ): Promise<Host | null>;
  heartbeat(hostId: string, now: number, modelsJson?: string, residentModelsJson?: string, pause?: Pause | null, countryCode?: string | null): Promise<Host | null>;

  recordSpeed(jobId: string, tokens: number, now: number): Promise<void>;
  recordFirstWords(jobId: string, now: number): Promise<void>;
  hostSpeeds(audience: SpeedAudience, only?: { model: string; hostIds: readonly string[] }): Promise<HostSpeed[]>;
  firstAnswerToday(hostId: string, accountId: string, day: number): Promise<boolean>;
  purgeHostAskers(beforeDay: number): Promise<void>;

  updateHostReputation(
    hostId: string,
    patch: Partial<Pick<Host, "reputation" | "probation" | "quarantined" | "canary_passes" | "success_count">>,
    now: number,
  ): Promise<Host | null>;

  applyHostEvent(hostId: string, event: ReputationEvent, opts: { confirmed?: boolean }, now: number): Promise<{ host: Host; quarantinedNow: boolean } | null>;
  listHostsDueForTest(onlineSince: number, testedSince: number, limit: number): Promise<Host[]>;
  countCheckerAccounts(model: string, onlineSince: number): Promise<number>;

  createJob(row: Job): Promise<Job>;
  createHeldJob(row: Job, hold: LedgerEntry, limit: HoldLimit): Promise<Job | null>;
  createPoolJob(row: Job, most: number): Promise<Job | null>;
  getJob(id: string): Promise<Job | null>;
  latestPublicQuestion(): Promise<PublicQuestion | null>;
  listJobsByIds(ids: readonly string[]): Promise<Job[]>;

  createShadowJob(row: ShadowJob): Promise<ShadowJob>;
  getShadowJob(id: string): Promise<ShadowJob | null>;
  getShadowJobByProbeJob(jobId: string): Promise<ShadowJob | null>;
  resolveShadowJob(id: string, verdict: ShadowVerdict, now: number): Promise<ShadowJob | null>;
  listShadowJobsForHost(hostId: string, limit: number): Promise<ShadowJob[]>;

  upkeepMark(name: string): Promise<UpkeepMark>;
  listFinishedAnswers(after: UpkeepMark, before: number, limit: number): Promise<FinishedAnswer[]>;

  addHostStats(rows: HostStatsDaily[], name: string, from: UpkeepMark, to: UpkeepMark): Promise<boolean>;
  countHostTests(day: number, until: number, now: number): Promise<void>;
  listHostStatsForDay(day: number): Promise<HostStatsDaily[]>;
  claimExtraTest(hostId: string, day: number, most: number, now: number): Promise<boolean>;
  claimUpkeep(due: readonly UpkeepRun[]): Promise<Set<string>>;
  claimOfflineNotices(claim: { silentSince: number; seenSince: number; toldBefore: number; now: number; limit: number }): Promise<Host[]>;
  releaseOfflineNotices(hostIds: readonly string[]): Promise<void>;
  purgeUpkeep(demandBefore: number, statsBefore: number, poolUseBefore: number, turnedAwayBefore: number): Promise<void>;
  purgeHostChallenges(before: number, limit: number): Promise<number>;
  getHostStatsDaily(hostId: string, model: string, day: number): Promise<HostStatsDaily | null>;
  listHostStatsDailyForHost(hostId: string, sinceDay: number): Promise<HostStatsDaily[]>;
  listHostStatsDailyForModel(model: string, sinceDay: number): Promise<HostStatsDaily[]>;

  leaseNextJob(hostId: string, now: number, leaseMs: number, offlineAfterMs: number): Promise<Job | null>;
  updateJob(id: string, patch: JobPatch, now: number, expected?: JobUpdateGuard): Promise<Job | null>;
  expireStaleJobs(now: number): Promise<number>;
  renewLease(jobId: string, heldBy: string, until: number): Promise<void>;
  renewHostLeases(hostId: string, now: number, leaseMs: number, holding?: readonly string[]): Promise<number>;
  jobsHeldBy(hostId: string): Promise<Job[]>;
  hostLeft(hostId: string, now: number): Promise<void>;
  failJobIfOpen(id: string, error: string, now: number): Promise<Job | null>;
  listStaleJobs(cuts: StaleJobCuts, limit: number): Promise<Job[]>;
  releaseFailedHold(jobId: string, now: number): Promise<boolean>;
  listFailedJobsHolding(failedBefore: number, limit: number): Promise<string[]>;
  settleLedger(jobId: string, rows: LedgerEntry[], gross: number, now: number, work?: PoolWorkNote | null): Promise<void>;
  takeBackEarnings(rows: readonly EarningTakenBack[]): Promise<{ taken: Set<string>; refunded: Set<string> }>;
  releaseEarnings(rows: readonly EarningReleased[]): Promise<Set<string>>;
  eraseDueWords(now: number, limit: number): Promise<number>;
  purgeJobs(scrubBefore: number, deleteBefore: number, limit: number): Promise<{ scrubbed: number; deleted: number; more: boolean }>;

  hostRoutingLoad(ids?: readonly string[]): Promise<HostRoutingLoad[]>;
  hostsThatMayTake(jobId: string, ids: readonly string[] | null, heardSince: number): Promise<Host[]>;
  hostIdsWithRoom(ids: readonly string[] | null, heardSince: number): Promise<string[]>;

  queueDepth(model: string): Promise<number>;

  listJobsForAccount(accountId: string, since: number, limit: number, before?: Place): Promise<QuestionLine[]>;
  usageForAccount(accountId: string, since: number): Promise<UsageSummary>;
  usageByDay(accountId: string, since: number, offset: number): Promise<DayUsage[]>;
  hostEarningsForAccount(accountId: string, since: number, limit: number, before?: Place): Promise<HostEarningsSummary>;

  usageForOrg(orgId: string, since: number): Promise<UsageSummary>;
  listHostsForOrg(orgId: string): Promise<Host[]>;
  orgUsageByModel(orgId: string, since: number): Promise<OrgModelUsage[]>;

  reliabilityByModel(since: number): Promise<JobReliability[]>;

  latencyByModel(since: number): Promise<JobLatency[]>;
  removeModelEverywhere(modelId: string): Promise<string[]>;
  activeTrainingHosts(hostIds: readonly string[]): Promise<string[]>;

  insertLedger(row: LedgerEntry): Promise<boolean>;
  insertLedgerIfBalance(row: LedgerEntry, minBalance: number, reasons: readonly string[]): Promise<boolean>;
  monthInvoiceUsage(accountId: string, fromTs: number, toTs: number): Promise<number>;
  monthInferenceDebits(accountId: string, fromTs: number, toTs: number): Promise<number>;
  insertLedgerIfMonthlyCap(
    row: LedgerEntry,
    estimateMicrousd: number,
    fromTs: number,
    toTs: number,
  ): Promise<boolean>;
  getBalance(accountId: string, reasons?: readonly string[]): Promise<number>;
  listLedger(accountId: string, limit?: number, reasons?: readonly string[]): Promise<LedgerEntry[]>;
  ledgerPage(accountId: string, before: number | null, limit: number): Promise<LedgerPage>;
  getLedgerByKey(idempotencyKey: string): Promise<LedgerEntry | null>;
  ledgerAmounts(idempotencyKeys: readonly string[]): Promise<Map<string, number>>;
  listOpenCashouts(createdAtOnOrBefore: number, limit: number, reason?: string): Promise<LedgerEntry[]>;
  listHeldEarnings(createdAtOnOrBefore: number, limit?: number): Promise<LedgerEntry[]>;
  listHeldEarningsForHost(hostId: string, limit: number): Promise<LedgerEntry[]>;
  forfeitHeld(accountId: string, note: string, now: number): Promise<number>;
  listHeldEarningsForJob(jobId: string): Promise<LedgerEntry[]>;

  recordStripeEvent(id: string, type: string, payloadJson: string, now: number): Promise<boolean>;

  createInvoice(row: Invoice): Promise<Invoice>;
  getInvoice(id: string): Promise<Invoice | null>;
  getInvoiceByStripeId(stripeInvoiceId: string): Promise<Invoice | null>;
  listInvoices(accountId: string, limit?: number, before?: Place): Promise<Invoice[]>;
  updateInvoice(id: string, patch: Partial<Invoice>, now: number): Promise<Invoice | null>;

  getModel(id: string): Promise<CatalogModel | null>;
  listEnabledModels(): Promise<CatalogModel[]>;

  getPoeBot(bot: string): Promise<PoeBot | null>;
  listPoeBots(): Promise<PoeBot[]>;
  upsertPoeBot(row: PoeBot): Promise<PoeBot>;

  createPool(row: Pool): Promise<Pool>;
  getPool(id: string): Promise<Pool | null>;
  listPoolsForAccount(accountId: string): Promise<Pool[]>;
  listPools(): Promise<Pool[]>;
  updatePool(id: string, patch: PoolPatch, now: number): Promise<Pool | null>;
  deletePool(id: string, now?: number): Promise<boolean>;
  revokePoolApiKeys(poolId: string, accountId: string, now: number): Promise<number>;
  addPoolMember(row: PoolMember): Promise<PoolMember>;
  setPoolMemberRole(poolId: string, accountId: string, role: PoolMember["role"], now: number): Promise<PoolMember | null>;
  passPoolOn(poolId: string, accountId: string, now: number): Promise<void>;
  removePoolMember(poolId: string, accountId: string, now: number): Promise<boolean>;
  poolLeftAt(poolId: string, accountId: string): Promise<number | null>;
  listPoolMembers(poolId: string): Promise<PoolMember[]>;
  getPoolMembership(poolId: string, accountId: string): Promise<PoolMember | null>;
  poolRolesOf(accountId: string): Promise<Map<string, PoolRole>>;
  addPoolHost(poolId: string, hostId: string, now: number): Promise<boolean>;
  removePoolHost(poolId: string, hostId: string): Promise<boolean>;
  listPoolHosts(poolId: string): Promise<string[]>;
  hostsOfPools(poolIds: readonly string[]): Promise<Map<string, string[]>>;
  hostsOfPoolsWith(accountId: string): Promise<Map<string, string[]>>;
  poolSizesFor(accountId: string, now: number): Promise<Map<string, PoolSize>>;
  sharePool(hostId: string, otherId: string): Promise<boolean>;

  insertPoolUsage(row: PoolUsage): Promise<PoolUsage | null>;
  recountPoolUsage(id: string, promptTokens: number, completionTokens: number): Promise<PoolUsage | null>;
  listPoolUsage(poolId: string, since: number): Promise<PoolUsage[]>;
  countPoolAnswers(poolIds: readonly string[], since: number): Promise<PoolAnswers[]>;
  sumPoolUsage(poolId: string, since: number): Promise<PoolUsageTotals[]>;
  listHostsByIds(ids: readonly string[]): Promise<Host[]>;
  listHostsOnline(heardSince: number, accountId?: string): Promise<Host[]>;
  listAccountEmails(ids: readonly string[]): Promise<Map<string, string>>;
  notePoolWork(hostId: string, day: number): Promise<void>;
  poolWorkShares(hostId: string, sinceDay: number): Promise<PoolWorkShare[]>;

  addPoolDailyTokens(poolId: string, day: number, tokens: number): Promise<number>;
  getPoolDailyTokens(poolId: string, day: number): Promise<number>;
  addPoolMemberDailyTokens(poolId: string, accountId: string, day: number, tokens: number): Promise<number>;
  getPoolMemberDailyTokens(poolId: string, accountId: string, day: number): Promise<number>;
  countPoolInFlight(poolId: string): Promise<number>;
  countPoolInFlightByAsker(poolId: string): Promise<Map<string, number>>;

  createPoolInvite(row: PoolInvite): Promise<PoolInvite>;
  getPoolInviteByCode(code: string): Promise<PoolInvite | null>;
  listPoolInvites(poolId: string): Promise<PoolInvite[]>;
  revokePoolInvite(id: string, poolId: string, now: number): Promise<boolean>;
  consumePoolInvite(code: string, joining: string, now: number): Promise<PoolInvite | null>;
  upsertBlessedBuild(row: BlessedBuild): Promise<BlessedBuild>;
  getBlessedBuild(sha256: string): Promise<BlessedBuild | null>;
  listBlessedBuilds(): Promise<BlessedBuild[]>;
  revokeBlessedBuild(sha256: string, now: number): Promise<boolean>;
  recordReleaseManifest(row: ReleaseManifest): Promise<ReleaseManifest>;
  getReleaseManifest(version: string): Promise<ReleaseManifest | null>;
  listReleaseManifests(): Promise<ReleaseManifest[]>;

  createOrg(row: Org): Promise<Org>;
  getOrg(id: string): Promise<Org | null>;
  getOrgBySlug(slug: string): Promise<Org | null>;
  listOrgsForAccount(accountId: string): Promise<Org[]>;
  updateOrg(id: string, patch: Partial<Org>): Promise<Org | null>;
  addOrgMember(row: OrgMember): Promise<OrgMember>;
  getOrgMembership(orgId: string, accountId: string): Promise<OrgMember | null>;
  orgRolesOf(accountId: string): Promise<Map<string, OrgRole>>;
  listOrgMembers(orgId: string): Promise<OrgMember[]>;
  setOrgMemberRole(orgId: string, accountId: string, role: OrgRole): Promise<OrgMember | null>;
  removeOrgMember(orgId: string, accountId: string): Promise<boolean>;
  revokeOrgApiKeys(orgId: string, accountId: string, now: number): Promise<number>;
  handOverOrgHosts(orgId: string, accountId: string, now: number, keep: boolean): Promise<{ tokens: number; hosts: number; kept: boolean }>;
  countOrgOwners(orgId: string): Promise<number>;

  upsertOrgSsoConfig(row: OrgSsoConfig): Promise<OrgSsoConfig>;
  getOrgSsoConfig(orgId: string): Promise<OrgSsoConfig | null>;
  getOrgSsoConfigByDomain(domain: string): Promise<OrgSsoConfig | null>;
  putSsoState(row: SsoState): Promise<SsoState>;
  consumeSsoState(id: string, now: number): Promise<SsoState | null>;
  putSsoTicket(row: SsoTicket): Promise<SsoTicket>;
  consumeSsoTicket(id: string, now: number): Promise<SsoTicket | null>;
  putOAuthState(row: OAuthState): Promise<OAuthState>;
  consumeOAuthState(id: string, now: number): Promise<OAuthState | null>;
  purgeSignInStates(before: number, limit: number): Promise<number>;
  rememberSamlAssertion(assertionId: string, orgId: string, now: number): Promise<boolean>;

  upsertScimToken(row: ScimToken): Promise<ScimToken>;
  deleteScimToken(orgId: string): Promise<boolean>;
  getScimToken(orgId: string): Promise<ScimToken | null>;
  findScimTokenByHash(hash: string): Promise<ScimToken | null>;
  createScimUser(row: ScimUser): Promise<ScimUser>;
  getScimUser(id: string): Promise<ScimUser | null>;
  getScimUserByUserName(orgId: string, userName: string): Promise<ScimUser | null>;
  listWaitingInPool(poolId: string, accountId: string, limit: number): Promise<string[]>;
  listWaitingForKey(keyId: string, limit: number): Promise<string[]>;
  listOpenVideos(limit: number): Promise<Job[]>;
  listVideos(accountId: string, limit: number, before?: Place): Promise<Job[]>;
  listScimUsers(orgId: string): Promise<ScimUser[]>;
  listScimUsersByAccount(accountId: string): Promise<ScimUser[]>;
  updateScimUser(id: string, patch: Partial<ScimUser>, now: number): Promise<ScimUser | null>;
  deleteScimUser(id: string): Promise<boolean>;
  createScimGroup(row: ScimGroup): Promise<ScimGroup>;
  getScimGroup(id: string): Promise<ScimGroup | null>;
  listScimGroups(orgId: string): Promise<ScimGroup[]>;
  updateScimGroup(id: string, patch: Partial<ScimGroup>, now: number): Promise<ScimGroup | null>;
  deleteScimGroup(id: string): Promise<boolean>;
  setScimGroupMember(groupId: string, userId: string): Promise<boolean>;
  removeScimGroupMember(groupId: string, userId: string): Promise<boolean>;
  listScimGroupMembers(groupId: string): Promise<string[]>;
  listScimGroupsForUser(userId: string): Promise<ScimGroup[]>;
  deleteSessionsForAccount(accountId: string): Promise<number>;

  appendAuditLog(row: Omit<AuditEvent, "prev_hash" | "hash">): Promise<AuditEvent>;
  getAuditEvent(id: string): Promise<AuditEvent | null>;
  listAuditLog(opts?: AuditListOpts): Promise<AuditEvent[]>;
  getAuditAnchor(orgId: string | null): Promise<string | null>;
  purgeAuditLog(orgBefore: number, otherBefore: number, limit: number, now: number): Promise<number>;
  auditSeen(action: string, actorType: string, ip: string | null, since: number): Promise<boolean>;
  getAuditSiemState(): Promise<AuditSiemState | null>;
  putAuditSiemState(row: AuditSiemState): Promise<AuditSiemState>;
  upsertOrgEdrConfig(row: OrgEdrConfig): Promise<OrgEdrConfig>;
  getOrgEdrConfig(orgId: string): Promise<OrgEdrConfig | null>;

  listHostsMeetingTrust(minTrust: TrustLevel, opts?: { orgId?: string | null }): Promise<Host[]>;

  updateHostEdr(
    hostId: string,
    patch: Partial<Pick<Host, "edr_score" | "edr_verified_at" | "trust_level">>,
    now: number,
  ): Promise<Host | null>;
  getOrgPolicy(orgId: string): Promise<OrgPolicyRow | null>;
  putOrgPolicy(orgId: string, docJson: string, now: number): Promise<OrgPolicyRow | null>;
  setApiKeyScopes(id: string, orgId: string, scopes: string[]): Promise<ApiKey | null>;

  createHostChallenge(row: HostChallenge): Promise<HostChallenge>;
  getHostChallenge(id: string): Promise<HostChallenge | null>;
  getLatestHostChallenge(hostId: string): Promise<HostChallenge | null>;
  latestHostChallenges(hostIds: readonly string[]): Promise<Map<string, HostChallenge>>;
  answerHostChallenge(id: string, answeredAt: number, ok: boolean): Promise<HostChallenge | null>;
  listRecentHostChallenges(hostId: string, limit?: number): Promise<HostChallenge[]>;

  upsertOrgModel(row: OrgModel): Promise<OrgModel>;
  getOrgModel(orgId: string, modelId: string): Promise<OrgModel | null>;
  listOrgModels(orgId: string): Promise<OrgModel[]>;
  deleteOrgModel(orgId: string, modelId: string): Promise<boolean>;

  updateHostUnverifiable(hostId: string, unverifiable: number, now: number): Promise<Host | null>;
  upsertVerifier(row: Verifier): Promise<Verifier>;
  getVerifier(hostId: string): Promise<Verifier | null>;
  listVerifiers(): Promise<Verifier[]>;
  createVerifyJob(row: VerifyJob): Promise<VerifyJob>;
  getVerifyJob(id: string): Promise<VerifyJob | null>;
  listOpenVerifyJobs(limit: number): Promise<VerifyJob[]>;
  claimVerifyJob(id: string, verifierHostId: string, now: number, staleBefore: number): Promise<boolean>;
  releaseVerifyJob(id: string): Promise<void>;
  resolveVerifyJob(
    id: string,
    verdict: "pass" | "mismatch" | "unverifiable",
    now: number,
    stats?: { agreement?: number | null; kl?: number | null; positionsK?: number },
  ): Promise<VerifyJob | null>;
  listVerifyJobsForHost(hostId: string, limit: number): Promise<VerifyJob[]>;
  listVerifyJobsForJob(jobId: string): Promise<VerifyJob[]>;
  listVerifyStats(): Promise<VerifyHostStats[]>;

  countDemand(since: number): Promise<DemandCount[]>;
  countOpenQuestions(): Promise<Array<{ model: string; open: number }>>;
  saveModelDemand(rows: ModelDemand[]): Promise<void>;
  noteTurnedAway(model: string, hour: number, accountId: string): Promise<void>;
  pullBackHeartbeats(now: number, latest: number): Promise<void>;
  getModelDemand(model: string, hour: number): Promise<ModelDemand | null>;
  listModelDemandSince(sinceHour: number): Promise<ModelDemand[]>;

  updateModelPrices(id: string, inputMicrousd: number, outputMicrousd: number): Promise<CatalogModel | null>;
  getPricingPolicy(): Promise<PricingPolicy>;
  putPricingPolicy(row: PricingPolicy): Promise<PricingPolicy>;
  claimPricingRun(seen: PricingPolicy, now: number): Promise<boolean>;
  getPricingOverride(modelId: string): Promise<PricingOverride | null>;
  putPricingOverride(row: PricingOverride): Promise<PricingOverride>;
  listPricingOverrides(): Promise<PricingOverride[]>;
  insertPricingChange(row: PricingChange): Promise<PricingChange>;
  listPricingChanges(modelId?: string, limit?: number): Promise<PricingChange[]>;
  getReferralCode(accountId: string): Promise<ReferralCode | null>;
  getReferralCodeByCode(code: string): Promise<ReferralCode | null>;
  createReferralCode(row: ReferralCode): Promise<ReferralCode>;
  applyReferral(row: Referral): Promise<Referral | null>;
  setPoolMemberSpending(poolId: string, accountId: string, spends: boolean): Promise<boolean>;
  getReferralByReferee(refereeId: string): Promise<Referral | null>;
  listReferralsByReferrer(referrerId: string): Promise<Referral[]>;
  markReferralCredited(refereeId: string, now: number): Promise<Referral | null>;
  referralStats(accountId: string): Promise<ReferralStats>;
  recordUsdcDeposit(row: UsdcDeposit): Promise<boolean>;
  getUsdcDeposit(txHash: string): Promise<UsdcDeposit | null>;
  upsertDiscordLink(row: DiscordLink): Promise<DiscordLink>;
  getDiscordLinkByUserId(discordUserId: string): Promise<DiscordLink | null>;
  getDiscordLinkByAccountId(accountId: string): Promise<DiscordLink | null>;
  createDeviceCode(row: DeviceCode): Promise<DeviceCode>;
  getDeviceCode(deviceCode: string): Promise<DeviceCode | null>;
  getDeviceCodeByUserCode(userCode: string): Promise<DeviceCode | null>;
  approveDeviceCode(userCode: string, accountId: string, now: number, poolIds?: readonly string[]): Promise<DeviceCode | null>;
  denyDeviceCode(userCode: string, now: number): Promise<DeviceCode | null>;
  consumeDeviceCode(deviceCode: string, now: number): Promise<DeviceCode | null>;
  recordDeviceCodePoll(deviceCode: string, now: number): Promise<DeviceCode | null>;
  expireDeviceCode(deviceCode: string, now: number): Promise<boolean>;
  purgeDeviceCodes(before: number, limit: number): Promise<number>;

  upsertFederationPeer(row: FederationPeer): Promise<FederationPeer>;
  getFederationPeer(id: string): Promise<FederationPeer | null>;
  listFederationPeers(): Promise<FederationPeer[]>;
  updateFederationPeer(id: string, patch: Partial<FederationPeer>, now: number): Promise<FederationPeer | null>;
  deleteFederationPeer(id: string): Promise<boolean>;
  putFederationSummary(row: FederationSummary): Promise<FederationSummary>;
  getFederationSummary(peerId: string): Promise<FederationSummary | null>;
  insertFederationSettlement(row: FederationSettlement): Promise<FederationSettlement>;
  listFederationSettlements(peerId?: string): Promise<FederationSettlement[]>;

  listHostModels(hostIds: readonly string[]): Promise<HostModel[]>;
  getHostModel(hostId: string, modelId: string): Promise<HostModel | null>;
  findHostModel(modelId: string): Promise<HostModel | null>;
  putHostModel(row: HostModel): Promise<void>;
  putHostModels(rows: readonly HostModel[]): Promise<void>;
  removeHostModel(hostId: string, modelId: string): Promise<boolean>;
  reportHostModels(hostId: string, reports: readonly LibraryReport[], now: number, order?: ReportOrder | null): Promise<void>;
  setHostLibrary(hostId: string, managed: boolean): Promise<void>;
  setHostToken(hostId: string, tokenId: string): Promise<void>;
  bumpHostLibrary(hostId: string): Promise<number>;

  createTraining(row: Training): Promise<Training>;
  startTraining(row: Training, mostActive: number): Promise<boolean>;
  getTraining(id: string): Promise<Training | null>;
  findTrainingByModel(modelId: string): Promise<Training | null>;
  updateTraining(id: string, patch: Partial<Omit<Training, "id">>): Promise<Training | null>;
  deleteTraining(id: string): Promise<boolean>;
  listActiveTrainingsInPool(poolId: string): Promise<Training[]>;
  listOwnTrainings(accountId: string): Promise<Training[]>;
  listTrainingsEnded(since: number, limit: number): Promise<Training[]>;
  listTrainingsForAccount(accountId: string, limit: number): Promise<Training[]>;
  listForgottenTrainings(before: number, limit: number): Promise<Training[]>;
  addTrainingComputer(row: TrainingComputer): Promise<void>;
  removeTrainingComputer(trainingId: string, hostId: string): Promise<boolean>;
  listTrainingComputers(trainingId: string): Promise<TrainingComputer[]>;
  activeTrainingForHost(hostId: string): Promise<Training | null>;
  putTrainingRound(row: TrainingRound, kept: number): Promise<void>;
  listRoundSummaries(trainingId: string, limit: number): Promise<RoundSummary[]>;
  getTrainingRound(trainingId: string, number: number): Promise<TrainingRound | null>;
};

export type UpkeepRun = { name: string; period: number };

export const SAML_ASSERTION_KEPT_MS = 7 * 24 * 60 * 60 * 1000;
