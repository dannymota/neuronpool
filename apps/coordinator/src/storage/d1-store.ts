import type { Pause } from "../hosts/pause";
import { FIRST_WORDS_MOST_MS, FIRST_WORDS_WEIGHT, SPEED_MEMORY, type HostSpeed, type SpeedAudience } from "../jobs/speed";
import { HOST_CASHABLE_LEDGER_REASONS, HOST_FORFEIT_REASON, HOST_EARN_HELD_REASON, HOST_HELD_LEDGER_REASONS, CLOCK_SLACK_MS, OFFLINE_AFTER_MS, USD_MICRO, hostOnline, modelsMatch, trustRank, type LibraryReport } from "@neuronpool/shared";
import type { CatalogModel } from "../catalog";
import { hashAuditRow, lastOfEachChain, nextAuditTs } from "../accounts/audit";
import { DEFAULT_PRICING_POLICY } from "../billing/pricing-policy";
import {
  ewma,
  eventLoss,
  PASS_REWARD,
  PROBATION_MIN_AGE_MS,
  PROBATION_MIN_PASSES,
  PROBATION_MIN_SUCCESSES,
  QUARANTINE_THRESHOLD,
  REPUTATION_MAX,
  REPUTATION_MIN,
  REPUTATION_START,
  SUCCESSES_PER_POINT,
  type ReputationEvent,
} from "../hosts/reputation";
import { HOST_FIELDS, JOB_FIELDS } from "./store";
import type { AuditListOpts, HoldLimit, HostFields, JobPatch, JobUpdateGuard, PoolPatch,
  ReportOrder, EarningReleased, EarningTakenBack, NeuronpoolStore, UpkeepRun, PayoutKind, PoolWorkNote, PoolWorkShare } from "./store";
import { PAYOUT_KEY_PREFIX, POOL_FIRST_MS, SAML_ASSERTION_KEPT_MS } from "./store";
import {
  DEFAULT_POOL_DAILY_TOKEN_QUOTA,
  DEFAULT_POOL_MAX_CONCURRENCY,
  DEFAULT_POOL_MEMBER_DAILY_TOKENS,
} from "../pools/pool-quota";
import { normalizePoolSplitMode } from "../billing/pool-split";
import { DEFAULT_API_KEY_RPM, DEFAULT_API_KEY_TPM } from "../rate-limit";
import { normalizeUserCode } from "../accounts/device";
import { randomId, sha256Hex } from "../crypto";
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

function mapDeviceCode(row: DeviceCode): DeviceCode {
  return {
    device_code: row.device_code,
    user_code: row.user_code,
    account_id: row.account_id ?? null,
    status: row.status,
    expires_at: row.expires_at,
    interval_s: row.interval_s,
    last_polled_at: row.last_polled_at ?? null,
    created_at: row.created_at,
    pool_ids: row.pool_ids ?? null,
    hostname: row.hostname ?? null,
    replaces: row.replaces ?? null,
  };
}

function mapPool(row: Pool | null): Pool | null {
  if (!row) return null;
  return { ...row, split_mode: normalizePoolSplitMode(row.split_mode) };
}

function mapApiKey(row: (ApiKey & { scopes_json?: string | null }) | null): ApiKey | null {
  if (!row) return null;
  const { scopes_json, ...rest } = row;
  return {
    ...rest,
    scopes: parseKeyScopes(scopes_json ?? rest.scopes),
    min_trust: rest.min_trust ?? "software",
  };
}

function mapAccount(row: Account | null): Account | null {
  if (!row) return null;
  return {
    ...row,
    auto_payout: row.auto_payout ?? 0,
    usdc_payout: row.usdc_payout ?? 0,
    usdc_wallet: row.usdc_wallet ?? null,
    notify_email: row.notify_email ?? 1,
    billing_mode: normalizeBillingMode(row.billing_mode),
    monthly_cap_microusd: normalizeMonthlyCap(row.monthly_cap_microusd),
    deletion_requested_at: row.deletion_requested_at ?? null,
    deletion_finalize_at: row.deletion_finalize_at ?? null,
    deletion_finalized_at: row.deletion_finalized_at ?? null,
    google_sub: row.google_sub ?? null,
  };
}

const LEDGER_FIELDS = ["id", "account_id", "amount_microusd", "reason", "job_id", "idempotency_key", "created_at", "note"] as const;
const LEDGER_COLUMNS = LEDGER_FIELDS.join(", ");
const ledgerFrom = (at: string) => LEDGER_FIELDS.map((field) => `json_extract(value, '${at}.${field}')`).join(", ");
const LOAD_IDS_MOST = 20_000;
const AUDIT_TRIES = 60;
const PUT_MODELS_AT_ONCE = 100;
const JOB_COLUMN_EMPTY: Partial<Record<(typeof JOB_FIELDS)[number], string | number>> = { unverifiable: 0, verify_mismatch_count: 0, kind: "chat" };

type Columns<Row> = { readonly [Name in keyof Row]?: (value: Row[Name] | undefined) => unknown };

const same = (value: unknown): unknown => value ?? null;

const ACCOUNT_COLUMNS: Columns<Account> = {
  email: same, password_hash: same, stripe_customer_id: same, stripe_connect_id: same, connect_payouts_ready: same, auto_payout: same, usdc_payout: same, usdc_wallet: same,
  notify_email: (value) => (value === 0 ? 0 : 1),
  billing_mode: normalizeBillingMode,
  monthly_cap_microusd: normalizeMonthlyCap,
  deletion_requested_at: same, deletion_finalize_at: same, deletion_finalized_at: same, google_sub: same,
};
const HOST_EDR_COLUMNS: Columns<Host> = { edr_score: same, edr_verified_at: same, trust_level: same };
const INVOICE_COLUMNS: Columns<Invoice> = { account_id: same, stripe_invoice_id: same, amount_microusd: same, currency: same, status: same, description: same, hosted_invoice_url: same, paid_at: same };
const ORG_COLUMNS: Columns<Org> = { slug: same, name: same, plan: same, region: same, allowed_countries_json: same, strict_pool: same };
const SCIM_USER_COLUMNS: Columns<ScimUser> = { account_id: same, user_name: same, external_id: same, active: same, role_due: same };
const SCIM_GROUP_COLUMNS: Columns<ScimGroup> = { display_name: same };
const POOL_COLUMNS: Columns<Pool> = {
  owner_account_id: same, name: same, routing_mode: same, allow_public_spend: same,
  daily_token_quota: (value) => value ?? DEFAULT_POOL_DAILY_TOKEN_QUOTA,
  member_daily_tokens: (value) => value ?? DEFAULT_POOL_MEMBER_DAILY_TOKENS,
  max_concurrency: (value) => value ?? DEFAULT_POOL_MAX_CONCURRENCY,
  split_mode: normalizePoolSplitMode,
};
const FEDERATION_PEER_COLUMNS: Columns<FederationPeer> = { url: same, name: same, coordinator_id: same, pubkey: same, federation_key: same, share_bps: same, last_fetched_at: same, last_error: same };
const TRAINING_COLUMNS: Columns<Training> = { pool_id: same, name: same, plan_json: same, goal_json: same, status: same, progress: same, error: same, result_json: same, model_id: same, updated_at: same, finished_at: same };

const POOL_ASKERS = `WITH asking AS (
  SELECT buyer_account_id AS account_id, COUNT(*) AS n FROM jobs
  WHERE pool_id = ?33 AND status IN ('queued', 'leased', 'running') GROUP BY buyer_account_id
), room AS (
  SELECT COALESCE(SUM(n), 0) AS in_flight, COUNT(*) AS askers, COALESCE(SUM(CASE WHEN account_id = ?34 THEN n END), 0) AS own FROM asking
) `;
const POOL_HAS_ROOM = ` FROM room WHERE in_flight < ?35 OR own < MAX(1, (CAST(?35 AS INTEGER) + askers + (own = 0) - 1) / (askers + (own = 0)))`;

const MAY_TAKE = `(
  j.org_id IS NULL
  OR (
    h.org_id = j.org_id
    AND EXISTS (SELECT 1 FROM org_models om WHERE om.org_id = j.org_id AND om.model_id = j.model)
    AND EXISTS (SELECT 1 FROM org_members m WHERE m.org_id = j.org_id AND m.account_id = j.buyer_account_id)
    AND EXISTS (SELECT 1 FROM org_members hm WHERE hm.org_id = j.org_id AND hm.account_id = h.account_id AND hm.role <> 'auditor')
  )
) AND h.revoked_at IS NULL AND CASE
  WHEN j.pool_id IS NOT NULL THEN EXISTS (SELECT 1 FROM pool_hosts ph WHERE ph.pool_id = j.pool_id AND ph.host_id = h.id)
  WHEN j.billable = 1 THEN h.quarantined = 0 AND COALESCE(h.unverifiable, 0) = 0 AND (j.org_id IS NOT NULL OR (COALESCE(h.sell_idle, 0) = 1 AND h.account_id <> j.buyer_account_id))
  ELSE j.org_id IS NOT NULL OR h.account_id = j.buyer_account_id OR EXISTS (SELECT 1 FROM shadow_jobs s WHERE s.probe_job_id = j.id)
END`;

const SPEED_AUDIENCE = `CASE WHEN j.billable = 1 AND j.org_id IS NULL OR EXISTS (SELECT 1 FROM shadow_jobs s WHERE s.probe_job_id = j.id) THEN 'public' ELSE 'private' END`;

const NOT_HELD_EARLIER = `AND NOT (
  reason = 'release' AND created_at < ? AND EXISTS (
    SELECT 1 FROM ledger_entries held WHERE held.idempotency_key = 'job:' || ledger_entries.job_id || ':reserve' AND held.created_at < ?
  )
)`;

const LATEST: Place = { at: Number.MAX_SAFE_INTEGER, id: "" };
const TEST_COLUMNS = "id, source_job_id, host_id, kind, COALESCE(outcome, verdict) AS verdict, created_at, resolved_at, probe_job_id, expected, channel_key, request_json";
const LONGEST_ANSWER_MS = 2 * 60 * 60_000;
const LARGEST_READ_ANSWER = 32_768;

const OPEN_API_KEY = `FROM api_keys WHERE key_hash = ? AND revoked_at IS NULL
  AND (org_id IS NULL OR EXISTS (SELECT 1 FROM org_members m WHERE m.org_id = api_keys.org_id AND m.account_id = api_keys.account_id AND m.role <> 'auditor'))`;

export class D1Store implements NeuronpoolStore {
  constructor(
    private db: D1Database,
    private onLibraryChange?: (hostId: string) => Promise<unknown>,
  ) {}

  async createAccount(email: string, passwordHash: string, now: number, termsVersion?: string | null): Promise<Account> {
    const id = crypto.randomUUID();
    try {
      await this.db
        .prepare(
          "INSERT INTO accounts (id, email, password_hash, stripe_customer_id, stripe_connect_id, connect_payouts_ready, auto_payout, notify_email, billing_mode, monthly_cap_microusd, created_at, updated_at, terms_version, terms_accepted_at) VALUES (?, ?, ?, NULL, NULL, 0, 0, 1, 'prepaid', 0, ?, ?, ?, ?)",
        )
        .bind(id, email, passwordHash, now, now, termsVersion ?? null, termsVersion ? now : null)
        .run();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes("UNIQUE")) throw Object.assign(new Error("email_taken"), { code: "email_taken" });
      throw err;
    }
    return (await this.getAccountById(id))!;
  }

  async getAccountByEmail(email: string): Promise<Account | null> {
    return mapAccount(await this.db.prepare("SELECT * FROM accounts WHERE email = ?").bind(email).first<Account>());
  }

  async getAccountByGoogleSub(googleSub: string): Promise<Account | null> {
    return mapAccount(await this.db.prepare("SELECT * FROM accounts WHERE google_sub = ?").bind(googleSub).first<Account>());
  }

  async getAccountById(id: string): Promise<Account | null> {
    return mapAccount(await this.db.prepare("SELECT * FROM accounts WHERE id = ?").bind(id).first<Account>());
  }

  private async changeRow<Row extends object>(table: string, id: string, columns: Columns<Row>, patch: Partial<Row>, now?: number): Promise<Row | null> {
    const given = (Object.keys(columns) as (keyof Row & string)[]).filter((name) => patch[name] !== undefined);
    const values = given.map((name) => columns[name]!(patch[name]));
    if (now !== undefined) {
      given.push("updated_at" as keyof Row & string);
      values.push(now);
    }
    if (given.length === 0) return this.db.prepare(`SELECT * FROM ${table} WHERE id = ?`).bind(id).first<Row>();
    return this.db
      .prepare(`UPDATE ${table} SET ${given.map((name) => `${name}=?`).join(", ")} WHERE id=? RETURNING *`)
      .bind(...values, id)
      .first<Row>();
  }

  async updateAccount(id: string, patch: Partial<Account>, now: number): Promise<Account | null> {
    try {
      return await this.changeRow<Account>("accounts", id, ACCOUNT_COLUMNS, patch, now);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes("idx_accounts_google_sub") || (message.includes("UNIQUE") && message.includes("google_sub"))) {
        throw Object.assign(new Error("google_taken"), { code: "google_taken" });
      }
      if (message.includes("UNIQUE")) throw Object.assign(new Error("email_taken"), { code: "email_taken" });
      throw err;
    }
  }

  async listPayoutDue(kind: PayoutKind, week: string, minMicrousd: number, limit: number): Promise<Account[]> {
    const ready = kind === "stripe" ? "a.auto_payout = 1 AND a.stripe_connect_id IS NOT NULL AND a.connect_payouts_ready = 1" : "a.usdc_payout = 1 AND a.usdc_wallet IS NOT NULL";
    const reasons = HOST_CASHABLE_LEDGER_REASONS.map(() => "?").join(",");
    const { results } = await this.db
      .prepare(
        `SELECT a.* FROM accounts a
          WHERE ${ready}
            AND NOT EXISTS (SELECT 1 FROM ledger_entries k WHERE k.idempotency_key = ? || a.id || ?)
            AND (SELECT COALESCE(SUM(l.amount_microusd), 0) FROM ledger_entries l WHERE l.account_id = a.id AND l.reason IN (${reasons})) >= ?
          ORDER BY a.id LIMIT ?`,
      )
      .bind(PAYOUT_KEY_PREFIX[kind], `:${week}`, ...HOST_CASHABLE_LEDGER_REASONS, minMicrousd, Math.max(0, limit))
      .all<Account>();
    return (results ?? []).map((row) => mapAccount(row)!);
  }

  async listUnsettledJobs(completedBefore: number, limit: number): Promise<Job[]> {
    const { results } = await this.db
      .prepare(
        `SELECT * FROM jobs
          WHERE status = 'completed' AND billable = 1 AND gross_microusd IS NULL AND completed_at <= ?
          ORDER BY completed_at ASC
          LIMIT ?`,
      )
      .bind(completedBefore, limit)
      .all<Job>();
    return results ?? [];
  }

  async claimReceiptDay(row: ChainReceiptDay): Promise<boolean> {
    try {
      const res = await this.db
        .prepare(
          `INSERT INTO chain_receipt_days (day, root, tx_hash, leaf_count, created_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .bind(row.day, row.root, row.tx_hash, row.leaf_count, row.created_at)
        .run();
      return (res.meta.changes ?? 0) > 0;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes("UNIQUE") || message.includes("PRIMARY")) return false;
      throw err;
    }
  }

  async getReceiptDay(day: string): Promise<ChainReceiptDay | null> {
    return this.db.prepare("SELECT * FROM chain_receipt_days WHERE day = ?").bind(day).first<ChainReceiptDay>();
  }

  async setReceiptDayTxHash(day: string, txHash: string): Promise<ChainReceiptDay | null> {
    await this.db.prepare("UPDATE chain_receipt_days SET tx_hash = ? WHERE day = ?").bind(txHash, day).run();
    return this.getReceiptDay(day);
  }

  async getReceiptLeafByJob(jobId: string): Promise<ChainReceiptLeaf | null> {
    return this.db.prepare("SELECT * FROM chain_receipt_leaves WHERE job_id = ?").bind(jobId).first<ChainReceiptLeaf>();
  }

  async listReceiptAnswers(from: number, to: number, after: UpkeepMark, limit: number): Promise<ReceiptAnswer[]> {
    const { results } = await this.db
      .prepare(
        `SELECT id, commitment, gross_microusd, created_at FROM jobs
          WHERE status = 'completed' AND created_at >= ?1 AND created_at < ?3
            AND (created_at, id) > (?4, ?5)
            AND commitment <> ''
            AND COALESCE(completed_at, created_at) >= ?2 AND COALESCE(completed_at, created_at) < ?3
          ORDER BY created_at, id LIMIT ?6`,
      )
      .bind(Math.max(from - LONGEST_ANSWER_MS, after.at), from, to, after.at, after.id, limit)
      .all<ReceiptAnswer>();
    return results ?? [];
  }

  async addReceiptPart(part: ChainReceiptPart, leaves: ChainReceiptLeaf[]): Promise<boolean> {
    try {
      await this.db.batch([
        this.db
          .prepare("INSERT INTO chain_receipt_parts (day, part, root, leaf_count, last_at, last_id) VALUES (?, ?, ?, ?, ?, ?)")
          .bind(part.day, part.part, part.root, part.leaf_count, part.last_at, part.last_id),
        this.db
          .prepare(
            `INSERT INTO chain_receipt_leaves (job_id, day, leaf_hash, leaf_index, commitment, settle_amount)
             SELECT value ->> 'job_id', value ->> 'day', value ->> 'leaf_hash', value ->> 'leaf_index', value ->> 'commitment', value ->> 'settle_amount'
               FROM json_each(?) WHERE true
             ON CONFLICT(job_id) DO UPDATE SET
               day = excluded.day, leaf_hash = excluded.leaf_hash, leaf_index = excluded.leaf_index,
               commitment = excluded.commitment, settle_amount = excluded.settle_amount`,
          )
          .bind(JSON.stringify(leaves)),
      ]);
      return true;
    } catch (err) {
      if (/UNIQUE|PRIMARY/.test(String(err))) return false;
      throw err;
    }
  }

  async listReceiptParts(day: string): Promise<ChainReceiptPart[]> {
    const { results } = await this.db.prepare("SELECT * FROM chain_receipt_parts WHERE day = ? ORDER BY part").bind(day).all<ChainReceiptPart>();
    return results ?? [];
  }

  async finishReceiptDay(day: string, root: string, leafCount: number): Promise<ChainReceiptDay | null> {
    return this.db
      .prepare("UPDATE chain_receipt_days SET root = ?, leaf_count = ? WHERE day = ? AND root = '' RETURNING *")
      .bind(root, leafCount, day)
      .first<ChainReceiptDay>();
  }

  async listReceiptLeaves(day: string, from = 0, to = Number.MAX_SAFE_INTEGER): Promise<ChainReceiptLeaf[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM chain_receipt_leaves WHERE day = ? AND leaf_index >= ? AND leaf_index < ? ORDER BY leaf_index")
      .bind(day, from, to)
      .all<ChainReceiptLeaf>();
    return results ?? [];
  }

  async listPendingInvoiceAccounts(monthKey: string, limit = 500): Promise<Account[]> {
    const { results } = await this.db
      .prepare(
        `SELECT a.* FROM accounts a
         WHERE a.billing_mode = 'invoice'
           AND NOT EXISTS (
             SELECT 1 FROM invoice_runs r
             WHERE r.account_id = a.id AND r.month_key = ?
           )
         ORDER BY a.id LIMIT ?`,
      )
      .bind(monthKey, Math.max(0, limit))
      .all<Account>();
    return (results ?? []).map((row) => mapAccount(row)!);
  }

  async claimInvoiceMonth(row: InvoiceRun): Promise<boolean> {
    try {
      const res = await this.db
        .prepare(
          `INSERT INTO invoice_runs (account_id, month_key, amount_microusd, stripe_invoice_id, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          row.account_id,
          row.month_key,
          row.amount_microusd,
          row.stripe_invoice_id,
          row.status,
          row.created_at,
        )
        .run();
      return (res.meta.changes ?? 0) > 0;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes("UNIQUE") || message.includes("PRIMARY")) return false;
      throw err;
    }
  }

  async getInvoiceRun(accountId: string, monthKey: string): Promise<InvoiceRun | null> {
    return this.db
      .prepare("SELECT * FROM invoice_runs WHERE account_id = ? AND month_key = ?")
      .bind(accountId, monthKey)
      .first<InvoiceRun>();
  }

  async holdPurchase(row: PurchaseHold, capMicrousd: number): Promise<boolean> {
    await this.db.prepare("DELETE FROM purchase_holds WHERE expires_at <= ?").bind(row.created_at).run();
    const res = await this.db
      .prepare(
        `INSERT INTO purchase_holds (id, account_id, amount_microusd, expires_at, created_at)
         SELECT ?, ?, ?, ?, ?
          WHERE (SELECT COALESCE(SUM(amount_microusd), 0) FROM purchase_holds WHERE account_id = ? AND expires_at > ?)
              + (SELECT COALESCE(SUM(amount_microusd), 0) FROM ledger_entries WHERE account_id = ? AND reason = 'credit_pack')
              + (SELECT COALESCE(SUM(amount_microusd), 0) FROM invoices WHERE account_id = ? AND status IN ('draft', 'open'))
              + ? <= ?`,
      )
      .bind(row.id, row.account_id, row.amount_microusd, row.expires_at, row.created_at, row.account_id, row.created_at, row.account_id, row.account_id, row.amount_microusd, capMicrousd)
      .run();
    return (res.meta.changes ?? 0) > 0;
  }

  async extendPurchaseHold(id: string, expiresAt: number): Promise<void> {
    await this.db.prepare("UPDATE purchase_holds SET expires_at = ? WHERE id = ?").bind(expiresAt, id).run();
  }

  async releasePurchaseHold(id: string): Promise<void> {
    await this.db.prepare("DELETE FROM purchase_holds WHERE id = ?").bind(id).run();
  }

  async purchasesUnderway(accountId: string, now: number): Promise<number> {
    const row = await this.db
      .prepare(
        `SELECT (SELECT COALESCE(SUM(amount_microusd), 0) FROM purchase_holds WHERE account_id = ? AND expires_at > ?)
              + (SELECT COALESCE(SUM(amount_microusd), 0) FROM invoices WHERE account_id = ? AND status IN ('draft', 'open')) AS total`,
      )
      .bind(accountId, now, accountId)
      .first<{ total: number }>();
    return row?.total ?? 0;
  }

  async invoicedTotal(accountId: string): Promise<number> {
    const row = await this.db
      .prepare("SELECT COALESCE(SUM(amount_microusd), 0) AS total FROM invoice_runs WHERE account_id = ? AND status = 'issued'")
      .bind(accountId)
      .first<{ total: number }>();
    return row?.total ?? 0;
  }

  async getInvoiceRunByStripeId(stripeInvoiceId: string): Promise<InvoiceRun | null> {
    return this.db
      .prepare("SELECT * FROM invoice_runs WHERE stripe_invoice_id = ?")
      .bind(stripeInvoiceId)
      .first<InvoiceRun>();
  }

  async listAccountsPendingDeletion(now: number, limit = 500): Promise<Account[]> {
    const { results } = await this.db
      .prepare(
        `SELECT * FROM accounts
         WHERE deletion_requested_at IS NOT NULL
           AND deletion_finalized_at IS NULL
           AND deletion_finalize_at IS NOT NULL
           AND deletion_finalize_at <= ?
         ORDER BY id LIMIT ?`,
      )
      .bind(now, Math.max(0, limit))
      .all<Account>();
    return (results ?? []).map((row) => mapAccount(row)!);
  }

  async createSession(accountId: string, now: number, ttlMs: number, about?: { browser: string | null; renews: boolean }): Promise<Session> {
    const row = { id: crypto.randomUUID(), account_id: accountId, expires_at: now + ttlMs, created_at: now, browser: about?.browser ?? null, used_at: now, renews: about?.renews ? 1 : 0 };
    await this.db
      .prepare("INSERT INTO sessions (id, account_id, expires_at, created_at, browser, used_at, renews) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .bind(await sha256Hex(row.id), row.account_id, row.expires_at, row.created_at, row.browser, row.used_at, row.renews)
      .run();
    return row;
  }

  async useSession(id: string, usedAt: number, expiresAt: number): Promise<void> {
    await this.db.prepare("UPDATE sessions SET used_at = ?, expires_at = MAX(expires_at, ?) WHERE id = ?").bind(usedAt, expiresAt, await sha256Hex(id)).run();
  }

  async listSessions(accountId: string, now: number, limit: number): Promise<Session[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM sessions WHERE account_id = ? AND expires_at >= ? ORDER BY COALESCE(used_at, created_at) DESC, id LIMIT ?")
      .bind(accountId, now, limit)
      .all<Session>();
    return results ?? [];
  }

  async endSession(accountId: string, storedId: string): Promise<boolean> {
    const res = await this.db.prepare("DELETE FROM sessions WHERE id = ? AND account_id = ?").bind(storedId, accountId).run();
    return (res.meta.changes ?? 0) > 0;
  }

  async endOtherSessions(accountId: string, keep: string | null): Promise<number> {
    const res = await this.db.prepare("DELETE FROM sessions WHERE account_id = ? AND id != ?").bind(accountId, keep ? await sha256Hex(keep) : "").run();
    return res.meta.changes ?? 0;
  }

  async putPasswordReset(row: PasswordReset): Promise<void> {
    await this.db.prepare("INSERT INTO password_resets (id, account_id, expires_at, created_at) VALUES (?, ?, ?, ?)").bind(await sha256Hex(row.id), row.account_id, row.expires_at, row.created_at).run();
  }

  async findPasswordReset(id: string, now: number): Promise<PasswordReset | null> {
    const row = await this.db.prepare("SELECT * FROM password_resets WHERE id = ? AND expires_at > ?").bind(await sha256Hex(id), now).first<PasswordReset>();
    return row ? { ...row, id } : null;
  }

  async takePasswordReset(id: string, now: number): Promise<PasswordReset | null> {
    const row = await this.db.prepare("DELETE FROM password_resets WHERE id = ? RETURNING *").bind(await sha256Hex(id)).first<PasswordReset>();
    return row && row.expires_at > now ? { ...row, id } : null;
  }

  async endPasswordResets(accountId: string): Promise<void> {
    await this.db.prepare("DELETE FROM password_resets WHERE account_id = ?").bind(accountId).run();
  }

  async getSession(id: string): Promise<Session | null> {
    const row = await this.db
      .prepare("SELECT * FROM sessions WHERE id = ? LIMIT 1")
      .bind(await sha256Hex(id))
      .first<Session>();
    return row ? { ...row, id } : null;
  }

  async openSession(id: string): Promise<{ session: Session; account: Account } | null> {
    const hash = await sha256Hex(id);
    const [sessions, accounts] = await this.db.batch([
      this.db.prepare("SELECT * FROM sessions WHERE id = ? LIMIT 1").bind(hash),
      this.db.prepare("SELECT * FROM accounts WHERE id = (SELECT account_id FROM sessions WHERE id = ?)").bind(hash),
    ]);
    const session = (sessions!.results?.[0] ?? null) as Session | null;
    const account = mapAccount((accounts!.results?.[0] ?? null) as Account | null);
    return session && account ? { session: { ...session, id }, account } : null;
  }

  async deleteSession(id: string): Promise<void> {
    await this.db.prepare("DELETE FROM sessions WHERE id = ?").bind(await sha256Hex(id)).run();
  }

  async createApiKey(row: Omit<ApiKey, "revoked_at">): Promise<ApiKey> {
    const poolId = row.pool_id ?? null;
    const orgId = row.org_id ?? null;
    const allowShadow = row.allow_shadow ?? 0;
    const channel = row.channel ?? "direct";
    const scopes = parseKeyScopes(row.scopes);
    const rpm = row.rpm === undefined ? DEFAULT_API_KEY_RPM : row.rpm;
    const tpm = row.tpm === undefined ? DEFAULT_API_KEY_TPM : row.tpm;
    const minTrust = row.min_trust ?? "software";
    await this.db
      .prepare(
        "INSERT INTO api_keys (id, account_id, name, prefix, key_hash, pool_id, org_id, allow_shadow, channel, scopes_json, rpm, tpm, min_trust, created_at, revoked_at, ending) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)",
      )
      .bind(
        row.id,
        row.account_id,
        row.name,
        row.prefix,
        row.key_hash,
        poolId,
        orgId,
        allowShadow,
        channel,
        JSON.stringify(scopes),
        rpm,
        tpm,
        minTrust,
        row.created_at,
        row.ending ?? null,
      )
      .run();
    return { ...row, pool_id: poolId, org_id: orgId, allow_shadow: allowShadow, channel, scopes, rpm, tpm, min_trust: minTrust, revoked_at: null };
  }

  async listApiKeys(accountId: string): Promise<ApiKey[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM api_keys WHERE account_id = ? ORDER BY created_at DESC, id DESC")
      .bind(accountId)
      .all<ApiKey & { scopes_json?: string | null }>();
    return (results ?? []).map((row) => mapApiKey(row)!);
  }

  async findApiKeyByHash(hash: string): Promise<ApiKey | null> {
    const row = await this.db.prepare(`SELECT * ${OPEN_API_KEY}`).bind(hash).first<ApiKey & { scopes_json?: string | null }>();
    return mapApiKey(row);
  }

  async openApiKey(hash: string): Promise<{ key: ApiKey; account: Account } | null> {
    const [keys, accounts] = await this.db.batch([
      this.db.prepare(`SELECT * ${OPEN_API_KEY}`).bind(hash),
      this.db.prepare(`SELECT * FROM accounts WHERE id = (SELECT account_id ${OPEN_API_KEY})`).bind(hash),
    ]);
    const key = mapApiKey((keys!.results?.[0] ?? null) as (ApiKey & { scopes_json?: string | null }) | null);
    const account = mapAccount((accounts!.results?.[0] ?? null) as Account | null);
    return key && account ? { key, account } : null;
  }

  async setApiKeyLimits(id: string, rpm: number | null, tpm: number | null): Promise<ApiKey | null> {
    const res = await this.db.prepare("UPDATE api_keys SET rpm = ?, tpm = ? WHERE id = ?").bind(rpm, tpm, id).run();
    if ((res.meta.changes ?? 0) === 0) return null;
    const row = await this.db
      .prepare("SELECT * FROM api_keys WHERE id = ?")
      .bind(id)
      .first<ApiKey & { scopes_json?: string | null }>();
    return mapApiKey(row);
  }

  async revokeApiKey(id: string, accountId: string, now: number): Promise<boolean> {
    const res = await this.db
      .prepare("UPDATE api_keys SET revoked_at = ? WHERE id = ? AND account_id = ? AND revoked_at IS NULL")
      .bind(now, id, accountId)
      .run();
    return (res.meta.changes ?? 0) > 0;
  }

  async revokeOldKeysNamed(name: string, before: number, now: number): Promise<number> {
    const res = await this.db.prepare("UPDATE api_keys SET revoked_at = ? WHERE name = ? AND created_at < ? AND revoked_at IS NULL").bind(now, name, before).run();
    return res.meta.changes ?? 0;
  }

  async createHostToken(row: Omit<HostToken, "revoked_at">): Promise<HostToken> {
    await this.db
      .prepare(
        "INSERT INTO host_tokens (id, account_id, prefix, token_hash, created_at, revoked_at, org_id, pool_ids, name, ending) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)",
      )
      .bind(row.id, row.account_id, row.prefix, row.token_hash, row.created_at, row.org_id ?? null, row.pool_ids ?? null, row.name ?? null, row.ending ?? null)
      .run();
    return { ...row, revoked_at: null };
  }

  async listHostTokens(accountId: string): Promise<HostToken[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM host_tokens WHERE account_id = ? ORDER BY created_at DESC, id DESC")
      .bind(accountId)
      .all<HostToken>();
    return results ?? [];
  }

  async findHostTokenByHash(hash: string): Promise<HostToken | null> {
    return this.db
      .prepare("SELECT * FROM host_tokens WHERE token_hash = ? AND revoked_at IS NULL")
      .bind(hash)
      .first<HostToken>();
  }

  async openHostToken(hash: string): Promise<{ token: HostToken; account: Account } | null> {
    const [tokens, accounts] = await this.db.batch([
      this.db.prepare("SELECT * FROM host_tokens WHERE token_hash = ? AND revoked_at IS NULL").bind(hash),
      this.db.prepare("SELECT * FROM accounts WHERE id = (SELECT account_id FROM host_tokens WHERE token_hash = ? AND revoked_at IS NULL)").bind(hash),
    ]);
    const token = (tokens!.results?.[0] ?? null) as HostToken | null;
    const account = mapAccount((accounts!.results?.[0] ?? null) as Account | null);
    return token && account ? { token, account } : null;
  }

  async revokeHostToken(id: string, accountId: string, now: number): Promise<boolean> {
    const res = await this.db
      .prepare("UPDATE host_tokens SET revoked_at = ? WHERE id = ? AND account_id = ? AND revoked_at IS NULL")
      .bind(now, id, accountId)
      .run();
    return (res.meta.changes ?? 0) > 0;
  }

  async retireHostToken(id: string, now: number): Promise<boolean> {
    const res = await this.db
      .prepare(
        `UPDATE host_tokens SET revoked_at = ? WHERE id = ? AND name IS NOT NULL AND org_id IS NULL AND revoked_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM hosts WHERE account_id = host_tokens.account_id AND token_id = host_tokens.id AND revoked_at IS NULL)`,
      )
      .bind(now, id)
      .run();
    return (res.meta.changes ?? 0) > 0;
  }

  async upsertHost(row: Host): Promise<Host> {
    const hardwareJson = row.hardware_json ?? null;
    const arch = row.arch ?? null;
    const signPubkey = row.sign_pubkey ?? null;
    const sealPubkey = row.seal_pubkey ?? null;
    const trustLevel = row.trust_level ?? "none";
    const sellIdle = row.sell_idle ?? 0;
    const maxConcurrency = row.max_concurrency ?? 1;
    const ttftEwmaMs = row.ttft_ewma_ms ?? null;
    const tpsEwma = row.tps_ewma ?? null;
    const reputation = row.reputation ?? REPUTATION_START;
    const probation = row.probation ?? 1;
    const quarantined = row.quarantined ?? 0;
    const canaryPasses = row.canary_passes ?? 0;
    const successCount = row.success_count ?? 0;
    const revokedAt = row.revoked_at ?? null;
    const orgId = row.org_id ?? null;
    const edrProvider = row.edr_provider ?? null;
    const edrDeviceId = row.edr_device_id ?? null;
    const edrScore = row.edr_score ?? null;
    const edrVerifiedAt = row.edr_verified_at ?? null;
    const residentModelsJson = row.resident_models_json ?? null;
    const countryCode = row.country_code ?? null;
    const written = await this.db
      .prepare(
        `INSERT INTO hosts (id, account_id, os, hostname, runner, models_json, resident_models_json, hardware_json, arch, sign_pubkey, seal_pubkey, trust_level, sell_idle, max_concurrency, ttft_ewma_ms, tps_ewma, reputation, probation, quarantined, canary_passes, success_count, revoked_at, org_id, edr_provider, edr_device_id, edr_score, edr_verified_at, country_code, last_heartbeat_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           os=excluded.os, hostname=excluded.hostname, runner=excluded.runner,
           models_json=excluded.models_json, resident_models_json=excluded.resident_models_json, hardware_json=excluded.hardware_json, arch=excluded.arch,
           sign_pubkey=COALESCE(hosts.sign_pubkey, excluded.sign_pubkey), seal_pubkey=COALESCE(hosts.seal_pubkey, excluded.seal_pubkey), trust_level=excluded.trust_level,
           sell_idle=COALESCE(?, hosts.sell_idle), max_concurrency=excluded.max_concurrency,
           edr_provider=excluded.edr_provider, edr_device_id=excluded.edr_device_id,
           org_id=COALESCE(excluded.org_id, hosts.org_id),
           country_code=COALESCE(excluded.country_code, hosts.country_code),
           last_heartbeat_at=excluded.last_heartbeat_at, updated_at=excluded.updated_at
         WHERE hosts.account_id = excluded.account_id AND hosts.revoked_at IS NULL
         RETURNING *`,
      )
      .bind(
        row.id,
        row.account_id,
        row.os,
        row.hostname,
        row.runner,
        row.models_json,
        residentModelsJson,
        hardwareJson,
        arch,
        signPubkey,
        sealPubkey,
        trustLevel,
        sellIdle,
        maxConcurrency,
        ttftEwmaMs,
        tpsEwma,
        reputation,
        probation,
        quarantined,
        canaryPasses,
        successCount,
        revokedAt,
        orgId,
        edrProvider,
        edrDeviceId,
        edrScore,
        edrVerifiedAt,
        countryCode,
        row.last_heartbeat_at,
        row.created_at,
        row.updated_at,
        row.sell_idle ?? null,
      )
      .first<Host>();
    return written ?? (await this.getHost(row.id))!;
  }

  async setHostFields(id: string, fields: HostFields, now: number): Promise<Host | null> {
    const names = HOST_FIELDS.filter((name) => fields[name] !== undefined);
    return this.db
      .prepare(`UPDATE hosts SET ${[...names.map((name) => `${name} = ?`), "updated_at = ?"].join(", ")} WHERE id = ? AND revoked_at IS NULL RETURNING *`)
      .bind(...names.map((name) => fields[name] ?? null), now, id)
      .first<Host>();
  }

  async revokeHost(id: string, accountId: string, now: number): Promise<boolean> {
    const res = await this.db
      .prepare(
        "UPDATE hosts SET revoked_at = ?, last_heartbeat_at = NULL, prev_sign_pubkey = NULL, prev_seal_pubkey = NULL, prev_key_valid_until = NULL, updated_at = ? WHERE id = ? AND account_id = ? AND revoked_at IS NULL",
      )
      .bind(now, now, id, accountId)
      .run();
    if ((res.meta.changes ?? 0) === 0) return false;
    await this.db
      .prepare(
        `UPDATE host_tokens SET revoked_at = ?
         WHERE id = (SELECT token_id FROM hosts WHERE id = ?) AND account_id = ? AND org_id IS NULL AND revoked_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM hosts h WHERE h.account_id = host_tokens.account_id AND h.token_id = host_tokens.id AND h.revoked_at IS NULL)`,
      )
      .bind(now, id, accountId)
      .run();
    await this.db.prepare("DELETE FROM pool_hosts WHERE host_id = ?").bind(id).run();
    return true;
  }

  async rotateHostKeys(
    hostId: string,
    next: { sign_pubkey: string; seal_pubkey: string },
    now: number,
    graceMs: number,
  ): Promise<Host | null> {
    const host = await this.getHost(hostId);
    if (!host) return null;
    const prevValidUntil = now + graceMs;
    await this.db
      .prepare(
        `UPDATE hosts SET
           prev_sign_pubkey = sign_pubkey, prev_seal_pubkey = seal_pubkey,
           prev_key_valid_until = ?, sign_pubkey = ?, seal_pubkey = ?, updated_at = ?
         WHERE id = ?`,
      )
      .bind(prevValidUntil, next.sign_pubkey, next.seal_pubkey, now, hostId)
      .run();
    return this.getHost(hostId);
  }

  async recordSpeed(jobId: string, tokens: number, now: number): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO host_speeds (host_id, model, audience, tokens, ms, updated_at)
         SELECT j.host_id, j.model, ${SPEED_AUDIENCE}, ?1, MAX(1, j.completed_at - j.started_at), ?2 FROM jobs j
           WHERE j.id = ?3 AND j.status = 'completed' AND COALESCE(j.kind, 'chat') = 'chat' AND j.host_id IS NOT NULL AND j.started_at IS NOT NULL AND j.completed_at IS NOT NULL AND j.earlier_parts IS NULL
         ON CONFLICT(host_id, model, audience) DO UPDATE SET
           tokens = host_speeds.tokens * ?4 + excluded.tokens, ms = host_speeds.ms * ?4 + excluded.ms, updated_at = excluded.updated_at`,
      )
      .bind(tokens, now, jobId, SPEED_MEMORY)
      .run();
  }

  async recordFirstWords(jobId: string, now: number): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO host_speeds (host_id, model, audience, first_ms, updated_at)
         SELECT j.host_id, j.model, ${SPEED_AUDIENCE}, MIN(?3, MAX(0, ?1 - j.started_at)), ?1 FROM jobs j
           WHERE j.id = ?2 AND j.host_id IS NOT NULL AND j.started_at IS NOT NULL
         ON CONFLICT(host_id, model, audience) DO UPDATE SET
           first_ms = excluded.first_ms * ?4 + COALESCE(host_speeds.first_ms, excluded.first_ms) * (1 - ?4), updated_at = excluded.updated_at`,
      )
      .bind(now, jobId, FIRST_WORDS_MOST_MS, FIRST_WORDS_WEIGHT)
      .run();
  }

  async hostSpeeds(audience: SpeedAudience, only?: { model: string; hostIds: readonly string[] }): Promise<HostSpeed[]> {
    const { results } = await this.db
      .prepare(
        `SELECT host_id, model, CASE WHEN ms > 0 THEN tokens * 1000 / ms END AS tps, first_ms FROM host_speeds
          WHERE audience = ?1 ${only ? "AND model = ?2 AND host_id IN (SELECT value FROM json_each(?3))" : ""}`,
      )
      .bind(audience, ...(only ? [only.model, JSON.stringify([...new Set(only.hostIds)])] : []))
      .all<HostSpeed>();
    return results ?? [];
  }

  async firstAnswerToday(hostId: string, accountId: string, day: number): Promise<boolean> {
    return (await this.db.prepare("INSERT OR IGNORE INTO host_askers (host_id, account_id, day) VALUES (?, ?, ?) RETURNING day").bind(hostId, accountId, day).first()) !== null;
  }

  async purgeHostAskers(beforeDay: number): Promise<void> {
    await this.db.prepare("DELETE FROM host_askers WHERE day < ?").bind(beforeDay).run();
  }

  async updateHostReputation(
    hostId: string,
    patch: Partial<Pick<Host, "reputation" | "probation" | "quarantined" | "canary_passes" | "success_count">>,
    now: number,
  ): Promise<Host | null> {
    const row = await this.db
      .prepare(
        `UPDATE hosts SET reputation=COALESCE(?1, reputation, ?2), probation=COALESCE(?3, probation, 1), quarantined=COALESCE(?4, quarantined, 0),
           canary_passes=COALESCE(?5, canary_passes, 0), success_count=COALESCE(?6, success_count, 0), updated_at=?7 WHERE id=?8 RETURNING *`,
      )
      .bind(patch.reputation ?? null, REPUTATION_START, patch.probation ?? null, patch.quarantined ?? null, patch.canary_passes ?? null, patch.success_count ?? null, now, hostId)
      .first<Host>();
    return row ?? null;
  }

  async applyHostEvent(hostId: string, event: ReputationEvent, opts: { confirmed?: boolean }, now: number): Promise<{ host: Host; quarantinedNow: boolean } | null> {
    const confirmed = event === "mismatch" && opts.confirmed === true ? 1 : 0;
    const steps = [
      this.db
        .prepare(
          `UPDATE hosts SET
             success_count = COALESCE(success_count, 0) + ?1,
             canary_passes = COALESCE(canary_passes, 0) + ?2,
             reputation = CASE
               WHEN ?3 > 0 THEN MAX(CASE WHEN ?4 = 1 OR COALESCE(reputation, ?5) < ?6 THEN ?7 ELSE ?6 END, COALESCE(reputation, ?5) - ?3)
               ELSE MIN(?8, COALESCE(reputation, ?5) + ?2 * ?9 + CASE WHEN ?1 = 1 AND (COALESCE(success_count, 0) + 1) % ?10 = 0 THEN 1 ELSE 0 END)
             END,
             quarantined = CASE WHEN ?4 = 1 THEN 1 ELSE COALESCE(quarantined, 0) END,
             probation = CASE
               WHEN COALESCE(probation, 1) = 1 AND ?11 - created_at >= ?12
                 AND (COALESCE(canary_passes, 0) + ?2 >= ?13 OR COALESCE(success_count, 0) + ?1 >= ?14) THEN 0
               ELSE COALESCE(probation, 1)
             END,
             updated_at = ?11
           WHERE id = ?15 RETURNING *`,
        )
        .bind(
          event === "success" ? 1 : 0,
          event === "canary_pass" ? 1 : 0,
          eventLoss(event),
          confirmed,
          REPUTATION_START,
          QUARANTINE_THRESHOLD,
          REPUTATION_MIN,
          REPUTATION_MAX,
          PASS_REWARD,
          SUCCESSES_PER_POINT,
          now,
          PROBATION_MIN_AGE_MS,
          PROBATION_MIN_PASSES,
          PROBATION_MIN_SUCCESSES,
          hostId,
        ),
    ];
    if (confirmed) steps.unshift(this.db.prepare("UPDATE hosts SET quarantined = 1 WHERE id = ? AND COALESCE(quarantined, 0) != 1 RETURNING id").bind(hostId));
    const done = await this.db.batch<Host>(steps);
    const host = done[done.length - 1]?.results?.[0];
    if (!host) return null;
    return { host, quarantinedNow: confirmed === 1 && (done[0]?.results?.length ?? 0) > 0 };
  }

  async listHostsDueForTest(onlineSince: number, testedSince: number, limit: number): Promise<Host[]> {
    const { results } = await this.db
      .prepare(
        `SELECT h.* FROM hosts h
          WHERE h.revoked_at IS NULL AND COALESCE(h.quarantined, 0) != 1 AND h.last_heartbeat_at >= ?1
            AND (COALESCE(h.unverifiable, 0) = 1
                 OR (COALESCE(h.probation, 1) = 1 AND (COALESCE(h.sell_idle, 0) = 1 OR EXISTS (SELECT 1 FROM verifiers v WHERE v.host_id = h.id))))
            AND NOT EXISTS (SELECT 1 FROM shadow_jobs s WHERE s.host_id = h.id AND s.created_at > ?2)
          ORDER BY (SELECT MAX(s.created_at) FROM shadow_jobs s WHERE s.host_id = h.id) ASC, h.id ASC
          LIMIT ?3`,
      )
      .bind(onlineSince, testedSince, Math.max(0, limit))
      .all<Host>();
    return results ?? [];
  }

  async countCheckerAccounts(model: string, onlineSince: number): Promise<number> {
    const row = await this.db
      .prepare(
        `SELECT COUNT(DISTINCT v.account_id) AS n FROM verifiers v JOIN hosts h ON h.id = v.host_id
          WHERE h.revoked_at IS NULL AND COALESCE(h.quarantined, 0) != 1 AND COALESCE(h.probation, 1) = 0 AND COALESCE(h.unverifiable, 0) != 1
            AND h.last_heartbeat_at >= ?1 AND instr(h.models_json, ?2) > 0`,
      )
      .bind(onlineSince, JSON.stringify(model))
      .first<{ n: number }>();
    return row?.n ?? 0;
  }

  async updateHostEdr(
    hostId: string,
    patch: Partial<Pick<Host, "edr_score" | "edr_verified_at" | "trust_level">>,
    now: number,
  ): Promise<Host | null> {
    return this.changeRow<Host>("hosts", hostId, HOST_EDR_COLUMNS, patch, now);
  }

  async getHost(id: string): Promise<Host | null> {
    return this.db.prepare("SELECT * FROM hosts WHERE id = ?").bind(id).first<Host>();
  }

  async listHostsOnline(heardSince: number, accountId?: string): Promise<Host[]> {
    const q = accountId
      ? this.db.prepare("SELECT * FROM hosts WHERE last_heartbeat_at >= ? AND account_id = ? ORDER BY created_at DESC, id DESC").bind(heardSince, accountId)
      : this.db.prepare("SELECT * FROM hosts WHERE last_heartbeat_at >= ? ORDER BY created_at DESC, id DESC").bind(heardSince);
    const { results } = await q.all<Host>();
    return results ?? [];
  }

  async listHosts(accountId?: string): Promise<Host[]> {
    const q = accountId
      ? this.db.prepare("SELECT * FROM hosts WHERE account_id = ? ORDER BY created_at DESC, id DESC").bind(accountId)
      : this.db.prepare("SELECT * FROM hosts ORDER BY created_at DESC, id DESC");
    const { results } = await q.all<Host>();
    return results ?? [];
  }

  async countLiveHosts(accountId: string): Promise<number> {
    const row = await this.db.prepare("SELECT COUNT(*) AS n FROM hosts WHERE account_id = ? AND revoked_at IS NULL").bind(accountId).first<{ n: number }>();
    return row?.n ?? 0;
  }

  async heartbeat(hostId: string, now: number, modelsJson?: string, residentModelsJson?: string, pause?: Pause | null, countryCode?: string | null): Promise<Host | null> {
    const sets = ["last_heartbeat_at=?", "updated_at=?"];
    const binds: unknown[] = [now, now];
    if (pause) {
      sets.push("paused_at=COALESCE(paused_at, ?)", "paused_reason=?", "paused_until=?");
      binds.push(now, pause.reason, pause.until);
    }
    if (pause === null) sets.push("paused_at=NULL", "paused_reason=NULL", "paused_until=NULL");
    if (modelsJson) {
      sets.push("models_json=?");
      binds.push(modelsJson);
    }
    if (residentModelsJson !== undefined) {
      sets.push("resident_models_json=?");
      binds.push(residentModelsJson);
    }
    if (countryCode) {
      sets.push("country_code=?");
      binds.push(countryCode);
    }
    binds.push(hostId);
    const row = await this.db
      .prepare(`UPDATE hosts SET ${sets.join(", ")} WHERE id=? AND revoked_at IS NULL RETURNING *`)
      .bind(...binds)
      .first<Host>();
    return row ?? null;
  }

  async createJob(row: Job): Promise<Job> {
    return (await this.insertJob(row))!;
  }

  async createPoolJob(row: Job, most: number): Promise<Job | null> {
    return this.insertJob(row, Number.isFinite(most) ? most : undefined);
  }

  async createHeldJob(row: Job, hold: LedgerEntry, limit: HoldLimit): Promise<Job | null> {
    const { statement, job } = this.jobInsert(row, undefined, " WHERE changes() > 0");
    return (await this.held([this.holdOf(hold, limit), statement])) ? job : null;
  }

  private async insertJob(row: Job, most?: number): Promise<Job | null> {
    const { statement, job } = this.jobInsert(row, most);
    const res = await statement.run();
    return (res.meta.changes ?? 0) === 0 ? null : job;
  }

  private jobInsert(row: Job, most?: number, only = ""): { statement: D1PreparedStatement; job: Job } {
    const poolId = row.pool_id ?? null;
    const billable = row.billable ?? 1;
    const assignedHostId = row.assigned_host_id ?? null;
    const orgId = row.org_id ?? null;
    const unverifiable = row.unverifiable ?? 0;
    const logprobsBlobKey = row.logprobs_blob_key ?? null;
    const logprobsBlob = row.logprobs_blob ?? null;
    const verifyStatus = row.verify_status ?? null;
    const verifyMismatchCount = row.verify_mismatch_count ?? 0;
    const commitment = row.commitment ?? null;
    const kind = row.kind ?? "chat";
    const mediaUnits = row.media_units ?? null;
    const statement = this.db
      .prepare(
        `${most === undefined ? "" : POOL_ASKERS}INSERT INTO jobs (id, buyer_account_id, host_id, status, model, stream, request_json, result_json, error, prompt_tokens, completion_tokens, gross_microusd, lease_expires_at, created_at, updated_at, completed_at, pool_id, billable, assigned_host_id, org_id, unverifiable, logprobs_blob_key, logprobs_blob, verify_status, verify_mismatch_count, commitment, kind, media_units, started_at, ask_price, erase_at, key_id)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24, ?25, ?26, ?27, ?28, ?29, ?30, ?31, ?32${most === undefined ? "" : POOL_HAS_ROOM}${only}`,
      )
      .bind(
        row.id,
        row.buyer_account_id,
        row.host_id,
        row.status,
        row.model,
        row.stream,
        row.request_json,
        row.result_json,
        row.error,
        row.prompt_tokens,
        row.completion_tokens,
        row.gross_microusd,
        row.lease_expires_at,
        row.created_at,
        row.updated_at,
        row.completed_at,
        poolId,
        billable,
        assignedHostId,
        orgId,
        unverifiable,
        logprobsBlobKey,
        logprobsBlob,
        verifyStatus,
        verifyMismatchCount,
        commitment,
        kind,
        mediaUnits,
        row.started_at ?? null,
        row.ask_price ?? null,
        row.erase_at ?? null,
        row.key_id ?? null,
        ...(most === undefined ? [] : [poolId, row.buyer_account_id, most]),
      );
    const job = {
      ...row,
      ask_price: row.ask_price ?? null,
      erase_at: row.erase_at ?? null,
      pool_id: poolId,
      billable,
      assigned_host_id: assignedHostId,
      org_id: orgId,
      unverifiable,
      logprobs_blob_key: logprobsBlobKey,
      logprobs_blob: logprobsBlob,
      verify_status: verifyStatus,
      verify_mismatch_count: verifyMismatchCount,
      commitment,
      kind,
      media_units: mediaUnits,
      started_at: row.started_at ?? null,
    };
    return { statement, job };
  }

  async getJob(id: string): Promise<Job | null> {
    return this.db.prepare("SELECT * FROM jobs WHERE id = ?").bind(id).first<Job>();
  }

  async latestPublicQuestion(): Promise<PublicQuestion | null> {
    return this.db
      .prepare(
        `SELECT status, model, created_at, completed_at, host_id FROM (
           SELECT status, model, created_at, completed_at, host_id, billable, org_id, id FROM jobs WHERE status = 'completed' ORDER BY created_at DESC, id DESC LIMIT 200
         ) WHERE billable = 1 AND org_id IS NULL ORDER BY created_at DESC, id DESC LIMIT 1`,
      )
      .first<PublicQuestion>();
  }

  async emailsOf(accountIds: readonly string[]): Promise<Map<string, string>> {
    if (accountIds.length === 0) return new Map();
    const { results } = await this.db
      .prepare("SELECT id, email FROM accounts WHERE id IN (SELECT value FROM json_each(?))")
      .bind(JSON.stringify([...new Set(accountIds)]))
      .all<{ id: string; email: string }>();
    return new Map((results ?? []).map((row) => [row.id, row.email]));
  }

  async listJobsByIds(ids: readonly string[]): Promise<Job[]> {
    if (ids.length === 0) return [];
    const unique = [...new Set(ids)];
    const { results } = await this.db
      .prepare("SELECT * FROM jobs WHERE id IN (SELECT value FROM json_each(?))")
      .bind(JSON.stringify(unique))
      .all<Job>();
    return results ?? [];
  }

  async leaseNextJob(hostId: string, now: number, leaseMs: number, offlineAfterMs: number): Promise<Job | null> {
    const res = await this.db
      .prepare(
        `UPDATE jobs
         SET status = 'leased', host_id = ?, lease_expires_at = ?, updated_at = ?, started_at = ?, attempt = attempt + 1
         WHERE id = (
           SELECT j.id FROM jobs j
           WHERE j.status = 'queued'
             AND (j.assigned_host_id IS NULL OR j.assigned_host_id = ?)
             AND EXISTS (
               SELECT 1 FROM hosts h
               WHERE h.id = ? AND h.last_heartbeat_at IS NOT NULL AND h.last_heartbeat_at >= ?
                 AND EXISTS (SELECT 1 FROM json_each(h.models_json) WHERE json_each.value = j.model)
             )
             AND (
               SELECT COUNT(*) FROM jobs b
               WHERE b.host_id = ? AND b.status IN ('leased', 'running')
             ) < (SELECT COALESCE(hc.max_concurrency, 1) FROM hosts hc WHERE hc.id = ?)
             AND (j.org_id IS NULL OR j.assigned_host_id = ?)
             AND EXISTS (SELECT 1 FROM hosts h WHERE h.id = ? AND ${MAY_TAKE})
           ORDER BY (j.billable = 1 AND j.created_at > ?), j.created_at, j.id
           LIMIT 1
         )
         RETURNING *`,
      )
      .bind(hostId, now + leaseMs, now, now, hostId, hostId, now - offlineAfterMs, hostId, hostId, hostId, hostId, now - POOL_FIRST_MS)
      .first<Job>();
    return res ?? null;
  }

  async updateJob(id: string, patch: JobPatch, now: number, expected?: JobUpdateGuard): Promise<Job | null> {
    const columns = JOB_FIELDS.filter((column) => patch[column] !== undefined);
    const heldBy = expected && "heldBy" in expected ? expected.heldBy : null;
    const waitingFor = expected && "waitingFor" in expected ? expected.waitingFor : null;
    const unfinished = expected && "unfinished" in expected ? 1 : 0;
    const row = await this.db
      .prepare(
        `UPDATE jobs SET ${[...columns.map((column) => `${column}=?`), "updated_at=?"].join(", ")}
         WHERE id=? AND (? IS NULL OR (host_id = ? AND status IN ('leased','running')))
           AND (? IS NULL OR (assigned_host_id = ? AND status = 'queued'))
           AND (? = 0 OR (status NOT IN ('completed','expired') AND NOT (status = 'failed' AND gross_microusd IS NOT NULL)))
         RETURNING *`,
      )
      .bind(...columns.map((column) => patch[column] ?? JOB_COLUMN_EMPTY[column] ?? null), now, id, heldBy, heldBy, waitingFor, waitingFor, unfinished)
      .first<Job>();
    return row ?? null;
  }

  async expireStaleJobs(now: number): Promise<number> {
    const res = await this.db
      .prepare(
        `UPDATE jobs SET status='queued', host_id=NULL, lease_expires_at=NULL, error=NULL, completed_at=NULL, updated_at=?
         WHERE (status = 'leased' OR (status = 'running' AND stream = 0)) AND lease_expires_at IS NOT NULL AND lease_expires_at < ?
           AND NOT EXISTS (SELECT 1 FROM shadow_jobs s WHERE s.probe_job_id = jobs.id)`,
      )
      .bind(now, now)
      .run();
    return res.meta.changes ?? 0;
  }

  async hostLeft(hostId: string, now: number): Promise<void> {
    await this.db
      .prepare("UPDATE hosts SET last_heartbeat_at = MIN(last_heartbeat_at, ?) WHERE id = ?")
      .bind(now - OFFLINE_AFTER_MS - 1, hostId)
      .run();
  }

  async renewLease(jobId: string, heldBy: string, until: number): Promise<void> {
    await this.db
      .prepare("UPDATE jobs SET lease_expires_at = MAX(COALESCE(lease_expires_at, 0), ?) WHERE id = ? AND host_id = ? AND status = 'running'")
      .bind(until, jobId, heldBy)
      .run();
  }

  async jobsHeldBy(hostId: string): Promise<Job[]> {
    const { results } = await this.db.prepare("SELECT * FROM jobs WHERE host_id = ? AND status IN ('leased','running')").bind(hostId).all<Job>();
    return results ?? [];
  }

  async renewHostLeases(hostId: string, now: number, leaseMs: number, holding?: readonly string[]): Promise<number> {
    const only = holding ? JSON.stringify(holding) : null;
    const res = await this.db
      .prepare(
        `UPDATE jobs SET lease_expires_at = ?, updated_at = ?
         WHERE host_id = ? AND status IN ('leased','running')
           AND (lease_expires_at IS NULL OR lease_expires_at >= ?)
           AND (? IS NULL OR id IN (SELECT value FROM json_each(?)))`,
      )
      .bind(now + leaseMs, now, hostId, now, only, only)
      .run();
    return res.meta.changes ?? 0;
  }

  async failJobIfOpen(id: string, error: string, now: number): Promise<Job | null> {
    const row = await this.db
      .prepare(
        `UPDATE jobs SET status = 'failed', error = ?, completed_at = ?, lease_expires_at = NULL, updated_at = ?
         WHERE id = ? AND status IN ('queued','leased','running')
         RETURNING *`,
      )
      .bind(error, now, now, id)
      .first<Job>();
    return row ?? null;
  }

  async listStaleJobs(cuts: StaleJobCuts, limit: number): Promise<Job[]> {
    const media = "COALESCE(kind, 'chat') IN ('image','speech','video','stt')";
    const { results } = await this.db
      .prepare(
        `SELECT * FROM jobs WHERE status IN ('queued','leased','running') AND created_at < ?
           AND NOT (${media} AND status = 'queued' AND created_at > ?)
           AND ((status = 'queued' AND updated_at < ?)
             OR (lease_expires_at IS NOT NULL AND lease_expires_at < CASE status WHEN 'running' THEN ? ELSE ? END)
             OR created_at < CASE WHEN ${media} THEN ? ELSE ? END)
         ORDER BY created_at, id LIMIT ?`,
      )
      .bind(cuts.waited, cuts.mediaQueued, cuts.waited, cuts.silent, cuts.now, cuts.mediaTooOld, cuts.tooOld, limit)
      .all<Job>();
    return results ?? [];
  }

  async releaseFailedHold(jobId: string, now: number): Promise<boolean> {
    const [released] = await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO ledger_entries (id, account_id, amount_microusd, reason, job_id, idempotency_key, created_at, note)
           SELECT ?, r.account_id, -r.amount_microusd, 'release', r.job_id, ?, ?, NULL
             FROM ledger_entries r JOIN jobs j ON j.id = r.job_id
            WHERE r.idempotency_key = ? AND j.status = 'failed'
           ON CONFLICT(idempotency_key) DO NOTHING`,
        )
        .bind(randomId(), `job:${jobId}:release`, now, `job:${jobId}:reserve`),
      this.db.prepare("UPDATE jobs SET gross_microusd = 0 WHERE id = ? AND status = 'failed' AND gross_microusd IS NULL").bind(jobId),
    ]);
    return (released?.meta.changes ?? 0) > 0;
  }

  async listFailedJobsHolding(failedBefore: number, limit: number): Promise<string[]> {
    const { results } = await this.db
      .prepare("SELECT id FROM jobs WHERE status = 'failed' AND billable = 1 AND gross_microusd IS NULL AND updated_at < ? ORDER BY updated_at LIMIT ?")
      .bind(failedBefore, limit)
      .all<{ id: string }>();
    return (results ?? []).map((row) => row.id);
  }

  async settleLedger(jobId: string, rows: LedgerEntry[], gross: number, now: number, work: PoolWorkNote | null = null): Promise<void> {
    await this.db.batch([
      ...(work ? [this.poolWorkNote(work.host_id, work.day, jobId)] : []),
      ...rows.map((row) =>
        this.db
          .prepare(
            `INSERT INTO ledger_entries (id, account_id, amount_microusd, reason, job_id, idempotency_key, created_at, note)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(idempotency_key) DO NOTHING`,
          )
          .bind(row.id, row.account_id, row.amount_microusd, row.reason, row.job_id, row.idempotency_key, row.created_at, row.note ?? null),
      ),
      this.db.prepare("UPDATE jobs SET gross_microusd = ?, updated_at = ? WHERE id = ?").bind(gross, now, jobId),
    ]);
  }

  async takeBackEarnings(rows: readonly EarningTakenBack[]): Promise<{ taken: Set<string>; refunded: Set<string> }> {
    if (rows.length === 0) return { taken: new Set(), refunded: new Set() };
    const jobs = [...new Set(rows.flatMap((row) => row.refund?.job_id ?? []))];
    const [taken, refunded] = await this.db.batch<{ idempotency_key: string }>([
      this.db.prepare(`INSERT INTO ledger_entries (${LEDGER_COLUMNS}) SELECT ${ledgerFrom("$")} FROM json_each(?) WHERE true ON CONFLICT(idempotency_key) DO NOTHING RETURNING idempotency_key`).bind(JSON.stringify(rows.map((row) => row.forfeit))),
      this.db
        .prepare(
          `INSERT INTO ledger_entries (${LEDGER_COLUMNS}) SELECT ${ledgerFrom("$.refund")} FROM json_each(?)
            WHERE json_extract(value, '$.refund') IS NOT NULL
              AND EXISTS (SELECT 1 FROM ledger_entries f WHERE f.idempotency_key = json_extract(value, '$.needs') AND f.reason = ? AND f.amount_microusd < 0)
           ON CONFLICT(idempotency_key) DO NOTHING RETURNING idempotency_key`,
        )
        .bind(JSON.stringify(rows.map((row) => ({ refund: row.refund, needs: row.forfeit.idempotency_key }))), HOST_FORFEIT_REASON),
      this.db
        .prepare(
          `UPDATE jobs SET refunded_microusd = MIN(COALESCE(gross_microusd, 0), (
             SELECT COALESCE(SUM(l.amount_microusd), 0) FROM ledger_entries l
              WHERE l.idempotency_key >= 'job:' || jobs.id || ':refund' AND l.idempotency_key < 'job:' || jobs.id || ':refund;' AND l.idempotency_key != 'job:' || jobs.id || ':refund:recount'))
            WHERE id IN (SELECT value FROM json_each(?))`,
        )
        .bind(JSON.stringify(jobs)),
    ]);
    const keys = (result?: { results?: { idempotency_key: string }[] }) => new Set((result?.results ?? []).map((row) => row.idempotency_key));
    const [out, back] = [keys(taken), keys(refunded)];
    return {
      taken: new Set(rows.filter((row) => out.has(row.forfeit.idempotency_key)).map((row) => row.held_id)),
      refunded: new Set(rows.filter((row) => row.refund && back.has(row.refund.idempotency_key)).map((row) => row.held_id)),
    };
  }

  async releaseEarnings(rows: readonly EarningReleased[]): Promise<Set<string>> {
    if (rows.length === 0) return new Set();
    const [, , into] = await this.db.batch<{ idempotency_key: string }>([
      this.db
        .prepare(
          `INSERT INTO ledger_entries (${LEDGER_COLUMNS})
           SELECT json_extract(j.value, '$.into.id'), json_extract(j.value, '$.into.account_id'), 0, ?2, json_extract(j.value, '$.into.job_id'), json_extract(j.value, '$.into.idempotency_key'), json_extract(j.value, '$.into.created_at'), NULL
             FROM json_each(?1) j
            WHERE json_extract(j.value, '$.into.account_id') IN (
                    SELECT a.account_id FROM (SELECT DISTINCT json_extract(value, '$.into.account_id') AS account_id FROM json_each(?1)) a
                     WHERE (SELECT COALESCE(SUM(l.amount_microusd), 0) FROM ledger_entries l WHERE l.account_id = a.account_id AND l.reason IN (SELECT value FROM json_each(?3))) <= 0)
              AND NOT EXISTS (SELECT 1 FROM ledger_entries o WHERE o.idempotency_key = json_extract(j.value, '$.out.idempotency_key'))
           ON CONFLICT(idempotency_key) DO NOTHING`,
        )
        .bind(JSON.stringify(rows), HOST_FORFEIT_REASON, JSON.stringify(HOST_HELD_LEDGER_REASONS)),
      this.db
        .prepare(
          `WITH due AS (SELECT value, json_extract(value, '$.out.account_id') AS account_id, -json_extract(value, '$.out.amount_microusd') AS amount FROM json_each(?1)),
                wanted AS (SELECT account_id, SUM(amount) AS total FROM due GROUP BY account_id),
                covered AS (SELECT account_id FROM wanted w WHERE (
                  SELECT COALESCE(SUM(l.amount_microusd), 0) FROM ledger_entries l
                   WHERE l.account_id = w.account_id AND l.reason IN (SELECT value FROM json_each(?2))) >= w.total)
           INSERT INTO ledger_entries (${LEDGER_COLUMNS}) SELECT ${ledgerFrom("$.out")} FROM due
            WHERE account_id IN (SELECT account_id FROM covered)
              AND NOT EXISTS (SELECT 1 FROM ledger_entries done WHERE done.idempotency_key = json_extract(value, '$.into.idempotency_key'))
           ON CONFLICT(idempotency_key) DO NOTHING RETURNING idempotency_key`,
        )
        .bind(JSON.stringify(rows), JSON.stringify(HOST_HELD_LEDGER_REASONS)),
      this.db
        .prepare(
          `INSERT INTO ledger_entries (${LEDGER_COLUMNS})
           SELECT json_extract(j.value, '$.into.id'), o.account_id, -o.amount_microusd, json_extract(j.value, '$.into.reason'), o.job_id, json_extract(j.value, '$.into.idempotency_key'), json_extract(j.value, '$.into.created_at'), NULL
             FROM json_each(?) j JOIN ledger_entries o ON o.idempotency_key = json_extract(j.value, '$.out.idempotency_key')
            WHERE true ON CONFLICT(idempotency_key) DO NOTHING RETURNING idempotency_key`,
        )
        .bind(JSON.stringify(rows)),
    ]);
    const made = new Set((into?.results ?? []).map((row) => row.idempotency_key));
    return new Set(rows.filter((row) => made.has(row.into.idempotency_key)).map((row) => row.held_id));
  }

  private async pageEnd(status: string, after: UpkeepMark, before: number, limit: number): Promise<UpkeepMark | null> {
    const last = await this.db
      .prepare(
        `SELECT created_at AS at, id FROM jobs
          WHERE status = ?1 AND created_at >= ?2 AND created_at < ?4 AND (created_at, id) > (?2, ?3)
          ORDER BY created_at, id LIMIT 1 OFFSET ?5`,
      )
      .bind(status, after.at, after.id, before, limit - 1)
      .first<UpkeepMark>();
    return last ?? null;
  }

  async eraseDueWords(now: number, limit: number): Promise<number> {
    const res = await this.db
      .prepare(
        `UPDATE jobs SET request_json = '{"purged":true}', result_json = NULL, logprobs_blob = NULL, erase_at = NULL
          WHERE id IN (SELECT id FROM jobs WHERE erase_at IS NOT NULL AND erase_at <= ?1 AND status IN ('completed', 'failed') ORDER BY erase_at LIMIT CAST(?2 AS INTEGER))`,
      )
      .bind(now, limit)
      .run();
    return res.meta.changes ?? 0;
  }

  async purgeJobs(scrubBefore: number, deleteBefore: number, limit: number): Promise<{ scrubbed: number; deleted: number; more: boolean }> {
    const total = { scrubbed: 0, deleted: 0, more: false };
    for (const status of ["completed", "failed"]) {
      const lastDeleted = await this.pageEnd(status, { at: 0, id: "" }, deleteBefore, limit);
      const end = lastDeleted ?? { at: deleteBefore, id: "" };
      const doomed = "status = ?1 AND created_at <= ?2 AND (created_at, id) <= (?2, ?3)";
      const [, , gone] = await this.db.batch([
        this.db.prepare(`DELETE FROM verify_jobs WHERE job_id IN (SELECT id FROM jobs WHERE ${doomed})`).bind(status, end.at, end.id),
        this.db.prepare(`DELETE FROM shadow_jobs WHERE source_job_id IN (SELECT id FROM jobs WHERE ${doomed})`).bind(status, end.at, end.id),
        this.db.prepare(`DELETE FROM jobs WHERE ${doomed}`).bind(status, end.at, end.id),
      ]);
      const name = `erase_words_${status}`;
      const mark = await this.upkeepMark(name);
      const from = mark.at >= deleteBefore ? mark : { at: deleteBefore, id: "" };
      const lastErased = await this.pageEnd(status, from, scrubBefore, limit);
      const to = lastErased ?? { at: Math.max(scrubBefore, from.at), id: from.at >= scrubBefore ? from.id : "" };
      const [erased] = await this.db.batch([
        this.db
          .prepare(
            `UPDATE jobs SET request_json = '{"purged":true}', result_json = NULL, logprobs_blob = NULL
              WHERE status = ?1 AND created_at >= ?2 AND created_at <= ?4 AND (created_at, id) > (?2, ?3) AND (created_at, id) <= (?4, ?5)
                AND (request_json <> '{"purged":true}' OR result_json IS NOT NULL OR logprobs_blob IS NOT NULL)`,
          )
          .bind(status, from.at, from.id, to.at, to.id),
        this.db
          .prepare("INSERT INTO upkeep_marks (name, at, id) VALUES (?1, ?2, ?3) ON CONFLICT(name) DO UPDATE SET at = excluded.at, id = excluded.id WHERE (excluded.at, excluded.id) > (at, id)")
          .bind(name, to.at, to.id),
      ]);
      total.deleted += gone!.meta.changes ?? 0;
      total.scrubbed += erased!.meta.changes ?? 0;
      total.more ||= lastDeleted !== null || lastErased !== null;
    }
    return total;
  }

  async hostRoutingLoad(ids?: readonly string[]): Promise<HostRoutingLoad[]> {
    if (ids && ids.length === 0) return [];
    const only = ids && ids.length <= LOAD_IDS_MOST ? JSON.stringify([...new Set(ids)]) : null;
    const held = only ? "host_id IN (SELECT value FROM json_each(?1))" : "host_id IS NOT NULL";
    const waiting = only ? "assigned_host_id IN (SELECT value FROM json_each(?1))" : "assigned_host_id IS NOT NULL";
    const counts = this.db.prepare(
      `SELECT hid, SUM(n) AS n, SUM(held) AS held FROM (
         SELECT host_id AS hid, COUNT(*) AS n, COUNT(*) AS held FROM jobs
           WHERE status IN ('leased','running') AND ${held} GROUP BY host_id
         UNION ALL
         SELECT assigned_host_id AS hid, COUNT(*) AS n, 0 AS held FROM jobs
           WHERE status = 'queued' AND ${waiting} GROUP BY assigned_host_id
       ) GROUP BY hid`,
    );
    const latest = this.db.prepare(
      only
        ? "SELECT e.value AS hid, (SELECT MAX(j.created_at) FROM jobs j WHERE j.assigned_host_id = e.value) AS t FROM json_each(?1) e"
        : `SELECT h.id AS hid, (SELECT MAX(j.created_at) FROM jobs j WHERE j.assigned_host_id = h.id) AS t FROM hosts h
             WHERE h.revoked_at IS NULL`,
    );
    const [inflight, last] = await Promise.all([
      (only ? counts.bind(only) : counts).all<{ hid: string; n: number; held: number }>(),
      (only ? latest.bind(only) : latest).all<{ hid: string; t: number }>(),
    ]);
    const map = new Map<string, { in_flight: number; held: number; last_assigned_at: number | null }>();
    for (const row of inflight.results ?? []) {
      map.set(row.hid, { in_flight: Number(row.n) || 0, held: Number(row.held) || 0, last_assigned_at: null });
    }
    for (const row of last.results ?? []) {
      const entry = map.get(row.hid) ?? { in_flight: 0, held: 0, last_assigned_at: null };
      entry.last_assigned_at = row.t;
      map.set(row.hid, entry);
    }
    return [...map.entries()].map(([host_id, v]) => ({ host_id, in_flight: v.in_flight, held: v.held, last_assigned_at: v.last_assigned_at }));
  }

  async hostsThatMayTake(jobId: string, ids: readonly string[] | null, heardSince: number): Promise<Host[]> {
    if (ids && ids.length === 0) return [];
    const { results } = await this.db
      .prepare(`SELECT h.* FROM ${ids ? "json_each(?3) e CROSS JOIN hosts h ON h.id = e.value" : "hosts h"} CROSS JOIN jobs j WHERE j.id = ?1 AND h.last_heartbeat_at >= ?2 AND ${MAY_TAKE}`)
      .bind(jobId, heardSince, ...(ids ? [JSON.stringify([...new Set(ids)])] : []))
      .all<Host>();
    return results ?? [];
  }

  async hostIdsWithRoom(ids: readonly string[] | null, heardSince: number): Promise<string[]> {
    if (ids && ids.length === 0) return [];
    const only = ids && ids.length <= LOAD_IDS_MOST ? JSON.stringify([...new Set(ids)]) : null;
    const { results } = await this.db
      .prepare(
        `SELECT h.id AS id FROM hosts h
           WHERE ${only ? "h.id IN (SELECT value FROM json_each(?2)) AND" : ""} h.last_heartbeat_at >= ?1 AND h.paused_at IS NULL AND h.revoked_at IS NULL
             AND (SELECT COUNT(*) FROM jobs j WHERE j.host_id = h.id AND j.status IN ('leased','running'))
               + (SELECT COUNT(*) FROM jobs j WHERE j.assigned_host_id = h.id AND j.status = 'queued')
               < MAX(1, CAST(COALESCE(h.max_concurrency, 1) AS INTEGER))`,
      )
      .bind(...(only ? [heardSince, only] : [heardSince]))
      .all<{ id: string }>();
    const found = (results ?? []).map((row) => row.id);
    if (only || !ids) return found;
    const asked = new Set(ids);
    return found.filter((id) => asked.has(id));
  }

  async queueDepth(model: string): Promise<number> {
    const row = await this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM jobs WHERE model = ? AND billable = 1 AND status IN ('queued', 'leased', 'running')
           AND NOT EXISTS (SELECT 1 FROM shadow_jobs s WHERE s.probe_job_id = jobs.id)`,
      )
      .bind(model)
      .first<{ n: number }>();
    return Number(row?.n) || 0;
  }

  async listJobsForAccount(accountId: string, since: number, limit: number, before: Place = LATEST): Promise<QuestionLine[]> {
    const { results } = await this.db
      .prepare(
        `SELECT id, model, status, prompt_tokens, completion_tokens, gross_microusd, refunded_microusd, created_at, completed_at, pool_id, host_id, kind, media_units FROM jobs
          WHERE buyer_account_id = ?1 AND created_at >= ?2 AND created_at <= ?3 AND (created_at < ?3 OR id < ?4)
          ORDER BY created_at DESC, id DESC LIMIT ?5`,
      )
      .bind(accountId, since, before.at, before.id, Math.max(0, limit))
      .all<QuestionLine>();
    return results ?? [];
  }

  async createShadowJob(row: ShadowJob): Promise<ShadowJob> {
    const verdict = row.verdict ?? null;
    const resolvedAt = row.resolved_at ?? null;
    const probeJobId = row.probe_job_id ?? null;
    const expected = row.expected ?? null;
    const channelKey = row.channel_key ?? null;
    await this.db
      .prepare(
        "INSERT INTO shadow_jobs (id, source_job_id, host_id, kind, outcome, created_at, resolved_at, probe_job_id, expected, channel_key, request_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(row.id, row.source_job_id, row.host_id, row.kind, verdict, row.created_at, resolvedAt, probeJobId, expected, channelKey, row.request_json ?? null)
      .run();
    return { ...row, verdict, resolved_at: resolvedAt, probe_job_id: probeJobId, expected, channel_key: channelKey, request_json: row.request_json ?? null };
  }

  async getShadowJob(id: string): Promise<ShadowJob | null> {
    return this.db.prepare(`SELECT ${TEST_COLUMNS} FROM shadow_jobs WHERE id = ?`).bind(id).first<ShadowJob>();
  }

  async getShadowJobByProbeJob(jobId: string): Promise<ShadowJob | null> {
    return this.db.prepare(`SELECT ${TEST_COLUMNS} FROM shadow_jobs WHERE probe_job_id = ? LIMIT 1`).bind(jobId).first<ShadowJob>();
  }

  async resolveShadowJob(id: string, verdict: ShadowVerdict, now: number): Promise<ShadowJob | null> {
    const res = await this.db
      .prepare("UPDATE shadow_jobs SET outcome = ?, resolved_at = ? WHERE id = ? AND COALESCE(outcome, verdict) IS NULL")
      .bind(verdict, now, id)
      .run();
    if ((res.meta.changes ?? 0) === 0) return null;
    return this.getShadowJob(id);
  }

  async listShadowJobsForHost(hostId: string, limit: number): Promise<ShadowJob[]> {
    const { results } = await this.db
      .prepare(`SELECT ${TEST_COLUMNS} FROM shadow_jobs WHERE host_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`)
      .bind(hostId, Math.max(0, limit))
      .all<ShadowJob>();
    return results ?? [];
  }

  async upkeepMark(name: string): Promise<UpkeepMark> {
    return (await this.db.prepare("SELECT at, id FROM upkeep_marks WHERE name = ?").bind(name).first<UpkeepMark>()) ?? { at: 0, id: "" };
  }

  async listFinishedAnswers(after: UpkeepMark, before: number, limit: number): Promise<FinishedAnswer[]> {
    const { results } = await this.db
      .prepare(
        `SELECT id, host_id, status, model, created_at, completed_at, completion_tokens,
                json_object('response_format', json_object('type', CASE WHEN json_valid(request_json) THEN json_extract(request_json, '$.response_format.type') END)) AS request_json,
                CASE WHEN length(result_json) <= ${LARGEST_READ_ANSWER} THEN result_json END AS result_json
           FROM jobs
          WHERE status = 'completed' AND created_at >= ?1 AND created_at < ?3 AND (created_at, id) > (?1, ?2)
            AND host_id IS NOT NULL AND billable = 1 AND org_id IS NULL AND earlier_parts IS NULL AND COALESCE(kind, 'chat') = 'chat'
          ORDER BY created_at, id LIMIT ?4`,
      )
      .bind(after.at, after.id, before, limit)
      .all<FinishedAnswer>();
    return results ?? [];
  }

  async addHostStats(rows: HostStatsDaily[], name: string, from: UpkeepMark, to: UpkeepMark): Promise<boolean> {
    const [, , moved] = await this.db.batch([
      this.db.prepare("INSERT OR IGNORE INTO upkeep_marks (name, at, id) VALUES (?, 0, '')").bind(name),
      this.db
        .prepare(
          `INSERT INTO host_stats_daily (host_id, model, day, n_jobs, length_sum, length_sum_sq, refusal_n, json_fail_n, json_checked_n, logprob_sum, logprob_n, canary_n, canary_mismatch_n, penalized, updated_at)
           SELECT value ->> 'host_id', value ->> 'model', value ->> 'day', value ->> 'n_jobs', value ->> 'length_sum', value ->> 'length_sum_sq', value ->> 'refusal_n', value ->> 'json_fail_n', value ->> 'json_checked_n', value ->> 'logprob_sum', value ->> 'logprob_n', value ->> 'canary_n', value ->> 'canary_mismatch_n', value ->> 'penalized', value ->> 'updated_at'
             FROM json_each(?1) WHERE EXISTS (SELECT 1 FROM upkeep_marks WHERE name = ?2 AND at = ?3 AND id = ?4)
           ON CONFLICT(host_id, model, day) DO UPDATE SET
             n_jobs = n_jobs + excluded.n_jobs,
             length_sum = length_sum + excluded.length_sum,
             length_sum_sq = length_sum_sq + excluded.length_sum_sq,
             refusal_n = refusal_n + excluded.refusal_n,
             json_fail_n = json_fail_n + excluded.json_fail_n,
             json_checked_n = json_checked_n + excluded.json_checked_n,
             logprob_sum = logprob_sum + excluded.logprob_sum,
             logprob_n = logprob_n + excluded.logprob_n,
             updated_at = excluded.updated_at`,
        )
        .bind(JSON.stringify(rows), name, from.at, from.id),
      this.db.prepare("UPDATE upkeep_marks SET at = ?, id = ? WHERE name = ? AND at = ? AND id = ?").bind(to.at, to.id, name, from.at, from.id),
    ]);
    return (moved!.meta.changes ?? 0) > 0;
  }

  async countHostTests(day: number, until: number, now: number): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO host_stats_daily (host_id, model, day, canary_n, canary_mismatch_n, updated_at)
         SELECT s.host_id, COALESCE(p.model, q.model, '_canary'), ?1, COUNT(*), SUM(COALESCE(s.outcome, s.verdict) = 'mismatch'), ?3
           FROM shadow_jobs s LEFT JOIN jobs p ON p.id = s.probe_job_id LEFT JOIN jobs q ON q.id = s.source_job_id
          WHERE s.created_at >= ?1 AND s.created_at < ?2 AND COALESCE(s.outcome, s.verdict) IN ('pass', 'mismatch')
          GROUP BY 1, 2
         ON CONFLICT(host_id, model, day) DO UPDATE SET canary_n = excluded.canary_n, canary_mismatch_n = excluded.canary_mismatch_n, updated_at = excluded.updated_at`,
      )
      .bind(day, until, now)
      .run();
  }

  async listHostStatsForDay(day: number): Promise<HostStatsDaily[]> {
    const { results } = await this.db.prepare("SELECT * FROM host_stats_daily WHERE day = ? ORDER BY model, host_id").bind(day).all<HostStatsDaily>();
    return results ?? [];
  }

  async claimExtraTest(hostId: string, day: number, most: number, now: number): Promise<boolean> {
    const claimed = await this.db
      .prepare(
        `UPDATE host_stats_daily SET updated_at = ?1, penalized = 1 + (SELECT MAX(d.penalized) FROM host_stats_daily d WHERE d.host_id = ?2 AND d.day = ?3)
          WHERE rowid = (SELECT rowid FROM host_stats_daily WHERE host_id = ?2 AND day = ?3 ORDER BY penalized DESC, model LIMIT 1) AND penalized < ?4`,
      )
      .bind(now, hostId, day, most)
      .run();
    return (claimed.meta.changes ?? 0) > 0;
  }

  async claimUpkeep(due: readonly UpkeepRun[]): Promise<Set<string>> {
    const { results } = await this.db
      .prepare(
        `INSERT INTO upkeep_runs (name, period) SELECT value ->> 'name', value ->> 'period' FROM json_each(?) WHERE true
         ON CONFLICT (name) DO UPDATE SET period = excluded.period WHERE excluded.period > upkeep_runs.period OR upkeep_runs.period > excluded.period + 5
         RETURNING name`,
      )
      .bind(JSON.stringify(due))
      .all<{ name: string }>();
    return new Set((results ?? []).map((row) => row.name));
  }

  async claimOfflineNotices({ silentSince, seenSince, toldBefore, now, limit }: { silentSince: number; seenSince: number; toldBefore: number; now: number; limit: number }): Promise<Host[]> {
    const { results } = await this.db
      .prepare(
        `INSERT INTO offline_notices (host_id, told_at)
         SELECT h.id, ?1 FROM hosts h JOIN accounts a ON a.id = h.account_id
          WHERE h.revoked_at IS NULL AND h.paused_at IS NULL AND h.last_heartbeat_at < ?2 AND h.last_heartbeat_at >= ?3
            AND COALESCE(a.notify_email, 1) = 1 AND a.deletion_requested_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM offline_notices n WHERE n.host_id = h.id AND n.told_at >= ?4)
          ORDER BY h.account_id, h.id LIMIT ?5
         ON CONFLICT (host_id) DO UPDATE SET told_at = excluded.told_at
         RETURNING host_id`,
      )
      .bind(now, silentSince, seenSince, toldBefore, limit)
      .all<{ host_id: string }>();
    return this.listHostsByIds((results ?? []).map((row) => row.host_id));
  }

  async releaseOfflineNotices(hostIds: readonly string[]): Promise<void> {
    await this.db.prepare("UPDATE offline_notices SET told_at = 0 WHERE host_id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(hostIds)).run();
  }

  async purgeUpkeep(demandBefore: number, statsBefore: number, poolUseBefore: number, turnedAwayBefore: number): Promise<void> {
    await this.db.batch([
      this.db.prepare("DELETE FROM model_demand WHERE hour < ?").bind(demandBefore),
      this.db.prepare("DELETE FROM demand_turned_away WHERE hour < ?").bind(turnedAwayBefore),
      this.db.prepare("DELETE FROM host_stats_daily WHERE day < ?").bind(statsBefore),
      this.db
        .prepare("DELETE FROM pool_usage WHERE rowid IN (SELECT place FROM (SELECT rowid AS place, created_at FROM pool_usage ORDER BY rowid LIMIT 20000) WHERE created_at < ?)")
        .bind(poolUseBefore),
    ]);
  }

  async purgeHostChallenges(before: number, limit: number): Promise<number> {
    const res = await this.db
      .prepare("DELETE FROM host_challenges WHERE rowid IN (SELECT place FROM (SELECT rowid AS place, issued_at FROM host_challenges ORDER BY rowid LIMIT ?) WHERE issued_at < ?)")
      .bind(limit, before)
      .run();
    return res.meta.changes ?? 0;
  }

  async getHostStatsDaily(hostId: string, model: string, day: number): Promise<HostStatsDaily | null> {
    return this.db
      .prepare("SELECT * FROM host_stats_daily WHERE host_id = ? AND model = ? AND day = ?")
      .bind(hostId, model, day)
      .first<HostStatsDaily>();
  }

  async listHostStatsDailyForHost(hostId: string, sinceDay: number): Promise<HostStatsDaily[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM host_stats_daily WHERE host_id = ? AND day >= ? ORDER BY day DESC, model ASC")
      .bind(hostId, sinceDay)
      .all<HostStatsDaily>();
    return results ?? [];
  }

  async listHostStatsDailyForModel(model: string, sinceDay: number): Promise<HostStatsDaily[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM host_stats_daily WHERE model = ? AND day >= ? ORDER BY day DESC, host_id ASC")
      .bind(model, sinceDay)
      .all<HostStatsDaily>();
    return results ?? [];
  }

  async usageForAccount(accountId: string, since: number): Promise<UsageSummary> {
    const row = await this.db
      .prepare(
        `SELECT COUNT(*) AS jobs,
                COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
                COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
                COALESCE(SUM(gross_microusd - refunded_microusd), 0) AS spend_microusd
         FROM jobs
         WHERE buyer_account_id = ? AND created_at >= ? AND status = 'completed'`,
      )
      .bind(accountId, since)
      .first<{ jobs: number; prompt_tokens: number; completion_tokens: number; spend_microusd: number }>();
    return {
      jobs: row?.jobs ?? 0,
      prompt_tokens: row?.prompt_tokens ?? 0,
      completion_tokens: row?.completion_tokens ?? 0,
      spend_microusd: row?.spend_microusd ?? 0,
    };
  }

  async usageByDay(accountId: string, since: number, offset: number): Promise<DayUsage[]> {
    const { results } = await this.db
      .prepare(
        `SELECT model, CAST(created_at + CAST(? AS INTEGER) AS INTEGER) / 86400000 AS day, COUNT(*) AS jobs,
                COALESCE(SUM(prompt_tokens), 0) AS prompt_tokens,
                COALESCE(SUM(completion_tokens), 0) AS completion_tokens,
                COALESCE(SUM(gross_microusd - refunded_microusd), 0) AS spend_microusd
         FROM jobs
         WHERE buyer_account_id = ? AND created_at >= ? AND status = 'completed'
         GROUP BY day, model ORDER BY day, model`,
      )
      .bind(offset, accountId, since)
      .all<DayUsage>();
    return results ?? [];
  }

  async hostEarningsForAccount(accountId: string, since: number, limit: number, before: Place = LATEST): Promise<HostEarningsSummary> {
    const [served, earned, recent] = await this.db.batch([
      this.db
        .prepare(
          `SELECT COUNT(*) AS jobs, COALESCE(SUM(COALESCE(j.prompt_tokens, 0) + COALESCE(j.completion_tokens, 0)), 0) AS total_tokens
           FROM jobs j JOIN hosts h ON h.id = j.host_id
           WHERE h.account_id = ? AND j.status = 'completed' AND j.completed_at >= ?`,
        )
        .bind(accountId, since),
      this.db
        .prepare(
          `SELECT COALESCE(SUM(amount_microusd), 0) AS earned
           FROM ledger_entries WHERE account_id = ? AND reason = ? AND amount_microusd > 0 AND created_at >= ?`,
        )
        .bind(accountId, HOST_EARN_HELD_REASON, since),
      this.db
        .prepare(
          `SELECT j.id, j.host_id, j.model, j.completed_at, j.pool_id,
                  COALESCE(j.prompt_tokens, 0) + COALESCE(j.completion_tokens, 0) AS total_tokens,
                  (SELECT COALESCE(SUM(l.amount_microusd), 0) FROM ledger_entries l
                    WHERE l.account_id = ?1 AND l.job_id = j.id AND l.reason = ?2 AND l.amount_microusd > 0) AS earned_microusd
           FROM jobs j JOIN hosts h ON h.id = j.host_id
           WHERE h.account_id = ?1 AND j.status = 'completed' AND j.completed_at >= ?4 AND j.completed_at <= ?5 AND (j.completed_at < ?5 OR j.id < ?6)
           ORDER BY j.completed_at DESC, j.id DESC LIMIT ?3`,
        )
        .bind(accountId, HOST_EARN_HELD_REASON, Math.max(0, limit), since, before.at, before.id),
    ]);
    const totals = (served?.results?.[0] ?? {}) as { jobs?: number; total_tokens?: number };
    const pay = (earned?.results?.[0] ?? {}) as { earned?: number };
    const rows = (recent?.results ?? []) as Array<{
      id: string;
      host_id: string;
      model: string;
      completed_at: number;
      pool_id: string | null;
      total_tokens: number;
      earned_microusd: number;
    }>;
    return {
      totals: { jobs: totals.jobs ?? 0, total_tokens: totals.total_tokens ?? 0, earned_microusd: pay.earned ?? 0 },
      jobs: rows.map((r) => ({
        id: r.id,
        host_id: r.host_id,
        model: r.model,
        completed_at: r.completed_at,
        total_tokens: r.total_tokens,
        earned_microusd: r.earned_microusd,
        pool: r.pool_id != null,
      })),
    };
  }

  async usageForOrg(orgId: string, since: number): Promise<UsageSummary> {
    const row = await this.db
      .prepare(
        `SELECT COUNT(*) AS jobs,
                COALESCE(SUM(j.prompt_tokens), 0) AS prompt_tokens,
                COALESCE(SUM(j.completion_tokens), 0) AS completion_tokens,
                COALESCE(SUM(j.gross_microusd - j.refunded_microusd), 0) AS spend_microusd
           FROM jobs j
           JOIN org_members m ON m.account_id = j.buyer_account_id AND m.org_id = ?
          WHERE j.created_at >= ? AND j.status = 'completed'`,
      )
      .bind(orgId, since)
      .first<{ jobs: number; prompt_tokens: number; completion_tokens: number; spend_microusd: number }>();
    return {
      jobs: Number(row?.jobs) || 0,
      prompt_tokens: Number(row?.prompt_tokens) || 0,
      completion_tokens: Number(row?.completion_tokens) || 0,
      spend_microusd: Number(row?.spend_microusd) || 0,
    };
  }

  async listHostsForOrg(orgId: string): Promise<Host[]> {
    const { results } = await this.db
      .prepare(
        `SELECT * FROM (
           SELECT h.* FROM hosts h WHERE h.org_id = ?
           UNION
           SELECT h.* FROM hosts h
             JOIN org_members m ON m.account_id = h.account_id AND m.org_id = ?
         ) AS org_hosts ORDER BY created_at DESC, id DESC`,
      )
      .bind(orgId, orgId)
      .all<Host>();
    return results ?? [];
  }

  async orgUsageByModel(orgId: string, since: number): Promise<OrgModelUsage[]> {
    const { results } = await this.db
      .prepare(
        `WITH ours AS (
           SELECT id FROM hosts WHERE org_id = ?1
           UNION
           SELECT h.id FROM hosts h JOIN org_members m ON m.account_id = h.account_id AND m.org_id = ?1
         )
         SELECT j.model, COALESCE(j.host_id IN (SELECT id FROM ours), 0) AS inside, COUNT(*) AS jobs,
                COALESCE(SUM(j.prompt_tokens), 0) AS prompt_tokens, COALESCE(SUM(j.completion_tokens), 0) AS completion_tokens, COALESCE(SUM(j.gross_microusd - j.refunded_microusd), 0) AS spend_microusd
           FROM org_members m CROSS JOIN jobs j ON j.buyer_account_id = m.account_id
          WHERE m.org_id = ?1 AND j.created_at >= ?2 AND j.status = 'completed'
          GROUP BY j.model, inside ORDER BY j.model, inside`,
      )
      .bind(orgId, since)
      .all<Omit<OrgModelUsage, "inside"> & { inside: number }>();
    return (results ?? []).map((row) => ({ ...row, inside: row.inside === 1 }));
  }

  async channelUsage(since: number): Promise<ChannelUsage[]> {
    const { results } = await this.db
      .prepare(
        `WITH acct_channel AS (
           SELECT account_id, MIN(channel) AS channel FROM api_keys GROUP BY account_id
         ),
         key_counts AS (
           SELECT channel, COUNT(*) AS keys FROM api_keys GROUP BY channel
         ),
         job_agg AS (
           SELECT ac.channel AS channel,
                  COUNT(*) AS jobs,
                  COALESCE(SUM(j.prompt_tokens), 0) AS prompt_tokens,
                  COALESCE(SUM(j.completion_tokens), 0) AS completion_tokens,
                  COALESCE(SUM(j.gross_microusd - j.refunded_microusd), 0) AS spend_microusd
             FROM jobs j
             JOIN acct_channel ac ON ac.account_id = j.buyer_account_id
            WHERE j.created_at >= ? AND j.status = 'completed'
            GROUP BY ac.channel
         )
         SELECT kc.channel AS channel,
                kc.keys AS keys,
                COALESCE(ja.jobs, 0) AS jobs,
                COALESCE(ja.prompt_tokens, 0) AS prompt_tokens,
                COALESCE(ja.completion_tokens, 0) AS completion_tokens,
                COALESCE(ja.spend_microusd, 0) AS spend_microusd
           FROM key_counts kc
           LEFT JOIN job_agg ja ON ja.channel = kc.channel
          ORDER BY kc.channel`,
      )
      .bind(since)
      .all<{
        channel: string;
        keys: number;
        jobs: number;
        prompt_tokens: number;
        completion_tokens: number;
        spend_microusd: number;
      }>();
    return (results ?? []).map((r) => ({
      channel: r.channel,
      keys: Number(r.keys) || 0,
      jobs: Number(r.jobs) || 0,
      prompt_tokens: Number(r.prompt_tokens) || 0,
      completion_tokens: Number(r.completion_tokens) || 0,
      spend_microusd: Number(r.spend_microusd) || 0,
    }));
  }

  async reliabilityByModel(since: number): Promise<JobReliability[]> {
    const { results } = await this.db
      .prepare(
        `SELECT model,
                SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed,
                SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failed
           FROM jobs
          WHERE created_at >= ? AND status IN ('completed', 'failed') AND billable = 1
            AND COALESCE(error, '') NOT LIKE 'request_refused:%' AND COALESCE(error, '') <> 'audio_format_unsupported'
          GROUP BY model
          ORDER BY model`,
      )
      .bind(since)
      .all<{ model: string; completed: number; failed: number }>();
    return (results ?? []).map((r) => ({
      model: r.model,
      completed: Number(r.completed) || 0,
      failed: Number(r.failed) || 0,
    }));
  }

  async latencyByModel(since: number): Promise<JobLatency[]> {
    const { results } = await this.db
      .prepare(
        `WITH timed AS (
           SELECT model, completed_at - created_at AS ms
             FROM jobs
            WHERE created_at >= ? AND status = 'completed' AND billable = 1 AND completed_at >= created_at
         ), ranked AS (
           SELECT model, ms, ROW_NUMBER() OVER (PARTITION BY model ORDER BY ms) AS place, COUNT(*) OVER (PARTITION BY model) AS total FROM timed
           UNION ALL
           SELECT NULL, ms, ROW_NUMBER() OVER (ORDER BY ms), COUNT(*) OVER () FROM timed
         )
         SELECT model, MAX(total) AS samples,
                MIN(CASE WHEN place * 100 >= total * 50 THEN ms END) AS p50_ms,
                MIN(CASE WHEN place * 100 >= total * 95 THEN ms END) AS p95_ms
           FROM ranked GROUP BY model ORDER BY model`,
      )
      .bind(since)
      .all<JobLatency>();
    return results ?? [];
  }

  async insertLedger(row: LedgerEntry): Promise<boolean> {
    try {
      await this.db
        .prepare(
          "INSERT INTO ledger_entries (id, account_id, amount_microusd, reason, job_id, idempotency_key, created_at, note) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(
          row.id,
          row.account_id,
          row.amount_microusd,
          row.reason,
          row.job_id,
          row.idempotency_key,
          row.created_at,
          row.note ?? null,
        )
        .run();
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes("UNIQUE")) return false;
      throw err;
    }
  }

  async insertLedgerIfBalance(row: LedgerEntry, minBalance: number, reasons: readonly string[]): Promise<boolean> {
    return this.held([this.holdOf(row, { kind: "balance", least: minBalance, reasons })]);
  }

  private async held(statements: D1PreparedStatement[]): Promise<boolean> {
    try {
      const results = await this.db.batch(statements);
      return (results.at(-1)!.meta.changes ?? 0) > 0;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes("UNIQUE")) return false;
      throw err;
    }
  }

  private holdOf(row: LedgerEntry, limit: HoldLimit): D1PreparedStatement {
    if (limit.kind === "month") return this.holdInMonth(row, limit.adds, limit.from, limit.to);
    const { least: minBalance, reasons } = limit;
    const filter = reasons.length ? `AND reason IN (${reasons.map(() => "?").join(",")})` : "";
    return this.db
        .prepare(
          `INSERT INTO ledger_entries (id, account_id, amount_microusd, reason, job_id, idempotency_key, created_at, note)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?
           WHERE (SELECT COALESCE(SUM(amount_microusd), 0) FROM ledger_entries WHERE account_id = ? ${filter}) >= ?`,
        )
        .bind(
          row.id,
          row.account_id,
          row.amount_microusd,
          row.reason,
          row.job_id,
          row.idempotency_key,
          row.created_at,
          row.note ?? null,
          row.account_id,
          ...reasons,
          minBalance,
        );
  }

  async monthInvoiceUsage(accountId: string, fromTs: number, toTs: number): Promise<number> {
    const placeholders = INVOICE_USAGE_REASONS.map(() => "?").join(",");
    const row = await this.db
      .prepare(
        `SELECT COALESCE(SUM(-amount_microusd), 0) AS usage
         FROM ledger_entries
         WHERE account_id = ? AND reason IN (${placeholders}) AND created_at >= ? AND created_at < ? ${NOT_HELD_EARLIER}`,
      )
      .bind(accountId, ...INVOICE_USAGE_REASONS, fromTs, toTs, fromTs + HOLD_CARRIES_OVER_MS, fromTs)
      .first<{ usage: number }>();
    return row?.usage ?? 0;
  }

  async monthInferenceDebits(accountId: string, fromTs: number, toTs: number): Promise<number> {
    const row = await this.db
      .prepare(
        `SELECT COALESCE(SUM(-amount_microusd), 0) AS usage
         FROM ledger_entries
         WHERE account_id = ? AND reason IN ('inference', 'inference_refund') AND created_at >= ? AND created_at < ?`,
      )
      .bind(accountId, fromTs, toTs)
      .first<{ usage: number }>();
    return row?.usage ?? 0;
  }

  async insertLedgerIfMonthlyCap(row: LedgerEntry, estimateMicrousd: number, fromTs: number, toTs: number): Promise<boolean> {
    return this.held([this.holdOf(row, { kind: "month", adds: estimateMicrousd, from: fromTs, to: toTs })]);
  }

  private holdInMonth(row: LedgerEntry, estimateMicrousd: number, fromTs: number, toTs: number): D1PreparedStatement {
    const placeholders = INVOICE_USAGE_REASONS.map(() => "?").join(",");
    return this.db
        .prepare(
          `INSERT INTO ledger_entries (id, account_id, amount_microusd, reason, job_id, idempotency_key, created_at, note)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?
           WHERE EXISTS (SELECT 1 FROM accounts WHERE id = ? AND billing_mode = 'invoice')
             AND (
               (SELECT monthly_cap_microusd FROM accounts WHERE id = ?) = 0
               OR (
                 SELECT COALESCE(SUM(-amount_microusd), 0)
                 FROM ledger_entries
                 WHERE account_id = ? AND reason IN (${placeholders}) AND created_at >= ? AND created_at < ? ${NOT_HELD_EARLIER}
               ) + ? <= (SELECT monthly_cap_microusd FROM accounts WHERE id = ?)
             )`,
        )
        .bind(
          row.id,
          row.account_id,
          row.amount_microusd,
          row.reason,
          row.job_id,
          row.idempotency_key,
          row.created_at,
          row.note ?? null,
          row.account_id,
          row.account_id,
          row.account_id,
          ...INVOICE_USAGE_REASONS,
          fromTs,
          toTs,
          fromTs + HOLD_CARRIES_OVER_MS,
          fromTs,
          estimateMicrousd,
          row.account_id,
        );
  }

  async getBalance(accountId: string, reasons?: readonly string[]): Promise<number> {
    if (!reasons?.length) {
      const row = await this.db
        .prepare("SELECT COALESCE(SUM(amount_microusd), 0) AS balance FROM ledger_entries WHERE account_id = ?")
        .bind(accountId)
        .first<{ balance: number }>();
      return row?.balance ?? 0;
    }
    const placeholders = reasons.map(() => "?").join(",");
    const row = await this.db
      .prepare(
        `SELECT COALESCE(SUM(amount_microusd), 0) AS balance FROM ledger_entries WHERE account_id = ? AND reason IN (${placeholders})`,
      )
      .bind(accountId, ...reasons)
      .first<{ balance: number }>();
    return row?.balance ?? 0;
  }

  async listLedger(accountId: string, limit = 50, reasons: readonly string[] = []): Promise<LedgerEntry[]> {
    const only = reasons.length > 0 ? `AND reason IN (${reasons.map(() => "?").join(",")})` : "";
    const { results } = await this.db
      .prepare(`SELECT * FROM ledger_entries WHERE account_id = ? ${only} ORDER BY created_at DESC, id DESC LIMIT ?`)
      .bind(accountId, ...reasons, limit)
      .all<LedgerEntry>();
    return results ?? [];
  }

  async ledgerPage(accountId: string, before: number | null, limit: number): Promise<LedgerPage> {
    const { results } = await this.db
      .prepare("SELECT rowid AS place, * FROM ledger_entries WHERE account_id = ?1 AND rowid < ?2 ORDER BY rowid DESC LIMIT ?3")
      .bind(accountId, before ?? Number.MAX_SAFE_INTEGER, limit)
      .all<LedgerEntry & { place: number }>();
    const rows = results ?? [];
    return { rows: rows.map(({ place: _place, ...row }) => row), next: rows.length < limit ? null : rows.at(-1)!.place };
  }

  async getLedgerByKey(idempotencyKey: string): Promise<LedgerEntry | null> {
    return this.db
      .prepare("SELECT * FROM ledger_entries WHERE idempotency_key = ?")
      .bind(idempotencyKey)
      .first<LedgerEntry>();
  }

  async ledgerAmounts(idempotencyKeys: readonly string[]): Promise<Map<string, number>> {
    if (idempotencyKeys.length === 0) return new Map();
    const { results } = await this.db
      .prepare("SELECT idempotency_key, amount_microusd FROM ledger_entries WHERE idempotency_key IN (SELECT value FROM json_each(?))")
      .bind(JSON.stringify(idempotencyKeys))
      .all<{ idempotency_key: string; amount_microusd: number }>();
    return new Map((results ?? []).map((row) => [row.idempotency_key, row.amount_microusd]));
  }

  async listOpenCashouts(createdAtOnOrBefore: number, limit: number, reason = "cashout"): Promise<LedgerEntry[]> {
    const { results } = await this.db
      .prepare(
        `SELECT * FROM ledger_entries
          WHERE reason = ? AND created_at <= ?
            AND NOT EXISTS (
              SELECT 1 FROM ledger_entries finished
               WHERE finished.idempotency_key IN (ledger_entries.idempotency_key || ':sent', ledger_entries.idempotency_key || ':reverse')
            )
          ORDER BY created_at DESC, id ASC
          LIMIT ?`,
      )
      .bind(reason, createdAtOnOrBefore, limit)
      .all<LedgerEntry>();
    return results ?? [];
  }

  async listHeldEarningsForHost(hostId: string, limit: number): Promise<LedgerEntry[]> {
    const { results } = await this.db
      .prepare(
        `SELECT l.* FROM ledger_entries l JOIN jobs j ON j.id = l.job_id
          WHERE l.reason = ? AND l.amount_microusd > 0 AND j.host_id = ?
            AND NOT EXISTS (
              SELECT 1 FROM ledger_entries released
               WHERE released.idempotency_key = 'held:' || l.id || ':earn'
            )
          ORDER BY l.created_at ASC, l.id ASC
          LIMIT ?`,
      )
      .bind(HOST_EARN_HELD_REASON, hostId, Math.max(0, limit))
      .all<LedgerEntry>();
    return results ?? [];
  }

  async forfeitHeld(accountId: string, note: string, now: number): Promise<number> {
    const [, total] = await this.db.batch<{ given: number }>([
      this.db
        .prepare(
          `INSERT INTO ledger_entries (id, account_id, amount_microusd, reason, job_id, idempotency_key, created_at, note)
           SELECT lower(hex(randomblob(16))), l.account_id, -l.amount_microusd, ?, l.job_id, 'held:' || l.id || ':earn', ?, ?
             FROM ledger_entries l
            WHERE l.account_id = ? AND l.reason = ? AND l.amount_microusd > 0
              AND NOT EXISTS (
                SELECT 1 FROM ledger_entries closed
                 WHERE closed.idempotency_key IN ('held:' || l.id || ':earn', 'held:' || l.id || ':release')
              )`,
        )
        .bind(HOST_FORFEIT_REASON, now, note, accountId, HOST_EARN_HELD_REASON),
      this.db.prepare("SELECT COALESCE(SUM(-amount_microusd), 0) AS given FROM ledger_entries WHERE account_id = ? AND reason = ? AND note = ?").bind(accountId, HOST_FORFEIT_REASON, note),
    ]);
    return total?.results?.[0]?.given ?? 0;
  }

  async listHeldEarningsForJob(jobId: string): Promise<LedgerEntry[]> {
    const { results } = await this.db
      .prepare(
        `SELECT l.* FROM ledger_entries l
          WHERE l.idempotency_key >= ? AND l.idempotency_key < ? AND l.job_id = ? AND l.reason = ? AND l.amount_microusd > 0
            AND NOT EXISTS (
              SELECT 1 FROM ledger_entries released
               WHERE released.idempotency_key = 'held:' || l.id || ':earn'
            )
          ORDER BY l.created_at ASC, l.id ASC`,
      )
      .bind(`job:${jobId}:`, `job:${jobId};`, jobId, HOST_EARN_HELD_REASON)
      .all<LedgerEntry>();
    return results ?? [];
  }

  async listHeldEarnings(createdAtOnOrBefore: number, limit = 500): Promise<LedgerEntry[]> {
    const { results } = await this.db
      .prepare(
        `SELECT * FROM ledger_entries
          WHERE reason = ? AND amount_microusd > 0 AND created_at <= ?
            AND NOT EXISTS (
              SELECT 1 FROM ledger_entries released
               WHERE released.idempotency_key = 'held:' || ledger_entries.id || ':earn'
            )
          ORDER BY created_at ASC, id ASC
          LIMIT ?`,
      )
      .bind(HOST_EARN_HELD_REASON, createdAtOnOrBefore, Math.max(0, limit))
      .all<LedgerEntry>();
    return results ?? [];
  }

  async recordStripeEvent(id: string, type: string, payloadJson: string, now: number): Promise<boolean> {
    try {
      await this.db
        .prepare("INSERT INTO stripe_events (id, type, processed_at, payload_json) VALUES (?, ?, ?, ?)")
        .bind(id, type, now, payloadJson)
        .run();
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes("UNIQUE")) return false;
      throw err;
    }
  }

  async createInvoice(row: Invoice): Promise<Invoice> {
    try {
      await this.db
        .prepare(
          `INSERT INTO invoices (id, account_id, stripe_invoice_id, amount_microusd, currency, status, description, hosted_invoice_url, created_at, updated_at, paid_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          row.id,
          row.account_id,
          row.stripe_invoice_id,
          row.amount_microusd,
          row.currency,
          row.status,
          row.description,
          row.hosted_invoice_url,
          row.created_at,
          row.updated_at,
          row.paid_at,
        )
        .run();
      return { ...row };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes("UNIQUE")) throw Object.assign(new Error("invoice_exists"), { code: "invoice_exists" });
      throw err;
    }
  }

  async getInvoice(id: string): Promise<Invoice | null> {
    return this.db.prepare("SELECT * FROM invoices WHERE id = ?").bind(id).first<Invoice>();
  }

  async getInvoiceByStripeId(stripeInvoiceId: string): Promise<Invoice | null> {
    return this.db
      .prepare("SELECT * FROM invoices WHERE stripe_invoice_id = ?")
      .bind(stripeInvoiceId)
      .first<Invoice>();
  }

  async listInvoices(accountId: string, limit = 50, before: Place = LATEST): Promise<Invoice[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM invoices WHERE account_id = ?1 AND created_at <= ?2 AND (created_at < ?2 OR id < ?3) ORDER BY created_at DESC, id DESC LIMIT ?4")
      .bind(accountId, before.at, before.id, limit)
      .all<Invoice>();
    return results ?? [];
  }

  async updateInvoice(id: string, patch: Partial<Invoice>, now: number): Promise<Invoice | null> {
    return this.changeRow<Invoice>("invoices", id, INVOICE_COLUMNS, patch, now);
  }

  async getModel(id: string): Promise<CatalogModel | null> {
    return this.db.prepare("SELECT * FROM models WHERE id = ?").bind(id).first<CatalogModel>();
  }

  async listEnabledModels(): Promise<CatalogModel[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM models WHERE enabled = 1 ORDER BY id")
      .all<CatalogModel>();
    return results ?? [];
  }

  async getPoeBot(bot: string): Promise<PoeBot | null> {
    return this.db.prepare("SELECT * FROM poe_bots WHERE bot = ?").bind(bot).first<PoeBot>();
  }

  async listPoeBots(): Promise<PoeBot[]> {
    const { results } = await this.db.prepare("SELECT * FROM poe_bots ORDER BY bot").all<PoeBot>();
    return results ?? [];
  }

  async upsertPoeBot(row: PoeBot): Promise<PoeBot> {
    await this.db
      .prepare(
        `INSERT INTO poe_bots (bot, model, account_id, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(bot) DO UPDATE SET
           model = excluded.model,
           account_id = excluded.account_id,
           enabled = excluded.enabled,
           created_at = excluded.created_at,
           updated_at = excluded.updated_at`,
      )
      .bind(row.bot, row.model, row.account_id, row.enabled, row.created_at, row.updated_at)
      .run();
    return row;
  }

  async createOrg(row: Org): Promise<Org> {
    const region = row.region ?? null;
    const plan = row.plan ?? "community";
    const allowedCountriesJson = row.allowed_countries_json ?? null;
    const strictPool = row.strict_pool ?? 0;
    try {
      await this.db
        .prepare(
          "INSERT INTO orgs (id, slug, name, plan, region, allowed_countries_json, strict_pool, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(row.id, row.slug, row.name, plan, region, allowedCountriesJson, strictPool, row.created_at)
        .run();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes("UNIQUE")) throw Object.assign(new Error("slug_taken"), { code: "slug_taken" });
      throw err;
    }
    return { ...row, plan, region, allowed_countries_json: allowedCountriesJson, strict_pool: strictPool };
  }

  async getOrg(id: string): Promise<Org | null> {
    return this.db.prepare("SELECT * FROM orgs WHERE id = ?").bind(id).first<Org>();
  }

  async getOrgBySlug(slug: string): Promise<Org | null> {
    return this.db.prepare("SELECT * FROM orgs WHERE slug = ?").bind(slug).first<Org>();
  }

  async listOrgsForAccount(accountId: string): Promise<Org[]> {
    const { results } = await this.db
      .prepare(
        `SELECT o.* FROM orgs o
         JOIN org_members m ON m.org_id = o.id
         WHERE m.account_id = ?
         ORDER BY o.created_at DESC, o.id DESC`,
      )
      .bind(accountId)
      .all<Org>();
    return results ?? [];
  }

  async updateOrg(id: string, patch: Partial<Org>): Promise<Org | null> {
    return this.changeRow<Org>("orgs", id, ORG_COLUMNS, patch);
  }

  async addOrgMember(row: OrgMember): Promise<OrgMember> {
    await this.db
      .prepare(
        "INSERT INTO org_members (org_id, account_id, role, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(org_id, account_id) DO NOTHING",
      )
      .bind(row.org_id, row.account_id, row.role, row.created_at)
      .run();
    return (await this.getOrgMembership(row.org_id, row.account_id)) ?? row;
  }

  async getOrgMembership(orgId: string, accountId: string): Promise<OrgMember | null> {
    return this.db
      .prepare("SELECT * FROM org_members WHERE org_id = ? AND account_id = ?")
      .bind(orgId, accountId)
      .first<OrgMember>();
  }

  async orgRolesOf(accountId: string): Promise<Map<string, OrgRole>> {
    const { results } = await this.db.prepare("SELECT org_id, role FROM org_members WHERE account_id = ?").bind(accountId).all<{ org_id: string; role: OrgRole }>();
    return new Map((results ?? []).map((row) => [row.org_id, row.role]));
  }

  async listOrgMembers(orgId: string): Promise<OrgMember[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM org_members WHERE org_id = ? ORDER BY created_at ASC, account_id ASC")
      .bind(orgId)
      .all<OrgMember>();
    return results ?? [];
  }

  async setOrgMemberRole(orgId: string, accountId: string, role: OrgRole): Promise<OrgMember | null> {
    const res = await this.db
      .prepare(
        `UPDATE org_members SET role = ?3 WHERE org_id = ?1 AND account_id = ?2
         AND (role <> 'owner' OR ?3 = 'owner' OR (SELECT COUNT(*) FROM org_members WHERE org_id = ?1 AND role = 'owner') > 1)`,
      )
      .bind(orgId, accountId, role)
      .run();
    if ((res.meta.changes ?? 0) === 0) return null;
    return this.getOrgMembership(orgId, accountId);
  }

  async removeOrgMember(orgId: string, accountId: string): Promise<boolean> {
    const res = await this.db
      .prepare(
        `DELETE FROM org_members WHERE org_id = ?1 AND account_id = ?2
         AND (role <> 'owner' OR (SELECT COUNT(*) FROM org_members WHERE org_id = ?1 AND role = 'owner') > 1)`,
      )
      .bind(orgId, accountId)
      .run();
    return (res.meta.changes ?? 0) > 0;
  }

  async revokeOrgApiKeys(orgId: string, accountId: string, now: number): Promise<number> {
    const res = await this.db.prepare("UPDATE api_keys SET revoked_at = ? WHERE account_id = ? AND org_id = ? AND revoked_at IS NULL").bind(now, accountId, orgId).run();
    return res.meta.changes ?? 0;
  }

  async handOverOrgHosts(orgId: string, accountId: string, now: number, keep: boolean): Promise<{ tokens: number; hosts: number; kept: boolean }> {
    const heir = !keep ? null : await this.db
      .prepare("SELECT account_id FROM org_members WHERE org_id = ? AND role = 'owner' AND account_id != ? ORDER BY created_at, account_id LIMIT 1")
      .bind(orgId, accountId)
      .first<{ account_id: string }>();
    const [tokens, hosts] = heir
      ? await this.db.batch([
          this.db.prepare("UPDATE host_tokens SET account_id = ?, frozen_at = ? WHERE org_id = ? AND account_id = ? AND revoked_at IS NULL").bind(heir.account_id, now, orgId, accountId),
          this.db.prepare("UPDATE hosts SET account_id = ?, updated_at = ? WHERE org_id = ? AND account_id = ?").bind(heir.account_id, now, orgId, accountId),
        ])
      : await this.db.batch([
          this.db.prepare("UPDATE host_tokens SET revoked_at = ? WHERE org_id = ? AND account_id = ? AND revoked_at IS NULL").bind(now, orgId, accountId),
          this.db.prepare("UPDATE hosts SET org_id = NULL, updated_at = ? WHERE org_id = ? AND account_id = ?").bind(now, orgId, accountId),
        ]);
    return { tokens: tokens?.meta.changes ?? 0, hosts: hosts?.meta.changes ?? 0, kept: Boolean(heir) };
  }

  async countOrgOwners(orgId: string): Promise<number> {
    const row = await this.db
      .prepare("SELECT COUNT(*) AS n FROM org_members WHERE org_id = ? AND role = 'owner'")
      .bind(orgId)
      .first<{ n: number }>();
    return Number(row?.n ?? 0);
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
    await this.db
      .prepare(
        `INSERT INTO org_sso_config (
           org_id, type, issuer, client_id, client_secret, domain, enforced,
           idp_metadata_xml, idp_cert, created_at, updated_at,
           pending_domain, domain_token, domain_verified_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(org_id) DO UPDATE SET
           type = excluded.type,
           issuer = excluded.issuer,
           client_id = excluded.client_id,
           client_secret = excluded.client_secret,
           domain = excluded.domain,
           enforced = excluded.enforced,
           idp_metadata_xml = excluded.idp_metadata_xml,
           idp_cert = excluded.idp_cert,
           created_at = excluded.created_at,
           updated_at = excluded.updated_at,
           pending_domain = excluded.pending_domain,
           domain_token = excluded.domain_token,
           domain_verified_at = excluded.domain_verified_at`,
      )
      .bind(
        full.org_id,
        full.type,
        full.issuer,
        full.client_id,
        full.client_secret,
        full.domain,
        full.enforced,
        full.idp_metadata_xml,
        full.idp_cert,
        full.created_at,
        full.updated_at,
        full.pending_domain,
        full.domain_token,
        full.domain_verified_at,
      )
      .run();
    return (await this.getOrgSsoConfig(full.org_id)) ?? full;
  }

  async getOrgSsoConfig(orgId: string): Promise<OrgSsoConfig | null> {
    return this.db.prepare("SELECT * FROM org_sso_config WHERE org_id = ?").bind(orgId).first<OrgSsoConfig>();
  }

  async getOrgSsoConfigByDomain(domain: string): Promise<OrgSsoConfig | null> {
    return this.db
      .prepare("SELECT * FROM org_sso_config WHERE domain = ?")
      .bind(domain.trim().toLowerCase())
      .first<OrgSsoConfig>();
  }

  async putSsoState(row: SsoState): Promise<SsoState> {
    await this.db
      .prepare(
        "INSERT INTO sso_states (id, org_id, nonce, code_verifier, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .bind(row.id, row.org_id, row.nonce, row.code_verifier, row.expires_at, row.created_at)
      .run();
    return row;
  }

  async consumeSsoState(id: string, now: number): Promise<SsoState | null> {
    const row = await this.db.prepare("DELETE FROM sso_states WHERE id = ? RETURNING *").bind(id).first<SsoState>();
    if (!row) return null;
    if (row.expires_at < now) return null;
    return row;
  }

  async putSsoTicket(row: SsoTicket): Promise<SsoTicket> {
    await this.db
      .prepare("INSERT INTO sso_tickets (id, org_id, request_id, email, next, expires_at) VALUES (?, ?, ?, ?, ?, ?)")
      .bind(row.id, row.org_id, row.request_id, row.email, row.next, row.expires_at)
      .run();
    return { ...row };
  }

  async consumeSsoTicket(id: string, now: number): Promise<SsoTicket | null> {
    const row = await this.db.prepare("DELETE FROM sso_tickets WHERE id = ? RETURNING *").bind(id).first<SsoTicket>();
    return row && row.expires_at >= now ? row : null;
  }

  async putOAuthState(row: OAuthState): Promise<OAuthState> {
    await this.db
      .prepare(
        "INSERT INTO oauth_states (id, kind, nonce, code_verifier, next, expires_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(row.id, row.kind, row.nonce, row.code_verifier, row.next ?? null, row.expires_at, row.created_at)
      .run();
    return { ...row, next: row.next ?? null };
  }

  async consumeOAuthState(id: string, now: number): Promise<OAuthState | null> {
    const row = await this.db.prepare("DELETE FROM oauth_states WHERE id = ? RETURNING *").bind(id).first<OAuthState>();
    if (!row) return null;
    if (row.expires_at < now) return null;
    return { ...row, next: row.next ?? null };
  }

  async purgeSignInStates(before: number, limit: number): Promise<number> {
    const results = await this.db.batch([
      ...["oauth_states", "sso_states", "sso_tickets", "sessions", "password_resets"].map((table) =>
        this.db.prepare(`DELETE FROM ${table} WHERE id IN (SELECT id FROM ${table} WHERE expires_at < ? ORDER BY expires_at LIMIT ?)`).bind(before, limit),
      ),
      this.db
        .prepare("DELETE FROM saml_assertion_ids WHERE assertion_id IN (SELECT assertion_id FROM saml_assertion_ids WHERE seen_at < ? ORDER BY seen_at LIMIT ?)")
        .bind(before - SAML_ASSERTION_KEPT_MS, limit),
    ]);
    return Math.max(...results.map((res) => res.meta.changes ?? 0));
  }

  async rememberSamlAssertion(assertionId: string, orgId: string, now: number): Promise<boolean> {
    try {
      await this.db
        .prepare("INSERT INTO saml_assertion_ids (assertion_id, org_id, seen_at) VALUES (?, ?, ?)")
        .bind(assertionId, orgId, now)
        .run();
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes("UNIQUE") || message.includes("UNIQUE constraint")) return false;
      throw err;
    }
  }

  async upsertScimToken(row: ScimToken): Promise<ScimToken> {
    await this.db
      .prepare(
        `INSERT INTO scim_tokens (org_id, token_hash, prefix, created_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(org_id) DO UPDATE SET token_hash = excluded.token_hash, prefix = excluded.prefix, created_at = excluded.created_at`,
      )
      .bind(row.org_id, row.token_hash, row.prefix, row.created_at)
      .run();
    return row;
  }

  async deleteScimToken(orgId: string): Promise<boolean> {
    const res = await this.db.prepare("DELETE FROM scim_tokens WHERE org_id = ?").bind(orgId).run();
    return (res.meta.changes ?? 0) > 0;
  }

  async getScimToken(orgId: string): Promise<ScimToken | null> {
    return this.db.prepare("SELECT * FROM scim_tokens WHERE org_id = ?").bind(orgId).first<ScimToken>();
  }

  async findScimTokenByHash(hash: string): Promise<ScimToken | null> {
    return this.db.prepare("SELECT * FROM scim_tokens WHERE token_hash = ?").bind(hash).first<ScimToken>();
  }

  async createScimUser(row: ScimUser): Promise<ScimUser> {
    const full: ScimUser = { ...row, external_id: row.external_id ?? null, active: row.active ? 1 : 0 };
    try {
      await this.db
        .prepare(
          "INSERT INTO scim_users (id, org_id, account_id, user_name, external_id, active, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(full.id, full.org_id, full.account_id, full.user_name, full.external_id, full.active, full.created_at, full.updated_at)
        .run();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes("UNIQUE")) throw Object.assign(new Error("user_name_taken"), { code: "user_name_taken" });
      throw err;
    }
    return full;
  }

  async getScimUser(id: string): Promise<ScimUser | null> {
    return this.db.prepare("SELECT * FROM scim_users WHERE id = ?").bind(id).first<ScimUser>();
  }

  async getScimUserByUserName(orgId: string, userName: string): Promise<ScimUser | null> {
    return this.db
      .prepare("SELECT * FROM scim_users WHERE org_id = ? AND user_name = ?")
      .bind(orgId, userName)
      .first<ScimUser>();
  }

  async listWaitingInPool(poolId: string, accountId: string, limit: number): Promise<string[]> {
    const { results } = await this.db.prepare("SELECT id FROM jobs WHERE pool_id = ? AND status = 'queued' AND buyer_account_id = ? LIMIT ?").bind(poolId, accountId, limit).all<{ id: string }>();
    return (results ?? []).map((row) => row.id);
  }

  async listWaitingForKey(keyId: string, limit: number): Promise<string[]> {
    const { results } = await this.db.prepare("SELECT id FROM jobs WHERE key_id = ? AND status = 'queued' LIMIT ?").bind(keyId, limit).all<{ id: string }>();
    return (results ?? []).map((row) => row.id);
  }

  async listOpenVideos(limit: number): Promise<Job[]> {
    const { results } = await this.db.prepare("SELECT * FROM jobs WHERE kind = 'video' AND status IN ('queued', 'leased', 'running') ORDER BY created_at, id LIMIT ?").bind(limit).all<Job>();
    return results ?? [];
  }

  async listVideos(accountId: string, limit: number, before: Place = LATEST): Promise<Job[]> {
    const { results } = await this.db
      .prepare(
        `SELECT * FROM jobs WHERE buyer_account_id = ?1 AND kind = 'video' AND COALESCE(error, '') <> 'deleted' AND created_at <= ?2 AND (created_at < ?2 OR id < ?3)
          ORDER BY created_at DESC, id DESC LIMIT ?4`,
      )
      .bind(accountId, before.at, before.id, limit)
      .all<Job>();
    return results ?? [];
  }

  async listScimUsers(orgId: string): Promise<ScimUser[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM scim_users WHERE org_id = ? ORDER BY created_at ASC, id ASC")
      .bind(orgId)
      .all<ScimUser>();
    return results ?? [];
  }

  async listScimUsersByAccount(accountId: string): Promise<ScimUser[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM scim_users WHERE account_id = ?")
      .bind(accountId)
      .all<ScimUser>();
    return results ?? [];
  }

  async updateScimUser(id: string, patch: Partial<ScimUser>, now: number): Promise<ScimUser | null> {
    return this.changeRow<ScimUser>("scim_users", id, SCIM_USER_COLUMNS, patch, now);
  }

  async deleteScimUser(id: string): Promise<boolean> {
    await this.db.prepare("DELETE FROM scim_group_members WHERE user_id = ?").bind(id).run();
    const res = await this.db.prepare("DELETE FROM scim_users WHERE id = ?").bind(id).run();
    return (res.meta.changes ?? 0) > 0;
  }

  async createScimGroup(row: ScimGroup): Promise<ScimGroup> {
    try {
      await this.db
        .prepare(
          "INSERT INTO scim_groups (id, org_id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
        )
        .bind(row.id, row.org_id, row.display_name, row.created_at, row.updated_at)
        .run();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes("UNIQUE")) throw Object.assign(new Error("display_name_taken"), { code: "display_name_taken" });
      throw err;
    }
    return row;
  }

  async getScimGroup(id: string): Promise<ScimGroup | null> {
    return this.db.prepare("SELECT * FROM scim_groups WHERE id = ?").bind(id).first<ScimGroup>();
  }

  async listScimGroups(orgId: string): Promise<ScimGroup[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM scim_groups WHERE org_id = ? ORDER BY created_at ASC, id ASC")
      .bind(orgId)
      .all<ScimGroup>();
    return results ?? [];
  }

  async updateScimGroup(id: string, patch: Partial<ScimGroup>, now: number): Promise<ScimGroup | null> {
    return this.changeRow<ScimGroup>("scim_groups", id, SCIM_GROUP_COLUMNS, patch, now);
  }

  async deleteScimGroup(id: string): Promise<boolean> {
    await this.db.prepare("DELETE FROM scim_group_members WHERE group_id = ?").bind(id).run();
    const res = await this.db.prepare("DELETE FROM scim_groups WHERE id = ?").bind(id).run();
    return (res.meta.changes ?? 0) > 0;
  }

  async setScimGroupMember(groupId: string, userId: string): Promise<boolean> {
    try {
      await this.db
        .prepare("INSERT INTO scim_group_members (group_id, user_id) VALUES (?, ?)")
        .bind(groupId, userId)
        .run();
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes("UNIQUE")) return false;
      throw err;
    }
  }

  async removeScimGroupMember(groupId: string, userId: string): Promise<boolean> {
    const res = await this.db
      .prepare("DELETE FROM scim_group_members WHERE group_id = ? AND user_id = ?")
      .bind(groupId, userId)
      .run();
    return (res.meta.changes ?? 0) > 0;
  }

  async listScimGroupMembers(groupId: string): Promise<string[]> {
    const { results } = await this.db
      .prepare("SELECT m.user_id FROM scim_group_members m JOIN scim_groups g ON g.id = m.group_id JOIN scim_users u ON u.id = m.user_id AND u.org_id = g.org_id WHERE m.group_id = ?")
      .bind(groupId)
      .all<{ user_id: string }>();
    return (results ?? []).map((r) => r.user_id);
  }

  async listScimGroupsForUser(userId: string): Promise<ScimGroup[]> {
    const { results } = await this.db
      .prepare(
        `SELECT g.* FROM scim_groups g
         JOIN scim_group_members m ON m.group_id = g.id
         JOIN scim_users u ON u.id = m.user_id AND u.org_id = g.org_id
         WHERE m.user_id = ?`,
      )
      .bind(userId)
      .all<ScimGroup>();
    return results ?? [];
  }

  async deleteSessionsForAccount(accountId: string): Promise<number> {
    const res = await this.db.prepare("DELETE FROM sessions WHERE account_id = ?").bind(accountId).run();
    return res.meta.changes ?? 0;
  }

  async upsertOrgEdrConfig(row: OrgEdrConfig): Promise<OrgEdrConfig> {
    const minScore = row.min_score ?? 0;
    const minTrust = row.min_trust ?? "software";
    const enabled = row.enabled ?? 1;
    await this.db
      .prepare(
        `INSERT INTO org_edr (org_id, provider, config_enc, min_score, min_trust, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(org_id) DO UPDATE SET
           provider=excluded.provider, config_enc=excluded.config_enc, min_score=excluded.min_score,
           min_trust=excluded.min_trust, enabled=excluded.enabled, updated_at=excluded.updated_at`,
      )
      .bind(row.org_id, row.provider, row.config_enc, minScore, minTrust, enabled, row.created_at, row.updated_at)
      .run();
    return { ...row, min_score: minScore, min_trust: minTrust, enabled };
  }

  async getOrgEdrConfig(orgId: string): Promise<OrgEdrConfig | null> {
    return this.db.prepare("SELECT * FROM org_edr WHERE org_id = ?").bind(orgId).first<OrgEdrConfig>();
  }

  async listHostsMeetingTrust(minTrust: TrustLevel, opts: { orgId?: string | null } = {}): Promise<Host[]> {
    const min = trustRank(minTrust);
    const rows = opts.orgId
      ? (await this.db.prepare("SELECT * FROM hosts WHERE org_id = ? ORDER BY created_at DESC, id DESC").bind(opts.orgId).all<Host>())
          .results
      : (await this.db.prepare("SELECT * FROM hosts ORDER BY created_at DESC, id DESC").all<Host>()).results;
    return (rows ?? []).filter((h) => trustRank((h.trust_level ?? "none") as TrustLevel) >= min);
  }

  async getOrgPolicy(orgId: string): Promise<OrgPolicyRow | null> {
    return this.db.prepare("SELECT * FROM org_policies WHERE org_id = ?").bind(orgId).first<OrgPolicyRow>();
  }

  async putOrgPolicy(orgId: string, docJson: string, now: number): Promise<OrgPolicyRow | null> {
    if (!(await this.getOrg(orgId))) return null;
    return this.db
      .prepare(
        `INSERT INTO org_policies (org_id, version, doc_json, updated_at) VALUES (?, 1, ?, ?)
         ON CONFLICT(org_id) DO UPDATE SET version = org_policies.version + 1, doc_json = excluded.doc_json, updated_at = excluded.updated_at
         RETURNING *`,
      )
      .bind(orgId, docJson, now)
      .first<OrgPolicyRow>();
  }

  async setApiKeyScopes(id: string, orgId: string, scopes: string[]): Promise<ApiKey | null> {
    const res = await this.db
      .prepare("UPDATE api_keys SET scopes_json = ? WHERE id = ? AND org_id = ?")
      .bind(JSON.stringify(parseKeyScopes(scopes)), id, orgId)
      .run();
    if ((res.meta.changes ?? 0) === 0) return null;
    const row = await this.db
      .prepare("SELECT * FROM api_keys WHERE id = ?")
      .bind(id)
      .first<ApiKey & { scopes_json?: string | null }>();
    return mapApiKey(row);
  }

  async createPool(row: Pool): Promise<Pool> {
    const orgId = row.org_id ?? null;
    const dailyTokenQuota = row.daily_token_quota ?? DEFAULT_POOL_DAILY_TOKEN_QUOTA;
    const memberDailyTokens = row.member_daily_tokens ?? DEFAULT_POOL_MEMBER_DAILY_TOKENS;
    const maxConcurrency = row.max_concurrency ?? DEFAULT_POOL_MAX_CONCURRENCY;
    const splitMode = normalizePoolSplitMode(row.split_mode);
    await this.db
      .prepare(
        "INSERT INTO pools (id, owner_account_id, name, routing_mode, allow_public_spend, org_id, daily_token_quota, member_daily_tokens, max_concurrency, split_mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(
        row.id,
        row.owner_account_id,
        row.name,
        row.routing_mode,
        row.allow_public_spend,
        orgId,
        dailyTokenQuota,
        memberDailyTokens,
        maxConcurrency,
        splitMode,
        row.created_at,
        row.updated_at,
      )
      .run();
    return {
      ...row,
      org_id: orgId,
      daily_token_quota: dailyTokenQuota,
      member_daily_tokens: memberDailyTokens,
      max_concurrency: maxConcurrency,
      split_mode: splitMode,
    };
  }

  async getPool(id: string): Promise<Pool | null> {
    return mapPool(await this.db.prepare("SELECT * FROM pools WHERE id = ?").bind(id).first<Pool>());
  }

  async listPoolsForAccount(accountId: string): Promise<Pool[]> {
    const { results } = await this.db
      .prepare(
        `SELECT p.* FROM pools p
         JOIN pool_members m ON m.pool_id = p.id
         WHERE m.account_id = ?
         ORDER BY p.created_at DESC, p.id DESC`,
      )
      .bind(accountId)
      .all<Pool>();
    return (results ?? []).map((row) => mapPool(row)!);
  }

  async listPools(): Promise<Pool[]> {
    const { results } = await this.db.prepare("SELECT * FROM pools ORDER BY created_at DESC, id DESC").all<Pool>();
    return (results ?? []).map((row) => mapPool(row)!);
  }

  async updatePool(id: string, patch: PoolPatch, now: number): Promise<Pool | null> {
    return mapPool(await this.changeRow<Pool>("pools", id, POOL_COLUMNS, patch, now));
  }

  async deletePool(id: string, now: number = Date.now()): Promise<boolean> {
    const results = await this.db.batch([
      this.db.prepare("DELETE FROM pool_daily_tokens WHERE pool_id = ?").bind(id),
      this.db.prepare("DELETE FROM pool_member_daily_tokens WHERE pool_id = ?").bind(id),
      this.db.prepare("DELETE FROM pool_split_runs WHERE pool_id = ?").bind(id),
      this.db.prepare("DELETE FROM pool_work WHERE pool_id = ?").bind(id),
      this.db.prepare("DELETE FROM pool_hosts WHERE pool_id = ?").bind(id),
      this.db.prepare("DELETE FROM pool_members WHERE pool_id = ?").bind(id),
      this.db.prepare("DELETE FROM pool_invites WHERE pool_id = ?").bind(id),
      this.db.prepare("DELETE FROM pool_departures WHERE pool_id = ?").bind(id),
      this.db.prepare("DELETE FROM pool_usage WHERE pool_id = ?").bind(id),
      this.db.prepare("UPDATE api_keys SET revoked_at = COALESCE(revoked_at, ?), pool_id = NULL WHERE pool_id = ?").bind(now, id),
      this.db.prepare("UPDATE jobs SET pool_id = NULL WHERE pool_id = ?").bind(id),
      this.db.prepare("UPDATE discord_links SET pool_id = NULL WHERE pool_id = ?").bind(id),
      this.db.prepare("DELETE FROM pools WHERE id = ?").bind(id),
    ]);
    return (results[results.length - 1]?.meta.changes ?? 0) > 0;
  }

  async revokePoolApiKeys(poolId: string, accountId: string, now: number): Promise<number> {
    const res = await this.db
      .prepare("UPDATE api_keys SET revoked_at = ? WHERE pool_id = ? AND account_id = ? AND revoked_at IS NULL")
      .bind(now, poolId, accountId)
      .run();
    return res.meta.changes ?? 0;
  }

  async addPoolMember(row: PoolMember): Promise<PoolMember> {
    await this.db
      .prepare(
        "INSERT INTO pool_members (pool_id, account_id, role, created_at, spends_credits) VALUES (?, ?, ?, ?, ?) ON CONFLICT(pool_id, account_id) DO NOTHING",
      )
      .bind(row.pool_id, row.account_id, row.role, row.created_at, row.spends_credits ?? 0)
      .run();
    return (await this.getPoolMembership(row.pool_id, row.account_id)) ?? row;
  }

  private endInvitesBy(poolId: string, accountId: string, now: number) {
    return this.db.prepare("UPDATE pool_invites SET revoked_at = ? WHERE pool_id = ? AND created_by = ? AND revoked_at IS NULL").bind(now, poolId, accountId);
  }

  async setPoolMemberRole(poolId: string, accountId: string, role: PoolMember["role"], now: number): Promise<PoolMember | null> {
    const [res] = await this.db.batch([
      this.db.prepare("UPDATE pool_members SET role = ? WHERE pool_id = ? AND account_id = ?").bind(role, poolId, accountId),
      ...(role === "member" ? [this.endInvitesBy(poolId, accountId, now)] : []),
    ]);
    if ((res?.meta.changes ?? 0) === 0) return null;
    return this.getPoolMembership(poolId, accountId);
  }

  async setPoolMemberSpending(poolId: string, accountId: string, spends: boolean): Promise<boolean> {
    const done = await this.db.prepare("UPDATE pool_members SET spends_credits = ? WHERE pool_id = ? AND account_id = ?").bind(spends ? 1 : 0, poolId, accountId).run();
    return (done.meta.changes ?? 0) > 0;
  }

  async poolLeftAt(poolId: string, accountId: string): Promise<number | null> {
    const row = await this.db.prepare("SELECT left_at FROM pool_departures WHERE pool_id = ? AND account_id = ?").bind(poolId, accountId).first<{ left_at: number }>();
    return row?.left_at ?? null;
  }

  async passPoolOn(poolId: string, accountId: string, now: number): Promise<void> {
    await this.db.batch([
      this.db.prepare("UPDATE pool_members SET role = 'admin' WHERE pool_id = ? AND role = 'owner'").bind(poolId),
      this.db
        .prepare("INSERT INTO pool_members (pool_id, account_id, role, created_at) VALUES (?, ?, 'owner', ?) ON CONFLICT (pool_id, account_id) DO UPDATE SET role = 'owner'")
        .bind(poolId, accountId, now),
      this.db.prepare("UPDATE pools SET owner_account_id = ?, updated_at = ? WHERE id = ?").bind(accountId, now, poolId),
    ]);
  }

  async removePoolMember(poolId: string, accountId: string, now: number): Promise<boolean> {
    const results = await this.db.batch([
      this.db.prepare("DELETE FROM pool_hosts WHERE pool_id = ? AND host_id IN (SELECT id FROM hosts WHERE account_id = ?)").bind(poolId, accountId),
      this.db.prepare("DELETE FROM pool_members WHERE pool_id = ? AND account_id = ?").bind(poolId, accountId),
      this.endInvitesBy(poolId, accountId, now),
      this.db
        .prepare("INSERT INTO pool_departures (pool_id, account_id, left_at) VALUES (?, ?, ?) ON CONFLICT (pool_id, account_id) DO UPDATE SET left_at = excluded.left_at")
        .bind(poolId, accountId, now),
    ]);
    return (results[1]?.meta.changes ?? 0) > 0;
  }

  async listPoolMembers(poolId: string): Promise<PoolMember[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM pool_members WHERE pool_id = ? ORDER BY created_at ASC, account_id ASC")
      .bind(poolId)
      .all<PoolMember>();
    return results ?? [];
  }

  async getPoolMembership(poolId: string, accountId: string): Promise<PoolMember | null> {
    return this.db
      .prepare("SELECT * FROM pool_members WHERE pool_id = ? AND account_id = ?")
      .bind(poolId, accountId)
      .first<PoolMember>();
  }

  async poolRolesOf(accountId: string): Promise<Map<string, PoolRole>> {
    const { results } = await this.db.prepare("SELECT pool_id, role FROM pool_members WHERE account_id = ?").bind(accountId).all<{ pool_id: string; role: PoolRole }>();
    return new Map((results ?? []).map((row) => [row.pool_id, row.role]));
  }

  async addPoolHost(poolId: string, hostId: string, now: number): Promise<boolean> {
    const res = await this.db
      .prepare(
        "INSERT INTO pool_hosts (pool_id, host_id, created_at) VALUES (?, ?, ?) ON CONFLICT(pool_id, host_id) DO NOTHING",
      )
      .bind(poolId, hostId, now)
      .run();
    return (res.meta.changes ?? 0) > 0;
  }

  async removePoolHost(poolId: string, hostId: string): Promise<boolean> {
    const res = await this.db.prepare("DELETE FROM pool_hosts WHERE pool_id = ? AND host_id = ?").bind(poolId, hostId).run();
    return (res.meta.changes ?? 0) > 0;
  }

  async listPoolHosts(poolId: string): Promise<string[]> {
    const { results } = await this.db
      .prepare("SELECT host_id FROM pool_hosts WHERE pool_id = ? ORDER BY created_at ASC, host_id ASC")
      .bind(poolId)
      .all<{ host_id: string }>();
    return (results ?? []).map((r) => r.host_id);
  }

  async hostsOfPools(poolIds: readonly string[]): Promise<Map<string, string[]>> {
    const hosts = new Map<string, string[]>(poolIds.map((id) => [id, []]));
    if (hosts.size === 0) return hosts;
    const { results } = await this.db
      .prepare("SELECT pool_id, host_id FROM pool_hosts WHERE pool_id IN (SELECT value FROM json_each(?)) ORDER BY created_at ASC, host_id ASC")
      .bind(JSON.stringify([...hosts.keys()]))
      .all<{ pool_id: string; host_id: string }>();
    for (const row of results ?? []) hosts.get(row.pool_id)!.push(row.host_id);
    return hosts;
  }

  async hostsOfPoolsWith(accountId: string): Promise<Map<string, string[]>> {
    const { results } = await this.db
      .prepare("SELECT ph.pool_id, ph.host_id FROM pool_members m JOIN pool_hosts ph ON ph.pool_id = m.pool_id WHERE m.account_id = ? ORDER BY ph.created_at ASC, ph.host_id ASC")
      .bind(accountId)
      .all<{ pool_id: string; host_id: string }>();
    const hosts = new Map<string, string[]>();
    for (const row of results ?? []) hosts.set(row.pool_id, [...(hosts.get(row.pool_id) ?? []), row.host_id]);
    return hosts;
  }

  async poolSizesFor(accountId: string, now: number): Promise<Map<string, PoolSize>> {
    const { results } = await this.db
      .prepare(
        `SELECT m.pool_id,
                (SELECT COUNT(*) FROM pool_members p WHERE p.pool_id = m.pool_id) AS people,
                COUNT(h.id) AS computers,
                COALESCE(SUM(h.last_heartbeat_at BETWEEN ? AND ? AND h.paused_at IS NULL), 0) AS online
         FROM pool_members m
         LEFT JOIN pool_hosts ph ON ph.pool_id = m.pool_id
         LEFT JOIN hosts h ON h.id = ph.host_id AND h.revoked_at IS NULL
         WHERE m.account_id = ?
         GROUP BY m.pool_id`,
      )
      .bind(now - OFFLINE_AFTER_MS, now + CLOCK_SLACK_MS, accountId)
      .all<PoolSize & { pool_id: string }>();
    return new Map((results ?? []).map(({ pool_id, people, computers, online }) => [pool_id, { people, computers, online }]));
  }

  async sharePool(hostId: string, otherId: string): Promise<boolean> {
    const row = await this.db.prepare("SELECT 1 AS yes FROM pool_hosts a JOIN pool_hosts b ON b.pool_id = a.pool_id WHERE a.host_id = ? AND b.host_id = ? LIMIT 1").bind(hostId, otherId).first<{ yes: number }>();
    return row !== null;
  }

  async recountPoolUsage(id: string, promptTokens: number, completionTokens: number): Promise<PoolUsage | null> {
    const [before] = await this.db.batch<PoolUsage>([
      this.db.prepare("SELECT * FROM pool_usage WHERE id = ?").bind(id),
      this.db.prepare("UPDATE pool_usage SET prompt_tokens = ?, completion_tokens = ? WHERE id = ?").bind(promptTokens, completionTokens, id),
    ]);
    return before?.results?.[0] ?? null;
  }

  async insertPoolUsage(row: PoolUsage): Promise<PoolUsage | null> {
    const res = await this.db
      .prepare(
        "INSERT INTO pool_usage (id, pool_id, account_id, host_id, model, prompt_tokens, completion_tokens, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING",
      )
      .bind(
        row.id,
        row.pool_id,
        row.account_id,
        row.host_id,
        row.model,
        row.prompt_tokens,
        row.completion_tokens,
        row.created_at,
      )
      .run();
    return (res.meta.changes ?? 0) > 0 ? { ...row } : null;
  }

  async sumPoolUsage(poolId: string, since: number): Promise<PoolUsageTotals[]> {
    const { results } = await this.db
      .prepare(
        `SELECT account_id, COUNT(*) AS jobs, SUM(prompt_tokens) AS prompt_tokens, SUM(completion_tokens) AS completion_tokens, SUM(prompt_tokens + completion_tokens) AS total_tokens
         FROM pool_usage WHERE pool_id = ? AND created_at >= ? GROUP BY account_id ORDER BY MAX(created_at) DESC, account_id ASC`,
      )
      .bind(poolId, since)
      .all<PoolUsageTotals>();
    return results ?? [];
  }

  async listHostsByIds(ids: readonly string[]): Promise<Host[]> {
    if (ids.length === 0) return [];
    const { results } = await this.db
      .prepare("SELECT * FROM hosts WHERE id IN (SELECT value FROM json_each(?))")
      .bind(JSON.stringify([...new Set(ids)]))
      .all<Host>();
    return results ?? [];
  }

  async listAccountEmails(ids: readonly string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const { results } = await this.db
      .prepare("SELECT id, email FROM accounts WHERE id IN (SELECT value FROM json_each(?))")
      .bind(JSON.stringify([...new Set(ids)]))
      .all<{ id: string; email: string }>();
    return new Map((results ?? []).map((row) => [row.id, row.email] as const));
  }

  async countPoolAnswers(poolIds: readonly string[], since: number): Promise<PoolAnswers[]> {
    if (poolIds.length === 0) return [];
    const { results } = await this.db
      .prepare(
        `SELECT pool_id, host_id, COUNT(*) AS jobs FROM pool_usage
         WHERE pool_id IN (SELECT value FROM json_each(?)) AND created_at >= ? AND host_id IS NOT NULL
         GROUP BY pool_id, host_id ORDER BY pool_id, host_id`,
      )
      .bind(JSON.stringify([...new Set(poolIds)]), since)
      .all<PoolAnswers>();
    return results ?? [];
  }

  async listPoolUsage(poolId: string, since: number): Promise<PoolUsage[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM pool_usage WHERE pool_id = ? AND created_at >= ? ORDER BY created_at DESC, id DESC")
      .bind(poolId, since)
      .all<PoolUsage>();
    return results ?? [];
  }

  private poolWorkNote(hostId: string, day: number, unsettledJob: string | null): D1PreparedStatement {
    return this.db
      .prepare(
        `INSERT INTO pool_work (pool_id, account_id, day, answers)
         SELECT p.id, h.account_id, ?1, 1
           FROM pool_hosts ph JOIN pools p ON p.id = ph.pool_id JOIN hosts h ON h.id = ph.host_id
          WHERE ph.host_id = ?2 AND p.split_mode = 'pro_rata_tokens'
            AND (?3 IS NULL OR EXISTS (SELECT 1 FROM jobs WHERE id = ?3 AND gross_microusd IS NULL))
         ON CONFLICT(pool_id, account_id, day) DO UPDATE SET answers = answers + 1`,
      )
      .bind(day, hostId, unsettledJob);
  }

  async notePoolWork(hostId: string, day: number): Promise<void> {
    await this.poolWorkNote(hostId, day, null).run();
  }

  async poolWorkShares(hostId: string, sinceDay: number): Promise<PoolWorkShare[]> {
    const { results } = await this.db
      .prepare(
        `WITH mine AS (
           SELECT p.id FROM pool_hosts ph JOIN pools p ON p.id = ph.pool_id
            WHERE ph.host_id = ? AND p.split_mode = 'pro_rata_tokens'
            ORDER BY p.created_at, p.id LIMIT 1
         )
         SELECT m.account_id AS account_id,
                (SELECT COALESCE(SUM(w.answers), 0) FROM pool_work w
                  WHERE w.pool_id = (SELECT id FROM mine) AND w.account_id = m.account_id AND w.day >= ?) AS answers
           FROM (SELECT DISTINCT h.account_id FROM pool_hosts ph JOIN hosts h ON h.id = ph.host_id
                  WHERE ph.pool_id = (SELECT id FROM mine)) m
          ORDER BY m.account_id`,
      )
      .bind(hostId, sinceDay)
      .all<PoolWorkShare>();
    return results ?? [];
  }

  async addPoolDailyTokens(poolId: string, day: number, tokens: number): Promise<number> {
    const add = Number.isFinite(tokens) ? Math.trunc(tokens) : 0;
    const row = await this.db
      .prepare(
        `INSERT INTO pool_daily_tokens (pool_id, day, tokens) VALUES (?, ?, MAX(0, ?))
         ON CONFLICT(pool_id, day) DO UPDATE SET tokens = MAX(0, tokens + ?)
         RETURNING tokens`,
      )
      .bind(poolId, day, add, add)
      .first<{ tokens: number }>();
    return row?.tokens ?? Math.max(0, add);
  }

  async getPoolDailyTokens(poolId: string, day: number): Promise<number> {
    const row = await this.db
      .prepare("SELECT tokens FROM pool_daily_tokens WHERE pool_id = ? AND day = ?")
      .bind(poolId, day)
      .first<{ tokens: number }>();
    return row?.tokens ?? 0;
  }

  async addPoolMemberDailyTokens(poolId: string, accountId: string, day: number, tokens: number): Promise<number> {
    const add = Number.isFinite(tokens) ? Math.trunc(tokens) : 0;
    const row = await this.db
      .prepare(
        `INSERT INTO pool_member_daily_tokens (pool_id, account_id, day, tokens) VALUES (?, ?, ?, MAX(0, ?))
         ON CONFLICT(pool_id, account_id, day) DO UPDATE SET tokens = MAX(0, tokens + ?)
         RETURNING tokens`,
      )
      .bind(poolId, accountId, day, add, add)
      .first<{ tokens: number }>();
    return row?.tokens ?? Math.max(0, add);
  }

  async getPoolMemberDailyTokens(poolId: string, accountId: string, day: number): Promise<number> {
    const row = await this.db
      .prepare("SELECT tokens FROM pool_member_daily_tokens WHERE pool_id = ? AND account_id = ? AND day = ?")
      .bind(poolId, accountId, day)
      .first<{ tokens: number }>();
    return row?.tokens ?? 0;
  }

  async countPoolInFlightByAsker(poolId: string): Promise<Map<string, number>> {
    const rows = await this.db
      .prepare(`SELECT buyer_account_id AS account_id, COUNT(*) AS n FROM jobs WHERE pool_id = ? AND status IN ('queued', 'leased', 'running') GROUP BY buyer_account_id`)
      .bind(poolId)
      .all<{ account_id: string; n: number }>();
    return new Map((rows.results ?? []).map((row) => [row.account_id, row.n] as const));
  }

  async countPoolInFlight(poolId: string): Promise<number> {
    const row = await this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM jobs WHERE pool_id = ? AND status IN ('queued', 'leased', 'running')`,
      )
      .bind(poolId)
      .first<{ n: number }>();
    return row?.n ?? 0;
  }

  async createPoolInvite(row: PoolInvite): Promise<PoolInvite> {
    try {
      await this.db
        .prepare(
          "INSERT INTO pool_invites (id, pool_id, code, role, max_uses, uses, expires_at, created_by, created_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(
          row.id,
          row.pool_id,
          row.code,
          row.role,
          row.max_uses,
          row.uses,
          row.expires_at,
          row.created_by,
          row.created_at,
          row.revoked_at,
        )
        .run();
      return row;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes("UNIQUE")) throw Object.assign(new Error("invite_code_taken"), { code: "invite_code_taken" });
      throw err;
    }
  }

  async getPoolInviteByCode(code: string): Promise<PoolInvite | null> {
    return this.db.prepare("SELECT * FROM pool_invites WHERE code = ?").bind(code).first<PoolInvite>();
  }

  async listPoolInvites(poolId: string): Promise<PoolInvite[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM pool_invites WHERE pool_id = ? ORDER BY created_at DESC, id DESC")
      .bind(poolId)
      .all<PoolInvite>();
    return results ?? [];
  }

  async revokePoolInvite(id: string, poolId: string, now: number): Promise<boolean> {
    const res = await this.db
      .prepare("UPDATE pool_invites SET revoked_at = ? WHERE id = ? AND pool_id = ? AND revoked_at IS NULL")
      .bind(now, id, poolId)
      .run();
    return (res.meta.changes ?? 0) > 0;
  }

  async upsertBlessedBuild(row: BlessedBuild): Promise<BlessedBuild> {
    await this.db
      .prepare(
        `INSERT INTO blessed_builds (sha256, version, platform, rekor_uuid, released_at, revoked_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(sha256) DO UPDATE SET
           version=excluded.version, platform=excluded.platform,
           rekor_uuid=excluded.rekor_uuid, released_at=excluded.released_at,
           revoked_at=excluded.revoked_at`,
      )
      .bind(row.sha256, row.version, row.platform, row.rekor_uuid, row.released_at, row.revoked_at)
      .run();
    return { ...row };
  }

  async getBlessedBuild(sha256: string): Promise<BlessedBuild | null> {
    return this.db.prepare("SELECT * FROM blessed_builds WHERE sha256 = ?").bind(sha256).first<BlessedBuild>();
  }

  async listBlessedBuilds(): Promise<BlessedBuild[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM blessed_builds ORDER BY released_at DESC, sha256 ASC")
      .all<BlessedBuild>();
    return results ?? [];
  }

  async revokeBlessedBuild(sha256: string, now: number): Promise<boolean> {
    const res = await this.db
      .prepare("UPDATE blessed_builds SET revoked_at = ? WHERE sha256 = ? AND revoked_at IS NULL")
      .bind(now, sha256)
      .run();
    return (res.meta.changes ?? 0) > 0;
  }

  async consumePoolInvite(code: string, joining: string, now: number): Promise<PoolInvite | null> {
    const [res] = await this.db.batch([
      this.db
        .prepare(
          `UPDATE pool_invites SET uses = uses + 1
           WHERE code = ?
             AND revoked_at IS NULL
             AND (expires_at IS NULL OR expires_at > ?)
             AND (max_uses IS NULL OR uses < max_uses)
             AND NOT EXISTS (SELECT 1 FROM pool_members m WHERE m.pool_id = pool_invites.pool_id AND m.account_id = ?)`,
        )
        .bind(code, now, joining),
      this.db.prepare("INSERT INTO pool_members (pool_id, account_id, role, created_at) SELECT pool_id, ?, role, CAST(? AS INTEGER) FROM pool_invites WHERE code = ? AND changes() > 0").bind(joining, now, code),
    ]);
    if ((res?.meta.changes ?? 0) === 0) return null;
    return this.getPoolInviteByCode(code);
  }

  async recordReleaseManifest(row: ReleaseManifest): Promise<ReleaseManifest> {
    await this.db
      .prepare(
        `INSERT INTO release_manifests (version, manifest_json, signature, ingested_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(version) DO UPDATE SET
           manifest_json=excluded.manifest_json, signature=excluded.signature, ingested_at=excluded.ingested_at`,
      )
      .bind(row.version, row.manifest_json, row.signature, row.ingested_at)
      .run();
    return { ...row };
  }

  async getReleaseManifest(version: string): Promise<ReleaseManifest | null> {
    return this.db
      .prepare("SELECT * FROM release_manifests WHERE version = ?")
      .bind(version)
      .first<ReleaseManifest>();
  }

  async listReleaseManifests(): Promise<ReleaseManifest[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM release_manifests ORDER BY ingested_at DESC, version ASC")
      .all<ReleaseManifest>();
    return results ?? [];
  }

  async createHostChallenge(row: HostChallenge): Promise<HostChallenge> {
    const answeredAt = row.answered_at ?? null;
    const ok = row.ok ?? null;
    await this.db
      .prepare(
        "INSERT INTO host_challenges (id, host_id, nonce, issued_at, answered_at, ok) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .bind(row.id, row.host_id, row.nonce, row.issued_at, answeredAt, ok)
      .run();
    return { ...row, answered_at: answeredAt, ok };
  }

  async getHostChallenge(id: string): Promise<HostChallenge | null> {
    return this.db.prepare("SELECT * FROM host_challenges WHERE id = ?").bind(id).first<HostChallenge>();
  }

  async getLatestHostChallenge(hostId: string): Promise<HostChallenge | null> {
    return this.db
      .prepare("SELECT * FROM host_challenges WHERE host_id = ? ORDER BY issued_at DESC, id DESC LIMIT 1")
      .bind(hostId)
      .first<HostChallenge>();
  }

  async latestHostChallenges(hostIds: readonly string[]): Promise<Map<string, HostChallenge>> {
    const latest = new Map<string, HostChallenge>();
    if (hostIds.length === 0) return latest;
    const { results } = await this.db
      .prepare(
        `SELECT c.* FROM host_challenges c
           JOIN (SELECT host_id, MAX(issued_at) AS at FROM host_challenges WHERE host_id IN (SELECT value FROM json_each(?)) GROUP BY host_id) newest
             ON newest.host_id = c.host_id AND newest.at = c.issued_at
          ORDER BY c.id`,
      )
      .bind(JSON.stringify([...new Set(hostIds)]))
      .all<HostChallenge>();
    for (const row of results ?? []) latest.set(row.host_id, row);
    return latest;
  }

  async answerHostChallenge(id: string, answeredAt: number, ok: boolean): Promise<HostChallenge | null> {
    const res = await this.db
      .prepare("UPDATE host_challenges SET answered_at = ?, ok = ? WHERE id = ? AND answered_at IS NULL")
      .bind(answeredAt, ok ? 1 : 0, id)
      .run();
    if ((res.meta.changes ?? 0) === 0) return null;
    return this.getHostChallenge(id);
  }

  async listRecentHostChallenges(hostId: string, limit = 10): Promise<HostChallenge[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM host_challenges WHERE host_id = ? ORDER BY issued_at DESC, id DESC LIMIT ?")
      .bind(hostId, Math.max(0, limit))
      .all<HostChallenge>();
    return results ?? [];
  }

  async appendAuditLog(row: Omit<AuditEvent, "prev_hash" | "hash">): Promise<AuditEvent> {
    const orgId = row.org_id ?? null;
    for (let attempt = 1; ; attempt += 1) {
      const tip = await this.latestAuditTip(orgId);
      const prev = tip?.hash ?? (await this.getAuditAnchor(orgId)) ?? "";
      const event = {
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
      const hash = await hashAuditRow(event, prev);
      try {
        const done = await this.db
          .prepare(
            `INSERT INTO audit_log (id, org_id, actor_type, actor_id, action, target_type, target_id, ip, ua, meta_json, ts, prev_hash, hash)
             SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, CAST(?11 AS INTEGER), ?12, ?13
              WHERE (SELECT hash FROM audit_log WHERE org_id IS ?2 ORDER BY ts DESC, id DESC LIMIT 1) IS ?14`,
          )
          .bind(event.id, event.org_id, event.actor_type, event.actor_id, event.action, event.target_type, event.target_id, event.ip, event.ua, event.meta_json, event.ts, prev, hash, tip?.hash ?? null)
          .run();
        if ((done.meta.changes ?? 0) > 0) return { ...event, prev_hash: prev, hash };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (message.includes("UNIQUE")) throw Object.assign(new Error("audit_id_taken"), { code: "audit_id_taken" });
        throw err;
      }
      if (attempt >= AUDIT_TRIES) throw new Error("audit_busy");
      await new Promise((resolve) => setTimeout(resolve, Math.random() * Math.min(attempt, 10) * 4));
    }
  }

  async getAuditEvent(id: string): Promise<AuditEvent | null> {
    return this.db.prepare("SELECT * FROM audit_log WHERE id = ?").bind(id).first<AuditEvent>();
  }

  async listAuditLog(opts: AuditListOpts = {}): Promise<AuditEvent[]> {
    const limit = Math.min(Math.max(opts.limit ?? 100, 0), 500);
    const clauses: string[] = [];
    const binds: unknown[] = [];
    if (opts.orgId !== undefined) {
      if (opts.orgId === null) clauses.push("org_id IS NULL");
      else {
        clauses.push("org_id = ?");
        binds.push(opts.orgId);
      }
    }
    if (opts.action) {
      clauses.push("action IN (SELECT value FROM json_each(?))");
      binds.push(JSON.stringify(opts.action.split(",")));
    }
    if (opts.actorId) {
      clauses.push("actor_id = ?");
      binds.push(opts.actorId);
    }

    let afterTs = opts.afterTs;
    let afterId = opts.afterId ?? null;
    if (afterId && afterTs === undefined) {
      const after = await this.getAuditEvent(afterId);
      if (after) afterTs = after.ts;
      else afterId = null;
    }
    const useCursor = Boolean(afterId) || (afterTs !== undefined && afterTs > 0);
    if (useCursor && afterTs !== undefined) {
      clauses.push(opts.newest ? "(ts < ? OR (ts = ? AND id < ?))" : "(ts > ? OR (ts = ? AND id > ?))");
      binds.push(afterTs, afterTs, afterId ?? "");
    }
    if (opts.untilTs !== undefined) {
      clauses.push("ts <= ?");
      binds.push(opts.untilTs);
    }

    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const { results } = await this.db
      .prepare(`SELECT * FROM audit_log ${where} ORDER BY ${opts.newest ? "ts DESC, id DESC" : "ts ASC, id ASC"} LIMIT ?`)
      .bind(...binds, limit)
      .all<AuditEvent>();
    return results ?? [];
  }

  async getAuditSiemState(): Promise<AuditSiemState | null> {
    return this.db.prepare("SELECT * FROM audit_siem_state WHERE id = ?").bind("default").first<AuditSiemState>();
  }

  async putAuditSiemState(row: AuditSiemState): Promise<AuditSiemState> {
    const id = row.id || "default";
    await this.db
      .prepare(
        `INSERT INTO audit_siem_state (
           id, last_exported_id, last_exported_ts, last_ok_at, last_error, fail_count, backoff_until
         ) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           last_exported_id = excluded.last_exported_id,
           last_exported_ts = excluded.last_exported_ts,
           last_ok_at = excluded.last_ok_at,
           last_error = excluded.last_error,
           fail_count = excluded.fail_count,
           backoff_until = excluded.backoff_until`,
      )
      .bind(
        id,
        row.last_exported_id,
        row.last_exported_ts,
        row.last_ok_at,
        row.last_error,
        row.fail_count,
        row.backoff_until,
      )
      .run();
    return (await this.getAuditSiemState()) ?? { ...row, id };
  }

  async upsertOrgModel(row: OrgModel): Promise<OrgModel> {
    const visibility = row.visibility === "public" ? "public" : "private";
    const artifactsJson = row.artifacts_json ?? "{}";
    await this.db
      .prepare(
        `INSERT INTO org_models (org_id, model_id, artifacts_json, context_length, visibility)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(org_id, model_id) DO UPDATE SET
           artifacts_json = excluded.artifacts_json,
           context_length = excluded.context_length,
           visibility = excluded.visibility`,
      )
      .bind(row.org_id, row.model_id, artifactsJson, row.context_length, visibility)
      .run();
    return { org_id: row.org_id, model_id: row.model_id, artifacts_json: artifactsJson, context_length: row.context_length, visibility };
  }

  async getOrgModel(orgId: string, modelId: string): Promise<OrgModel | null> {
    return this.db
      .prepare("SELECT * FROM org_models WHERE org_id = ? AND model_id = ?")
      .bind(orgId, modelId)
      .first<OrgModel>();
  }

  async listOrgModels(orgId: string): Promise<OrgModel[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM org_models WHERE org_id = ? ORDER BY model_id")
      .bind(orgId)
      .all<OrgModel>();
    return results ?? [];
  }

  async deleteOrgModel(orgId: string, modelId: string): Promise<boolean> {
    const res = await this.db
      .prepare("DELETE FROM org_models WHERE org_id = ? AND model_id = ?")
      .bind(orgId, modelId)
      .run();
    return (res.meta.changes ?? 0) > 0;
  }

  async updateHostUnverifiable(hostId: string, unverifiable: number, now: number): Promise<Host | null> {
    const res = await this.db
      .prepare("UPDATE hosts SET unverifiable=?, updated_at=? WHERE id=?")
      .bind(unverifiable ? 1 : 0, now, hostId)
      .run();
    if (!(res.meta.changes ?? 0)) return null;
    return this.getHost(hostId);
  }

  async upsertVerifier(row: Verifier): Promise<Verifier> {
    const quant = row.quant ?? null;
    await this.db
      .prepare(
        `INSERT INTO verifiers (host_id, account_id, artifact_sha256, backend, quant, last_heartbeat_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(host_id) DO UPDATE SET
           artifact_sha256=excluded.artifact_sha256, backend=excluded.backend, quant=excluded.quant,
           last_heartbeat_at=excluded.last_heartbeat_at, updated_at=excluded.updated_at`,
      )
      .bind(row.host_id, row.account_id, row.artifact_sha256, row.backend, quant, row.last_heartbeat_at, row.created_at, row.updated_at)
      .run();
    return { ...row, quant };
  }

  async getVerifier(hostId: string): Promise<Verifier | null> {
    return this.db.prepare("SELECT * FROM verifiers WHERE host_id = ?").bind(hostId).first<Verifier>();
  }

  async listVerifiers(): Promise<Verifier[]> {
    const { results } = await this.db.prepare("SELECT * FROM verifiers ORDER BY host_id").all<Verifier>();
    return results ?? [];
  }

  async createVerifyJob(row: VerifyJob): Promise<VerifyJob> {
    const verdict = row.verdict ?? "pending";
    const resolvedAt = row.resolved_at ?? null;
    await this.db
      .prepare(
        `INSERT INTO verify_jobs (id, job_id, host_id, verifier_host_id, model, verdict, positions_k, agreement, kl, created_at, resolved_at, request_json, positions_json, leased_at, attempts, shadow_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        row.id,
        row.job_id,
        row.host_id,
        row.verifier_host_id,
        row.model,
        verdict,
        row.positions_k ?? 0,
        row.agreement ?? null,
        row.kl ?? null,
        row.created_at,
        resolvedAt,
        row.request_json ?? null,
        row.positions_json ?? null,
        row.leased_at ?? null,
        row.attempts ?? 0,
        row.shadow_id ?? null,
      )
      .run();
    return {
      ...row,
      verdict,
      resolved_at: resolvedAt,
      request_json: row.request_json ?? null,
      positions_json: row.positions_json ?? null,
      leased_at: row.leased_at ?? null,
      attempts: row.attempts ?? 0,
      shadow_id: row.shadow_id ?? null,
    };
  }

  async getVerifyJob(id: string): Promise<VerifyJob | null> {
    return this.db.prepare("SELECT * FROM verify_jobs WHERE id = ?").bind(id).first<VerifyJob>();
  }

  async listOpenVerifyJobs(limit: number): Promise<VerifyJob[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM verify_jobs WHERE resolved_at IS NULL ORDER BY created_at ASC, id ASC LIMIT ?")
      .bind(Math.max(0, limit))
      .all<VerifyJob>();
    return results ?? [];
  }

  async claimVerifyJob(id: string, verifierHostId: string, now: number, staleBefore: number): Promise<boolean> {
    const res = await this.db
      .prepare(
        `UPDATE verify_jobs SET verifier_host_id = ?, leased_at = ?, attempts = attempts + 1
          WHERE id = ? AND resolved_at IS NULL AND (leased_at IS NULL OR leased_at < ?)`,
      )
      .bind(verifierHostId, now, id, staleBefore)
      .run();
    return (res.meta.changes ?? 0) > 0;
  }

  async releaseVerifyJob(id: string): Promise<void> {
    await this.db
      .prepare("UPDATE verify_jobs SET leased_at = NULL, verifier_host_id = NULL WHERE id = ? AND resolved_at IS NULL")
      .bind(id)
      .run();
  }

  async resolveVerifyJob(
    id: string,
    verdict: "pass" | "mismatch" | "unverifiable",
    now: number,
    stats?: { agreement?: number | null; kl?: number | null; positionsK?: number },
  ): Promise<VerifyJob | null> {
    const current = await this.getVerifyJob(id);
    if (!current || current.resolved_at != null) return null;
    return this.db
      .prepare(
        `UPDATE verify_jobs SET verdict=?, resolved_at=?, agreement=?, kl=?, positions_k=? WHERE id=? AND resolved_at IS NULL RETURNING *`,
      )
      .bind(
        verdict,
        now,
        stats?.agreement ?? current.agreement,
        stats?.kl ?? current.kl,
        stats?.positionsK ?? current.positions_k,
        id,
      )
      .first<VerifyJob>();
  }

  async listVerifyJobsForHost(hostId: string, limit: number): Promise<VerifyJob[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM verify_jobs WHERE host_id = ? ORDER BY created_at DESC, id DESC LIMIT ?")
      .bind(hostId, Math.max(0, limit))
      .all<VerifyJob>();
    return results ?? [];
  }

  async listVerifyJobsForJob(jobId: string): Promise<VerifyJob[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM verify_jobs WHERE job_id = ? ORDER BY created_at DESC, id DESC")
      .bind(jobId)
      .all<VerifyJob>();
    return results ?? [];
  }

  async countDemand(since: number): Promise<DemandCount[]> {
    const { results } = await this.db
      .prepare(
        `SELECT model, created_at / 3600000 * 3600000 AS hour, COUNT(*) AS requests, SUM(status IN ('failed', 'expired')) AS unmet, SUM(status IN ('queued', 'leased', 'running')) AS open
           FROM jobs
          WHERE status IN ('queued', 'leased', 'running', 'completed', 'failed', 'expired') AND created_at >= ?1
            AND billable = 1 AND buyer_account_id IS NOT (SELECT id FROM accounts WHERE email = ?2)
          GROUP BY model, hour ORDER BY model, hour`,
      )
      .bind(since, SHADOW_BUYER_EMAIL)
      .all<DemandCount>();
    return results ?? [];
  }

  async countOpenQuestions(): Promise<Array<{ model: string; open: number }>> {
    const { results } = await this.db
      .prepare(
        `SELECT model, COUNT(*) AS open FROM jobs
          WHERE status IN ('queued', 'leased', 'running') AND billable = 1 AND buyer_account_id IS NOT (SELECT id FROM accounts WHERE email = ?)
          GROUP BY model ORDER BY model`,
      )
      .bind(SHADOW_BUYER_EMAIL)
      .all<{ model: string; open: number }>();
    return results ?? [];
  }

  async saveModelDemand(rows: ModelDemand[]): Promise<void> {
    if (rows.length === 0) return;
    await this.db
      .prepare(
        `INSERT INTO model_demand (model, hour, requests, unmet, queue_depth, updated_at)
         SELECT value ->> 'model', value ->> 'hour', value ->> 'requests', value ->> 'unmet', value ->> 'queue_depth', value ->> 'updated_at'
           FROM json_each(?) WHERE true
         ON CONFLICT(model, hour) DO UPDATE SET
           requests = excluded.requests, unmet = excluded.unmet, queue_depth = excluded.queue_depth, updated_at = excluded.updated_at`,
      )
      .bind(JSON.stringify(rows))
      .run();
  }

  async noteTurnedAway(model: string, hour: number, accountId: string): Promise<void> {
    await this.db.prepare("INSERT OR IGNORE INTO demand_turned_away (model, hour, account_id) VALUES (?, ?, ?)").bind(model, hour, accountId).run();
  }

  async pullBackHeartbeats(now: number, latest: number): Promise<void> {
    await this.db.prepare("UPDATE hosts SET last_heartbeat_at = ? WHERE last_heartbeat_at > ?").bind(now, latest).run();
  }

  async getModelDemand(model: string, hour: number): Promise<ModelDemand | null> {
    return this.db
      .prepare("SELECT * FROM model_demand WHERE model = ? AND hour = ?")
      .bind(model, hour)
      .first<ModelDemand>();
  }

  async listModelDemandSince(sinceHour: number): Promise<ModelDemand[]> {
    const { results } = await this.db
      .prepare(
        `SELECT model, hour, SUM(requests) AS requests, SUM(unmet) AS unmet, SUM(queue_depth) AS queue_depth, SUM(turned_away) AS turned_away, MAX(updated_at) AS updated_at
           FROM (SELECT model, hour, requests, unmet, queue_depth, 0 AS turned_away, updated_at FROM model_demand WHERE hour >= ?1
                 UNION ALL
                 SELECT model, hour, 0, 0, 0, COUNT(*), 0 FROM demand_turned_away WHERE hour >= ?1 GROUP BY hour, model)
          GROUP BY hour, model ORDER BY hour DESC, model ASC`,
      )
      .bind(sinceHour)
      .all<ModelDemand>();
    return results ?? [];
  }

  async updateModelPrices(id: string, inputMicrousd: number, outputMicrousd: number): Promise<CatalogModel | null> {
    const res = await this.db
      .prepare(
        "UPDATE models SET input_microusd_per_token = ?, output_microusd_per_token = ? WHERE id = ?",
      )
      .bind(inputMicrousd, outputMicrousd, id)
      .run();
    if ((res.meta.changes ?? 0) === 0) return null;
    return this.getModel(id);
  }

  async getPricingPolicy(): Promise<PricingPolicy> {
    const row = await this.db
      .prepare("SELECT * FROM pricing_policy WHERE id = ?")
      .bind("default")
      .first<PricingPolicy>();
    return row ?? { ...DEFAULT_PRICING_POLICY };
  }

  async putPricingPolicy(row: PricingPolicy): Promise<PricingPolicy> {
    const id = row.id || "default";
    await this.db
      .prepare(
        `INSERT INTO pricing_policy (
           id, target_ratio, max_change_bps,
           min_prompt_microusd, max_prompt_microusd,
           min_completion_microusd, max_completion_microusd,
           enabled, last_run_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           target_ratio = excluded.target_ratio,
           max_change_bps = excluded.max_change_bps,
           min_prompt_microusd = excluded.min_prompt_microusd,
           max_prompt_microusd = excluded.max_prompt_microusd,
           min_completion_microusd = excluded.min_completion_microusd,
           max_completion_microusd = excluded.max_completion_microusd,
           enabled = excluded.enabled,
           last_run_at = excluded.last_run_at,
           updated_at = excluded.updated_at`,
      )
      .bind(
        id,
        row.target_ratio,
        row.max_change_bps,
        row.min_prompt_microusd,
        row.max_prompt_microusd,
        row.min_completion_microusd,
        row.max_completion_microusd,
        row.enabled,
        row.last_run_at,
        row.updated_at,
      )
      .run();
    return this.getPricingPolicy();
  }

  async claimPricingRun(seen: PricingPolicy, now: number): Promise<boolean> {
    const res = await this.db
      .prepare(
        `INSERT INTO pricing_policy (
           id, target_ratio, max_change_bps,
           min_prompt_microusd, max_prompt_microusd,
           min_completion_microusd, max_completion_microusd,
           enabled, last_run_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET last_run_at = excluded.last_run_at, updated_at = excluded.updated_at
          WHERE pricing_policy.last_run_at = ?`,
      )
      .bind(seen.id || "default", seen.target_ratio, seen.max_change_bps, seen.min_prompt_microusd, seen.max_prompt_microusd, seen.min_completion_microusd, seen.max_completion_microusd, seen.enabled, now, now, seen.last_run_at)
      .run();
    return (res.meta.changes ?? 0) > 0;
  }

  async getPricingOverride(modelId: string): Promise<PricingOverride | null> {
    return this.db
      .prepare("SELECT * FROM pricing_overrides WHERE model_id = ?")
      .bind(modelId)
      .first<PricingOverride>();
  }

  async putPricingOverride(row: PricingOverride): Promise<PricingOverride> {
    await this.db
      .prepare(
        `INSERT INTO pricing_overrides (model_id, prompt_microusd, completion_microusd, frozen, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(model_id) DO UPDATE SET
           prompt_microusd = excluded.prompt_microusd,
           completion_microusd = excluded.completion_microusd,
           frozen = excluded.frozen,
           updated_at = excluded.updated_at`,
      )
      .bind(row.model_id, row.prompt_microusd ?? null, row.completion_microusd ?? null, row.frozen ? 1 : 0, row.updated_at)
      .run();
    return (await this.getPricingOverride(row.model_id)) ?? row;
  }

  async listPricingOverrides(): Promise<PricingOverride[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM pricing_overrides ORDER BY model_id")
      .all<PricingOverride>();
    return results ?? [];
  }

  async insertPricingChange(row: PricingChange): Promise<PricingChange> {
    await this.db
      .prepare(
        `INSERT INTO pricing_changes (
           id, model_id, old_prompt_microusd, new_prompt_microusd,
           old_completion_microusd, new_completion_microusd,
           median_prompt_microusd, median_completion_microusd, reason, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        row.id,
        row.model_id,
        row.old_prompt_microusd,
        row.new_prompt_microusd,
        row.old_completion_microusd,
        row.new_completion_microusd,
        row.median_prompt_microusd,
        row.median_completion_microusd,
        row.reason,
        row.created_at,
      )
      .run();
    return row;
  }

  async listPricingChanges(modelId?: string, limit = 100): Promise<PricingChange[]> {
    const cap = Math.min(Math.max(limit, 0), 500);
    if (modelId) {
      const { results } = await this.db
        .prepare("SELECT * FROM pricing_changes WHERE model_id = ? ORDER BY created_at DESC, id ASC LIMIT ?")
        .bind(modelId, cap)
        .all<PricingChange>();
      return results ?? [];
    }
    const { results } = await this.db
      .prepare("SELECT * FROM pricing_changes ORDER BY created_at DESC, id ASC LIMIT ?")
      .bind(cap)
      .all<PricingChange>();
    return results ?? [];
  }

  async listVerifyStats(): Promise<VerifyHostStats[]> {
    const { results } = await this.db
      .prepare(
        `SELECT host_id, model,
                COUNT(*) AS n,
                SUM(CASE WHEN verify_status = 'pass' THEN 1 ELSE 0 END) AS pass,
                SUM(CASE WHEN verify_status = 'mismatch' THEN 1 ELSE 0 END) AS mismatch,
                SUM(CASE WHEN COALESCE(unverifiable, 0) = 1 OR verify_status = 'unverifiable' THEN 1 ELSE 0 END) AS unverifiable
           FROM jobs
          WHERE status = 'completed' AND host_id IS NOT NULL
          GROUP BY host_id, model
          ORDER BY host_id, model`,
      )
      .all<{ host_id: string; model: string; n: number | string; pass: number | string; mismatch: number | string; unverifiable: number | string }>();
    return (results ?? []).map((r) => ({
      host_id: r.host_id,
      model: r.model,
      n: Number(r.n) || 0,
      pass: Number(r.pass) || 0,
      mismatch: Number(r.mismatch) || 0,
      unverifiable: Number(r.unverifiable) || 0,
    }));
  }

  async getReferralCode(accountId: string): Promise<ReferralCode | null> {
    return this.db
      .prepare("SELECT * FROM referral_codes WHERE account_id = ?")
      .bind(accountId)
      .first<ReferralCode>();
  }

  async getReferralCodeByCode(code: string): Promise<ReferralCode | null> {
    return this.db.prepare("SELECT * FROM referral_codes WHERE code = ?").bind(code).first<ReferralCode>();
  }

  async createReferralCode(row: ReferralCode): Promise<ReferralCode> {
    const existing = await this.getReferralCode(row.account_id);
    if (existing) throw Object.assign(new Error("referral_exists"), { code: "referral_exists" });
    try {
      await this.db
        .prepare("INSERT INTO referral_codes (account_id, code, created_at) VALUES (?, ?, ?)")
        .bind(row.account_id, row.code, row.created_at)
        .run();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes("UNIQUE")) {
        const code = message.includes("account_id") ? "referral_exists" : "referral_code_taken";
        throw Object.assign(new Error(code), { code });
      }
      throw err;
    }
    return (await this.getReferralCode(row.account_id)) ?? row;
  }

  async applyReferral(row: Referral): Promise<Referral | null> {
    try {
      await this.db
        .prepare(
          "INSERT INTO referrals (referee_id, referrer_id, code, applied_at, credited_at) VALUES (?, ?, ?, ?, ?)",
        )
        .bind(row.referee_id, row.referrer_id, row.code, row.applied_at, row.credited_at)
        .run();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes("UNIQUE")) return null;
      throw err;
    }
    return this.getReferralByReferee(row.referee_id);
  }

  async getReferralByReferee(refereeId: string): Promise<Referral | null> {
    return this.db.prepare("SELECT * FROM referrals WHERE referee_id = ?").bind(refereeId).first<Referral>();
  }

  async listReferralsByReferrer(referrerId: string): Promise<Referral[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM referrals WHERE referrer_id = ? ORDER BY applied_at ASC, referee_id ASC")
      .bind(referrerId)
      .all<Referral>();
    return results ?? [];
  }

  async markReferralCredited(refereeId: string, now: number): Promise<Referral | null> {
    const res = await this.db
      .prepare("UPDATE referrals SET credited_at = ? WHERE referee_id = ? AND credited_at IS NULL")
      .bind(now, refereeId)
      .run();
    if ((res.meta.changes ?? 0) === 0) return null;
    return this.getReferralByReferee(refereeId);
  }

  async referralStats(accountId: string): Promise<ReferralStats> {
    const [own, applied, counts] = await Promise.all([
      this.getReferralCode(accountId),
      this.getReferralByReferee(accountId),
      this.db
        .prepare(
          `SELECT COUNT(*) AS referrals,
                  SUM(CASE WHEN credited_at IS NOT NULL THEN 1 ELSE 0 END) AS credited
             FROM referrals WHERE referrer_id = ?`,
        )
        .bind(accountId)
        .first<{ referrals: number | string; credited: number | string | null }>(),
    ]);
    const credited = Number(counts?.credited ?? 0) || 0;
    return {
      code: own?.code ?? null,
      referrals: Number(counts?.referrals ?? 0) || 0,
      credited,
      credits_earned_microusd: credited * 2 * USD_MICRO,
      applied_code: applied?.code ?? null,
    };
  }

  async recordUsdcDeposit(row: UsdcDeposit): Promise<boolean> {
    try {
      await this.db
        .prepare(
          "INSERT INTO usdc_deposits (tx_hash, account_id, amount_microusd, chain, asset, provider, webhook_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(
          row.tx_hash.trim().toLowerCase(),
          row.account_id,
          row.amount_microusd,
          row.chain,
          row.asset,
          row.provider,
          row.webhook_json,
          row.created_at,
        )
        .run();
      return true;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes("UNIQUE")) return false;
      throw err;
    }
  }

  async getUsdcDeposit(txHash: string): Promise<UsdcDeposit | null> {
    const row = await this.db
      .prepare("SELECT * FROM usdc_deposits WHERE tx_hash = ?")
      .bind(txHash.trim().toLowerCase())
      .first<UsdcDeposit>();
    return row ?? null;
  }

  async upsertDiscordLink(row: DiscordLink): Promise<DiscordLink> {
    await this.db
      .prepare(
        `INSERT INTO discord_links (discord_user_id, account_id, pool_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(discord_user_id) DO UPDATE SET
           account_id = excluded.account_id,
           pool_id = excluded.pool_id,
           updated_at = excluded.updated_at`,
      )
      .bind(row.discord_user_id, row.account_id, row.pool_id ?? null, row.created_at, row.updated_at)
      .run();
    const stored = await this.getDiscordLinkByUserId(row.discord_user_id);
    return stored ?? { ...row, pool_id: row.pool_id ?? null };
  }

  async getDiscordLinkByUserId(discordUserId: string): Promise<DiscordLink | null> {
    const row = await this.db
      .prepare("SELECT * FROM discord_links WHERE discord_user_id = ?")
      .bind(discordUserId)
      .first<DiscordLink>();
    return row ? { ...row, pool_id: row.pool_id ?? null } : null;
  }

  async getDiscordLinkByAccountId(accountId: string): Promise<DiscordLink | null> {
    const row = await this.db
      .prepare("SELECT * FROM discord_links WHERE account_id = ? ORDER BY updated_at DESC, discord_user_id ASC LIMIT 1")
      .bind(accountId)
      .first<DiscordLink>();
    return row ? { ...row, pool_id: row.pool_id ?? null } : null;
  }

  async createDeviceCode(row: DeviceCode): Promise<DeviceCode> {
    const userCode = normalizeUserCode(row.user_code);
    const full = mapDeviceCode({ ...row, user_code: userCode });
    try {
      await this.db
        .prepare(
          `INSERT INTO device_codes (device_code, user_code, account_id, status, expires_at, interval_s, last_polled_at, created_at, hostname, replaces)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          full.device_code,
          full.user_code,
          full.account_id,
          full.status,
          full.expires_at,
          full.interval_s,
          full.last_polled_at,
          full.created_at,
          full.hostname,
          full.replaces,
        )
        .run();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (message.includes("UNIQUE") || message.includes("PRIMARY")) {
        const existingUser = await this.getDeviceCodeByUserCode(userCode);
        if (existingUser) throw Object.assign(new Error("user_code_taken"), { code: "user_code_taken" });
        throw Object.assign(new Error("device_code_taken"), { code: "device_code_taken" });
      }
      throw err;
    }
    return full;
  }

  async getDeviceCode(deviceCode: string): Promise<DeviceCode | null> {
    const row = await this.db
      .prepare("SELECT * FROM device_codes WHERE device_code = ?")
      .bind(deviceCode)
      .first<DeviceCode>();
    return row ? mapDeviceCode(row) : null;
  }

  async getDeviceCodeByUserCode(userCode: string): Promise<DeviceCode | null> {
    const row = await this.db
      .prepare("SELECT * FROM device_codes WHERE user_code = ?")
      .bind(normalizeUserCode(userCode))
      .first<DeviceCode>();
    return row ? mapDeviceCode(row) : null;
  }

  async approveDeviceCode(userCode: string, accountId: string, now: number, poolIds: readonly string[] = []): Promise<DeviceCode | null> {
    const code = normalizeUserCode(userCode);
    const res = await this.db
      .prepare(
        `UPDATE device_codes
         SET account_id = ?, status = 'approved', pool_ids = CASE status WHEN 'pending' THEN ? ELSE pool_ids END
         WHERE user_code = ? AND expires_at > ? AND (status = 'pending' OR (status = 'approved' AND account_id = ?))`,
      )
      .bind(accountId, JSON.stringify(poolIds), code, now, accountId)
      .run();
    if ((res.meta.changes ?? 0) === 0) return null;
    return this.getDeviceCodeByUserCode(code);
  }

  async denyDeviceCode(userCode: string, now: number): Promise<DeviceCode | null> {
    const code = normalizeUserCode(userCode);
    const res = await this.db.prepare("UPDATE device_codes SET status = 'denied' WHERE user_code = ? AND expires_at > ? AND status = 'pending'").bind(code, now).run();
    return (res.meta.changes ?? 0) === 0 ? null : this.getDeviceCodeByUserCode(code);
  }

  async consumeDeviceCode(deviceCode: string, now: number): Promise<DeviceCode | null> {
    const res = await this.db
      .prepare(
        `UPDATE device_codes
         SET status = 'used'
         WHERE device_code = ? AND status = 'approved' AND expires_at > ?`,
      )
      .bind(deviceCode, now)
      .run();
    if ((res.meta.changes ?? 0) === 0) return null;
    return this.getDeviceCode(deviceCode);
  }

  async recordDeviceCodePoll(deviceCode: string, now: number): Promise<DeviceCode | null> {
    const res = await this.db
      .prepare("UPDATE device_codes SET last_polled_at = ? WHERE device_code = ?")
      .bind(now, deviceCode)
      .run();
    if ((res.meta.changes ?? 0) === 0) return null;
    return this.getDeviceCode(deviceCode);
  }

  async expireDeviceCode(deviceCode: string, now: number): Promise<boolean> {
    const res = await this.db
      .prepare(
        `UPDATE device_codes
         SET status = 'expired'
         WHERE device_code = ? AND expires_at <= ? AND status IN ('pending', 'approved')`,
      )
      .bind(deviceCode, now)
      .run();
    return (res.meta.changes ?? 0) > 0;
  }

  async purgeDeviceCodes(before: number, limit: number): Promise<number> {
    const res = await this.db
      .prepare(
        `DELETE FROM device_codes WHERE device_code IN (
           SELECT device_code FROM device_codes WHERE expires_at < ? ORDER BY expires_at LIMIT ?
         )`,
      )
      .bind(before, limit)
      .run();
    return res.meta.changes ?? 0;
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
    await this.db
      .prepare(
        `INSERT INTO federation_peers (id, url, name, coordinator_id, pubkey, federation_key, share_bps, last_fetched_at, last_error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           url = excluded.url,
           name = excluded.name,
           coordinator_id = excluded.coordinator_id,
           pubkey = excluded.pubkey,
           federation_key = excluded.federation_key,
           share_bps = excluded.share_bps,
           last_fetched_at = excluded.last_fetched_at,
           last_error = excluded.last_error,
           updated_at = excluded.updated_at`,
      )
      .bind(
        full.id,
        full.url,
        full.name,
        full.coordinator_id,
        full.pubkey,
        full.federation_key,
        full.share_bps,
        full.last_fetched_at,
        full.last_error,
        full.created_at,
        full.updated_at,
      )
      .run();
    return full;
  }

  async getFederationPeer(id: string): Promise<FederationPeer | null> {
    return this.db.prepare("SELECT * FROM federation_peers WHERE id = ?").bind(id).first<FederationPeer>();
  }

  async listFederationPeers(): Promise<FederationPeer[]> {
    const { results } = await this.db.prepare("SELECT * FROM federation_peers ORDER BY created_at ASC, id ASC").all<FederationPeer>();
    return results ?? [];
  }

  async updateFederationPeer(id: string, patch: Partial<FederationPeer>, now: number): Promise<FederationPeer | null> {
    return this.changeRow<FederationPeer>("federation_peers", id, FEDERATION_PEER_COLUMNS, patch, now);
  }

  async deleteFederationPeer(id: string): Promise<boolean> {
    await this.db.prepare("DELETE FROM federation_summaries WHERE peer_id = ?").bind(id).run();
    await this.db.prepare("DELETE FROM federation_settlements WHERE peer_id = ?").bind(id).run();
    const res = await this.db.prepare("DELETE FROM federation_peers WHERE id = ?").bind(id).run();
    return (res.meta.changes ?? 0) > 0;
  }

  async putFederationSummary(row: FederationSummary): Promise<FederationSummary> {
    await this.db
      .prepare(
        `INSERT INTO federation_summaries (peer_id, coordinator_id, payload_json, signature, fetched_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(peer_id) DO UPDATE SET
           coordinator_id = excluded.coordinator_id,
           payload_json = excluded.payload_json,
           signature = excluded.signature,
           fetched_at = excluded.fetched_at`,
      )
      .bind(row.peer_id, row.coordinator_id, row.payload_json, row.signature, row.fetched_at)
      .run();
    return row;
  }

  async getFederationSummary(peerId: string): Promise<FederationSummary | null> {
    return this.db.prepare("SELECT * FROM federation_summaries WHERE peer_id = ?").bind(peerId).first<FederationSummary>();
  }

  async insertFederationSettlement(row: FederationSettlement): Promise<FederationSettlement> {
    await this.db
      .prepare(
        `INSERT INTO federation_settlements (id, peer_id, job_id, model, prompt_tokens, completion_tokens, gross_microusd, peer_share_microusd, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        row.id,
        row.peer_id,
        row.job_id,
        row.model,
        row.prompt_tokens,
        row.completion_tokens,
        row.gross_microusd,
        row.peer_share_microusd,
        row.created_at,
      )
      .run();
    return row;
  }

  async listFederationSettlements(peerId?: string): Promise<FederationSettlement[]> {
    if (peerId) {
      const { results } = await this.db
        .prepare("SELECT * FROM federation_settlements WHERE peer_id = ? ORDER BY created_at ASC, id ASC")
        .bind(peerId)
        .all<FederationSettlement>();
      return results ?? [];
    }
    const { results } = await this.db.prepare("SELECT * FROM federation_settlements ORDER BY created_at ASC, id ASC").all<FederationSettlement>();
    return results ?? [];
  }

  async getAuditAnchor(orgId: string | null): Promise<string | null> {
    const row = await this.db.prepare("SELECT hash FROM audit_anchors WHERE chain = ?").bind(orgId ?? "").first<{ hash: string }>();
    return row?.hash ?? null;
  }

  async purgeAuditLog(orgBefore: number, otherBefore: number, limit: number, now: number): Promise<number> {
    const { results } = await this.db
      .prepare(
        `SELECT id, org_id, ts, hash FROM (
           SELECT id, org_id, ts, hash FROM (SELECT id, org_id, ts, hash FROM audit_log WHERE org_id IS NULL AND ts < ?1 ORDER BY ts, id LIMIT ?3)
           UNION ALL
           SELECT id, org_id, ts, hash FROM (SELECT id, org_id, ts, hash FROM audit_log WHERE org_id IS NOT NULL AND ts < ?2 ORDER BY ts, id LIMIT ?3)
         ) ORDER BY ts, id LIMIT ?3`,
      )
      .bind(otherBefore, orgBefore, limit)
      .all<{ id: string; org_id: string | null; ts: number; hash: string }>();
    const rows = results ?? [];
    if (rows.length === 0) return 0;
    const last = lastOfEachChain(rows);
    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO audit_anchors (chain, hash, ts, trimmed_at)
           SELECT value ->> 'chain', value ->> 'hash', value ->> 'ts', ?2 FROM json_each(?1) WHERE true
           ON CONFLICT (chain) DO UPDATE SET hash = excluded.hash, ts = excluded.ts, trimmed_at = excluded.trimmed_at`,
        )
        .bind(JSON.stringify(last), now),
      this.db.prepare("DELETE FROM audit_log WHERE id IN (SELECT value FROM json_each(?))").bind(JSON.stringify(rows.map((row) => row.id))),
    ]);
    return rows.length;
  }

  async auditSeen(action: string, actorType: string, ip: string | null, since: number): Promise<boolean> {
    const row = await this.db
      .prepare("SELECT 1 AS seen FROM audit_log WHERE ts >= ?1 AND org_id IS NULL AND action = ?2 AND actor_type = ?3 AND ip IS ?4 LIMIT 1")
      .bind(since, action, actorType, ip)
      .first<{ seen: number }>();
    return row != null;
  }

  private async latestAuditTip(orgId: string | null): Promise<{ hash: string; ts: number } | null> {
    const row =
      orgId === null
        ? await this.db
            .prepare("SELECT hash, ts FROM audit_log WHERE org_id IS NULL ORDER BY ts DESC, id DESC LIMIT 1")
            .first<{ hash: string; ts: number }>()
        : await this.db
            .prepare("SELECT hash, ts FROM audit_log WHERE org_id = ? ORDER BY ts DESC, id DESC LIMIT 1")
            .bind(orgId)
            .first<{ hash: string; ts: number }>();
    return row ?? null;
  }

  async listHostModels(hostIds: readonly string[]): Promise<HostModel[]> {
    if (hostIds.length === 0) return [];
    const { results } = await this.db
      .prepare("SELECT * FROM host_models WHERE host_id IN (SELECT value FROM json_each(?)) ORDER BY created_at ASC, model_id ASC")
      .bind(JSON.stringify(hostIds))
      .all<HostModel>();
    return results ?? [];
  }

  async getHostModel(hostId: string, modelId: string): Promise<HostModel | null> {
    return this.db.prepare("SELECT * FROM host_models WHERE host_id = ? AND model_id = ?").bind(hostId, modelId).first<HostModel>();
  }

  async findHostModel(modelId: string): Promise<HostModel | null> {
    return this.db.prepare("SELECT * FROM host_models WHERE model_id = ? LIMIT 1").bind(modelId).first<HostModel>();
  }

  async putHostModel(row: HostModel): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO host_models (host_id, model_id, alias, name, repo, quant, kind, size_bytes, files_json, state, done_bytes, error, attempt, created_at, updated_at, make)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(host_id, model_id) DO UPDATE SET
           alias=excluded.alias, name=excluded.name, repo=excluded.repo, quant=excluded.quant, kind=excluded.kind, size_bytes=excluded.size_bytes, make=excluded.make,
           files_json=excluded.files_json, state=excluded.state, done_bytes=excluded.done_bytes, error=excluded.error, attempt=excluded.attempt, updated_at=excluded.updated_at`,
      )
      .bind(row.host_id, row.model_id, row.alias, row.name, row.repo, row.quant, row.kind, row.size_bytes, row.files_json, row.state, row.done_bytes, row.error, row.attempt, row.created_at, row.updated_at, row.make ?? null)
      .run();
  }

  async putHostModels(rows: readonly HostModel[]): Promise<void> {
    for (let at = 0; at < rows.length; at += PUT_MODELS_AT_ONCE) {
      const part = rows.slice(at, at + PUT_MODELS_AT_ONCE);
      const hosts = JSON.stringify(part.map((row) => row.host_id));
      await this.db.batch([
        this.db
          .prepare(
            `INSERT INTO host_models (host_id, model_id, alias, name, repo, quant, kind, size_bytes, files_json, state, done_bytes, error, attempt, created_at, updated_at, make)
             SELECT r.value ->> 'host_id', r.value ->> 'model_id', r.value ->> 'alias', r.value ->> 'name', r.value ->> 'repo', r.value ->> 'quant', r.value ->> 'kind', r.value ->> 'size_bytes',
                    r.value ->> 'files_json', r.value ->> 'state', r.value ->> 'done_bytes', r.value ->> 'error', r.value ->> 'attempt', r.value ->> 'created_at', r.value ->> 'updated_at', r.value ->> 'make'
               FROM json_each(?) r WHERE true
             ON CONFLICT(host_id, model_id) DO UPDATE SET
               alias=excluded.alias, name=excluded.name, repo=excluded.repo, quant=excluded.quant, kind=excluded.kind, size_bytes=excluded.size_bytes, make=excluded.make,
               files_json=excluded.files_json, state=excluded.state, done_bytes=excluded.done_bytes, error=excluded.error, attempt=excluded.attempt, updated_at=excluded.updated_at`,
          )
          .bind(JSON.stringify(part.map((row) => ({ ...row, make: row.make ?? null })))),
        this.db.prepare("UPDATE hosts SET library_rev = COALESCE(library_rev, 0) + 1 WHERE id IN (SELECT value FROM json_each(?))").bind(hosts),
      ]);
      if (this.onLibraryChange) await Promise.all(part.map((row) => this.onLibraryChange!(row.host_id)));
    }
  }

  async removeHostModel(hostId: string, modelId: string): Promise<boolean> {
    const res = await this.db.prepare("DELETE FROM host_models WHERE host_id = ? AND model_id = ?").bind(hostId, modelId).run();
    return (res.meta.changes ?? 0) > 0;
  }

  async removeModelEverywhere(modelId: string): Promise<string[]> {
    const { results } = await this.db.prepare("DELETE FROM host_models WHERE model_id = ? RETURNING host_id").bind(modelId).all<{ host_id: string }>();
    return (results ?? []).map((row) => row.host_id).sort();
  }

  async activeTrainingHosts(hostIds: readonly string[]): Promise<string[]> {
    if (hostIds.length === 0) return [];
    const { results } = await this.db
      .prepare(
        `SELECT DISTINCT c.host_id FROM training_computers c JOIN trainings t ON t.id = c.training_id
          WHERE c.host_id IN (SELECT value FROM json_each(?)) AND t.status IN ('running', 'finishing') ORDER BY c.host_id`,
      )
      .bind(JSON.stringify(hostIds))
      .all<{ host_id: string }>();
    return (results ?? []).map((row) => row.host_id);
  }

  async reportHostModels(hostId: string, reports: readonly LibraryReport[], now: number, order?: ReportOrder | null): Promise<void> {
    if (reports.length === 0) return;
    const claim = order
      ? this.db
          .prepare(
            `UPDATE hosts SET library_run = ?1, library_seq = ?2 WHERE id = ?3
               AND (library_run IS NULL OR library_seq IS NULL OR library_run < ?1 OR (library_run = ?1 AND library_seq < ?2))`,
          )
          .bind(order.run, order.seq, hostId)
      : null;
    const rows = reports.map((report) =>
      order
        ? this.db
            .prepare(
              `UPDATE host_models SET state = ?1, done_bytes = ?2, error = ?3, updated_at = ?4,
                 size_bytes = CASE WHEN make IS NULL THEN size_bytes ELSE COALESCE(CAST(?9 AS INTEGER), size_bytes) END WHERE host_id = ?5 AND model_id = ?6
                 AND (state IS NOT ?1 OR done_bytes IS NOT CAST(?2 AS INTEGER) OR error IS NOT ?3 OR (make IS NOT NULL AND ?9 IS NOT NULL AND size_bytes IS NOT CAST(?9 AS INTEGER)))
                 AND EXISTS (SELECT 1 FROM hosts h WHERE h.id = ?5 AND h.library_run = ?7 AND h.library_seq = ?8)`,
            )
            .bind(report.state, report.done, report.error, now, hostId, report.id, order.run, order.seq, report.size ?? null)
        : this.db
            .prepare("UPDATE host_models SET state = ?, done_bytes = ?, error = ?, updated_at = ?, size_bytes = CASE WHEN make IS NULL THEN size_bytes ELSE COALESCE(CAST(? AS INTEGER), size_bytes) END WHERE host_id = ? AND model_id = ?")
            .bind(report.state, report.done, report.error, now, report.size ?? null, hostId, report.id),
    );
    await this.db.batch(claim ? [claim, ...rows] : rows);
  }

  async setHostLibrary(hostId: string, managed: boolean): Promise<void> {
    await this.db
      .prepare(managed ? "UPDATE hosts SET library_rev = COALESCE(library_rev, 0) WHERE id = ?" : "UPDATE hosts SET library_rev = NULL WHERE id = ?")
      .bind(hostId)
      .run();
  }

  async setHostToken(hostId: string, tokenId: string): Promise<void> {
    await this.db.prepare("UPDATE hosts SET token_id = ? WHERE id = ?").bind(tokenId, hostId).run();
  }

  async bumpHostLibrary(hostId: string): Promise<number> {
    const row = await this.db.prepare("UPDATE hosts SET library_rev = library_rev + 1 WHERE id = ? AND library_rev IS NOT NULL RETURNING library_rev").bind(hostId).first<{ library_rev: number }>();
    await this.onLibraryChange?.(hostId);
    return row?.library_rev ?? 0;
  }

  async createTraining(row: Training): Promise<Training> {
    await this.startTraining(row, Number.MAX_SAFE_INTEGER);
    return row;
  }

  async startTraining(row: Training, mostActive: number): Promise<boolean> {
    const made = await this.db
      .prepare(
        `INSERT INTO trainings (id, account_id, pool_id, name, method, base_name, plan_json, goal_json, status, progress, error, result_json, model_id, created_at, updated_at, finished_at)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16
          WHERE (SELECT COUNT(*) FROM trainings WHERE account_id = ?2 AND status IN ('running', 'finishing')) < ?17`,
      )
      .bind(row.id, row.account_id, row.pool_id, row.name, row.method, row.base_name, row.plan_json, row.goal_json, row.status, row.progress, row.error, row.result_json, row.model_id, row.created_at, row.updated_at, row.finished_at, mostActive)
      .run();
    return made.meta.changes > 0;
  }

  async getTraining(id: string): Promise<Training | null> {
    return this.db.prepare("SELECT * FROM trainings WHERE id = ?").bind(id).first<Training>();
  }

  async findTrainingByModel(modelId: string): Promise<Training | null> {
    return this.db.prepare("SELECT * FROM trainings WHERE model_id = ? LIMIT 1").bind(modelId).first<Training>();
  }

  async updateTraining(id: string, patch: Partial<Omit<Training, "id">>): Promise<Training | null> {
    return this.changeRow<Training>("trainings", id, TRAINING_COLUMNS, patch);
  }

  async deleteTraining(id: string): Promise<boolean> {
    const [, , res] = await this.db.batch([
      this.db.prepare("DELETE FROM training_rounds WHERE training_id = ?").bind(id),
      this.db.prepare("DELETE FROM training_computers WHERE training_id = ?").bind(id),
      this.db.prepare("DELETE FROM trainings WHERE id = ?").bind(id),
    ]);
    return (res?.meta.changes ?? 0) > 0;
  }

  async listActiveTrainingsInPool(poolId: string): Promise<Training[]> {
    const { results } = await this.db.prepare("SELECT * FROM trainings WHERE pool_id = ? AND status IN ('running', 'finishing')").bind(poolId).all<Training>();
    return results ?? [];
  }

  async listOwnTrainings(accountId: string): Promise<Training[]> {
    const { results } = await this.db.prepare("SELECT * FROM trainings WHERE account_id = ? ORDER BY created_at DESC, id DESC").bind(accountId).all<Training>();
    return results ?? [];
  }

  async listTrainingsEnded(since: number, limit: number): Promise<Training[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM trainings WHERE status IN ('done', 'failed') AND updated_at >= ?1 AND finished_at >= ?1 ORDER BY finished_at, id LIMIT ?2")
      .bind(since, limit)
      .all<Training>();
    return results ?? [];
  }

  async listTrainingsForAccount(accountId: string, limit: number): Promise<Training[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM trainings WHERE account_id = ?1 OR pool_id IN (SELECT pool_id FROM pool_members WHERE account_id = ?1) ORDER BY created_at DESC, id DESC LIMIT ?2")
      .bind(accountId, limit)
      .all<Training>();
    return results ?? [];
  }

  async listForgottenTrainings(before: number, limit: number): Promise<Training[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM trainings WHERE status IN ('running', 'finishing') AND updated_at < ? ORDER BY updated_at ASC LIMIT ?")
      .bind(before, limit)
      .all<Training>();
    return results ?? [];
  }

  async addTrainingComputer(row: TrainingComputer): Promise<void> {
    await this.db
      .prepare("INSERT INTO training_computers (training_id, host_id, account_id, added_at) VALUES (?, ?, ?, ?) ON CONFLICT(training_id, host_id) DO NOTHING")
      .bind(row.training_id, row.host_id, row.account_id, row.added_at)
      .run();
  }

  async removeTrainingComputer(trainingId: string, hostId: string): Promise<boolean> {
    const res = await this.db.prepare("DELETE FROM training_computers WHERE training_id = ? AND host_id = ?").bind(trainingId, hostId).run();
    return (res.meta.changes ?? 0) > 0;
  }

  async listTrainingComputers(trainingId: string): Promise<TrainingComputer[]> {
    const { results } = await this.db
      .prepare("SELECT * FROM training_computers WHERE training_id = ? ORDER BY added_at ASC, host_id ASC")
      .bind(trainingId)
      .all<TrainingComputer>();
    return results ?? [];
  }

  async activeTrainingForHost(hostId: string): Promise<Training | null> {
    return this.db
      .prepare(
        `SELECT t.* FROM training_computers c JOIN trainings t ON t.id = c.training_id
         WHERE c.host_id = ? AND t.status IN ('running', 'finishing') ORDER BY t.created_at ASC, t.id ASC LIMIT 1`,
      )
      .bind(hostId)
      .first<Training>();
  }

  async putTrainingRound(row: TrainingRound, kept: number): Promise<void> {
    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO training_rounds (training_id, number, closed_at, record_json) VALUES (?, ?, ?, ?)
           ON CONFLICT(training_id, number) DO UPDATE SET closed_at=excluded.closed_at, record_json=excluded.record_json`,
        )
        .bind(row.training_id, row.number, row.closed_at, row.record_json),
      this.db.prepare("DELETE FROM training_rounds WHERE training_id = ? AND number <= CAST(? AS INTEGER)").bind(row.training_id, row.number - kept),
    ]);
  }

  async listRoundSummaries(trainingId: string, limit: number): Promise<RoundSummary[]> {
    const { results } = await this.db
      .prepare(
        `SELECT number, closed_at AS at, json_extract(record_json, '$.seconds') AS seconds, json_extract(record_json, '$.check') AS "check",
                json_extract(record_json, '$.loss') AS loss, COALESCE(json_array_length(record_json, '$.chunks'), 0) AS parts
           FROM training_rounds WHERE training_id = ? ORDER BY number DESC LIMIT ?`,
      )
      .bind(trainingId, limit)
      .all<RoundSummary>();
    return results ?? [];
  }

  async getTrainingRound(trainingId: string, number: number): Promise<TrainingRound | null> {
    return this.db.prepare("SELECT * FROM training_rounds WHERE training_id = ? AND number = CAST(? AS INTEGER)").bind(trainingId, number).first<TrainingRound>();
  }
}
