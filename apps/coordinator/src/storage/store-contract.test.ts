import { readFileSync } from "node:fs";
import path from "node:path";
import type { Miniflare } from "miniflare";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { migrationsDir, startD1 } from "../test-d1";
import { D1Store } from "./d1-store";
import { MemoryNeuronpoolStore } from "./memory-store";
import type { NeuronpoolStore } from "./store";
import { listEnabledModels, orgModelToCatalog, priceForModel } from "../catalog";
import type { ApiKey, BlessedBuild, Host, HostChallenge, HostToken, Invoice, InvoiceRun, Job, Org, OrgEdrConfig, OrgModel, OrgSsoConfig, Pool, PoolInvite, PoolUsage } from "../types";
import { verifyAuditChain } from "../accounts/audit";

const TABLES = [
  "training_rounds",
  "training_computers",
  "trainings",
  "host_models",
  "federation_settlements",
  "federation_summaries",
  "federation_peers",
  "pricing_changes",
  "pricing_overrides",
  "pricing_policy",
  "host_stats_daily",
  "model_demand",
  "audit_log",
  "audit_siem_state",
  "verify_jobs",
  "verifiers",
  "saml_assertion_ids",
  "sso_states",
  "org_sso_config",
  "scim_group_members",
  "scim_users",
  "scim_groups",
  "scim_tokens",
  "shadow_jobs",
  "host_challenges",
  "pool_invites",
  "discord_links",
  "pool_daily_tokens",
  "pool_member_daily_tokens",
  "pool_usage",
  "pool_split_runs",
  "pool_hosts",
  "pool_members",
  "referrals",
  "referral_codes",
  "org_members",
  "org_edr",
  "org_policies",
  "org_models",
  "jobs",
  "api_keys",
  "pools",
  "hosts",
  "orgs",
  "sessions",
  "host_tokens",
  "device_codes",
  "invoice_runs",
  "invoices",
  "poe_bots",
  "usdc_deposits",
  "chain_receipt_leaves",
  "chain_receipt_days",
  "accounts",
  "ledger_entries",
  "stripe_events",
  "blessed_builds",
  "release_manifests",
];

type Backend = {
  name: string;
  setup(): Promise<void>;
  teardown(): Promise<void>;
  fresh(): Promise<NeuronpoolStore>;
};

const memoryBackend: Backend = {
  name: "memory",
  async setup() {},
  async teardown() {},
  async fresh() {
    return new MemoryNeuronpoolStore();
  },
};

let mf: Miniflare | null = null;
let d1: D1Database | null = null;

const d1Backend: Backend = {
  name: "d1",
  async setup() {
    ({ mf, d1 } = await startD1());
  },
  async teardown() {
    await mf?.dispose();
    mf = null;
    d1 = null;
  },
  async fresh() {
    const db = d1!;
    for (const table of TABLES) await db.prepare(`DELETE FROM ${table}`).run();
    return new D1Store(db);
  },
};

const LEASE_MS = 30_000;
const OFFLINE_AFTER_MS = 45_000;

function apiKeyRow(overrides: Partial<Omit<ApiKey, "revoked_at">> = {}): Omit<ApiKey, "revoked_at"> {
  return {
    id: "key_1",
    account_id: "acct_1",
    name: "default",
    prefix: "sk-neuronpool-01",
    key_hash: "hash_1",
    created_at: 1_000,
    ...overrides,
  };
}

function hostTokenRow(overrides: Partial<Omit<HostToken, "revoked_at">> = {}): Omit<HostToken, "revoked_at"> {
  return {
    id: "tok_1",
    account_id: "acct_1",
    prefix: "ht-neuronpool-01",
    token_hash: "thash_1",
    created_at: 1_000,
    ...overrides,
  };
}

function hostRow(overrides: Partial<Host> = {}): Host {
  return {
    id: "host_1",
    account_id: "acct_1",
    os: "linux",
    hostname: "box-01",
    runner: "llamacpp",
    models_json: '["llamacpp"]',
    sell_idle: 1,
    last_heartbeat_at: 10_000,
    created_at: 1_000,
    updated_at: 1_000,
    ...overrides,
  };
}

function poolRow(overrides: Partial<Pool> = {}): Pool {
  return {
    id: "pool_1",
    owner_account_id: "acct_1",
    name: "Friends",
    routing_mode: "prefer-pool",
    allow_public_spend: 0,
    created_at: 1_000,
    updated_at: 1_000,
    ...overrides,
  };
}

function orgRow(overrides: Partial<Org> = {}): Org {
  return {
    id: "org_1",
    slug: "acme",
    name: "Acme",
    plan: "community",
    region: null,
    created_at: 1_000,
    ...overrides,
  };
}

function orgEdrRow(overrides: Partial<OrgEdrConfig> = {}): OrgEdrConfig {
  return {
    org_id: "org_1",
    provider: "falcon",
    config_enc: "sealed-config-blob",
    min_score: 60,
    min_trust: "edr",
    enabled: 1,
    created_at: 1_000,
    updated_at: 1_000,
    ...overrides,
  };
}

function poolInviteRow(overrides: Partial<PoolInvite> = {}): PoolInvite {
  return {
    id: "invite_1",
    pool_id: "pool_1",
    code: "friends-01",
    role: "member",
    max_uses: null,
    uses: 0,
    expires_at: null,
    created_by: "acct_1",
    created_at: 1_000,
    revoked_at: null,
    ...overrides,
  };
}

function blessedBuildRow(overrides: Partial<BlessedBuild> = {}): BlessedBuild {
  return {
    sha256: "a".repeat(64),
    version: "0.2.0",
    platform: "linux-x64",
    rekor_uuid: "rekor-1",
    released_at: 1_000,
    revoked_at: null,
    ...overrides,
  };
}

function hostChallengeRow(overrides: Partial<HostChallenge> = {}): HostChallenge {
  return {
    id: "chal_1",
    host_id: "host_1",
    nonce: "nonce-1",
    issued_at: 1_000,
    answered_at: null,
    ok: null,
    ...overrides,
  };
}

function invoiceRow(overrides: Partial<Invoice> = {}): Invoice {
  return {
    id: "inv_1",
    account_id: "acct_1",
    stripe_invoice_id: "in_test_1",
    amount_microusd: 500_000_000,
    currency: "usd",
    status: "open",
    description: "Wholesale usage",
    hosted_invoice_url: "https://invoice.stripe.com/i/in_test_1",
    created_at: 1_000,
    updated_at: 1_000,
    paid_at: null,
    ...overrides,
  };
}

function jobRow(overrides: Partial<Job> = {}): Job {
  return {
    id: "job_1",
    buyer_account_id: "acct_1",
    host_id: null,
    status: "queued",
    model: "llamacpp",
    stream: 0,
    request_json: JSON.stringify({ model: "llamacpp", messages: [] }),
    result_json: null,
    error: null,
    prompt_tokens: null,
    completion_tokens: null,
    gross_microusd: null,
    lease_expires_at: null,
    created_at: 1_000,
    updated_at: 1_000,
    completed_at: null,
    ...overrides,
  };
}

const backends: Backend[] = [memoryBackend, d1Backend];

describe.each(backends)("$name store contract", (backend) => {
  let store: NeuronpoolStore;

  beforeAll(() => backend.setup());
  afterAll(() => backend.teardown());
  beforeEach(async () => {
    store = await backend.fresh();
  });

  async function seedAccount(email = "buyer@example.com") {
    return store.createAccount(email, "pw-hash", 1_000);
  }

  describe("accounts", () => {
    it("creates and reads accounts by id and email", async () => {
      const account = await seedAccount();
      expect(account.email).toBe("buyer@example.com");
      expect(account.connect_payouts_ready).toBe(0);
      expect(account.auto_payout).toBe(0);
      expect(account.usdc_payout).toBe(0);
      expect(account.usdc_wallet).toBeNull();
      expect(account.notify_email).toBe(1);
      expect(account.billing_mode).toBe("prepaid");
      expect(account.monthly_cap_microusd).toBe(0);
      expect(await store.getAccountById(account.id)).toMatchObject({ id: account.id, email: "buyer@example.com" });
      expect(await store.getAccountByEmail("buyer@example.com")).toMatchObject({ id: account.id });
      expect(await store.getAccountById("missing")).toBeNull();
      expect(await store.getAccountByEmail("missing@example.com")).toBeNull();
    });

    it("rejects a duplicate email", async () => {
      await seedAccount();
      let code: string | undefined;
      try {
        await seedAccount();
      } catch (err) {
        code = (err as { code?: string }).code;
      }
      expect(code).toBe("email_taken");
    });

    it("updates account fields and bumps updated_at", async () => {
      const account = await seedAccount();
      const updated = await store.updateAccount(account.id, { stripe_connect_id: "acct_stripe", connect_payouts_ready: 1 }, 5_000);
      expect(updated).toMatchObject({ stripe_connect_id: "acct_stripe", connect_payouts_ready: 1, updated_at: 5_000 });
      expect(await store.getAccountById(account.id)).toMatchObject({ stripe_connect_id: "acct_stripe" });
      expect(await store.updateAccount("missing", { stripe_connect_id: "x" }, 5_000)).toBeNull();
    });

    it("defaults notify_email on and persists an unsubscribe flip", async () => {
      const account = await seedAccount("notify@example.com");
      expect(account.notify_email).toBe(1);
      const off = await store.updateAccount(account.id, { notify_email: 0 }, 8_000);
      expect(off).toMatchObject({ notify_email: 0, updated_at: 8_000 });
      expect((await store.getAccountById(account.id))?.notify_email).toBe(0);
      const again = await store.updateAccount(account.id, { notify_email: 0 }, 9_000);
      expect(again).toMatchObject({ notify_email: 0 });
    });

    it("defaults billing_mode to prepaid and round-trips invoice mode + monthly cap", async () => {
      const account = await seedAccount("invoice@example.com");
      expect(account).toMatchObject({ billing_mode: "prepaid", monthly_cap_microusd: 0 });
      const updated = await store.updateAccount(
        account.id,
        { billing_mode: "invoice", monthly_cap_microusd: 500_000_000 },
        8_000,
      );
      expect(updated).toMatchObject({
        billing_mode: "invoice",
        monthly_cap_microusd: 500_000_000,
        updated_at: 8_000,
      });
      expect(await store.getAccountById(account.id)).toMatchObject({
        billing_mode: "invoice",
        monthly_cap_microusd: 500_000_000,
      });
      const coerced = await store.updateAccount(account.id, { billing_mode: "prepaid", monthly_cap_microusd: -1 }, 9_000);
      expect(coerced).toMatchObject({ billing_mode: "prepaid", monthly_cap_microusd: 0 });
    });

    it("lists pending invoice accounts, claims a month once, and sums inference-only debits", async () => {
      const prepaid = await seedAccount("prepaid-inv@example.com");
      const invoice = await seedAccount("invoice-run@example.com");
      const other = await seedAccount("invoice-other@example.com");
      await store.updateAccount(invoice.id, { billing_mode: "invoice" }, 8_000);
      await store.updateAccount(other.id, { billing_mode: "invoice" }, 8_000);

      expect((await store.listPendingInvoiceAccounts("2026-08")).map((a) => a.id).sort()).toEqual(
        [invoice.id, other.id].sort(),
      );
      expect((await store.listPendingInvoiceAccounts("2026-08", 1)).length).toBe(1);
      expect((await store.listPendingInvoiceAccounts("2026-08")).every((a) => a.id !== prepaid.id)).toBe(true);

      const run: InvoiceRun = {
        account_id: invoice.id,
        month_key: "2026-08",
        amount_microusd: 5_000_000,
        stripe_invoice_id: "in_aug",
        status: "issued",
        created_at: 10_000,
      };
      expect(await store.claimInvoiceMonth(run)).toBe(true);
      expect(await store.claimInvoiceMonth({ ...run, stripe_invoice_id: "in_aug_dup", created_at: 10_001 })).toBe(false);
      expect(await store.getInvoiceRun(invoice.id, "2026-08")).toMatchObject({
        account_id: invoice.id,
        month_key: "2026-08",
        amount_microusd: 5_000_000,
        stripe_invoice_id: "in_aug",
        status: "issued",
      });
      expect(await store.getInvoiceRun(invoice.id, "2026-07")).toBeNull();
      expect((await store.listPendingInvoiceAccounts("2026-08")).map((a) => a.id)).toEqual([other.id]);
      expect((await store.listPendingInvoiceAccounts("2026-07")).map((a) => a.id).sort()).toEqual(
        [invoice.id, other.id].sort(),
      );

      const monthStart = Date.UTC(2026, 7, 1);
      const monthEnd = Date.UTC(2026, 8, 1);
      const inMonth = monthStart + 86_400_000;
      await store.insertLedger({
        id: "inf-t37",
        account_id: invoice.id,
        amount_microusd: -250_000,
        reason: "inference",
        job_id: null,
        idempotency_key: "inf-t37",
        created_at: inMonth,
      });
      await store.insertLedger({
        id: "res-t37",
        account_id: invoice.id,
        amount_microusd: -900_000,
        reason: "reserve",
        job_id: null,
        idempotency_key: "res-t37",
        created_at: inMonth,
      });
      await store.insertLedger({
        id: "old-t37",
        account_id: invoice.id,
        amount_microusd: -400_000,
        reason: "inference",
        job_id: null,
        idempotency_key: "old-t37",
        created_at: monthStart - 1,
      });
      await store.insertLedger({
        id: "pack-t37",
        account_id: invoice.id,
        amount_microusd: 9_000_000,
        reason: "credit_pack",
        job_id: null,
        idempotency_key: "pack-t37",
        created_at: inMonth,
      });
      expect(await store.monthInferenceDebits(invoice.id, monthStart, monthEnd)).toBe(250_000);
      expect(await store.monthInferenceDebits(prepaid.id, monthStart, monthEnd)).toBe(0);
    });
  });

  describe("sessions", () => {
    it("creates, reads, and deletes sessions", async () => {
      const account = await seedAccount();
      const session = await store.createSession(account.id, 1_000, 60_000);
      expect(session.account_id).toBe(account.id);
      expect(session.expires_at).toBe(61_000);
      expect(await store.getSession(session.id)).toMatchObject({ id: session.id, account_id: account.id });
      await store.deleteSession(session.id);
      expect(await store.getSession(session.id)).toBeNull();
    });
  });

  describe("api keys", () => {
    it("creates, lists, finds, and revokes api keys", async () => {
      const account = await seedAccount();
      const a = await store.createApiKey(apiKeyRow({ id: "key_a", account_id: account.id, key_hash: "hash_a", prefix: "sk-neuronpool-aa" }));
      const b = await store.createApiKey(apiKeyRow({ id: "key_b", account_id: account.id, key_hash: "hash_b", prefix: "sk-neuronpool-bb", created_at: 2_000 }));
      expect(a.revoked_at).toBeNull();

      const listedIds = (await store.listApiKeys(account.id)).map((k) => k.id).sort();
      expect(listedIds).toEqual(["key_a", "key_b"]);
      expect(await store.findApiKeyByHash("hash_a")).toMatchObject({ id: "key_a" });

      expect(await store.revokeApiKey("key_a", account.id, 9_000)).toBe(true);
      expect(await store.findApiKeyByHash("hash_a")).toBeNull();
      const revoked = (await store.listApiKeys(account.id)).find((k) => k.id === "key_a");
      expect(revoked?.revoked_at).toBe(9_000);

      expect(await store.revokeApiKey("key_b", "other_account", 9_000)).toBe(false);
      expect(b.id).toBe("key_b");
    });

    it("returns false when re-revoking an already-revoked api key", async () => {
      const account = await seedAccount();
      await store.createApiKey(apiKeyRow({ id: "key_rr", account_id: account.id, key_hash: "hash_rr", prefix: "sk-neuronpool-rr" }));
      expect(await store.revokeApiKey("key_rr", account.id, 9_000)).toBe(true);
      expect(await store.revokeApiKey("key_rr", account.id, 9_500)).toBe(false);
      const row = (await store.listApiKeys(account.id)).find((k) => k.id === "key_rr");
      expect(row?.revoked_at).toBe(9_000);
    });

    it("defaults new api keys to 600 rpm / 0 tpm and round-trips them", async () => {
      const account = await seedAccount();
      await store.createApiKey(apiKeyRow({ id: "key_lim", account_id: account.id, key_hash: "hash_lim", prefix: "sk-neuronpool-lm" }));

      expect(await store.findApiKeyByHash("hash_lim")).toMatchObject({ rpm: 600, tpm: 0 });
      const listed = (await store.listApiKeys(account.id)).find((k) => k.id === "key_lim");
      expect(listed).toMatchObject({ rpm: 600, tpm: 0 });
    });

    it("persists explicit rpm/tpm and treats null as unlimited", async () => {
      const account = await seedAccount();
      await store.createApiKey(
        apiKeyRow({ id: "key_t48", account_id: account.id, key_hash: "hash_t48", prefix: "sk-neuronpool-t8", rpm: 12, tpm: 3400 }),
      );
      expect(await store.findApiKeyByHash("hash_t48")).toMatchObject({ rpm: 12, tpm: 3400 });
      const updated = await store.setApiKeyLimits("key_t48", null, null);
      expect(updated).toMatchObject({ rpm: null, tpm: null });
      expect(await store.findApiKeyByHash("hash_t48")).toMatchObject({ rpm: null, tpm: null });
      await store.createApiKey(
        apiKeyRow({ id: "key_t48u", account_id: account.id, key_hash: "hash_t48u", prefix: "sk-neuronpool-tu", rpm: null, tpm: null }),
      );
      expect(await store.findApiKeyByHash("hash_t48u")).toMatchObject({ rpm: null, tpm: null });
      expect(await store.setApiKeyLimits("missing_key", 1, 1)).toBeNull();
    });

    it("persists pool_id on api keys, defaulting to null", async () => {
      const account = await seedAccount();
      await store.createPool(poolRow({ id: "pool_key", owner_account_id: account.id }));
      await store.createApiKey(
        apiKeyRow({
          id: "key_pool",
          account_id: account.id,
          key_hash: "hash_pool",
          prefix: "sk-neuronpool-pl",
          pool_id: "pool_key",
        }),
      );
      expect(await store.findApiKeyByHash("hash_pool")).toMatchObject({ pool_id: "pool_key" });
      const listed = (await store.listApiKeys(account.id)).find((k) => k.id === "key_pool");
      expect(listed?.pool_id).toBe("pool_key");

      await store.createApiKey(
        apiKeyRow({ id: "key_nopool", account_id: account.id, key_hash: "hash_nopool", prefix: "sk-neuronpool-np" }),
      );
      expect((await store.findApiKeyByHash("hash_nopool"))?.pool_id ?? null).toBeNull();
    });

    it("persists allow_shadow on api keys, defaulting to 0", async () => {
      const account = await seedAccount();
      await store.createApiKey(
        apiKeyRow({ id: "key_ns", account_id: account.id, key_hash: "hash_ns", prefix: "sk-neuronpool-ns" }),
      );
      expect((await store.findApiKeyByHash("hash_ns"))?.allow_shadow ?? 0).toBe(0);

      await store.createApiKey(
        apiKeyRow({ id: "key_sh", account_id: account.id, key_hash: "hash_sh", prefix: "sk-neuronpool-sh", allow_shadow: 1 }),
      );
      expect(await store.findApiKeyByHash("hash_sh")).toMatchObject({ allow_shadow: 1 });
      expect((await store.listApiKeys(account.id)).find((k) => k.id === "key_sh")?.allow_shadow).toBe(1);
    });

    it("persists channel on api keys, defaulting to 'direct'", async () => {
      const account = await seedAccount();
      await store.createApiKey(
        apiKeyRow({
          id: "key_chan",
          account_id: account.id,
          key_hash: "hash_chan",
          prefix: "sk-neuronpool-ch",
          channel: "openrouter",
        }),
      );
      expect(await store.findApiKeyByHash("hash_chan")).toMatchObject({ channel: "openrouter" });
      const listed = (await store.listApiKeys(account.id)).find((k) => k.id === "key_chan");
      expect(listed?.channel).toBe("openrouter");

      await store.createApiKey(
        apiKeyRow({ id: "key_nochan", account_id: account.id, key_hash: "hash_nochan", prefix: "sk-neuronpool-nc" }),
      );
      expect((await store.findApiKeyByHash("hash_nochan"))?.channel).toBe("direct");
    });

    it("rejects an invalid channel via the CHECK constraint", async () => {
      const account = await seedAccount();
      let threw = false;
      try {
        await store.createApiKey(
          apiKeyRow({
            id: "key_badchan",
            account_id: account.id,
            key_hash: "hash_badchan",
            prefix: "sk-neuronpool-bc",
            channel: "bogus" as ApiKey["channel"],
          }),
        );
      } catch {
        threw = true;
      }
      if (backend.name === "d1") expect(threw).toBe(true);
    });

    it("persists org_id on api keys, defaulting to null", async () => {
      const account = await seedAccount();
      await store.createOrg(orgRow({ id: "org_key", slug: "org-key" }));
      await store.addOrgMember({ org_id: "org_key", account_id: account.id, role: "member", created_at: 1 });
      await store.createApiKey(
        apiKeyRow({
          id: "key_org",
          account_id: account.id,
          key_hash: "hash_org",
          prefix: "sk-neuronpool-og",
          org_id: "org_key",
        }),
      );
      expect(await store.findApiKeyByHash("hash_org")).toMatchObject({ org_id: "org_key" });
      const listed = (await store.listApiKeys(account.id)).find((k) => k.id === "key_org");
      expect(listed?.org_id).toBe("org_key");

      await store.createApiKey(
        apiKeyRow({ id: "key_noorg", account_id: account.id, key_hash: "hash_noorg", prefix: "sk-neuronpool-no" }),
      );
      expect((await store.findApiKeyByHash("hash_noorg"))?.org_id ?? null).toBeNull();
    });

    it("persists scopes on api keys, defaulting to []", async () => {
      const account = await seedAccount();
      await store.createOrg(orgRow({ id: "org_scope", slug: "org-scope" }));
      await store.addOrgMember({ org_id: "org_scope", account_id: account.id, role: "member", created_at: 1 });
      await store.createApiKey(
        apiKeyRow({
          id: "key_sc",
          account_id: account.id,
          key_hash: "hash_sc",
          prefix: "sk-neuronpool-sc",
          org_id: "org_scope",
        }),
      );
      expect((await store.findApiKeyByHash("hash_sc"))?.scopes ?? []).toEqual([]);

      await store.createApiKey(
        apiKeyRow({
          id: "key_sc2",
          account_id: account.id,
          key_hash: "hash_sc2",
          prefix: "sk-neuronpool-s2",
          org_id: "org_scope",
          scopes: ["chat", "pool:pool_1"],
        }),
      );
      expect(await store.findApiKeyByHash("hash_sc2")).toMatchObject({ scopes: ["chat", "pool:pool_1"] });
      expect((await store.listApiKeys(account.id)).find((k) => k.id === "key_sc2")?.scopes).toEqual([
        "chat",
        "pool:pool_1",
      ]);

      const updated = await store.setApiKeyScopes("key_sc", "org_scope", ["embeddings"]);
      expect(updated).toMatchObject({ id: "key_sc", scopes: ["embeddings"] });
      expect(await store.setApiKeyScopes("key_sc", "other_org", ["chat"])).toBeNull();
    });

    it("persists min_trust on api keys, defaulting to software", async () => {
      const account = await seedAccount();
      await store.createApiKey(
        apiKeyRow({ id: "key_mt", account_id: account.id, key_hash: "hash_mt", prefix: "sk-neuronpool-mt" }),
      );
      expect((await store.findApiKeyByHash("hash_mt"))?.min_trust).toBe("software");
      expect((await store.listApiKeys(account.id)).find((k) => k.id === "key_mt")?.min_trust).toBe("software");

      await store.createApiKey(
        apiKeyRow({
          id: "key_hw",
          account_id: account.id,
          key_hash: "hash_hw",
          prefix: "sk-neuronpool-hw",
          min_trust: "hardware",
        }),
      );
      expect(await store.findApiKeyByHash("hash_hw")).toMatchObject({ min_trust: "hardware" });
    });
  });

  describe("host tokens", () => {
    it("creates, lists, finds, and revokes host tokens", async () => {
      const account = await seedAccount();
      await store.createHostToken(hostTokenRow({ id: "tok_a", account_id: account.id, token_hash: "th_a", prefix: "ht-neuronpool-aa" }));
      await store.createHostToken(hostTokenRow({ id: "tok_b", account_id: account.id, token_hash: "th_b", prefix: "ht-neuronpool-bb", created_at: 2_000 }));

      const listedIds = (await store.listHostTokens(account.id)).map((t) => t.id).sort();
      expect(listedIds).toEqual(["tok_a", "tok_b"]);
      expect(await store.findHostTokenByHash("th_a")).toMatchObject({ id: "tok_a" });

      expect(await store.revokeHostToken("tok_a", account.id, 9_000)).toBe(true);
      expect(await store.findHostTokenByHash("th_a")).toBeNull();
      expect(await store.revokeHostToken("missing_token", account.id, 9_000)).toBe(false);
    });

    it("returns false when re-revoking an already-revoked host token", async () => {
      const account = await seedAccount();
      await store.createHostToken(hostTokenRow({ id: "tok_rr", account_id: account.id, token_hash: "th_rr", prefix: "ht-neuronpool-rr" }));
      expect(await store.revokeHostToken("tok_rr", account.id, 9_000)).toBe(true);
      expect(await store.revokeHostToken("tok_rr", account.id, 9_500)).toBe(false);
      const row = (await store.listHostTokens(account.id)).find((t) => t.id === "tok_rr");
      expect(row?.revoked_at).toBe(9_000);
    });
  });

  describe("hosts", () => {
    it("upserts, gets, lists, filters, and heartbeats hosts", async () => {
      const account = await seedAccount();
      const other = await seedAccount("host@example.com");
      await store.upsertHost(hostRow({ id: "host_a", account_id: account.id, hostname: "first" }));
      await store.upsertHost(hostRow({ id: "host_a", account_id: account.id, hostname: "renamed", updated_at: 2_000 }));
      await store.upsertHost(hostRow({ id: "host_b", account_id: other.id, hostname: "theirs", models_json: '["mlx"]', runner: "mlx", os: "macos" }));

      expect(await store.getHost("host_a")).toMatchObject({ hostname: "renamed" });
      expect((await store.listHosts(account.id)).map((h) => h.id)).toEqual(["host_a"]);
      expect((await store.listHosts()).map((h) => h.id).sort()).toEqual(["host_a", "host_b"]);

      const beat = await store.heartbeat("host_a", 12_345, '["llamacpp","extra"]');
      expect(beat).toMatchObject({ last_heartbeat_at: 12_345, models_json: '["llamacpp","extra"]' });
      expect(await store.heartbeat("missing", 12_345)).toBeNull();
    });

    it("defaults resident_models_json to null and heartbeats update residency", async () => {
      const account = await seedAccount();
      await store.upsertHost(hostRow({ id: "host_res", account_id: account.id, models_json: '["llamacpp"]' }));
      expect((await store.getHost("host_res"))?.resident_models_json ?? null).toBeNull();

      await store.upsertHost(
        hostRow({ id: "host_warm", account_id: account.id, models_json: '["llamacpp"]', resident_models_json: '["llamacpp"]' }),
      );
      expect(await store.getHost("host_warm")).toMatchObject({
        models_json: '["llamacpp"]',
        resident_models_json: '["llamacpp"]',
      });

      const beat = await store.heartbeat("host_warm", 20_000, '["llamacpp","extra"]', "[]");
      expect(beat).toMatchObject({
        last_heartbeat_at: 20_000,
        models_json: '["llamacpp","extra"]',
        resident_models_json: "[]",
      });

      const keep = await store.heartbeat("host_warm", 21_000, '["llamacpp"]');
      expect(keep).toMatchObject({ models_json: '["llamacpp"]', resident_models_json: "[]" });

      const reload = await store.heartbeat("host_warm", 22_000, undefined, '["llamacpp"]');
      expect(reload).toMatchObject({ models_json: '["llamacpp"]', resident_models_json: '["llamacpp"]' });
    });

    it("persists hardware_json and arch, defaulting to null", async () => {
      const account = await seedAccount();
      const hardwareJson = JSON.stringify({
        arch: "x64",
        cpu: "Intel Core i9",
        ram_gb: 32,
        gpus: [{ vendor: "nvidia", model: "NVIDIA GeForce RTX 4090", vram_gb: 24 }],
      });
      await store.upsertHost(hostRow({ id: "host_hw", account_id: account.id, hardware_json: hardwareJson, arch: "x64" }));
      expect(await store.getHost("host_hw")).toMatchObject({ hardware_json: hardwareJson, arch: "x64" });

      await store.upsertHost(hostRow({ id: "host_bare", account_id: account.id }));
      const bare = await store.getHost("host_bare");
      expect(bare?.hardware_json ?? null).toBeNull();
      expect(bare?.arch ?? null).toBeNull();
    });

    it("persists sign_pubkey and seal_pubkey, defaulting to null", async () => {
      const account = await seedAccount();
      await store.upsertHost(
        hostRow({ id: "host_keys", account_id: account.id, sign_pubkey: "c2lnbg==", seal_pubkey: "c2VhbA==" }),
      );
      expect(await store.getHost("host_keys")).toMatchObject({ sign_pubkey: "c2lnbg==", seal_pubkey: "c2VhbA==" });

      await store.upsertHost(hostRow({ id: "host_nokeys", account_id: account.id }));
      const nokeys = await store.getHost("host_nokeys");
      expect(nokeys?.sign_pubkey ?? null).toBeNull();
      expect(nokeys?.seal_pubkey ?? null).toBeNull();

      await store.upsertHost(
        hostRow({ id: "host_keys", account_id: account.id, sign_pubkey: "bmV3c2lnbg==", seal_pubkey: "bmV3c2VhbA==" }),
      );
      expect(await store.getHost("host_keys")).toMatchObject({ sign_pubkey: "c2lnbg==", seal_pubkey: "c2VhbA==" });
      await store.upsertHost(hostRow({ id: "host_nokeys", account_id: account.id, sign_pubkey: "bmV3c2lnbg==", seal_pubkey: "bmV3c2VhbA==" }));
      expect(await store.getHost("host_nokeys")).toMatchObject({ sign_pubkey: "bmV3c2lnbg==", seal_pubkey: "bmV3c2VhbA==" });
    });

    it("rotates host keys with a previous-key grace and clears them on revoke", async () => {
      const account = await seedAccount();
      await store.upsertHost(
        hostRow({ id: "host_rot", account_id: account.id, sign_pubkey: "oldsign", seal_pubkey: "oldseal" }),
      );
      expect((await store.getHost("host_rot"))?.prev_sign_pubkey ?? null).toBeNull();

      const rotated = await store.rotateHostKeys(
        "host_rot",
        { sign_pubkey: "newsign", seal_pubkey: "newseal" },
        10_000,
        24 * 60 * 60 * 1000,
      );
      expect(rotated).toMatchObject({
        sign_pubkey: "newsign",
        seal_pubkey: "newseal",
        prev_sign_pubkey: "oldsign",
        prev_seal_pubkey: "oldseal",
        prev_key_valid_until: 10_000 + 24 * 60 * 60 * 1000,
      });

      await store.upsertHost(hostRow({ id: "host_rot", account_id: account.id, hostname: "renamed", sign_pubkey: "newsign" }));
      const afterReRegister = await store.getHost("host_rot");
      expect(afterReRegister).toMatchObject({
        hostname: "renamed",
        prev_sign_pubkey: "oldsign",
        prev_key_valid_until: 10_000 + 24 * 60 * 60 * 1000,
      });

      expect(await store.rotateHostKeys("missing", { sign_pubkey: "x", seal_pubkey: "y" }, 11_000, 1)).toBeNull();

      expect(await store.revokeHost("host_rot", account.id, 12_000)).toBe(true);
      const revoked = await store.getHost("host_rot");
      expect(revoked?.prev_sign_pubkey ?? null).toBeNull();
      expect(revoked?.prev_seal_pubkey ?? null).toBeNull();
      expect(revoked?.prev_key_valid_until ?? null).toBeNull();
    });

    it("defaults trust_level to 'none' and persists an explicit tier", async () => {
      const account = await seedAccount();
      await store.upsertHost(hostRow({ id: "host_default", account_id: account.id }));
      expect((await store.getHost("host_default"))?.trust_level).toBe("none");

      await store.upsertHost(hostRow({ id: "host_sw", account_id: account.id, trust_level: "software" }));
      expect((await store.getHost("host_sw"))?.trust_level).toBe("software");

      await store.upsertHost(hostRow({ id: "host_sw", account_id: account.id, trust_level: "none" }));
      expect((await store.getHost("host_sw"))?.trust_level).toBe("none");
    });

    it("defaults sell_idle to 0 and persists an explicit opt-in", async () => {
      const account = await seedAccount();
      await store.upsertHost({ ...hostRow({ id: "host_idle_default", account_id: account.id }), sell_idle: undefined });
      expect((await store.getHost("host_idle_default"))?.sell_idle ?? 0).toBe(0);

      await store.upsertHost(hostRow({ id: "host_idle_on", account_id: account.id, sell_idle: 1 }));
      expect((await store.getHost("host_idle_on"))?.sell_idle).toBe(1);
      expect((await store.listHosts(account.id)).find((h) => h.id === "host_idle_on")?.sell_idle).toBe(1);

      await store.upsertHost(hostRow({ id: "host_idle_on", account_id: account.id, sell_idle: 0 }));
      expect((await store.getHost("host_idle_on"))?.sell_idle).toBe(0);
    });

    it("defaults org_id to null and preserves an assigned org across a re-register", async () => {
      const account = await seedAccount();
      await store.createOrg(orgRow({ id: "org_host", slug: "org-host" }));

      await store.upsertHost(hostRow({ id: "host_noorg", account_id: account.id }));
      expect((await store.getHost("host_noorg"))?.org_id ?? null).toBeNull();

      await store.upsertHost(hostRow({ id: "host_org", account_id: account.id, org_id: "org_host" }));
      expect((await store.getHost("host_org"))?.org_id).toBe("org_host");

      await store.upsertHost(hostRow({ id: "host_org", account_id: account.id, hostname: "renamed" }));
      const afterReRegister = await store.getHost("host_org");
      expect(afterReRegister?.hostname).toBe("renamed");
      expect(afterReRegister?.org_id).toBe("org_host");
    });

    it("round-trips EDR columns: device id updates on re-register, score is verification-only", async () => {
      const account = await seedAccount();

      await store.upsertHost(hostRow({ id: "host_edr_default", account_id: account.id }));
      const fresh = await store.getHost("host_edr_default");
      expect(fresh?.edr_provider ?? null).toBeNull();
      expect(fresh?.edr_device_id ?? null).toBeNull();
      expect(fresh?.edr_score ?? null).toBeNull();
      expect(fresh?.edr_verified_at ?? null).toBeNull();

      await store.upsertHost(
        hostRow({ id: "host_edr", account_id: account.id, edr_provider: "falcon", edr_device_id: "aid-123" }),
      );
      expect(await store.getHost("host_edr")).toMatchObject({ edr_provider: "falcon", edr_device_id: "aid-123" });

      const verified = await store.updateHostEdr(
        "host_edr",
        { edr_score: 82, edr_verified_at: 5_000, trust_level: "edr" },
        5_000,
      );
      expect(verified).toMatchObject({ edr_score: 82, edr_verified_at: 5_000, trust_level: "edr", updated_at: 5_000 });

      await store.upsertHost(
        hostRow({ id: "host_edr", account_id: account.id, hostname: "renamed", edr_provider: "falcon", edr_device_id: "aid-456" }),
      );
      const afterReRegister = await store.getHost("host_edr");
      expect(afterReRegister).toMatchObject({ hostname: "renamed", edr_device_id: "aid-456", edr_score: 82, edr_verified_at: 5_000 });

      const demoted = await store.updateHostEdr("host_edr", { edr_verified_at: null, trust_level: "software" }, 6_000);
      expect(demoted).toMatchObject({ trust_level: "software", edr_verified_at: null, edr_score: 82 });

      expect(await store.updateHostEdr("missing", { edr_score: 1 }, 7_000)).toBeNull();
    });

    it("filters hosts by minimum trust tier via listHostsMeetingTrust", async () => {
      const account = await seedAccount();
      await store.createOrg(orgRow({ id: "org_trust", slug: "org-trust" }));
      await store.upsertHost(hostRow({ id: "h_none", account_id: account.id, trust_level: "none" }));
      await store.upsertHost(hostRow({ id: "h_sw", account_id: account.id, trust_level: "software" }));
      await store.upsertHost(hostRow({ id: "h_edr", account_id: account.id, trust_level: "edr", org_id: "org_trust" }));

      const atLeastSoftware = (await store.listHostsMeetingTrust("software")).map((h) => h.id).sort();
      expect(atLeastSoftware).toEqual(["h_edr", "h_sw"]);

      const atLeastEdr = (await store.listHostsMeetingTrust("edr")).map((h) => h.id);
      expect(atLeastEdr).toEqual(["h_edr"]);

      const orgEdrHosts = (await store.listHostsMeetingTrust("edr", { orgId: "org_trust" })).map((h) => h.id);
      expect(orgEdrHosts).toEqual(["h_edr"]);
      expect(await store.listHostsMeetingTrust("software", { orgId: "org_trust" })).toHaveLength(1);
    });

    it("defaults max_concurrency to 1 and persists an explicit cap", async () => {
      const account = await seedAccount();
      await store.upsertHost(hostRow({ id: "host_cc_default", account_id: account.id }));
      expect((await store.getHost("host_cc_default"))?.max_concurrency ?? 1).toBe(1);

      await store.upsertHost(hostRow({ id: "host_cc_on", account_id: account.id, max_concurrency: 4 }));
      expect((await store.getHost("host_cc_on"))?.max_concurrency).toBe(4);
      expect((await store.listHosts(account.id)).find((h) => h.id === "host_cc_on")?.max_concurrency).toBe(4);

      await store.upsertHost(hostRow({ id: "host_cc_on", account_id: account.id, max_concurrency: 2 }));
      expect((await store.getHost("host_cc_on"))?.max_concurrency).toBe(2);
    });

    it("defaults reputation fields and patches them via updateHostReputation", async () => {
      const account = await seedAccount();
      await store.upsertHost(hostRow({ id: "host_rep", account_id: account.id }));
      const fresh = await store.getHost("host_rep");
      expect(fresh).toMatchObject({ reputation: 50, probation: 1, quarantined: 0, canary_passes: 0, success_count: 0 });

      const patched = await store.updateHostReputation(
        "host_rep",
        { reputation: 85, probation: 0, canary_passes: 20 },
        2_000,
      );
      expect(patched).toMatchObject({ reputation: 85, probation: 0, quarantined: 0, canary_passes: 20, updated_at: 2_000 });

      const quarantined = await store.updateHostReputation("host_rep", { quarantined: 1 }, 3_000);
      expect(quarantined).toMatchObject({ reputation: 85, probation: 0, quarantined: 1, canary_passes: 20 });

      await store.upsertHost(hostRow({ id: "host_rep", account_id: account.id, hostname: "renamed" }));
      expect(await store.getHost("host_rep")).toMatchObject({ hostname: "renamed", reputation: 85, quarantined: 1, probation: 0 });

      expect(await store.updateHostReputation("missing", { reputation: 10 }, 4_000)).toBeNull();
    });

    it("defaults revoked_at to null and revokes a host (owner-gated, marks offline)", async () => {
      const account = await seedAccount();
      const other = await seedAccount("other-host@example.com");
      await store.upsertHost(hostRow({ id: "host_rev", account_id: account.id, last_heartbeat_at: 10_000 }));

      expect((await store.getHost("host_rev"))?.revoked_at ?? null).toBeNull();

      expect(await store.revokeHost("host_rev", other.id, 9_000)).toBe(false);
      expect(await store.revokeHost("missing_host", account.id, 9_000)).toBe(false);
      expect((await store.getHost("host_rev"))?.revoked_at ?? null).toBeNull();

      expect(await store.revokeHost("host_rev", account.id, 9_000)).toBe(true);
      const revoked = await store.getHost("host_rev");
      expect(revoked?.revoked_at).toBe(9_000);
      expect(revoked?.last_heartbeat_at ?? null).toBeNull();

      await store.upsertHost(hostRow({ id: "host_rev", account_id: account.id, hostname: "reregistered", last_heartbeat_at: 20_000 }));
      const afterReRegister = await store.getHost("host_rev");
      expect(afterReRegister).toEqual(revoked);
    });

    it("returns false when re-revoking an already-revoked host", async () => {
      const account = await seedAccount();
      await store.upsertHost(hostRow({ id: "host_rr", account_id: account.id }));
      expect(await store.revokeHost("host_rr", account.id, 9_000)).toBe(true);
      expect(await store.revokeHost("host_rr", account.id, 9_500)).toBe(false);
      expect((await store.getHost("host_rr"))?.revoked_at).toBe(9_000);
    });

    it("does not lease jobs to a revoked host", async () => {
      const account = await seedAccount();
      await store.upsertHost(hostRow({ id: "host_lease_rev", account_id: account.id, last_heartbeat_at: 10_000 }));
      await store.createJob(jobRow({ id: "job_rev", buyer_account_id: account.id, model: "llamacpp" }));

      await store.revokeHost("host_lease_rev", account.id, 10_500);
      expect(await store.leaseNextJob("host_lease_rev", 11_000, LEASE_MS, OFFLINE_AFTER_MS)).toBeNull();
    });
  });

  describe("host org tag on re-register", () => {
    it("tags an existing host from a row carrying org_id and never clears a tag with null", async () => {
      const account = await seedAccount();
      await store.createOrg(orgRow({ id: "org_tag_a", slug: "org-tag-a" }));
      await store.createOrg(orgRow({ id: "org_tag_b", slug: "org-tag-b" }));
      await store.upsertHost(hostRow({ id: "host_tag", account_id: account.id }));
      expect((await store.getHost("host_tag"))?.org_id ?? null).toBeNull();

      await store.upsertHost(hostRow({ id: "host_tag", account_id: account.id, org_id: "org_tag_a", updated_at: 2_000 }));
      expect(await store.getHost("host_tag")).toMatchObject({ org_id: "org_tag_a", updated_at: 2_000 });

      await store.upsertHost(hostRow({ id: "host_tag", account_id: account.id, org_id: null, updated_at: 3_000 }));
      expect(await store.getHost("host_tag")).toMatchObject({ org_id: "org_tag_a", updated_at: 3_000 });
      await store.upsertHost(hostRow({ id: "host_tag", account_id: account.id, updated_at: 4_000 }));
      expect(await store.getHost("host_tag")).toMatchObject({ org_id: "org_tag_a", updated_at: 4_000 });

      await store.upsertHost(hostRow({ id: "host_tag", account_id: account.id, org_id: "org_tag_b", updated_at: 5_000 }));
      expect(await store.getHost("host_tag")).toMatchObject({ org_id: "org_tag_b", updated_at: 5_000 });

      const other = await seedAccount("other-tag@example.com");
      await store.upsertHost(hostRow({ id: "host_tag", account_id: other.id, org_id: "org_tag_a", updated_at: 6_000 }));
      expect(await store.getHost("host_tag")).toMatchObject({ account_id: account.id, org_id: "org_tag_b", updated_at: 5_000 });
    });
  });

  describe("blessed builds", () => {
    it("upserts, gets, lists, and revokes blessed builds", async () => {
      const a = await store.upsertBlessedBuild(blessedBuildRow({ sha256: "a".repeat(64), released_at: 1_000 }));
      expect(a).toMatchObject({ sha256: "a".repeat(64), version: "0.2.0", platform: "linux-x64", revoked_at: null });
      await store.upsertBlessedBuild(
        blessedBuildRow({ sha256: "b".repeat(64), platform: "darwin-arm64", released_at: 2_000 }),
      );

      expect(await store.getBlessedBuild("a".repeat(64))).toMatchObject({ platform: "linux-x64" });
      expect(await store.getBlessedBuild("missing")).toBeNull();

      expect((await store.listBlessedBuilds()).map((b) => b.sha256)).toEqual(["b".repeat(64), "a".repeat(64)]);

      expect(await store.revokeBlessedBuild("a".repeat(64), 5_000)).toBe(true);
      expect((await store.getBlessedBuild("a".repeat(64)))?.revoked_at).toBe(5_000);
      expect(await store.revokeBlessedBuild("a".repeat(64), 6_000)).toBe(false);
      expect(await store.revokeBlessedBuild("missing", 6_000)).toBe(false);

      await store.upsertBlessedBuild(blessedBuildRow({ sha256: "a".repeat(64), version: "0.3.0", released_at: 7_000 }));
      expect(await store.getBlessedBuild("a".repeat(64))).toMatchObject({ version: "0.3.0", revoked_at: null });
    });

    it("records and lists release manifests keyed by version", async () => {
      await store.recordReleaseManifest({
        version: "0.2.0",
        manifest_json: '{"version":"0.2.0"}',
        signature: "sig-a",
        ingested_at: 1_000,
      });
      await store.recordReleaseManifest({
        version: "0.3.0",
        manifest_json: '{"version":"0.3.0"}',
        signature: "sig-b",
        ingested_at: 2_000,
      });

      expect(await store.getReleaseManifest("0.2.0")).toMatchObject({ signature: "sig-a" });
      expect(await store.getReleaseManifest("missing")).toBeNull();
      expect((await store.listReleaseManifests()).map((m) => m.version)).toEqual(["0.3.0", "0.2.0"]);

      await store.recordReleaseManifest({
        version: "0.2.0",
        manifest_json: '{"version":"0.2.0","builds":[]}',
        signature: "sig-a2",
        ingested_at: 3_000,
      });
      expect(await store.getReleaseManifest("0.2.0")).toMatchObject({ signature: "sig-a2", ingested_at: 3_000 });
    });
  });

  describe("host challenges", () => {
    async function seedHost(id = "host_c", accountEmail = "chal@example.com") {
      const account = await seedAccount(accountEmail);
      await store.upsertHost(hostRow({ id, account_id: account.id }));
      return id;
    }

    it("creates and reads a challenge, defaulting answered_at/ok to null", async () => {
      const hostId = await seedHost();
      const created = await store.createHostChallenge(hostChallengeRow({ id: "chal_a", host_id: hostId }));
      expect(created).toMatchObject({ id: "chal_a", nonce: "nonce-1", answered_at: null, ok: null });
      expect(await store.getHostChallenge("chal_a")).toMatchObject({ id: "chal_a", host_id: hostId });
      expect(await store.getHostChallenge("missing")).toBeNull();
    });

    it("returns the newest challenge per host", async () => {
      const hostId = await seedHost();
      expect(await store.getLatestHostChallenge(hostId)).toBeNull();
      await store.createHostChallenge(hostChallengeRow({ id: "chal_old", host_id: hostId, issued_at: 1_000 }));
      await store.createHostChallenge(hostChallengeRow({ id: "chal_new", host_id: hostId, nonce: "nonce-2", issued_at: 2_000 }));
      expect(await store.getLatestHostChallenge(hostId)).toMatchObject({ id: "chal_new", nonce: "nonce-2" });
    });

    it("records an answer exactly once", async () => {
      const hostId = await seedHost();
      await store.createHostChallenge(hostChallengeRow({ id: "chal_ans", host_id: hostId }));

      const answered = await store.answerHostChallenge("chal_ans", 4_000, true);
      expect(answered).toMatchObject({ answered_at: 4_000, ok: 1 });
      expect(await store.getHostChallenge("chal_ans")).toMatchObject({ answered_at: 4_000, ok: 1 });

      expect(await store.answerHostChallenge("chal_ans", 5_000, false)).toBeNull();
      expect(await store.getHostChallenge("chal_ans")).toMatchObject({ answered_at: 4_000, ok: 1 });
      expect(await store.answerHostChallenge("missing", 5_000, true)).toBeNull();
    });

    it("stores a failed answer as ok=0", async () => {
      const hostId = await seedHost();
      await store.createHostChallenge(hostChallengeRow({ id: "chal_fail", host_id: hostId }));
      expect(await store.answerHostChallenge("chal_fail", 4_000, false)).toMatchObject({ ok: 0 });
    });

    it("lists recent challenges newest-first", async () => {
      const hostId = await seedHost("host_recent", "chal-recent@example.com");
      await store.createHostChallenge(hostChallengeRow({ id: "chal_old", host_id: hostId, issued_at: 1_000 }));
      await store.createHostChallenge(
        hostChallengeRow({ id: "chal_mid", host_id: hostId, nonce: "n2", issued_at: 2_000 }),
      );
      await store.createHostChallenge(
        hostChallengeRow({ id: "chal_new", host_id: hostId, nonce: "n3", issued_at: 3_000 }),
      );
      const listed = await store.listRecentHostChallenges(hostId, 2);
      expect(listed.map((c) => c.id)).toEqual(["chal_new", "chal_mid"]);
      expect(await store.listRecentHostChallenges("missing")).toEqual([]);
    });
  });

  describe("jobs", () => {
    it("creates, gets, and updates jobs", async () => {
      const account = await seedAccount();
      await store.createJob(jobRow({ id: "job_a", buyer_account_id: account.id }));
      expect(await store.getJob("job_a")).toMatchObject({ id: "job_a", status: "queued", pool_id: null, billable: 1 });

      const updated = await store.updateJob("job_a", { status: "running" }, 3_000);
      expect(updated).toMatchObject({ status: "running", updated_at: 3_000 });
      expect(await store.getJob("job_a")).toMatchObject({ status: "running" });

      expect(await store.getJob("missing")).toBeNull();
      expect(await store.updateJob("missing", { status: "failed" }, 3_000)).toBeNull();
    });

    it("listJobsByIds returns known jobs and omits unknown ids", async () => {
      const account = await seedAccount();
      await store.createJob(jobRow({ id: "job_known_a", buyer_account_id: account.id, status: "completed", gross_microusd: 250 }));
      await store.createJob(jobRow({ id: "job_known_b", buyer_account_id: account.id, status: "queued", gross_microusd: null }));
      const ids = Array.from({ length: 10_000 }, (_, i) => `missing_${i}`);
      ids[0] = "job_known_a";
      ids[9_999] = "job_known_b";
      ids[1] = "job_known_a";
      const found = await store.listJobsByIds(ids);
      expect(found.map((j) => j.id).sort()).toEqual(["job_known_a", "job_known_b"]);
      expect(found.find((j) => j.id === "job_known_a")).toMatchObject({ gross_microusd: 250, status: "completed" });
    });

    it("requeues expired leases via expireStaleJobs", async () => {
      const account = await seedAccount();
      await store.upsertHost(hostRow({ id: "host_a", account_id: account.id }));
      await store.createJob(
        jobRow({ id: "job_stale", buyer_account_id: account.id, host_id: "host_a", status: "leased", lease_expires_at: 1_000 }),
      );
      await store.createJob(
        jobRow({ id: "job_fresh", buyer_account_id: account.id, host_id: "host_a", status: "running", lease_expires_at: 9_999_999 }),
      );

      expect(await store.expireStaleJobs(5_000)).toBe(1);
      expect(await store.getJob("job_stale")).toMatchObject({ status: "queued", host_id: null, lease_expires_at: null });
      expect(await store.getJob("job_fresh")).toMatchObject({ status: "running" });
    });

    it("renews a live host's leases but never a lapsed one, fails only open jobs, and lists old open jobs", async () => {
      const account = await seedAccount();
      await store.upsertHost(hostRow({ id: "host_a", account_id: account.id }));
      await store.createJob(jobRow({ id: "j_leased", buyer_account_id: account.id, host_id: "host_a", status: "leased", lease_expires_at: 9_000, created_at: 100 }));
      await store.createJob(jobRow({ id: "j_running", buyer_account_id: account.id, host_id: "host_a", status: "running", lease_expires_at: 9_000, created_at: 200 }));
      await store.createJob(jobRow({ id: "j_done", buyer_account_id: account.id, host_id: "host_a", status: "completed", lease_expires_at: 2_000, created_at: 300 }));
      await store.createJob(jobRow({ id: "j_queued", buyer_account_id: account.id, status: "queued", created_at: 400 }));
      await store.createJob(jobRow({ id: "j_edge", buyer_account_id: account.id, host_id: "host_a", status: "leased", lease_expires_at: 5_000, created_at: 500 }));
      await store.createJob(jobRow({ id: "j_lapsed", buyer_account_id: account.id, host_id: "host_a", status: "leased", lease_expires_at: 4_999, created_at: 600 }));

      expect(await store.renewHostLeases("host_a", 5_000, 60_000)).toBe(3);
      expect(await store.getJob("j_leased")).toMatchObject({ lease_expires_at: 65_000 });
      expect(await store.getJob("j_running")).toMatchObject({ lease_expires_at: 65_000 });
      expect(await store.getJob("j_edge")).toMatchObject({ lease_expires_at: 65_000 });
      expect(await store.getJob("j_lapsed")).toMatchObject({ status: "leased", host_id: "host_a", lease_expires_at: 4_999, updated_at: 1_000 });
      expect(await store.getJob("j_done")).toMatchObject({ lease_expires_at: 2_000 });

      expect(await store.failJobIfOpen("j_queued", "abandoned", 6_000)).toMatchObject({ status: "failed", error: "abandoned" });
      expect(await store.failJobIfOpen("j_queued", "again", 7_000)).toBeNull();
      expect(await store.failJobIfOpen("j_done", "nope", 7_000)).toBeNull();
      expect(await store.getJob("j_done")).toMatchObject({ status: "completed" });
    });

    it("purges job bodies, then finished rows, per the retention schedule", async () => {
      const account = await seedAccount();
      await store.createJob(jobRow({ id: "p_old", buyer_account_id: account.id, status: "completed", created_at: 100, result_json: "{}" }));
      await store.createJob(jobRow({ id: "p_mid", buyer_account_id: account.id, status: "failed", created_at: 500, result_json: "{}" }));
      await store.createJob(jobRow({ id: "p_open", buyer_account_id: account.id, status: "queued", created_at: 100 }));
      await store.createJob(jobRow({ id: "p_new", buyer_account_id: account.id, status: "completed", created_at: 900 }));

      expect(await store.purgeJobs(800, 200, 50)).toEqual({ scrubbed: 1, deleted: 1, more: false });
      expect(await store.getJob("p_old")).toBeNull();
      expect(await store.getJob("p_mid")).toMatchObject({ request_json: '{"purged":true}', result_json: null });
      expect(await store.getJob("p_open")).toMatchObject({ status: "queued" });
      expect((await store.getJob("p_new"))?.request_json).not.toBe('{"purged":true}');
      expect(await store.purgeJobs(800, 200, 50)).toEqual({ scrubbed: 0, deleted: 0, more: false });
    });

    it("finds the monthly invoice run by its Stripe invoice id", async () => {
      const account = await seedAccount();
      await store.claimInvoiceMonth({
        account_id: account.id,
        month_key: "2026-08",
        amount_microusd: 1_000,
        stripe_invoice_id: "in_run_1",
        status: "issued",
        created_at: 1,
      });
      expect(await store.getInvoiceRunByStripeId("in_run_1")).toMatchObject({ account_id: account.id, month_key: "2026-08" });
      expect(await store.getInvoiceRunByStripeId("in_missing")).toBeNull();
    });

    it("lists an account's jobs since a cutoff, newest first, capped by limit and scoped by account", async () => {
      const account = await seedAccount();
      const other = await seedAccount("other@example.com");
      await store.createJob(jobRow({ id: "j_old", buyer_account_id: account.id, created_at: 1_000 }));
      await store.createJob(jobRow({ id: "j_mid", buyer_account_id: account.id, created_at: 5_000 }));
      await store.createJob(jobRow({ id: "j_new", buyer_account_id: account.id, created_at: 9_000 }));
      await store.createJob(jobRow({ id: "j_other", buyer_account_id: other.id, created_at: 9_000 }));

      expect((await store.listJobsForAccount(account.id, 5_000, 10)).map((j) => j.id)).toEqual(["j_new", "j_mid"]);
      expect((await store.listJobsForAccount(account.id, 0, 2)).map((j) => j.id)).toEqual(["j_new", "j_mid"]);
      expect((await store.listJobsForAccount(account.id, 0, 10)).map((j) => j.id)).toEqual(["j_new", "j_mid", "j_old"]);
      expect((await store.listJobsForAccount(account.id, 0, 10)).some((j) => j.id === "j_other")).toBe(false);
      expect(await store.listJobsForAccount(account.id, 10_000, 10)).toEqual([]);
    });

    it("aggregates settled usage over a window, ignoring unsettled jobs and other accounts", async () => {
      const account = await seedAccount();
      const other = await seedAccount("other2@example.com");
      await store.createJob(
        jobRow({ id: "u_done1", buyer_account_id: account.id, status: "completed", created_at: 5_000, prompt_tokens: 10, completion_tokens: 20, gross_microusd: 500 }),
      );
      await store.createJob(
        jobRow({ id: "u_done2", buyer_account_id: account.id, status: "completed", created_at: 6_000, prompt_tokens: 5, completion_tokens: 7, gross_microusd: 250 }),
      );
      await store.createJob(
        jobRow({ id: "u_old", buyer_account_id: account.id, status: "completed", created_at: 1_000, prompt_tokens: 99, completion_tokens: 99, gross_microusd: 9_999 }),
      );
      await store.createJob(jobRow({ id: "u_queued", buyer_account_id: account.id, status: "queued", created_at: 7_000 }));
      await store.createJob(
        jobRow({ id: "u_other", buyer_account_id: other.id, status: "completed", created_at: 6_000, prompt_tokens: 1_000, completion_tokens: 1_000, gross_microusd: 1_000 }),
      );

      expect(await store.usageForAccount(account.id, 5_000)).toEqual({
        jobs: 2,
        prompt_tokens: 15,
        completion_tokens: 27,
        spend_microusd: 750,
      });
      expect(await store.usageForAccount(account.id, 100_000)).toEqual({
        jobs: 0,
        prompt_tokens: 0,
        completion_tokens: 0,
        spend_microusd: 0,
      });
    });

    it("summarises jobs served by the account's hosts and the host pay earned", async () => {
      const hostOwner = await seedAccount("serves@example.com");
      const buyer = await seedAccount("buys@example.com");
      const stranger = await seedAccount("stranger-host@example.com");
      await store.upsertHost(hostRow({ id: "he_host", account_id: hostOwner.id }));
      await store.upsertHost(hostRow({ id: "he_other", account_id: stranger.id }));
      const served = (id: string, host: string, at: number, extra: Partial<Job> = {}) =>
        store.createJob(
          jobRow({ id, buyer_account_id: buyer.id, host_id: host, status: "completed", created_at: at - 10, updated_at: at, completed_at: at, prompt_tokens: 3, completion_tokens: 4, gross_microusd: 1_000, ...extra }),
        );
      await served("he_paid", "he_host", 5_000);
      await served("he_pool", "he_host", 6_000, { pool_id: null, billable: 0, gross_microusd: 0 });
      await served("he_old", "he_host", 1_000);
      await served("he_theirs", "he_other", 5_500);
      await store.createJob(jobRow({ id: "he_bought", buyer_account_id: hostOwner.id, status: "completed", created_at: 5_500, completed_at: 5_600, gross_microusd: 9_999 }));
      await store.insertLedger({ id: "he_l1", account_id: hostOwner.id, amount_microusd: 800, reason: "host_earn_held", job_id: "he_paid", idempotency_key: "he-l1", created_at: 5_001 });
      await store.insertLedger({ id: "he_l0", account_id: hostOwner.id, amount_microusd: 800, reason: "host_earn_held", job_id: "he_old", idempotency_key: "he-l0", created_at: 1_001 });

      const summary = await store.hostEarningsForAccount(hostOwner.id, 4_000, 10);
      expect(summary.totals).toEqual({ jobs: 2, total_tokens: 14, earned_microusd: 800 });
      expect(summary.jobs.map((j) => [j.id, j.earned_microusd])).toEqual([
        ["he_pool", 0],
        ["he_paid", 800],
      ]);
      expect(summary.jobs[1]).toMatchObject({ host_id: "he_host", model: jobRow().model, completed_at: 5_000, total_tokens: 7 });
      expect((await store.hostEarningsForAccount(hostOwner.id, 4_000, 1)).jobs.map((j) => j.id)).toEqual(["he_pool"]);
      expect((await store.hostEarningsForAccount(buyer.id, 0, 10)).totals).toEqual({ jobs: 0, total_tokens: 0, earned_microusd: 0 });
    });

    it("counts completed vs failed jobs per model within the window", async () => {
      const account = await seedAccount();
      await store.createJob(
        jobRow({ id: "r_ok", buyer_account_id: account.id, model: "llamacpp", status: "completed", created_at: 5_000 }),
      );
      await store.createJob(
        jobRow({ id: "r_fail", buyer_account_id: account.id, model: "llamacpp", status: "failed", created_at: 6_000 }),
      );
      await store.createJob(
        jobRow({ id: "r_other", buyer_account_id: account.id, model: "gpt-oss-20b", status: "completed", created_at: 7_000 }),
      );
      await store.createJob(
        jobRow({ id: "r_old", buyer_account_id: account.id, model: "llamacpp", status: "completed", created_at: 1_000 }),
      );
      await store.createJob(
        jobRow({ id: "r_queued", buyer_account_id: account.id, model: "llamacpp", status: "queued", created_at: 8_000 }),
      );
      await store.createJob(
        jobRow({ id: "r_expired", buyer_account_id: account.id, model: "llamacpp", status: "expired", created_at: 8_000 }),
      );

      const rows = await store.reliabilityByModel(5_000);
      expect(rows).toEqual([
        { model: "gpt-oss-20b", completed: 1, failed: 0 },
        { model: "llamacpp", completed: 1, failed: 1 },
      ]);

      expect(await store.reliabilityByModel(100_000)).toEqual([]);
    });

    it("returns the middle and slow answer times of network questions, per model and in all", async () => {
      const account = await seedAccount();
      await store.createJob(
        jobRow({ id: "l_slow", buyer_account_id: account.id, model: "llamacpp", status: "completed", created_at: 5_000, completed_at: 5_300 }),
      );
      await store.createJob(
        jobRow({ id: "l_fast", buyer_account_id: account.id, model: "llamacpp", status: "completed", created_at: 6_000, completed_at: 6_100 }),
      );
      await store.createJob(
        jobRow({ id: "g_ok", buyer_account_id: account.id, model: "gpt-oss-20b", status: "completed", created_at: 7_000, completed_at: 7_200 }),
      );
      await store.createJob(
        jobRow({ id: "l_old", buyer_account_id: account.id, model: "llamacpp", status: "completed", created_at: 1_000, completed_at: 1_050 }),
      );
      await store.createJob(
        jobRow({ id: "l_fail", buyer_account_id: account.id, model: "llamacpp", status: "failed", created_at: 8_000, completed_at: 8_500 }),
      );
      await store.createJob(
        jobRow({ id: "l_nocompleted", buyer_account_id: account.id, model: "llamacpp", status: "completed", created_at: 8_000, completed_at: null }),
      );

      await store.createJob(
        jobRow({ id: "l_pool", buyer_account_id: account.id, model: "llamacpp", status: "completed", billable: 0, created_at: 6_000, completed_at: 6_900 }),
      );

      expect(await store.latencyByModel(5_000)).toEqual([
        { model: null, samples: 3, p50_ms: 200, p95_ms: 300 },
        { model: "gpt-oss-20b", samples: 1, p50_ms: 200, p95_ms: 200 },
        { model: "llamacpp", samples: 2, p50_ms: 100, p95_ms: 300 },
      ]);

      expect(await store.latencyByModel(100_000)).toEqual([]);
    });

    it("persists pool_id and billable on a free pool job", async () => {
      const account = await seedAccount();
      await store.createPool(poolRow({ id: "pool_j", owner_account_id: account.id }));
      await store.createJob(
        jobRow({ id: "job_free", buyer_account_id: account.id, pool_id: "pool_j", billable: 0 }),
      );
      expect(await store.getJob("job_free")).toMatchObject({ pool_id: "pool_j", billable: 0 });
    });
  });

  describe("pool usage", () => {
    it("inserts usage rows and lists a pool's rows since a cutoff, newest first", async () => {
      const owner = await seedAccount("usage@example.com");
      await store.createPool(poolRow({ id: "pool_u", owner_account_id: owner.id }));
      await store.createPool(poolRow({ id: "pool_other", owner_account_id: owner.id }));
      await store.upsertHost(hostRow({ id: "host_u", account_id: owner.id }));

      const base: PoolUsage = {
        id: "u1",
        pool_id: "pool_u",
        account_id: owner.id,
        host_id: "host_u",
        model: "neuronpool-tiny-chat",
        prompt_tokens: 10,
        completion_tokens: 20,
        created_at: 1_000,
      };
      expect(await store.insertPoolUsage(base)).toMatchObject({ id: "u1", prompt_tokens: 10, completion_tokens: 20 });
      await store.insertPoolUsage({ ...base, id: "u2", prompt_tokens: 5, completion_tokens: 7, created_at: 3_000 });
      await store.insertPoolUsage({ ...base, id: "u_old", created_at: 500 });
      await store.insertPoolUsage({ ...base, id: "u_other", pool_id: "pool_other", created_at: 3_000 });

      const since = await store.listPoolUsage("pool_u", 1_000);
      expect(since.map((u) => u.id)).toEqual(["u2", "u1"]);
      expect(await store.listPoolUsage("pool_u", 0)).toHaveLength(3);
      expect(await store.listPoolUsage("pool_missing", 0)).toEqual([]);
    });
  });

  describe("pool fair-use quotas", () => {
    it("defaults quota columns and persists explicit caps", async () => {
      const owner = await seedAccount("quota-cols@example.com");
      const created = await store.createPool(poolRow({ id: "pool_qd", owner_account_id: owner.id }));
      expect(created.daily_token_quota).toBe(1_000_000);
      expect(created.member_daily_tokens).toBe(2_000_000);
      expect(created.max_concurrency).toBe(4);
      expect(await store.getPool("pool_qd")).toMatchObject({
        daily_token_quota: 1_000_000,
        member_daily_tokens: 2_000_000,
        max_concurrency: 4,
      });

      const patched = await store.updatePool(
        "pool_qd",
        { daily_token_quota: 10_000, member_daily_tokens: 1_000, max_concurrency: 2 },
        5_000,
      );
      expect(patched).toMatchObject({ daily_token_quota: 10_000, member_daily_tokens: 1_000, max_concurrency: 2 });
    });

    it("increments per-pool and per-member daily tokens and isolates UTC days", async () => {
      const owner = await seedAccount("quota-tok@example.com");
      const other = await seedAccount("quota-other@example.com");
      await store.createPool(poolRow({ id: "pool_qt", owner_account_id: owner.id }));
      const day = Date.UTC(2026, 8, 3);
      const next = Date.UTC(2026, 8, 4);

      expect(await store.getPoolDailyTokens("pool_qt", day)).toBe(0);
      expect(await store.addPoolDailyTokens("pool_qt", day, 10)).toBe(10);
      expect(await store.addPoolDailyTokens("pool_qt", day, 5)).toBe(15);
      expect(await store.addPoolDailyTokens("pool_qt", next, 3)).toBe(3);
      expect(await store.getPoolDailyTokens("pool_qt", day)).toBe(15);

      expect(await store.addPoolMemberDailyTokens("pool_qt", owner.id, day, 7)).toBe(7);
      expect(await store.addPoolMemberDailyTokens("pool_qt", owner.id, day, 1)).toBe(8);
      expect(await store.addPoolMemberDailyTokens("pool_qt", other.id, day, 2)).toBe(2);
      expect(await store.getPoolMemberDailyTokens("pool_qt", owner.id, day)).toBe(8);
      expect(await store.getPoolMemberDailyTokens("pool_qt", other.id, day)).toBe(2);
      expect(await store.getPoolMemberDailyTokens("pool_qt", owner.id, next)).toBe(0);

      expect(await store.getPoolDailyTokens("pool_qt", day)).toEqual(15);
      expect(typeof (await store.getPoolDailyTokens("pool_qt", day))).toBe("number");

      expect(await store.addPoolDailyTokens("pool_qt", day, -6)).toBe(9);
      expect(await store.addPoolDailyTokens("pool_qt", day, -100)).toBe(0);
      expect(await store.addPoolMemberDailyTokens("pool_qt", owner.id, day, -3)).toBe(5);
      expect(await store.addPoolMemberDailyTokens("pool_qt", owner.id, day, -100)).toBe(0);
    });

    it("counts in-flight pool jobs and ignores completed/failed/other pools", async () => {
      const owner = await seedAccount("quota-cc@example.com");
      await store.createPool(poolRow({ id: "pool_qc", owner_account_id: owner.id }));
      await store.createPool(poolRow({ id: "pool_other_cc", owner_account_id: owner.id }));
      await store.createJob(jobRow({ id: "q1", buyer_account_id: owner.id, pool_id: "pool_qc", status: "queued" }));
      await store.createJob(jobRow({ id: "q2", buyer_account_id: owner.id, pool_id: "pool_qc", status: "leased" }));
      await store.createJob(jobRow({ id: "q3", buyer_account_id: owner.id, pool_id: "pool_qc", status: "running" }));
      await store.createJob(jobRow({ id: "q_done", buyer_account_id: owner.id, pool_id: "pool_qc", status: "completed" }));
      await store.createJob(jobRow({ id: "q_fail", buyer_account_id: owner.id, pool_id: "pool_qc", status: "failed" }));
      await store.createJob(jobRow({ id: "q_other", buyer_account_id: owner.id, pool_id: "pool_other_cc", status: "queued" }));
      expect(await store.countPoolInFlight("pool_qc")).toBe(3);
      expect(await store.countPoolInFlight("pool_other_cc")).toBe(1);
      expect(await store.countPoolInFlight("pool_missing")).toBe(0);
    });
  });

  describe("channel usage", () => {
    it("returns no rows when there are no api keys", async () => {
      expect(await store.channelUsage(0)).toEqual([]);
    });

    it("aggregates settled jobs per channel, attributing each account to one channel", async () => {
      const or = await seedAccount("or@example.com");
      const poe = await seedAccount("poe@example.com");
      const directOnly = await seedAccount("direct@example.com");
      const noKey = await seedAccount("nokey@example.com");
      const multi = await seedAccount("multi@example.com");

      await store.createApiKey(apiKeyRow({ id: "k_or", account_id: or.id, key_hash: "h_or", prefix: "sk-neuronpool-or", channel: "openrouter" }));
      await store.createApiKey(apiKeyRow({ id: "k_poe", account_id: poe.id, key_hash: "h_poe", prefix: "sk-neuronpool-po", channel: "poe" }));
      await store.createApiKey(apiKeyRow({ id: "k_dir", account_id: directOnly.id, key_hash: "h_dir", prefix: "sk-neuronpool-di", channel: "direct" }));
      await store.createApiKey(apiKeyRow({ id: "k_m1", account_id: multi.id, key_hash: "h_m1", prefix: "sk-neuronpool-m1", channel: "openrouter" }));
      await store.createApiKey(apiKeyRow({ id: "k_m2", account_id: multi.id, key_hash: "h_m2", prefix: "sk-neuronpool-m2", channel: "direct" }));

      await store.createJob(jobRow({ id: "j1", buyer_account_id: or.id, status: "completed", created_at: 5_000, prompt_tokens: 10, completion_tokens: 20, gross_microusd: 500 }));
      await store.createJob(jobRow({ id: "j2", buyer_account_id: or.id, status: "completed", created_at: 6_000, prompt_tokens: 5, completion_tokens: 7, gross_microusd: 250 }));
      await store.createJob(jobRow({ id: "j_old", buyer_account_id: or.id, status: "completed", created_at: 1_000, prompt_tokens: 99, completion_tokens: 99, gross_microusd: 9_999 }));
      await store.createJob(jobRow({ id: "j_q", buyer_account_id: or.id, status: "queued", created_at: 7_000 }));
      await store.createJob(jobRow({ id: "jp", buyer_account_id: poe.id, status: "completed", created_at: 6_000, prompt_tokens: 3, completion_tokens: 4, gross_microusd: 100 }));
      await store.createJob(jobRow({ id: "jm", buyer_account_id: multi.id, status: "completed", created_at: 6_000, prompt_tokens: 1, completion_tokens: 2, gross_microusd: 50 }));
      await store.createJob(jobRow({ id: "jn", buyer_account_id: noKey.id, status: "completed", created_at: 6_000, prompt_tokens: 1_000, completion_tokens: 1_000, gross_microusd: 1_000 }));

      expect(await store.channelUsage(5_000)).toEqual([
        { channel: "direct", keys: 2, jobs: 1, prompt_tokens: 1, completion_tokens: 2, spend_microusd: 50 },
        { channel: "openrouter", keys: 2, jobs: 2, prompt_tokens: 15, completion_tokens: 27, spend_microusd: 750 },
        { channel: "poe", keys: 1, jobs: 1, prompt_tokens: 3, completion_tokens: 4, spend_microusd: 100 },
      ]);

      expect(await store.channelUsage(100_000)).toEqual([
        { channel: "direct", keys: 2, jobs: 0, prompt_tokens: 0, completion_tokens: 0, spend_microusd: 0 },
        { channel: "openrouter", keys: 2, jobs: 0, prompt_tokens: 0, completion_tokens: 0, spend_microusd: 0 },
        { channel: "poe", keys: 1, jobs: 0, prompt_tokens: 0, completion_tokens: 0, spend_microusd: 0 },
      ]);
    });
  });

  describe("lease", () => {
    it("leases a queued job to an online capable host and enforces concurrency", async () => {
      const account = await seedAccount();
      const asker = await seedAccount("asker@example.com");
      await store.upsertHost(hostRow({ id: "host_a", account_id: account.id, last_heartbeat_at: 100_000, models_json: '["llamacpp"]' }));
      await store.createJob(jobRow({ id: "job_a", buyer_account_id: asker.id, model: "llamacpp", created_at: 1 }));

      const leased = await store.leaseNextJob("host_a", 100_000, LEASE_MS, OFFLINE_AFTER_MS);
      expect(leased).toMatchObject({ id: "job_a", status: "leased", host_id: "host_a", lease_expires_at: 130_000 });

      await store.createJob(jobRow({ id: "job_b", buyer_account_id: asker.id, model: "llamacpp", created_at: 2 }));
      expect(await store.leaseNextJob("host_a", 100_000, LEASE_MS, OFFLINE_AFTER_MS)).toBeNull();
    });

    it("does not lease to an offline host", async () => {
      const account = await seedAccount();
      const asker = await seedAccount("asker@example.com");
      await store.upsertHost(hostRow({ id: "host_a", account_id: account.id, last_heartbeat_at: 100_000 - OFFLINE_AFTER_MS - 1 }));
      await store.createJob(jobRow({ id: "job_a", buyer_account_id: asker.id, model: "llamacpp" }));
      expect(await store.leaseNextJob("host_a", 100_000, LEASE_MS, OFFLINE_AFTER_MS)).toBeNull();
    });

    it("only leases a job whose model exactly matches an advertised id", async () => {
      const account = await seedAccount();
      const asker = await seedAccount("asker@example.com");
      await store.upsertHost(
        hostRow({ id: "host_a", account_id: account.id, last_heartbeat_at: 100_000, models_json: '["llama-3.2-1b-instruct"]' }),
      );
      await store.createJob(
        jobRow({ id: "job_other", buyer_account_id: asker.id, model: "qwen2.5-7b-instruct", created_at: 1 }),
      );
      expect(await store.leaseNextJob("host_a", 100_000, LEASE_MS, OFFLINE_AFTER_MS)).toBeNull();

      await store.createJob(
        jobRow({ id: "job_match", buyer_account_id: asker.id, model: "llama-3.2-1b-instruct", created_at: 2 }),
      );
      const leased = await store.leaseNextJob("host_a", 100_000, LEASE_MS, OFFLINE_AFTER_MS);
      expect(leased).toMatchObject({ id: "job_match", host_id: "host_a" });
    });

    it("does not lease neuronpool-tiny-chat to a host that only advertises a runner name", async () => {
      const account = await seedAccount();
      const asker = await seedAccount("asker@example.com");
      await store.upsertHost(
        hostRow({ id: "host_mlx", account_id: account.id, last_heartbeat_at: 100_000, models_json: '["mlx"]' }),
      );
      await store.createJob(jobRow({ id: "job_tiny", buyer_account_id: asker.id, model: "neuronpool-tiny-chat" }));
      expect(await store.leaseNextJob("host_mlx", 100_000, LEASE_MS, OFFLINE_AFTER_MS)).toBeNull();
    });

    it("scopes a pool job to hosts attached to that pool", async () => {
      const owner = await seedAccount();
      const other = await seedAccount("other@example.com");
      await store.createPool(poolRow({ id: "pool_a", owner_account_id: owner.id }));
      await store.createPool(poolRow({ id: "pool_b", owner_account_id: other.id }));
      await store.upsertHost(hostRow({ id: "host_a", account_id: owner.id, last_heartbeat_at: 100_000 }));
      await store.upsertHost(hostRow({ id: "host_b", account_id: other.id, last_heartbeat_at: 100_000 }));
      await store.addPoolHost("pool_a", "host_a", 1_000);
      await store.addPoolHost("pool_b", "host_b", 1_000);
      expect(await store.sharePool("host_a", "host_b")).toBe(false);
      expect(await store.sharePool("host_a", "host_a")).toBe(true);
      await store.createJob(
        jobRow({ id: "job_pool", buyer_account_id: owner.id, model: "llamacpp", pool_id: "pool_a", billable: 0, created_at: 1 }),
      );

      expect(await store.leaseNextJob("host_b", 100_000, LEASE_MS, OFFLINE_AFTER_MS)).toBeNull();
      expect(await store.leaseNextJob("host_a", 100_000, LEASE_MS, OFFLINE_AFTER_MS)).toMatchObject({
        id: "job_pool",
        host_id: "host_a",
      });
    });

    it("scopes a free self job to the buyer's own hosts", async () => {
      const buyer = await seedAccount();
      const other = await seedAccount("other@example.com");
      await store.upsertHost(hostRow({ id: "host_own", account_id: buyer.id, last_heartbeat_at: 100_000 }));
      await store.upsertHost(hostRow({ id: "host_other", account_id: other.id, last_heartbeat_at: 100_000 }));
      await store.createJob(
        jobRow({ id: "job_self", buyer_account_id: buyer.id, model: "llamacpp", pool_id: null, billable: 0, created_at: 1 }),
      );

      expect(await store.leaseNextJob("host_other", 100_000, LEASE_MS, OFFLINE_AFTER_MS)).toBeNull();
      expect(await store.leaseNextJob("host_own", 100_000, LEASE_MS, OFFLINE_AFTER_MS)).toMatchObject({
        id: "job_self",
        host_id: "host_own",
      });
    });

    it("scopes an assigned (sealed) job to its assigned host only", async () => {
      const account = await seedAccount();
      const asker = await seedAccount("asker@example.com");
      await store.upsertHost(hostRow({ id: "host_a", account_id: account.id, last_heartbeat_at: 100_000 }));
      await store.upsertHost(hostRow({ id: "host_b", account_id: account.id, last_heartbeat_at: 100_000 }));
      await store.createJob(
        jobRow({ id: "job_sealed", buyer_account_id: asker.id, model: "llamacpp", assigned_host_id: "host_b", created_at: 1 }),
      );

      expect(await store.leaseNextJob("host_a", 100_000, LEASE_MS, OFFLINE_AFTER_MS)).toBeNull();
      const leased = await store.leaseNextJob("host_b", 100_000, LEASE_MS, OFFLINE_AFTER_MS);
      expect(leased).toMatchObject({ id: "job_sealed", host_id: "host_b", assigned_host_id: "host_b" });
    });

    it("leases a canary probe to its assigned host even though the buyer is not its owner", async () => {
      const buyer = await seedAccount("shadow@example.com");
      const owner = await seedAccount("owner@example.com");
      await store.upsertHost(hostRow({ id: "host_probed", account_id: owner.id, last_heartbeat_at: 100_000 }));
      await store.upsertHost(hostRow({ id: "host_bystander", account_id: owner.id, last_heartbeat_at: 100_000 }));
      await store.createJob(
        jobRow({
          id: "src_probe",
          buyer_account_id: owner.id,
          host_id: "host_probed",
          status: "completed",
          model: "llamacpp",
          created_at: 0,
          completed_at: 0,
        }),
      );
      await store.createJob(
        jobRow({
          id: "job_probe",
          buyer_account_id: buyer.id,
          model: "llamacpp",
          pool_id: null,
          billable: 0,
          assigned_host_id: "host_probed",
          created_at: 1,
        }),
      );
      await store.createShadowJob({
        id: "sh_probe",
        source_job_id: "src_probe",
        host_id: "host_probed",
        kind: "canary",
        verdict: null,
        created_at: 1,
        resolved_at: null,
        probe_job_id: "job_probe",
        expected: "2",
        channel_key: null,
      });

      expect(await store.leaseNextJob("host_bystander", 100_000, LEASE_MS, OFFLINE_AFTER_MS)).toBeNull();
      expect(await store.leaseNextJob("host_probed", 100_000, LEASE_MS, OFFLINE_AFTER_MS)).toMatchObject({
        id: "job_probe",
        host_id: "host_probed",
        billable: 0,
      });
    });

    it("keeps a free pre-assigned non-probe job owner-only", async () => {
      const buyer = await seedAccount("buyer@example.com");
      const other = await seedAccount("other@example.com");
      await store.upsertHost(hostRow({ id: "host_foreign", account_id: other.id, last_heartbeat_at: 100_000 }));
      await store.upsertHost(hostRow({ id: "host_own", account_id: buyer.id, last_heartbeat_at: 100_000 }));
      await store.createJob(
        jobRow({
          id: "job_foreign",
          buyer_account_id: buyer.id,
          model: "llamacpp",
          pool_id: null,
          billable: 0,
          assigned_host_id: "host_foreign",
          created_at: 1,
        }),
      );
      await store.createJob(
        jobRow({
          id: "job_own",
          buyer_account_id: buyer.id,
          model: "llamacpp",
          pool_id: null,
          billable: 0,
          assigned_host_id: "host_own",
          created_at: 2,
        }),
      );

      expect(await store.leaseNextJob("host_foreign", 100_000, LEASE_MS, OFFLINE_AFTER_MS)).toBeNull();
      expect(await store.leaseNextJob("host_own", 100_000, LEASE_MS, OFFLINE_AFTER_MS)).toMatchObject({
        id: "job_own",
        host_id: "host_own",
        billable: 0,
      });
      expect(await store.getJob("job_foreign")).toMatchObject({ status: "queued", host_id: null });
    });

    it("does not lease a public job to a quarantined host", async () => {
      const account = await seedAccount();
      const asker = await seedAccount("asker@example.com");
      await store.upsertHost(
        hostRow({ id: "host_q", account_id: account.id, last_heartbeat_at: 100_000, quarantined: 1 }),
      );
      await store.createJob(jobRow({ id: "job_pub", buyer_account_id: asker.id, model: "llamacpp", created_at: 1 }));

      expect(await store.leaseNextJob("host_q", 100_000, LEASE_MS, OFFLINE_AFTER_MS)).toBeNull();

      await store.upsertHost(hostRow({ id: "host_ok", account_id: account.id, last_heartbeat_at: 100_000, quarantined: 0 }));
      expect(await store.leaseNextJob("host_ok", 100_000, LEASE_MS, OFFLINE_AFTER_MS)).toMatchObject({
        id: "job_pub",
        host_id: "host_ok",
      });
    });

    it("still leases pool and self jobs to a quarantined host", async () => {
      const account = await seedAccount();
      await store.createPool(poolRow({ id: "pool_q", owner_account_id: account.id }));
      await store.upsertHost(
        hostRow({ id: "host_q2", account_id: account.id, last_heartbeat_at: 100_000, quarantined: 1 }),
      );
      await store.addPoolHost("pool_q", "host_q2", 1_000);

      await store.createJob(
        jobRow({ id: "job_pool_q", buyer_account_id: account.id, model: "llamacpp", pool_id: "pool_q", billable: 0, created_at: 1 }),
      );
      expect(await store.leaseNextJob("host_q2", 100_000, LEASE_MS, OFFLINE_AFTER_MS)).toMatchObject({ id: "job_pool_q" });

      await store.updateJob("job_pool_q", { status: "completed", completed_at: 100_001 }, 100_001);
      await store.createJob(
        jobRow({ id: "job_self_q", buyer_account_id: account.id, model: "llamacpp", pool_id: null, billable: 0, created_at: 2 }),
      );
      expect(await store.leaseNextJob("host_q2", 100_002, LEASE_MS, OFFLINE_AFTER_MS)).toMatchObject({ id: "job_self_q" });
    });

    it("defaults assigned_host_id to null (legacy pull-any) when omitted", async () => {
      const account = await seedAccount();
      const asker = await seedAccount("asker@example.com");
      await store.upsertHost(hostRow({ id: "host_a", account_id: account.id, last_heartbeat_at: 100_000 }));
      const created = await store.createJob(jobRow({ id: "job_unassigned", buyer_account_id: asker.id, model: "llamacpp" }));
      expect(created.assigned_host_id ?? null).toBeNull();
      expect(await store.leaseNextJob("host_a", 100_000, LEASE_MS, OFFLINE_AFTER_MS)).toMatchObject({ id: "job_unassigned" });
    });

    it("leases up to max_concurrency jobs at once and blocks past the cap", async () => {
      const account = await seedAccount();
      const asker = await seedAccount("asker@example.com");
      await store.upsertHost(
        hostRow({ id: "host_cc", account_id: account.id, last_heartbeat_at: 100_000, max_concurrency: 2 }),
      );
      await store.createJob(jobRow({ id: "job_c1", buyer_account_id: asker.id, model: "llamacpp", created_at: 1 }));
      await store.createJob(jobRow({ id: "job_c2", buyer_account_id: asker.id, model: "llamacpp", created_at: 2 }));
      await store.createJob(jobRow({ id: "job_c3", buyer_account_id: asker.id, model: "llamacpp", created_at: 3 }));

      const first = await store.leaseNextJob("host_cc", 100_000, LEASE_MS, OFFLINE_AFTER_MS);
      expect(first).toMatchObject({ id: "job_c1", host_id: "host_cc" });
      const second = await store.leaseNextJob("host_cc", 100_000, LEASE_MS, OFFLINE_AFTER_MS);
      expect(second).toMatchObject({ id: "job_c2", host_id: "host_cc" });
      expect(await store.leaseNextJob("host_cc", 100_000, LEASE_MS, OFFLINE_AFTER_MS)).toBeNull();

      await store.updateJob("job_c1", { status: "completed", completed_at: 100_001 }, 100_001);
      expect(await store.leaseNextJob("host_cc", 100_002, LEASE_MS, OFFLINE_AFTER_MS)).toMatchObject({ id: "job_c3" });
    });
  });

  describe("lease of org overlay jobs", () => {
    const MODEL = "acme-secure-8b";
    async function seedOverlayOrg() {
      const buyer = await seedAccount("overlay_buyer@example.com");
      const owner = await seedAccount("overlay_host_owner@example.com");
      await store.createOrg(orgRow({ id: "org_lease", slug: "org-lease" }));
      await store.createOrg(orgRow({ id: "org_other", slug: "org-other-lease" }));
      await store.addOrgMember({ org_id: "org_lease", account_id: buyer.id, role: "member", created_at: 1_000 });
      await store.addOrgMember({ org_id: "org_lease", account_id: owner.id, role: "member", created_at: 1_000 });
      await store.upsertOrgModel({ org_id: "org_lease", model_id: MODEL, artifacts_json: "{}", context_length: 8192, visibility: "private" });
      const models = JSON.stringify([MODEL, "llamacpp"]);
      await store.upsertHost(hostRow({ id: "host_org", account_id: owner.id, org_id: "org_lease", last_heartbeat_at: 100_000, models_json: models }));
      await store.upsertHost(hostRow({ id: "host_org2", account_id: owner.id, org_id: "org_lease", last_heartbeat_at: 100_000, models_json: models }));
      await store.upsertHost(hostRow({ id: "host_personal", account_id: owner.id, last_heartbeat_at: 100_000, models_json: models }));
      await store.upsertHost(hostRow({ id: "host_foreign", account_id: owner.id, org_id: "org_other", last_heartbeat_at: 100_000, models_json: models }));
      const overlayJob = (id: string, overrides: Partial<Job> = {}) =>
        jobRow({ id, buyer_account_id: buyer.id, model: MODEL, pool_id: null, billable: 0, assigned_host_id: "host_org", org_id: "org_lease", created_at: 1, ...overrides });
      return { buyer, owner, overlayJob, models };
    }
    const lease = (hostId: string) => store.leaseNextJob(hostId, 100_000, LEASE_MS, OFFLINE_AFTER_MS);

    it("persists org_id on jobs, defaulting to null, through createJob and updateJob", async () => {
      const { buyer, overlayJob } = await seedOverlayOrg();
      const created = await store.createJob(overlayJob("job_org_col"));
      expect(created.org_id).toBe("org_lease");
      expect((await store.getJob("job_org_col"))?.org_id).toBe("org_lease");
      await store.updateJob("job_org_col", { status: "leased", host_id: "host_org" }, 2_000);
      expect((await store.getJob("job_org_col"))?.org_id).toBe("org_lease");
      const plain = await store.createJob(jobRow({ id: "job_no_org_col", buyer_account_id: buyer.id }));
      expect(plain.org_id ?? null).toBeNull();
      expect((await store.getJob("job_no_org_col"))?.org_id ?? null).toBeNull();
    });

    it("lets an org-tagged host lease the org's overlay job pinned to it for another member", async () => {
      const { overlayJob } = await seedOverlayOrg();
      await store.createJob(overlayJob("job_overlay"));
      expect(await lease("host_org2")).toBeNull();
      expect(await lease("host_org")).toMatchObject({ id: "job_overlay", status: "leased", host_id: "host_org" });
    });

    it("keeps the owner-only rule for everything that is not the org's overlay pinned to an org host", async () => {
      const { overlayJob } = await seedOverlayOrg();
      const stranger = await seedAccount("overlay_stranger@example.com");

      await store.createJob(overlayJob("job_pin_personal", { assigned_host_id: "host_personal" }));
      expect(await lease("host_personal")).toBeNull();
      await store.createJob(overlayJob("job_pin_foreign", { assigned_host_id: "host_foreign" }));
      expect(await lease("host_foreign")).toBeNull();
      await store.createJob(overlayJob("job_unpinned", { assigned_host_id: null }));
      expect(await lease("host_org")).toBeNull();
      await store.createJob(overlayJob("job_public_model", { model: "llamacpp" }));
      expect(await lease("host_org")).toBeNull();
      await store.createJob(overlayJob("job_nonmember", { buyer_account_id: stranger.id }));
      expect(await lease("host_org")).toBeNull();
    });

    it("stops leasing to the org host once the buyer leaves the org", async () => {
      const { buyer, overlayJob } = await seedOverlayOrg();
      await store.createJob(overlayJob("job_left", { assigned_host_id: "host_org2" }));
      await store.removeOrgMember("org_lease", buyer.id);
      expect(await lease("host_org2")).toBeNull();
      await store.addOrgMember({ org_id: "org_lease", account_id: buyer.id, role: "member", created_at: 2_000 });
      expect(await lease("host_org2")).toMatchObject({ id: "job_left", host_id: "host_org2" });
    });

    it("stops leasing to the org host once the HOST OWNER leaves the org or is demoted to auditor, tag or no tag", async () => {
      const { owner, overlayJob } = await seedOverlayOrg();
      await store.createJob(overlayJob("job_owner_left"));
      await store.removeOrgMember("org_lease", owner.id);
      expect((await store.getHost("host_org"))?.org_id).toBe("org_lease");
      expect(await lease("host_org")).toBeNull();
      await store.addOrgMember({ org_id: "org_lease", account_id: owner.id, role: "auditor", created_at: 2_000 });
      expect(await lease("host_org")).toBeNull();
      await store.setOrgMemberRole("org_lease", owner.id, "member");
      expect(await lease("host_org")).toMatchObject({ id: "job_owner_left", host_id: "host_org", status: "leased" });
    });

    it("binds the job to its own org, not to the host's current tag", async () => {
      const { buyer, owner, overlayJob, models } = await seedOverlayOrg();
      await store.addOrgMember({ org_id: "org_other", account_id: buyer.id, role: "member", created_at: 1_000 });
      await store.addOrgMember({ org_id: "org_other", account_id: owner.id, role: "member", created_at: 1_000 });
      await store.upsertOrgModel({ org_id: "org_other", model_id: MODEL, artifacts_json: "{}", context_length: 8192, visibility: "private" });
      await store.createJob(overlayJob("job_bound"));

      await store.upsertHost(hostRow({ id: "host_org", account_id: owner.id, org_id: "org_other", last_heartbeat_at: 100_000, models_json: models }));
      expect((await store.getHost("host_org"))?.org_id).toBe("org_other");
      expect(await lease("host_org")).toBeNull();
      expect((await store.getJob("job_bound"))?.status).toBe("queued");
      await store.createJob(overlayJob("job_no_org", { org_id: null, assigned_host_id: "host_org2" }));
      expect(await lease("host_org2")).toBeNull();
      await store.upsertHost(hostRow({ id: "host_org", account_id: owner.id, org_id: "org_lease", last_heartbeat_at: 100_000, models_json: models }));
      expect(await lease("host_org")).toMatchObject({ id: "job_bound", host_id: "host_org" });
    });

    it("binds a billable public-visibility overlay job to the pinned host's org tag and owner membership", async () => {
      const { buyer, owner, overlayJob, models } = await seedOverlayOrg();
      await store.upsertOrgModel({ org_id: "org_lease", model_id: MODEL, artifacts_json: "{}", context_length: 8192, visibility: "public" });
      await store.createJob(overlayJob("job_public_overlay", { billable: 1 }));
      expect(await lease("host_org2")).toBeNull();
      await store.removeOrgMember("org_lease", owner.id);
      expect((await store.getHost("host_org"))?.org_id).toBe("org_lease");
      expect(await lease("host_org")).toBeNull();
      expect((await store.getJob("job_public_overlay"))?.status).toBe("queued");
      await store.addOrgMember({ org_id: "org_lease", account_id: owner.id, role: "auditor", created_at: 2_000 });
      expect(await lease("host_org")).toBeNull();
      await store.setOrgMemberRole("org_lease", owner.id, "member");
      await store.upsertHost(hostRow({ id: "host_org", account_id: owner.id, org_id: "org_other", last_heartbeat_at: 100_000, models_json: models }));
      expect(await lease("host_org")).toBeNull();
      await store.upsertHost(hostRow({ id: "host_org", account_id: owner.id, org_id: "org_lease", last_heartbeat_at: 100_000, models_json: models }));
      expect(await lease("host_org")).toMatchObject({ id: "job_public_overlay", host_id: "host_org", status: "leased", billable: 1 });
      await store.removeOrgMember("org_lease", owner.id);
      await store.createJob(jobRow({ id: "job_public_plain", buyer_account_id: buyer.id, model: "llamacpp", assigned_host_id: "host_org2", created_at: 2 }));
      expect(await lease("host_org2")).toMatchObject({ id: "job_public_plain", host_id: "host_org2", status: "leased" });
    });

    it("binds a pool-routed overlay job to its org: a host re-tagged into another org cannot lease it, re-tagged back it can", async () => {
      const { buyer, owner, overlayJob, models } = await seedOverlayOrg();
      await store.addOrgMember({ org_id: "org_other", account_id: buyer.id, role: "member", created_at: 1_000 });
      await store.addOrgMember({ org_id: "org_other", account_id: owner.id, role: "member", created_at: 1_000 });
      await store.upsertOrgModel({ org_id: "org_other", model_id: MODEL, artifacts_json: "{}", context_length: 8192, visibility: "private" });
      await store.createPool(poolRow({ id: "pool_x", owner_account_id: buyer.id, org_id: "org_lease" }));
      await store.addPoolHost("pool_x", "host_org", 1_000);
      await store.createJob(overlayJob("job_pool", { pool_id: "pool_x" }));

      expect(await lease("host_org2")).toBeNull();
      await store.upsertHost(hostRow({ id: "host_org", account_id: owner.id, org_id: "org_other", last_heartbeat_at: 100_000, models_json: models }));
      expect((await store.getHost("host_org"))?.org_id).toBe("org_other");
      expect(await lease("host_org")).toBeNull();
      expect((await store.getJob("job_pool"))?.status).toBe("queued");
      await store.upsertHost(hostRow({ id: "host_org", account_id: owner.id, org_id: "org_lease", last_heartbeat_at: 100_000, models_json: models }));
      expect(await lease("host_org")).toMatchObject({ id: "job_pool", host_id: "host_org", status: "leased", pool_id: "pool_x" });
      await store.createJob(overlayJob("job_pool_outside", { pool_id: "pool_x", assigned_host_id: "host_org2", created_at: 2 }));
      expect(await store.listPoolHosts("pool_x")).not.toContain("host_org2");
      expect(await lease("host_org2")).toBeNull();
    });

    it("stops leasing a pool-routed overlay job once the pinned host's OWNER leaves the org, tag and pool membership intact", async () => {
      const { owner, overlayJob } = await seedOverlayOrg();
      await store.createPool(poolRow({ id: "pool_y", owner_account_id: owner.id, org_id: "org_lease" }));
      await store.addPoolHost("pool_y", "host_org", 1_000);
      await store.createJob(overlayJob("job_pool_owner_left", { pool_id: "pool_y" }));
      await store.removeOrgMember("org_lease", owner.id);
      expect((await store.getHost("host_org"))?.org_id).toBe("org_lease");
      expect(await store.listPoolHosts("pool_y")).toContain("host_org");
      expect(await lease("host_org")).toBeNull();
      expect((await store.getJob("job_pool_owner_left"))?.status).toBe("queued");
      await store.addOrgMember({ org_id: "org_lease", account_id: owner.id, role: "auditor", created_at: 2_000 });
      expect(await lease("host_org")).toBeNull();
      await store.setOrgMemberRole("org_lease", owner.id, "member");
      expect(await lease("host_org")).toMatchObject({ id: "job_pool_owner_left", host_id: "host_org", status: "leased" });
    });

    it("never leases an overlay job to the buyer's own pinned host unless the org binding holds", async () => {
      const { buyer, overlayJob, models } = await seedOverlayOrg();
      await store.addOrgMember({ org_id: "org_other", account_id: buyer.id, role: "member", created_at: 1_000 });
      await store.upsertOrgModel({ org_id: "org_other", model_id: MODEL, artifacts_json: "{}", context_length: 8192, visibility: "private" });
      await store.upsertHost(hostRow({ id: "host_buyer_plain", account_id: buyer.id, last_heartbeat_at: 100_000, models_json: models }));
      await store.createJob(overlayJob("job_self_untagged", { assigned_host_id: "host_buyer_plain" }));
      expect(await lease("host_buyer_plain")).toBeNull();
      expect((await store.getJob("job_self_untagged"))?.status).toBe("queued");

      await store.upsertHost(hostRow({ id: "host_buyer_org", account_id: buyer.id, org_id: "org_lease", last_heartbeat_at: 100_000, models_json: models }));
      await store.createJob(overlayJob("job_self_tagged", { assigned_host_id: "host_buyer_org", created_at: 2 }));
      await store.upsertHost(hostRow({ id: "host_buyer_org", account_id: buyer.id, org_id: "org_other", last_heartbeat_at: 100_000, models_json: models }));
      expect(await lease("host_buyer_org")).toBeNull();
      await store.upsertHost(hostRow({ id: "host_buyer_org", account_id: buyer.id, org_id: "org_lease", last_heartbeat_at: 100_000, models_json: models }));
      await store.setOrgMemberRole("org_lease", buyer.id, "auditor");
      expect(await lease("host_buyer_org")).toBeNull();
      await store.setOrgMemberRole("org_lease", buyer.id, "member");
      expect(await lease("host_buyer_org")).toMatchObject({ id: "job_self_tagged", host_id: "host_buyer_org", status: "leased" });

      await store.createJob(overlayJob("job_legacy_self", { org_id: null, assigned_host_id: "host_buyer_plain", created_at: 3 }));
      expect(await lease("host_buyer_plain")).toMatchObject({ id: "job_legacy_self", host_id: "host_buyer_plain", status: "leased" });
      await store.createJob(overlayJob("job_legacy_other", { org_id: null, assigned_host_id: "host_org", created_at: 4 }));
      expect(await lease("host_org")).toBeNull();
    });

    it.skipIf(backend.name !== "d1")("migration 0062 clears stale org tags and revokes stale org tokens", async () => {
      const gone = await seedAccount("backfill_gone@example.com");
      const auditor = await seedAccount("backfill_auditor@example.com");
      const member = await seedAccount("backfill_member@example.com");
      await store.createOrg(orgRow({ id: "org_bf", slug: "org-bf" }));
      await store.createOrg(orgRow({ id: "org_bf_other", slug: "org-bf-other" }));
      await store.addOrgMember({ org_id: "org_bf", account_id: auditor.id, role: "auditor", created_at: 1_000 });
      await store.addOrgMember({ org_id: "org_bf", account_id: member.id, role: "member", created_at: 1_000 });
      await store.addOrgMember({ org_id: "org_bf_other", account_id: gone.id, role: "member", created_at: 1_000 });
      await store.upsertHost(hostRow({ id: "h_bf_gone", account_id: gone.id, org_id: "org_bf" }));
      await store.upsertHost(hostRow({ id: "h_bf_auditor", account_id: auditor.id, org_id: "org_bf" }));
      await store.upsertHost(hostRow({ id: "h_bf_member", account_id: member.id, org_id: "org_bf" }));
      await store.upsertHost(hostRow({ id: "h_bf_personal", account_id: gone.id }));
      await store.createHostToken(hostTokenRow({ id: "t_bf_gone", account_id: gone.id, token_hash: "bf1", org_id: "org_bf" }));
      await store.createHostToken(hostTokenRow({ id: "t_bf_auditor", account_id: auditor.id, token_hash: "bf2", org_id: "org_bf" }));
      await store.createHostToken(hostTokenRow({ id: "t_bf_member", account_id: member.id, token_hash: "bf3", org_id: "org_bf" }));
      await store.createHostToken(hostTokenRow({ id: "t_bf_personal", account_id: gone.id, token_hash: "bf4" }));
      await store.createHostToken(hostTokenRow({ id: "t_bf_elsewhere", account_id: gone.id, token_hash: "bf5", org_id: "org_bf_other" }));

      const backfill = readFileSync(path.join(migrationsDir, "0062_jobs_org.sql"), "utf8")
        .split("\n")
        .filter((line) => !line.trim().startsWith("--"))
        .join("\n")
        .split(";")
        .map((stmt) => stmt.replace(/\s+/g, " ").trim())
        .filter((stmt) => stmt.startsWith("UPDATE"));
      expect(backfill).toHaveLength(2);
      for (const stmt of backfill) await d1!.prepare(stmt).run();

      expect((await store.getHost("h_bf_gone"))?.org_id ?? null).toBeNull();
      expect((await store.getHost("h_bf_auditor"))?.org_id ?? null).toBeNull();
      expect((await store.getHost("h_bf_member"))?.org_id).toBe("org_bf");
      expect((await store.getHost("h_bf_personal"))?.org_id ?? null).toBeNull();
      const revoked = async (accountId: string, id: string) =>
        (await store.listHostTokens(accountId)).find((t) => t.id === id)?.revoked_at != null;
      expect(await revoked(gone.id, "t_bf_gone")).toBe(true);
      expect(await revoked(auditor.id, "t_bf_auditor")).toBe(true);
      expect(await revoked(member.id, "t_bf_member")).toBe(false);
      expect(await revoked(gone.id, "t_bf_personal")).toBe(false);
      expect(await revoked(gone.id, "t_bf_elsewhere")).toBe(false);
    });
  });

  describe("hostRoutingLoad", () => {
    it("reports committed slots and last-assigned time per host", async () => {
      const account = await seedAccount();
      const asker = await seedAccount("asker@example.com");
      await store.upsertHost(hostRow({ id: "host_a", account_id: account.id, last_heartbeat_at: 100_000 }));
      await store.upsertHost(hostRow({ id: "host_b", account_id: account.id, last_heartbeat_at: 100_000 }));

      await store.createJob(jobRow({ id: "job_run", buyer_account_id: asker.id, model: "llamacpp", created_at: 10 }));
      await store.leaseNextJob("host_a", 100_000, LEASE_MS, OFFLINE_AFTER_MS);
      await store.createJob(
        jobRow({ id: "job_assigned", buyer_account_id: asker.id, model: "llamacpp", assigned_host_id: "host_a", created_at: 20 }),
      );
      await store.createJob(
        jobRow({ id: "job_done", buyer_account_id: asker.id, model: "llamacpp", assigned_host_id: "host_b", created_at: 5 }),
      );
      await store.updateJob("job_done", { status: "completed", completed_at: 30 }, 30);

      const load = await store.hostRoutingLoad();
      const byId = new Map(load.map((l) => [l.host_id, l]));
      expect(byId.get("host_a")).toMatchObject({ in_flight: 2, last_assigned_at: 20 });
      expect(byId.get("host_b")).toMatchObject({ in_flight: 0, last_assigned_at: 5 });
    });
  });

  describe("queueDepth", () => {
    it("counts live jobs per model", async () => {
      const account = await seedAccount();
      await store.upsertHost(
        hostRow({
          id: "host_cap",
          account_id: account.id,
          last_heartbeat_at: 100_000,
          models_json: '["llamacpp"]',
          max_concurrency: 2,
        }),
      );
      await store.upsertHost(
        hostRow({
          id: "host_other",
          account_id: account.id,
          last_heartbeat_at: 100_000,
          models_json: '["other-model"]',
          max_concurrency: 8,
        }),
      );
      expect(await store.queueDepth("llamacpp")).toBe(0);

      await store.createJob(jobRow({ id: "q1", buyer_account_id: account.id, model: "llamacpp", status: "queued" }));
      await store.createJob(jobRow({ id: "q2", buyer_account_id: account.id, model: "llamacpp", status: "leased" }));
      await store.createJob(jobRow({ id: "done", buyer_account_id: account.id, model: "llamacpp", status: "completed" }));
      expect(await store.queueDepth("llamacpp")).toBe(2);
    });

    it("persists assigned_host_id on updateJob (re-assign)", async () => {
      const account = await seedAccount();
      await store.upsertHost(hostRow({ id: "host_a", account_id: account.id, last_heartbeat_at: 100_000 }));
      await store.upsertHost(hostRow({ id: "host_b", account_id: account.id, last_heartbeat_at: 100_000 }));
      await store.createJob(
        jobRow({ id: "job_re", buyer_account_id: account.id, model: "llamacpp", assigned_host_id: "host_a" }),
      );
      const updated = await store.updateJob("job_re", { assigned_host_id: "host_b", status: "queued", host_id: null }, 2_000);
      expect(updated?.assigned_host_id).toBe("host_b");
      expect((await store.getJob("job_re"))?.assigned_host_id).toBe("host_b");
    });
  });

  describe("shadow jobs", () => {
    async function seedCompletedPublicJob(id: string, hostId: string, accountId: string, createdAt: number) {
      await store.createJob(
        jobRow({
          id,
          buyer_account_id: accountId,
          host_id: hostId,
          status: "completed",
          model: "llamacpp",
          created_at: createdAt,
          completed_at: createdAt,
        }),
      );
    }


    it("records, reads, and resolves a probe verdict exactly once", async () => {
      const account = await seedAccount();
      await store.upsertHost(hostRow({ id: "host_s2", account_id: account.id }));
      await seedCompletedPublicJob("src_j", "host_s2", account.id, 1_000);

      const created = await store.createShadowJob({
        id: "sh_r",
        source_job_id: "src_j",
        host_id: "host_s2",
        kind: "duplicate",
        verdict: null,
        created_at: 1_000,
        resolved_at: null,
      });
      expect(created).toMatchObject({ id: "sh_r", kind: "duplicate", verdict: null, resolved_at: null });
      expect(await store.getShadowJob("sh_r")).toMatchObject({ id: "sh_r", verdict: null });
      expect(await store.getShadowJob("missing")).toBeNull();

      const resolved = await store.resolveShadowJob("sh_r", "mismatch", 2_000);
      expect(resolved).toMatchObject({ verdict: "mismatch", resolved_at: 2_000 });
      expect(await store.resolveShadowJob("sh_r", "pass", 3_000)).toBeNull();
      expect(await store.getShadowJob("sh_r")).toMatchObject({ verdict: "mismatch", resolved_at: 2_000 });
      expect(await store.resolveShadowJob("missing", "pass", 3_000)).toBeNull();
    });

    it("round-trips probe dispatch fields and finds a row by its probe job", async () => {
      const account = await seedAccount();
      await store.upsertHost(hostRow({ id: "host_sp", account_id: account.id }));
      await seedCompletedPublicJob("src_p", "host_sp", account.id, 1_000);
      await store.createJob(jobRow({ id: "probe_j", buyer_account_id: account.id, host_id: null, billable: 0, assigned_host_id: "host_sp" }));

      const plain = await store.createShadowJob({
        id: "sh_plain",
        source_job_id: "src_p",
        host_id: "host_sp",
        kind: "duplicate",
        verdict: null,
        created_at: 1_000,
        resolved_at: null,
      });
      expect(plain).toMatchObject({ probe_job_id: null, expected: null, channel_key: null });
      expect(await store.getShadowJob("sh_plain")).toMatchObject({ probe_job_id: null, expected: null, channel_key: null });

      await store.createShadowJob({
        id: "sh_probe",
        source_job_id: "src_p",
        host_id: "host_sp",
        kind: "canary",
        verdict: null,
        created_at: 1_100,
        resolved_at: null,
        probe_job_id: "probe_j",
        expected: "42",
        channel_key: "a2V5",
      });
      expect(await store.getShadowJobByProbeJob("probe_j")).toMatchObject({
        id: "sh_probe",
        probe_job_id: "probe_j",
        expected: "42",
        channel_key: "a2V5",
      });
      expect(await store.getShadowJobByProbeJob("src_p")).toBeNull();
      expect(await store.getShadowJobByProbeJob("missing")).toBeNull();
    });

    it("lists a host's probes newest first", async () => {
      const account = await seedAccount();
      await store.upsertHost(hostRow({ id: "host_s3", account_id: account.id }));
      await seedCompletedPublicJob("j_a", "host_s3", account.id, 1_000);
      await seedCompletedPublicJob("j_b", "host_s3", account.id, 2_000);
      await store.createShadowJob({ id: "sh_a", source_job_id: "j_a", host_id: "host_s3", kind: "canary", verdict: null, created_at: 1_000, resolved_at: null });
      await store.createShadowJob({ id: "sh_b", source_job_id: "j_b", host_id: "host_s3", kind: "canary", verdict: null, created_at: 2_000, resolved_at: null });
      expect((await store.listShadowJobsForHost("host_s3", 10)).map((s) => s.id)).toEqual(["sh_b", "sh_a"]);
      expect(await store.listShadowJobsForHost("other", 10)).toEqual([]);
    });

  });

  describe("ledger", () => {
    it("inserts entries idempotently and computes balances", async () => {
      const account = await seedAccount();
      expect(await store.insertLedger({ id: "l1", account_id: account.id, amount_microusd: 100, reason: "credit_pack", job_id: null, idempotency_key: "k1", created_at: 100 })).toBe(true);
      expect(await store.insertLedger({ id: "l1b", account_id: account.id, amount_microusd: 999, reason: "credit_pack", job_id: null, idempotency_key: "k1", created_at: 150 })).toBe(false);
      expect(await store.insertLedger({ id: "l2", account_id: account.id, amount_microusd: -30, reason: "inference", job_id: null, idempotency_key: "k2", created_at: 200 })).toBe(true);

      expect(await store.getBalance(account.id)).toBe(70);
      expect(await store.getBalance(account.id, ["credit_pack"])).toBe(100);
      expect(await store.getLedgerByKey("k1")).toMatchObject({ id: "l1", amount_microusd: 100 });
      expect(await store.getLedgerByKey("missing")).toBeNull();

      const ledger = await store.listLedger(account.id);
      expect(ledger.map((e) => e.id)).toEqual(["l2", "l1"]);
    });

    it("lists held host earnings by created_at cutoff, oldest first", async () => {
      const account = await seedAccount("held@example.com");
      const other = await seedAccount("other-held@example.com");
      await store.insertLedger({
        id: "h_old",
        account_id: account.id,
        amount_microusd: 100,
        reason: "host_earn_held",
        job_id: "j1",
        idempotency_key: "held-old",
        created_at: 1_000,
      });
      await store.insertLedger({
        id: "h_mid",
        account_id: account.id,
        amount_microusd: 50,
        reason: "host_earn_held",
        job_id: "j2",
        idempotency_key: "held-mid",
        created_at: 2_000,
      });
      await store.insertLedger({
        id: "h_new",
        account_id: account.id,
        amount_microusd: 75,
        reason: "host_earn_held",
        job_id: "j3",
        idempotency_key: "held-new",
        created_at: 5_000,
      });
      await store.insertLedger({
        id: "h_cash",
        account_id: account.id,
        amount_microusd: 999,
        reason: "host_earn",
        job_id: null,
        idempotency_key: "held-cash",
        created_at: 1_000,
      });
      await store.insertLedger({
        id: "h_rel",
        account_id: account.id,
        amount_microusd: -20,
        reason: "host_earn_release",
        job_id: "j1",
        idempotency_key: "held-rel",
        created_at: 1_500,
      });
      await store.insertLedger({
        id: "h_other",
        account_id: other.id,
        amount_microusd: 10,
        reason: "host_earn_held",
        job_id: null,
        idempotency_key: "held-other",
        created_at: 1_000,
      });

      expect((await store.listHeldEarnings(2_000)).map((e) => e.id)).toEqual(["h_old", "h_other", "h_mid"]);
      expect((await store.listHeldEarnings(2_000, 2)).map((e) => e.id)).toEqual(["h_old", "h_other"]);
      expect(await store.listHeldEarnings(0)).toEqual([]);
    });

    it("round-trips an optional ledger note (forfeit appeal trail)", async () => {
      const account = await seedAccount("note@example.com");
      expect(
        await store.insertLedger({
          id: "n1",
          account_id: account.id,
          amount_microusd: -40,
          reason: "host_forfeit",
          job_id: null,
          idempotency_key: "forfeit-note",
          created_at: 9_000,
          note: "Confirmed fraud. Appeal pending operator review.",
        }),
      ).toBe(true);
      expect(await store.getLedgerByKey("forfeit-note")).toMatchObject({
        reason: "host_forfeit",
        amount_microusd: -40,
        note: "Confirmed fraud. Appeal pending operator review.",
      });
      expect((await store.listLedger(account.id))[0]).toMatchObject({
        id: "n1",
        note: "Confirmed fraud. Appeal pending operator review.",
      });
    });

    it("records stripe events idempotently", async () => {
      expect(await store.recordStripeEvent("evt_1", "checkout.session.completed", "{}", 1_000)).toBe(true);
      expect(await store.recordStripeEvent("evt_1", "checkout.session.completed", "{}", 2_000)).toBe(false);
    });

    describe("invoices", () => {
      it("creates, reads by id and stripe id, lists, and updates invoices", async () => {
        const account = await seedAccount("invoicer@example.com");
        const created = await store.createInvoice(
          invoiceRow({ id: "inv_a", account_id: account.id, stripe_invoice_id: "in_a", created_at: 1_000 }),
        );
        expect(created).toMatchObject({ id: "inv_a", status: "open", paid_at: null });
        await store.createInvoice(
          invoiceRow({ id: "inv_b", account_id: account.id, stripe_invoice_id: "in_b", created_at: 2_000, status: "open" }),
        );

        expect(await store.getInvoice("inv_a")).toMatchObject({ id: "inv_a", stripe_invoice_id: "in_a" });
        expect(await store.getInvoice("missing")).toBeNull();
        expect(await store.getInvoiceByStripeId("in_b")).toMatchObject({ id: "inv_b" });
        expect(await store.getInvoiceByStripeId("in_missing")).toBeNull();

        expect((await store.listInvoices(account.id)).map((i) => i.id)).toEqual(["inv_b", "inv_a"]);

        const paid = await store.updateInvoice("inv_a", { status: "paid", paid_at: 5_000 }, 5_000);
        expect(paid).toMatchObject({ status: "paid", paid_at: 5_000, updated_at: 5_000 });
        expect(await store.getInvoice("inv_a")).toMatchObject({ status: "paid", paid_at: 5_000 });
        expect(await store.updateInvoice("missing", { status: "paid" }, 5_000)).toBeNull();
      });

      it("scopes listInvoices to the owning account", async () => {
        const a = await seedAccount("owner_a@example.com");
        const b = await seedAccount("owner_b@example.com");
        await store.createInvoice(invoiceRow({ id: "inv_a1", account_id: a.id, stripe_invoice_id: "in_a1" }));
        await store.createInvoice(invoiceRow({ id: "inv_b1", account_id: b.id, stripe_invoice_id: "in_b1" }));
        expect((await store.listInvoices(a.id)).map((i) => i.id)).toEqual(["inv_a1"]);
        expect((await store.listInvoices(b.id)).map((i) => i.id)).toEqual(["inv_b1"]);
      });

      it("rejects a duplicate stripe invoice id", async () => {
        const account = await seedAccount("dupe@example.com");
        await store.createInvoice(invoiceRow({ id: "inv_x", account_id: account.id, stripe_invoice_id: "in_dup" }));
        let code: string | undefined;
        try {
          await store.createInvoice(invoiceRow({ id: "inv_y", account_id: account.id, stripe_invoice_id: "in_dup" }));
        } catch (err) {
          code = (err as { code?: string }).code;
        }
        expect(code).toBe("invoice_exists");
      });
    });

    describe("insertLedgerIfBalance (F4 atomic conditional debit)", () => {
      const buyerReasons = ["credit_pack", "reserve", "release", "inference"] as const;
      const hostReasons = ["host_earn", "cashout", "cashout_reverse"] as const;

      async function fund(accountId: string, amount: number, reason: string, key: string) {
        await store.insertLedger({
          id: `seed-${key}`,
          account_id: accountId,
          amount_microusd: amount,
          reason,
          job_id: null,
          idempotency_key: key,
          created_at: 1,
        });
      }

      function debit(id: string, accountId: string, amount: number, key: string, reason = "reserve") {
        return {
          id,
          account_id: accountId,
          amount_microusd: -amount,
          reason,
          job_id: null,
          idempotency_key: key,
          created_at: 2,
        };
      }

      it("saves a question only together with its hold", async () => {
        const account = await seedAccount();
        await fund(account.id, 500_000, "credit_pack", "held");
        const asked = (id: string): Job => (jobRow({ id, buyer_account_id: account.id }));
        const limit = (least: number) => ({ kind: "balance" as const, least, reasons: buyerReasons });
        expect(await store.createHeldJob(asked("held_no"), debit("h1", account.id, 600_000, "hold-no"), limit(600_000))).toBeNull();
        expect(await store.getJob("held_no")).toBeNull();
        expect((await store.createHeldJob(asked("held_yes"), debit("h2", account.id, 400_000, "hold-yes"), limit(400_000)))?.id).toBe("held_yes");
        expect((await store.getJob("held_yes"))?.status).toBe("queued");
        expect([...(await store.ledgerAmounts(["hold-no", "hold-yes"]))]).toEqual([["hold-yes", -400_000]]);
      });

      it("inserts only while the balance covers the debit and stays idempotent", async () => {
        const account = await seedAccount();
        await fund(account.id, 1_000_000, "credit_pack", "seed");

        expect(await store.insertLedgerIfBalance(debit("d1", account.id, 400_000, "k-d1"), 400_000, buyerReasons)).toBe(true);
        expect(await store.insertLedgerIfBalance(debit("d2", account.id, 700_000, "k-d2"), 700_000, buyerReasons)).toBe(false);
        expect(await store.getBalance(account.id, buyerReasons)).toBe(600_000);
        expect(await store.insertLedgerIfBalance(debit("d3", account.id, 100_000, "k-d1"), 100_000, buyerReasons)).toBe(false);
        expect(await store.getBalance(account.id, buyerReasons)).toBe(600_000);
      });

      it("scopes the balance guard to the given reasons", async () => {
        const account = await seedAccount();
        await fund(account.id, 1_000_000, "credit_pack", "seed");
        expect(await store.insertLedgerIfBalance(debit("c", account.id, 1_000_000, "k-c", "cashout"), 1_000_000, hostReasons)).toBe(false);
        expect(await store.getBalance(account.id, hostReasons)).toBe(0);
      });

      it("never goes negative under 50 concurrent reserves against a $1 balance", async () => {
        const account = await seedAccount();
        await fund(account.id, 1_000_000, "credit_pack", "seed");
        const each = 100_000;
        const results = await Promise.all(
          Array.from({ length: 50 }, (_, i) =>
            store.insertLedgerIfBalance(debit(`r${i}`, account.id, each, `res:${i}`), each, buyerReasons),
          ),
        );
        const succeeded = results.filter(Boolean).length;
        expect(succeeded).toBe(10);
        const balance = await store.getBalance(account.id, buyerReasons);
        expect(balance).toBe(0);
        expect(balance).toBeGreaterThanOrEqual(0);
      });

      it("lets only one of two concurrent full-balance cash-outs succeed", async () => {
        const account = await seedAccount();
        await fund(account.id, 10_000_000, "host_earn", "earn");
        const amount = 10_000_000;
        const [a, b] = await Promise.all([
          store.insertLedgerIfBalance(debit("ca", account.id, amount, "cashout:a", "cashout"), amount, hostReasons),
          store.insertLedgerIfBalance(debit("cb", account.id, amount, "cashout:b", "cashout"), amount, hostReasons),
        ]);
        expect([a, b].filter(Boolean).length).toBe(1);
        const balance = await store.getBalance(account.id, hostReasons);
        expect(balance).toBe(0);
        expect(balance).toBeGreaterThanOrEqual(0);
      });
    });

    describe("invoice monthly cap", () => {
      const monthStart = Date.UTC(2026, 8, 1);
      const monthEnd = Date.UTC(2026, 9, 1);
      const inMonth = monthStart + 86_400_000;

      function reserveRow(id: string, accountId: string, amount: number, key: string, createdAt = inMonth) {
        return {
          id,
          account_id: accountId,
          amount_microusd: -amount,
          reason: "reserve",
          job_id: null,
          idempotency_key: key,
          created_at: createdAt,
        };
      }

      it("counts current-month reserve/release/inference and ignores other months and credit_pack", async () => {
        const account = await seedAccount("cap-usage@example.com");
        await store.updateAccount(account.id, { billing_mode: "invoice", monthly_cap_microusd: 1_000_000 }, 1);
        await store.insertLedger({
          id: "pack",
          account_id: account.id,
          amount_microusd: 9_000_000,
          reason: "credit_pack",
          job_id: null,
          idempotency_key: "pack",
          created_at: inMonth,
        });
        await store.insertLedger({
          id: "old",
          account_id: account.id,
          amount_microusd: -400_000,
          reason: "inference",
          job_id: null,
          idempotency_key: "old",
          created_at: monthStart - 1,
        });
        await store.insertLedger({
          id: "r1",
          account_id: account.id,
          amount_microusd: -300_000,
          reason: "reserve",
          job_id: null,
          idempotency_key: "r1",
          created_at: inMonth,
        });
        await store.insertLedger({
          id: "rel",
          account_id: account.id,
          amount_microusd: 300_000,
          reason: "release",
          job_id: null,
          idempotency_key: "rel",
          created_at: inMonth + 1,
        });
        await store.insertLedger({
          id: "inf",
          account_id: account.id,
          amount_microusd: -150_000,
          reason: "inference",
          job_id: null,
          idempotency_key: "inf",
          created_at: inMonth + 2,
        });
        expect(await store.monthInvoiceUsage(account.id, monthStart, monthEnd)).toBe(150_000);
      });

      it("inserts under the cap, rejects the amount that would exceed, and allows exact-cap usage", async () => {
        const account = await seedAccount("cap-bound@example.com");
        await store.updateAccount(account.id, { billing_mode: "invoice", monthly_cap_microusd: 1_000_000 }, 1);
        expect(
          await store.insertLedgerIfMonthlyCap(reserveRow("a", account.id, 900_000, "k-a"), 900_000, monthStart, monthEnd),
        ).toBe(true);
        expect(
          await store.insertLedgerIfMonthlyCap(reserveRow("b", account.id, 100_001, "k-b"), 100_001, monthStart, monthEnd),
        ).toBe(false);
        expect(
          await store.insertLedgerIfMonthlyCap(reserveRow("c", account.id, 100_000, "k-c"), 100_000, monthStart, monthEnd),
        ).toBe(true);
        expect(await store.monthInvoiceUsage(account.id, monthStart, monthEnd)).toBe(1_000_000);
        expect(
          await store.insertLedgerIfMonthlyCap(reserveRow("d", account.id, 1, "k-d"), 1, monthStart, monthEnd),
        ).toBe(false);
      });

      it("treats monthly_cap_microusd 0 as unlimited and still requires invoice mode", async () => {
        const invoice = await seedAccount("cap-none@example.com");
        await store.updateAccount(invoice.id, { billing_mode: "invoice", monthly_cap_microusd: 0 }, 1);
        expect(
          await store.insertLedgerIfMonthlyCap(reserveRow("u", invoice.id, 9_000_000, "k-u"), 9_000_000, monthStart, monthEnd),
        ).toBe(true);
        const prepaid = await seedAccount("cap-prepaid@example.com");
        expect(
          await store.insertLedgerIfMonthlyCap(reserveRow("p", prepaid.id, 1, "k-p"), 1, monthStart, monthEnd),
        ).toBe(false);
      });

      it("never exceeds the cap under 50 concurrent reserves", async () => {
        const account = await seedAccount("cap-race@example.com");
        await store.updateAccount(account.id, { billing_mode: "invoice", monthly_cap_microusd: 1_000_000 }, 1);
        const each = 100_000;
        const results = await Promise.all(
          Array.from({ length: 50 }, (_, i) =>
            store.insertLedgerIfMonthlyCap(reserveRow(`r${i}`, account.id, each, `res:${i}`), each, monthStart, monthEnd),
          ),
        );
        expect(results.filter(Boolean).length).toBe(10);
        expect(await store.monthInvoiceUsage(account.id, monthStart, monthEnd)).toBe(1_000_000);
      });
    });
  });

  describe("catalog", () => {
    it("reads a seeded model with its pricing and context length", async () => {
      expect(await store.getModel("neuronpool-tiny-chat")).toMatchObject({
        id: "neuronpool-tiny-chat",
        family: "neuronpool",
        context_len: 4096,
        input_microusd_per_token: 1000,
        output_microusd_per_token: 2000,
        enabled: 1,
      });
      expect(await store.getModel("gpt-oss-20b")).toMatchObject({
        id: "gpt-oss-20b",
        context_len: 131072,
        input_microusd_per_token: 15000,
        output_microusd_per_token: 70000,
      });
    });

    it("returns null for an unknown model id", async () => {
      expect(await store.getModel("no-such-model")).toBeNull();
    });

    it("lists the ten enabled seed models", async () => {
      const enabled = await store.listEnabledModels();
      expect(enabled.map((m) => m.id).sort()).toEqual(
        [
          "flux-schnell",
          "gemma-3-12b-it",
          "gpt-oss-20b",
          "llama-3.1-8b-instruct",
          "llama-3.2-1b-instruct",
          "neuronpool-tiny-chat",
          "nomic-embed-text",
          "qwen2.5-7b-instruct",
          "qwen3-30b-a3b",
          "whisper-small",
        ],
      );
      expect(enabled.every((m) => m.enabled === 1)).toBe(true);
    });

    it("exposes modalities_json so a model can declare embedding", async () => {
      const embed = await store.getModel("nomic-embed-text");
      expect(embed).toMatchObject({
        id: "nomic-embed-text",
        family: "nomic",
        modalities_json: '["embedding"]',
        output_microusd_per_token: 0,
      });
      const chat = await store.getModel("neuronpool-tiny-chat");
      expect(JSON.parse(chat!.modalities_json)).toEqual(["text"]);
      expect(JSON.parse(chat!.modalities_json)).not.toContain("embedding");
    });

    it("defaults job kind to chat and persists image/stt media units", async () => {
      const account = await seedAccount();
      const created = await store.createJob(jobRow({ id: "job_chat_kind", buyer_account_id: account.id }));
      expect(created.kind).toBe("chat");
      expect((await store.getJob(created.id))!.kind).toBe("chat");

      const image = await store.createJob(
        jobRow({ id: "job_img", buyer_account_id: account.id, kind: "image", model: "flux-schnell", media_units: null }),
      );
      expect(image.kind).toBe("image");
      const updated = await store.updateJob(image.id, { media_units: 2, status: "completed" }, 2_000);
      expect(updated).toMatchObject({ kind: "image", media_units: 2, status: "completed" });

      const stt = await store.createJob(
        jobRow({ id: "job_stt", buyer_account_id: account.id, kind: "stt", model: "whisper-small" }),
      );
      expect((await store.updateJob(stt.id, { media_units: 5 }, 3_000))?.media_units).toBe(5);
    });

    it("exposes image/stt modalities and per-image / per-second prices", async () => {
      const image = await store.getModel("flux-schnell");
      const stt = await store.getModel("whisper-small");
      expect(image).toMatchObject({
        id: "flux-schnell",
        modalities_json: '["image"]',
        image_microusd: 10_000,
      });
      expect(stt).toMatchObject({
        id: "whisper-small",
        modalities_json: '["stt"]',
        audio_microusd_per_second: 100,
      });
    });

    it("updates public catalog prices and returns null for unknown ids", async () => {
      const before = await store.getModel("neuronpool-tiny-chat");
      expect(before).not.toBeNull();
      expect(await store.updateModelPrices("neuronpool-tiny-chat", 9_999, 8_888)).toMatchObject({
        id: "neuronpool-tiny-chat",
        input_microusd_per_token: 9_999,
        output_microusd_per_token: 8_888,
      });
      expect(await store.getModel("neuronpool-tiny-chat")).toMatchObject({
        input_microusd_per_token: 9_999,
        output_microusd_per_token: 8_888,
      });
      expect(await store.updateModelPrices("no-such-model", 1, 1)).toBeNull();
      await store.updateModelPrices(
        "neuronpool-tiny-chat",
        before!.input_microusd_per_token,
        before!.output_microusd_per_token,
      );
    });
  });

  describe("pricing policy", () => {
    it("returns the default policy when none is stored and round-trips a put", async () => {
      expect(await store.getPricingPolicy()).toMatchObject({
        id: "default",
        target_ratio: 0.5,
        max_change_bps: 1_000,
        min_prompt_microusd: 100,
        enabled: 1,
        last_run_at: 0,
      });
      const saved = await store.putPricingPolicy({
        id: "default",
        target_ratio: 0.4,
        max_change_bps: 500,
        min_prompt_microusd: 200,
        max_prompt_microusd: 1_000_000,
        min_completion_microusd: 200,
        max_completion_microusd: 2_000_000,
        enabled: 1,
        last_run_at: 9,
        updated_at: 9,
      });
      expect(saved).toMatchObject({ target_ratio: 0.4, max_change_bps: 500, last_run_at: 9 });
      expect(await store.getPricingPolicy()).toMatchObject({ target_ratio: 0.4, last_run_at: 9 });
    });

    it("round-trips a frozen per-model override", async () => {
      const row = await store.putPricingOverride({
        model_id: "gpt-oss-20b",
        prompt_microusd: 12_345,
        completion_microusd: null,
        frozen: 1,
        updated_at: 1_000,
      });
      expect(row).toMatchObject({
        model_id: "gpt-oss-20b",
        prompt_microusd: 12_345,
        completion_microusd: null,
        frozen: 1,
      });
      expect(await store.getPricingOverride("gpt-oss-20b")).toMatchObject({ frozen: 1, prompt_microusd: 12_345 });
      expect(await store.getPricingOverride("missing")).toBeNull();
      expect(await store.listPricingOverrides()).toHaveLength(1);
    });

    it("appends price-change history newest-first without prompt/response fields", async () => {
      await store.insertPricingChange({
        id: "pc_1",
        model_id: "gpt-oss-20b",
        old_prompt_microusd: 15_000,
        new_prompt_microusd: 16_500,
        old_completion_microusd: 70_000,
        new_completion_microusd: 75_000,
        median_prompt_microusd: 40_000,
        median_completion_microusd: 150_000,
        reason: "auto",
        created_at: 1_000,
      });
      await store.insertPricingChange({
        id: "pc_2",
        model_id: "gpt-oss-20b",
        old_prompt_microusd: 16_500,
        new_prompt_microusd: 16_500,
        old_completion_microusd: 75_000,
        new_completion_microusd: 80_000,
        median_prompt_microusd: null,
        median_completion_microusd: null,
        reason: "override",
        created_at: 2_000,
      });
      const listed = await store.listPricingChanges("gpt-oss-20b");
      expect(listed.map((r) => r.id)).toEqual(["pc_2", "pc_1"]);
      expect(JSON.stringify(listed)).not.toMatch(/"prompt"|"response"|"messages"|"content"/);
    });
  });

  describe("poe bots", () => {
    it("creates, reads by handle, lists, and upserts poe bots", async () => {
      const account = await seedAccount("poe@example.com");
      const created = await store.upsertPoeBot({
        bot: "neuronpool-gpt-oss-20b",
        model: "gpt-oss-20b",
        account_id: account.id,
        enabled: 1,
        created_at: 1_000,
        updated_at: 1_000,
      });
      expect(created).toMatchObject({ bot: "neuronpool-gpt-oss-20b", model: "gpt-oss-20b", enabled: 1 });
      expect(await store.getPoeBot("neuronpool-gpt-oss-20b")).toMatchObject({
        model: "gpt-oss-20b",
        account_id: account.id,
      });
      expect(await store.getPoeBot("missing")).toBeNull();

      await store.upsertPoeBot({
        bot: "neuronpool-llama-8b",
        model: "llama-3.1-8b-instruct",
        account_id: account.id,
        enabled: 1,
        created_at: 2_000,
        updated_at: 2_000,
      });
      expect((await store.listPoeBots()).map((b) => b.bot).sort()).toEqual([
        "neuronpool-gpt-oss-20b",
        "neuronpool-llama-8b",
      ]);

      const updated = await store.upsertPoeBot({
        bot: "neuronpool-gpt-oss-20b",
        model: "qwen2.5-7b-instruct",
        account_id: account.id,
        enabled: 0,
        created_at: 1_000,
        updated_at: 3_000,
      });
      expect(updated).toMatchObject({ model: "qwen2.5-7b-instruct", enabled: 0, updated_at: 3_000 });
      expect(await store.getPoeBot("neuronpool-gpt-oss-20b")).toMatchObject({
        model: "qwen2.5-7b-instruct",
        enabled: 0,
      });
      expect(await store.listPoeBots()).toHaveLength(2);
    });
  });

  describe("orgs", () => {
    it("creates, reads by id and slug, updates, and rejects a duplicate slug", async () => {
      const created = await store.createOrg(orgRow({ id: "org_a", slug: "acme", name: "Acme", plan: "team", region: "us-east" }));
      expect(created).toMatchObject({ id: "org_a", slug: "acme", plan: "team", region: "us-east" });
      expect(await store.getOrg("org_a")).toMatchObject({ id: "org_a", name: "Acme" });
      expect(await store.getOrg("missing")).toBeNull();
      expect(await store.getOrgBySlug("acme")).toMatchObject({ id: "org_a" });
      expect(await store.getOrgBySlug("missing")).toBeNull();

      const updated = await store.updateOrg("org_a", { name: "Acme Inc", plan: "enterprise", region: null });
      expect(updated).toMatchObject({ name: "Acme Inc", plan: "enterprise", region: null });
      expect(await store.getOrg("org_a")).toMatchObject({ name: "Acme Inc", plan: "enterprise" });
      expect(await store.updateOrg("missing", { name: "x" })).toBeNull();

      let code: string | undefined;
      try {
        await store.createOrg(orgRow({ id: "org_dupe", slug: "acme" }));
      } catch (err) {
        code = (err as { code?: string }).code;
      }
      expect(code).toBe("slug_taken");
    });

    it("defaults plan to community and region to null", async () => {
      const created = await store.createOrg({ id: "org_def", slug: "defaults", name: "Defaults", plan: "community", region: null, created_at: 2_000 });
      expect(created).toMatchObject({ plan: "community", region: null });
      expect(await store.getOrg("org_def")).toMatchObject({ plan: "community", region: null });
    });

    it("rejects an invalid plan via the CHECK constraint", async () => {
      let threw = false;
      try {
        await store.createOrg(orgRow({ id: "org_bad", slug: "bad-plan", plan: "bogus" as Org["plan"] }));
      } catch {
        threw = true;
      }
      if (backend.name === "d1") expect(threw).toBe(true);
    });

    it("tracks membership, roles, lists an account's orgs, and counts owners", async () => {
      const owner = await seedAccount("org_owner@example.com");
      const admin = await seedAccount("org_admin@example.com");
      await store.createOrg(orgRow({ id: "org_m1", slug: "org-m1", created_at: 1_000 }));
      await store.createOrg(orgRow({ id: "org_m2", slug: "org-m2", created_at: 2_000 }));

      await store.addOrgMember({ org_id: "org_m1", account_id: owner.id, role: "owner", created_at: 1_000 });
      await store.addOrgMember({ org_id: "org_m1", account_id: admin.id, role: "member", created_at: 1_500 });
      await store.addOrgMember({ org_id: "org_m2", account_id: owner.id, role: "owner", created_at: 2_000 });
      const dupe = await store.addOrgMember({ org_id: "org_m1", account_id: admin.id, role: "admin", created_at: 9_000 });
      expect(dupe).toMatchObject({ role: "member", created_at: 1_500 });

      expect(await store.getOrgMembership("org_m1", owner.id)).toMatchObject({ role: "owner" });
      expect(await store.getOrgMembership("org_m1", "stranger")).toBeNull();

      const memberIds = (await store.listOrgMembers("org_m1")).map((m) => m.account_id);
      expect(memberIds).toEqual([owner.id, admin.id]);

      expect((await store.listOrgsForAccount(owner.id)).map((o) => o.id)).toEqual(["org_m2", "org_m1"]);
      expect((await store.listOrgsForAccount(admin.id)).map((o) => o.id)).toEqual(["org_m1"]);

      const promoted = await store.setOrgMemberRole("org_m1", admin.id, "auditor");
      expect(promoted).toMatchObject({ account_id: admin.id, role: "auditor" });
      expect(await store.getOrgMembership("org_m1", admin.id)).toMatchObject({ role: "auditor" });
      expect(await store.setOrgMemberRole("org_m1", "stranger", "admin")).toBeNull();

      expect(await store.countOrgOwners("org_m1")).toBe(1);
      await store.setOrgMemberRole("org_m1", admin.id, "owner");
      expect(await store.countOrgOwners("org_m1")).toBe(2);

      expect(await store.removeOrgMember("org_m1", admin.id)).toBe(true);
      expect(await store.removeOrgMember("org_m1", admin.id)).toBe(false);
      expect(await store.countOrgOwners("org_m1")).toBe(1);
      expect((await store.listOrgsForAccount(admin.id))).toEqual([]);
    });

    it("upserts and reads per-org EDR adapter config", async () => {
      await store.createOrg(orgRow({ id: "org_edr_cfg", slug: "org-edr-cfg" }));
      expect(await store.getOrgEdrConfig("org_edr_cfg")).toBeNull();

      const created = await store.upsertOrgEdrConfig(
        orgEdrRow({ org_id: "org_edr_cfg", provider: "falcon", config_enc: "blob-1", min_score: 60, min_trust: "edr" }),
      );
      expect(created).toMatchObject({ provider: "falcon", config_enc: "blob-1", min_score: 60, min_trust: "edr", enabled: 1 });
      expect(await store.getOrgEdrConfig("org_edr_cfg")).toMatchObject({ provider: "falcon", config_enc: "blob-1", min_trust: "edr" });

      const updated = await store.upsertOrgEdrConfig(
        orgEdrRow({ org_id: "org_edr_cfg", provider: "defender", config_enc: "blob-2", min_score: 40, min_trust: "software", updated_at: 2_000 }),
      );
      expect(updated).toMatchObject({ provider: "defender", config_enc: "blob-2", min_score: 40, min_trust: "software" });
      const read = await store.getOrgEdrConfig("org_edr_cfg");
      expect(read).toMatchObject({ provider: "defender", config_enc: "blob-2", created_at: 1_000, updated_at: 2_000 });
    });

    it("rejects an invalid EDR provider via the CHECK constraint", async () => {
      await store.createOrg(orgRow({ id: "org_edr_bad", slug: "org-edr-bad" }));
      let threw = false;
      try {
        await store.upsertOrgEdrConfig(
          orgEdrRow({ org_id: "org_edr_bad", provider: "bogus" as OrgEdrConfig["provider"] }),
        );
      } catch {
        threw = true;
      }
      if (backend.name === "d1") expect(threw).toBe(true);
    });

    it("keeps only the newest rounds of each training", async () => {
      const put = (training: string, number: number) => store.putTrainingRound({ training_id: training, number, closed_at: number, record_json: JSON.stringify({ number, at: number, seconds: 2.5, check: number === 5 ? null : 0.5, loss: 1.25, notes: {}, chunks: Array(number).fill({ host: "a" }) }) }, 3);
      await put("round-b", 1);
      for (const number of [0, 1, 2, 3, 4, 4, 5]) await put("round-a", number);
      expect(await store.listRoundSummaries("round-a", 50)).toEqual([5, 4, 3].map((number) => ({ number, at: number, seconds: 2.5, check: number === 5 ? null : 0.5, loss: 1.25, parts: number })));
      expect(JSON.parse((await store.getTrainingRound("round-a", 4))!.record_json).chunks).toHaveLength(4);
      expect(await store.getTrainingRound("round-a", 2)).toBeNull();
      expect((await store.listRoundSummaries("round-b", 50)).map((row) => row.number)).toEqual([1]);
    });

    it("upserts a versioned org policy document", async () => {
      expect(await store.putOrgPolicy("missing", "{}", 1_000)).toBeNull();
      expect(await store.getOrgPolicy("missing")).toBeNull();

      await store.createOrg(orgRow({ id: "org_pol", slug: "org-pol" }));
      expect(await store.getOrgPolicy("org_pol")).toBeNull();

      const first = await store.putOrgPolicy("org_pol", JSON.stringify({ models: { allow: ["neuronpool-tiny-chat"] } }), 2_000);
      expect(first).toMatchObject({ org_id: "org_pol", version: 1, updated_at: 2_000 });
      expect(JSON.parse(first!.doc_json)).toEqual({ models: { allow: ["neuronpool-tiny-chat"] } });

      const second = await store.putOrgPolicy("org_pol", JSON.stringify({ max_tokens: 128 }), 3_000);
      expect(second).toMatchObject({ version: 2, updated_at: 3_000 });
      expect(JSON.parse(second!.doc_json)).toEqual({ max_tokens: 128 });
      expect(await store.getOrgPolicy("org_pol")).toMatchObject({ version: 2 });
      const together = await Promise.all([4, 5, 6].map((at) => store.putOrgPolicy("org_pol", JSON.stringify({ max_tokens: at }), at * 1_000)));
      expect(together.map((row) => row!.version).sort()).toEqual([3, 4, 5]);
    });

    it("round-trips region, allowed_countries_json, and strict_pool", async () => {
      const created = await store.createOrg(
        orgRow({
          id: "org_res",
          slug: "residency",
          region: "eu",
          allowed_countries_json: JSON.stringify(["DE", "FR"]),
          strict_pool: 1,
        }),
      );
      expect(created).toMatchObject({
        region: "eu",
        allowed_countries_json: JSON.stringify(["DE", "FR"]),
        strict_pool: 1,
      });
      expect(await store.getOrg("org_res")).toMatchObject({
        region: "eu",
        allowed_countries_json: JSON.stringify(["DE", "FR"]),
        strict_pool: 1,
      });

      const updated = await store.updateOrg("org_res", {
        region: "us",
        allowed_countries_json: JSON.stringify(["US"]),
        strict_pool: 0,
      });
      expect(updated).toMatchObject({
        region: "us",
        allowed_countries_json: JSON.stringify(["US"]),
        strict_pool: 0,
      });
      expect(await store.getOrg("org_res")).toMatchObject({
        region: "us",
        allowed_countries_json: JSON.stringify(["US"]),
        strict_pool: 0,
      });
    });

    it("defaults allowed_countries_json to null and strict_pool to 0", async () => {
      const created = await store.createOrg(orgRow({ id: "org_res_def", slug: "res-def" }));
      expect(created).toMatchObject({ allowed_countries_json: null, strict_pool: 0 });
      expect(await store.getOrg("org_res_def")).toMatchObject({ allowed_countries_json: null, strict_pool: 0 });
    });
  });

  describe("handOverOrgHosts", () => {
    it("with no other owner, revokes the account's org host tokens and clears its hosts' org tag for that org only", async () => {
      const member = await seedAccount("org_leaver@example.com");
      const other = await seedAccount("org_stayer@example.com");
      await store.createOrg(orgRow({ id: "org_rv_a", slug: "org-rv-a" }));
      await store.createOrg(orgRow({ id: "org_rv_b", slug: "org-rv-b" }));
      await store.createHostToken(hostTokenRow({ id: "tok_rv_a", account_id: member.id, token_hash: "th_rv_a", prefix: "ht-neuronpool-ra", org_id: "org_rv_a" }));
      await store.createHostToken(hostTokenRow({ id: "tok_rv_b", account_id: member.id, token_hash: "th_rv_b", prefix: "ht-neuronpool-rb", org_id: "org_rv_b" }));
      await store.createHostToken(hostTokenRow({ id: "tok_rv_p", account_id: member.id, token_hash: "th_rv_p", prefix: "ht-neuronpool-rp" }));
      await store.createHostToken(hostTokenRow({ id: "tok_rv_o", account_id: other.id, token_hash: "th_rv_o", prefix: "ht-neuronpool-ro", org_id: "org_rv_a" }));
      await store.upsertHost(hostRow({ id: "host_rv_a", account_id: member.id, org_id: "org_rv_a" }));
      await store.upsertHost(hostRow({ id: "host_rv_b", account_id: member.id, org_id: "org_rv_b" }));
      await store.upsertHost(hostRow({ id: "host_rv_p", account_id: member.id }));
      await store.upsertHost(hostRow({ id: "host_rv_o", account_id: other.id, org_id: "org_rv_a" }));

      expect(await store.handOverOrgHosts("org_rv_a", member.id, 50_000, false)).toEqual({ tokens: 1, hosts: 1, kept: false });

      expect(await store.findHostTokenByHash("th_rv_a")).toBeNull();
      expect(await store.findHostTokenByHash("th_rv_b")).toMatchObject({ id: "tok_rv_b" });
      expect(await store.findHostTokenByHash("th_rv_p")).toMatchObject({ id: "tok_rv_p" });
      expect(await store.findHostTokenByHash("th_rv_o")).toMatchObject({ id: "tok_rv_o" });
      expect((await store.listHostTokens(member.id)).find((t) => t.id === "tok_rv_a")?.revoked_at).toBe(50_000);

      expect(await store.getHost("host_rv_a")).toMatchObject({ org_id: null, updated_at: 50_000 });
      expect((await store.getHost("host_rv_b"))?.org_id).toBe("org_rv_b");
      expect((await store.getHost("host_rv_p"))?.org_id ?? null).toBeNull();
      expect((await store.getHost("host_rv_o"))?.org_id).toBe("org_rv_a");

      expect(await store.handOverOrgHosts("org_rv_a", member.id, 60_000, false)).toEqual({ tokens: 0, hosts: 0, kept: false });
    });
  });

  describe("org SSO", () => {
    function ssoRow(overrides: Partial<OrgSsoConfig> = {}): OrgSsoConfig {
      return {
        org_id: "org_sso",
        type: "oidc",
        issuer: "https://idp.example.test",
        client_id: "client-1",
        client_secret: "secret-not-in-git",
        domain: "acme.test",
        enforced: 0,
        idp_metadata_xml: null,
        idp_cert: null,
        created_at: 1_000,
        updated_at: 1_000,
        ...overrides,
      };
    }

    it("upserts SSO config, looks up by domain, and replaces in place", async () => {
      await store.createOrg(orgRow({ id: "org_sso", slug: "org-sso" }));
      const created = await store.upsertOrgSsoConfig(ssoRow());
      expect(created).toMatchObject({
        org_id: "org_sso",
        type: "oidc",
        issuer: "https://idp.example.test",
        client_id: "client-1",
        client_secret: "secret-not-in-git",
        domain: "acme.test",
        enforced: 0,
      });
      expect(await store.getOrgSsoConfig("org_sso")).toMatchObject({ client_id: "client-1" });
      expect(await store.getOrgSsoConfig("missing")).toBeNull();
      expect(await store.getOrgSsoConfigByDomain("acme.test")).toMatchObject({ org_id: "org_sso" });
      expect(await store.getOrgSsoConfigByDomain("other.test")).toBeNull();

      const updated = await store.upsertOrgSsoConfig(
        ssoRow({ issuer: "https://idp2.example.test", enforced: 1, client_secret: "rotated", updated_at: 2_000 }),
      );
      expect(updated).toMatchObject({ issuer: "https://idp2.example.test", enforced: 1, client_secret: "rotated" });
      expect(await store.getOrgSsoConfig("org_sso")).toMatchObject({ enforced: 1, client_secret: "rotated" });
    });

    it("consumes SSO state once and rejects expired or missing state", async () => {
      await store.createOrg(orgRow({ id: "org_st", slug: "org-st" }));
      await store.putSsoState({
        id: "st_1",
        org_id: "org_st",
        nonce: "nonce-1",
        code_verifier: "verifier-1",
        expires_at: 5_000,
        created_at: 1_000,
      });
      const first = await store.consumeSsoState("st_1", 2_000);
      expect(first).toMatchObject({ nonce: "nonce-1", code_verifier: "verifier-1" });
      expect(await store.consumeSsoState("st_1", 2_000)).toBeNull();
      expect(await store.consumeSsoState("missing", 2_000)).toBeNull();

      await store.putSsoState({
        id: "st_exp",
        org_id: "org_st",
        nonce: "n",
        code_verifier: "v",
        expires_at: 1_000,
        created_at: 1_000,
      });
      expect(await store.consumeSsoState("st_exp", 2_000)).toBeNull();
    });

    it("accepts a SAML assertion id once and rejects a replay", async () => {
      await store.createOrg(orgRow({ id: "org_saml", slug: "org-saml" }));
      expect(await store.rememberSamlAssertion("assert-1", "org_saml", 1_000)).toBe(true);
      expect(await store.rememberSamlAssertion("assert-1", "org_saml", 2_000)).toBe(false);
      expect(await store.rememberSamlAssertion("assert-2", "org_saml", 1_000)).toBe(true);
    });
  });

  describe("SCIM", () => {
    it("upserts a token, finds it by hash, and creates users and groups", async () => {
      const account = await seedAccount("scim@example.com");
      await store.createOrg(orgRow({ id: "org_scim", slug: "org-scim" }));
      await store.addOrgMember({ org_id: "org_scim", account_id: account.id, role: "member", created_at: 1_000 });

      const tok = await store.upsertScimToken({
        org_id: "org_scim",
        token_hash: "hash-scim",
        prefix: "np_scim_aaaa",
        created_at: 1_000,
      });
      expect(tok).toMatchObject({ prefix: "np_scim_aaaa" });
      expect(await store.getScimToken("org_scim")).toMatchObject({ token_hash: "hash-scim" });
      expect(await store.findScimTokenByHash("hash-scim")).toMatchObject({ org_id: "org_scim" });
      expect(await store.findScimTokenByHash("nope")).toBeNull();

      const user = await store.createScimUser({
        id: "su_1",
        org_id: "org_scim",
        account_id: account.id,
        user_name: "scim@example.com",
        external_id: "okta-1",
        active: 1,
        created_at: 1_000,
        updated_at: 1_000,
      });
      expect(user).toMatchObject({ user_name: "scim@example.com", active: 1 });
      expect(await store.getScimUserByUserName("org_scim", "scim@example.com")).toMatchObject({ id: "su_1" });
      expect((await store.listScimUsers("org_scim")).map((u) => u.id)).toEqual(["su_1"]);

      const group = await store.createScimGroup({
        id: "sg_1",
        org_id: "org_scim",
        display_name: "Admins",
        created_at: 1_000,
        updated_at: 1_000,
      });
      expect(await store.setScimGroupMember(group.id, user.id)).toBe(true);
      expect(await store.setScimGroupMember(group.id, user.id)).toBe(false);
      expect(await store.listScimGroupMembers(group.id)).toEqual(["su_1"]);
      expect((await store.listScimGroupsForUser(user.id)).map((g) => g.display_name)).toEqual(["Admins"]);
      expect(await store.removeScimGroupMember(group.id, user.id)).toBe(true);

      const deactivated = await store.updateScimUser(user.id, { active: 0 }, 2_000);
      expect(deactivated).toMatchObject({ active: 0, updated_at: 2_000 });
    });

    it("deletes every session for an account", async () => {
      const account = await seedAccount("sess@example.com");
      await store.createSession(account.id, 1_000, 60_000);
      await store.createSession(account.id, 1_000, 60_000);
      const other = await seedAccount("other-sess@example.com");
      const keep = await store.createSession(other.id, 1_000, 60_000);
      expect(await store.deleteSessionsForAccount(account.id)).toBe(2);
      expect(await store.getSession(keep.id)).toMatchObject({ id: keep.id });
    });
  });

  describe("pools", () => {
    it("creates, reads, updates, and deletes pools", async () => {
      const owner = await seedAccount("owner@example.com");
      const created = await store.createPool(
        poolRow({ id: "pool_a", owner_account_id: owner.id, name: "Squad" }),
      );
      expect(created).toMatchObject({ id: "pool_a", name: "Squad", routing_mode: "prefer-pool", allow_public_spend: 0, split_mode: "host_owner" });
      expect(await store.getPool("pool_a")).toMatchObject({ id: "pool_a", owner_account_id: owner.id });
      expect(await store.getPool("missing")).toBeNull();

      const updated = await store.updatePool(
        "pool_a",
        { name: "Renamed", routing_mode: "pool", allow_public_spend: 1 },
        5_000,
      );
      expect(updated).toMatchObject({ name: "Renamed", routing_mode: "pool", allow_public_spend: 1, updated_at: 5_000 });
      expect(await store.updatePool("missing", { name: "x" }, 5_000)).toBeNull();

      expect(await store.deletePool("pool_a")).toBe(true);
      expect(await store.deletePool("pool_a")).toBe(false);
      expect(await store.getPool("pool_a")).toBeNull();
    });

    it("persists org_id on pools, defaulting to null", async () => {
      const owner = await seedAccount("pool_org@example.com");
      await store.createOrg(orgRow({ id: "org_pool", slug: "org-pool" }));

      const scoped = await store.createPool(
        poolRow({ id: "pool_org", owner_account_id: owner.id, org_id: "org_pool" }),
      );
      expect(scoped.org_id).toBe("org_pool");
      expect((await store.getPool("pool_org"))?.org_id).toBe("org_pool");

      await store.createPool(poolRow({ id: "pool_personal", owner_account_id: owner.id }));
      expect((await store.getPool("pool_personal"))?.org_id ?? null).toBeNull();

      await store.updatePool("pool_org", { name: "Renamed" }, 5_000);
      expect((await store.getPool("pool_org"))?.org_id).toBe("org_pool");
    });

    it("defaults split_mode to host_owner and persists pro_rata_tokens", async () => {
      const owner = await seedAccount("split-mode@example.com");
      const created = await store.createPool(poolRow({ id: "pool_sm", owner_account_id: owner.id }));
      expect(created.split_mode).toBe("host_owner");
      expect((await store.getPool("pool_sm"))?.split_mode).toBe("host_owner");

      const patched = await store.updatePool("pool_sm", { split_mode: "pro_rata_tokens" }, 5_000);
      expect(patched).toMatchObject({ split_mode: "pro_rata_tokens", updated_at: 5_000 });
      expect((await store.getPool("pool_sm"))?.split_mode).toBe("pro_rata_tokens");

      await store.updatePool("pool_sm", { name: "Still split" }, 6_000);
      expect((await store.getPool("pool_sm"))?.split_mode).toBe("pro_rata_tokens");
    });

    it("lists every pool newest first", async () => {
      const owner = await seedAccount("pool_list@example.com");
      expect(await store.listPools()).toEqual([]);
      await store.createPool(poolRow({ id: "pool_old", owner_account_id: owner.id, created_at: 1_000 }));
      await store.createPool(poolRow({ id: "pool_new", owner_account_id: owner.id, created_at: 2_000 }));
      expect((await store.listPools()).map((p) => p.id)).toEqual(["pool_new", "pool_old"]);
    });

    it("tracks membership, roles, and lists pools per account", async () => {
      const owner = await seedAccount("owner2@example.com");
      const friend = await seedAccount("friend@example.com");
      await store.createPool(poolRow({ id: "pool_b", owner_account_id: owner.id, created_at: 1_000 }));
      await store.createPool(poolRow({ id: "pool_c", owner_account_id: owner.id, created_at: 2_000 }));

      await store.addPoolMember({ pool_id: "pool_b", account_id: owner.id, role: "owner", created_at: 1_000 });
      await store.addPoolMember({ pool_id: "pool_b", account_id: friend.id, role: "member", created_at: 1_500 });
      await store.addPoolMember({ pool_id: "pool_c", account_id: owner.id, role: "owner", created_at: 2_000 });
      const dupe = await store.addPoolMember({ pool_id: "pool_b", account_id: friend.id, role: "admin", created_at: 9_000 });
      expect(dupe).toMatchObject({ role: "member", created_at: 1_500 });

      expect(await store.getPoolMembership("pool_b", owner.id)).toMatchObject({ role: "owner" });
      expect(await store.getPoolMembership("pool_b", "stranger")).toBeNull();

      const memberIds = (await store.listPoolMembers("pool_b")).map((m) => m.account_id);
      expect(memberIds).toEqual([owner.id, friend.id]);

      expect((await store.listPoolsForAccount(owner.id)).map((p) => p.id)).toEqual(["pool_c", "pool_b"]);
      expect((await store.listPoolsForAccount(friend.id)).map((p) => p.id)).toEqual(["pool_b"]);

      expect(await store.removePoolMember("pool_b", friend.id, 5_000)).toBe(true);
      expect(await store.removePoolMember("pool_b", friend.id, 5_000)).toBe(false);
      expect(await store.listPoolsForAccount(friend.id)).toEqual([]);
    });

    it("changes a member's role in place and transfers ownership", async () => {
      const owner = await seedAccount("owner_t@example.com");
      const friend = await seedAccount("friend_t@example.com");
      await store.createPool(poolRow({ id: "pool_t", owner_account_id: owner.id }));
      await store.addPoolMember({ pool_id: "pool_t", account_id: owner.id, role: "owner", created_at: 1_000 });
      await store.addPoolMember({ pool_id: "pool_t", account_id: friend.id, role: "member", created_at: 1_500 });

      const promoted = await store.setPoolMemberRole("pool_t", friend.id, "admin", 5_000);
      expect(promoted).toMatchObject({ account_id: friend.id, role: "admin" });
      expect(await store.getPoolMembership("pool_t", friend.id)).toMatchObject({ role: "admin" });
      expect(await store.setPoolMemberRole("pool_t", "stranger", "admin", 5_000)).toBeNull();

      await store.setPoolMemberRole("pool_t", friend.id, "owner", 5_000);
      await store.setPoolMemberRole("pool_t", owner.id, "admin", 5_000);
      const moved = await store.updatePool("pool_t", { owner_account_id: friend.id }, 6_000);
      expect(moved).toMatchObject({ owner_account_id: friend.id, updated_at: 6_000 });
      expect(await store.getPool("pool_t")).toMatchObject({ owner_account_id: friend.id });
      expect(await store.getPoolMembership("pool_t", friend.id)).toMatchObject({ role: "owner" });
      expect(await store.getPoolMembership("pool_t", owner.id)).toMatchObject({ role: "admin" });
    });

    it("attaches hosts and detaches them when the pool is deleted", async () => {
      const owner = await seedAccount("owner3@example.com");
      await store.createPool(poolRow({ id: "pool_d", owner_account_id: owner.id }));
      await store.upsertHost(hostRow({ id: "host_p", account_id: owner.id }));
      await store.addPoolMember({ pool_id: "pool_d", account_id: owner.id, role: "owner", created_at: 1_000 });

      expect(await store.addPoolHost("pool_d", "host_p", 1_000)).toBe(true);
      expect(await store.addPoolHost("pool_d", "host_p", 2_000)).toBe(false);
      expect(await store.listPoolHosts("pool_d")).toEqual(["host_p"]);

      expect(await store.deletePool("pool_d")).toBe(true);
      expect(await store.listPoolHosts("pool_d")).toEqual([]);
      expect(await store.getPoolMembership("pool_d", owner.id)).toBeNull();
    });

    it("deletes a used pool: drops invites/usage, revokes keys, detaches jobs and links", async () => {
      const owner = await seedAccount("owner-used@example.com");
      const friend = await seedAccount("friend-used@example.com");
      await store.createPool(poolRow({ id: "pool_used", owner_account_id: owner.id }));
      await store.addPoolMember({ pool_id: "pool_used", account_id: owner.id, role: "owner", created_at: 1_000 });
      await store.addPoolMember({ pool_id: "pool_used", account_id: friend.id, role: "member", created_at: 1_000 });
      await store.upsertHost(hostRow({ id: "host_used", account_id: owner.id }));
      await store.addPoolHost("pool_used", "host_used", 1_000);
      await store.createPoolInvite(poolInviteRow({ id: "inv_used", pool_id: "pool_used", code: "code-used", created_by: owner.id, created_at: 1_000 }));
      await store.createApiKey(apiKeyRow({ id: "key_pool", account_id: friend.id, key_hash: "hash_pool", prefix: "sk-neuronpool-pk", pool_id: "pool_used" }));
      await store.createApiKey(apiKeyRow({ id: "key_plain", account_id: friend.id, key_hash: "hash_plain", prefix: "sk-neuronpool-pl" }));
      await store.createJob(jobRow({ id: "job_pool", buyer_account_id: friend.id, pool_id: "pool_used", billable: 0, status: "completed" }));
      await store.insertPoolUsage({ id: "use_pool", pool_id: "pool_used", account_id: friend.id, host_id: "host_used", model: "m", prompt_tokens: 1, completion_tokens: 2, created_at: 1_000 });
      await store.upsertDiscordLink({ discord_user_id: "snow_used", account_id: friend.id, pool_id: "pool_used", created_at: 1_000, updated_at: 1_000 });

      expect(await store.countPoolInFlight("pool_used")).toBe(0);
      expect(await store.deletePool("pool_used", 9_000)).toBe(true);

      expect(await store.getPool("pool_used")).toBeNull();
      expect(await store.getPoolInviteByCode("code-used")).toBeNull();
      expect(await store.listPoolUsage("pool_used", 0)).toEqual([]);
      expect(await store.findApiKeyByHash("hash_pool")).toBeNull();
      expect(await store.findApiKeyByHash("hash_plain")).toMatchObject({ id: "key_plain" });
      const job = await store.getJob("job_pool");
      expect(job).toMatchObject({ pool_id: null, billable: 0 });
      expect((await store.listHosts(owner.id)).map((h) => h.id)).toContain("host_used");
    });

    it("revokes only one member's keys for one pool", async () => {
      const owner = await seedAccount("owner-rk@example.com");
      const friend = await seedAccount("friend-rk@example.com");
      await store.createPool(poolRow({ id: "pool_rk", owner_account_id: owner.id }));
      await store.createPool(poolRow({ id: "pool_rk2", owner_account_id: owner.id }));
      await store.createApiKey(apiKeyRow({ id: "rk_a", account_id: friend.id, key_hash: "hash_rk_a", prefix: "sk-neuronpool-ra", pool_id: "pool_rk" }));
      await store.createApiKey(apiKeyRow({ id: "rk_b", account_id: friend.id, key_hash: "hash_rk_b", prefix: "sk-neuronpool-rb", pool_id: "pool_rk2" }));
      await store.createApiKey(apiKeyRow({ id: "rk_c", account_id: owner.id, key_hash: "hash_rk_c", prefix: "sk-neuronpool-rc", pool_id: "pool_rk" }));
      expect(await store.revokePoolApiKeys("pool_rk", friend.id, 7_000)).toBe(1);
      expect(await store.revokePoolApiKeys("pool_rk", friend.id, 8_000)).toBe(0);
      expect(await store.findApiKeyByHash("hash_rk_a")).toBeNull();
      expect(await store.findApiKeyByHash("hash_rk_b")).toMatchObject({ id: "rk_b" });
      expect(await store.findApiKeyByHash("hash_rk_c")).toMatchObject({ id: "rk_c" });
    });

    it("rejects an invalid routing_mode via the CHECK constraint", async () => {
      const owner = await seedAccount("owner4@example.com");
      let threw = false;
      try {
        await store.createPool(
          poolRow({ id: "pool_e", owner_account_id: owner.id, routing_mode: "bogus" as Pool["routing_mode"] }),
        );
      } catch {
        threw = true;
      }
      if (backend.name === "d1") expect(threw).toBe(true);
    });
  });

  describe("pool invites", () => {
    async function seedPool(id = "pool_inv") {
      const owner = await seedAccount(`${id}@example.com`);
      await store.createPool(poolRow({ id, owner_account_id: owner.id }));
      return owner;
    }

    const joiner = async () => (await seedAccount(`${crypto.randomUUID()}@example.com`)).id;

    it("creates, reads by code, lists newest-first, and rejects a duplicate code", async () => {
      const owner = await seedPool();
      const a = await store.createPoolInvite(
        poolInviteRow({ id: "inv_a", pool_id: "pool_inv", code: "code-a", created_by: owner.id, created_at: 1_000 }),
      );
      expect(a).toMatchObject({ id: "inv_a", code: "code-a", uses: 0, revoked_at: null });
      await store.createPoolInvite(
        poolInviteRow({ id: "inv_b", pool_id: "pool_inv", code: "code-b", created_by: owner.id, created_at: 2_000, role: "admin", max_uses: 3 }),
      );

      expect(await store.getPoolInviteByCode("code-a")).toMatchObject({ id: "inv_a" });
      expect(await store.getPoolInviteByCode("missing")).toBeNull();
      expect((await store.listPoolInvites("pool_inv")).map((i) => i.id)).toEqual(["inv_b", "inv_a"]);

      let code: string | undefined;
      try {
        await store.createPoolInvite(poolInviteRow({ id: "inv_dupe", pool_id: "pool_inv", code: "code-a", created_by: owner.id }));
      } catch (err) {
        code = (err as { code?: string }).code;
      }
      expect(code).toBe("invite_code_taken");
    });

    it("revokes an invite once and only within its own pool", async () => {
      const owner = await seedPool();
      await store.createPoolInvite(poolInviteRow({ id: "inv_r", pool_id: "pool_inv", code: "code-r", created_by: owner.id }));

      expect(await store.revokePoolInvite("inv_r", "other_pool", 5_000)).toBe(false);
      expect(await store.revokePoolInvite("inv_r", "pool_inv", 5_000)).toBe(true);
      expect(await store.getPoolInviteByCode("code-r")).toMatchObject({ revoked_at: 5_000 });
      expect(await store.revokePoolInvite("inv_r", "pool_inv", 6_000)).toBe(false);
    });

    it("consumes a live code, enforces max_uses, and rejects expired or revoked codes", async () => {
      const owner = await seedPool();
      await store.createPoolInvite(
        poolInviteRow({ id: "inv_c", pool_id: "pool_inv", code: "code-c", created_by: owner.id, max_uses: 2 }),
      );

      expect(await store.consumePoolInvite("code-c", await joiner(), 1_000)).toMatchObject({ uses: 1 });
      expect(await store.consumePoolInvite("code-c", await joiner(), 1_000)).toMatchObject({ uses: 2 });
      expect(await store.consumePoolInvite("code-c", await joiner(), 1_000)).toBeNull();
      expect(await store.getPoolInviteByCode("code-c")).toMatchObject({ uses: 2 });

      await store.createPoolInvite(
        poolInviteRow({ id: "inv_e", pool_id: "pool_inv", code: "code-e", created_by: owner.id, expires_at: 5_000 }),
      );
      expect(await store.consumePoolInvite("code-e", await joiner(), 5_000)).toBeNull();
      expect(await store.consumePoolInvite("code-e", await joiner(), 4_999)).toMatchObject({ uses: 1 });

      await store.createPoolInvite(
        poolInviteRow({ id: "inv_v", pool_id: "pool_inv", code: "code-v", created_by: owner.id }),
      );
      expect(await store.revokePoolInvite("inv_v", "pool_inv", 2_000)).toBe(true);
      expect(await store.consumePoolInvite("code-v", await joiner(), 3_000)).toBeNull();

      expect(await store.consumePoolInvite("nope", await joiner(), 1_000)).toBeNull();
    });

    it("never lets concurrent redemptions exceed max_uses", async () => {
      const owner = await seedPool();
      await store.createPoolInvite(
        poolInviteRow({ id: "inv_race", pool_id: "pool_inv", code: "code-race", created_by: owner.id, max_uses: 5 }),
      );
      const joiners = await Promise.all(Array.from({ length: 20 }, () => joiner()));
      const results = await Promise.all(
        joiners.map((id) => store.consumePoolInvite("code-race", id, 1_000)),
      );
      expect(results.filter(Boolean).length).toBe(5);
      expect(await store.getPoolInviteByCode("code-race")).toMatchObject({ uses: 5 });
      expect((await store.listPoolMembers("pool_inv")).map((row) => row.account_id).sort()).toEqual(joiners.filter((_, at) => results[at]).sort());

      await store.createPoolInvite(poolInviteRow({ id: "inv_same", pool_id: "pool_inv", code: "code-same", created_by: owner.id, max_uses: 5 }));
      const eager = await joiner();
      const tries = await Promise.all(Array.from({ length: 5 }, () => store.consumePoolInvite("code-same", eager, 1_000)));
      expect(tries.filter(Boolean).length).toBe(1);
      expect(await store.getPoolInviteByCode("code-same")).toMatchObject({ uses: 1 });
    });
  });

  describe("audit log", () => {
    function auditRow(overrides: Partial<Omit<import("../types").AuditEvent, "prev_hash" | "hash">> = {}) {
      return {
        id: "aud_1",
        org_id: null as string | null,
        actor_type: "account",
        actor_id: "acct_1",
        action: "auth.login",
        target_type: "account",
        target_id: "acct_1",
        ip: "1.1.1.1",
        ua: "test",
        meta_json: "{}",
        ts: 1_000,
        ...overrides,
      };
    }

    it("appends hash-chained events, lists oldest-first, and paginates after id", async () => {
      const owner = await seedAccount("audit_owner@example.com");
      await store.createOrg(orgRow({ id: "org_aud", slug: "org-aud" }));
      await store.addOrgMember({ org_id: "org_aud", account_id: owner.id, role: "owner", created_at: 1_000 });

      const a = await store.appendAuditLog(
        auditRow({ id: "aud_a", org_id: "org_aud", action: "org.create", ts: 1_000, actor_id: owner.id }),
      );
      const c = await store.appendAuditLog(
        auditRow({ id: "aud_c", org_id: "org_aud", action: "org.member.add", ts: 2_000, actor_id: owner.id }),
      );
      const b = await store.appendAuditLog(
        auditRow({ id: "aud_b", org_id: "org_aud", action: "org.update", ts: 3_000, actor_id: owner.id }),
      );
      expect(a.prev_hash).toBe("");
      expect(c.prev_hash).toBe(a.hash);
      expect(b.prev_hash).toBe(c.hash);

      const listed = await store.listAuditLog({ orgId: "org_aud" });
      expect(listed.map((e) => e.id)).toEqual(["aud_a", "aud_c", "aud_b"]);
      expect(await verifyAuditChain(listed)).toEqual({ ok: true });

      const page = await store.listAuditLog({ orgId: "org_aud", afterId: "aud_a", limit: 1 });
      expect(page.map((e) => e.id)).toEqual(["aud_c"]);
      const rest = await store.listAuditLog({ orgId: "org_aud", afterId: "aud_c" });
      expect(rest.map((e) => e.id)).toEqual(["aud_b"]);

      const filtered = await store.listAuditLog({ orgId: "org_aud", action: "org.update" });
      expect(filtered.map((e) => e.id)).toEqual(["aud_b"]);
      const byActor = await store.listAuditLog({ orgId: "org_aud", actorId: owner.id });
      expect(byActor).toHaveLength(3);

      const personal = await store.appendAuditLog(auditRow({ id: "aud_p", org_id: null, ts: 4_000 }));
      expect(personal.prev_hash).toBe("");
      expect((await store.listAuditLog({ orgId: "org_aud" })).map((e) => e.id)).toEqual(["aud_a", "aud_c", "aud_b"]);
      expect((await store.getAuditEvent("aud_a"))?.hash).toBe(a.hash);
      expect(await store.getAuditEvent("missing")).toBeNull();
    });

    it("keeps the hash chain when two events share a timestamp", async () => {
      await store.createOrg(orgRow({ id: "org_same", slug: "org-same" }));
      const first = await store.appendAuditLog(
        auditRow({ id: "aud_z", org_id: "org_same", action: "org.create", ts: 5_000 }),
      );
      const second = await store.appendAuditLog(
        auditRow({ id: "aud_a", org_id: "org_same", action: "org.update", ts: 5_000 }),
      );
      expect(second.ts).toBe(5_001);
      expect(second.prev_hash).toBe(first.hash);
      const listed = await store.listAuditLog({ orgId: "org_same" });
      expect(listed.map((e) => e.id)).toEqual(["aud_z", "aud_a"]);
      expect(await verifyAuditChain(listed)).toEqual({ ok: true });
    });

    it("does not mutate prior rows (append-only / immutability)", async () => {
      await store.createOrg(orgRow({ id: "org_imm", slug: "org-imm" }));
      const first = await store.appendAuditLog(auditRow({ id: "imm_1", org_id: "org_imm", action: "org.create" }));
      const listed = await store.listAuditLog({ orgId: "org_imm" });
      listed[0]!.action = "tampered";
      listed[0]!.hash = "deadbeef";
      expect((await store.getAuditEvent("imm_1"))?.action).toBe("org.create");
      expect((await store.getAuditEvent("imm_1"))?.hash).toBe(first.hash);

      const second = await store.appendAuditLog(
        auditRow({ id: "imm_2", org_id: "org_imm", action: "org.update", ts: 2_000 }),
      );
      expect((await store.getAuditEvent("imm_1"))).toMatchObject({ action: "org.create", hash: first.hash });
      expect(second.prev_hash).toBe(first.hash);

      let code: string | undefined;
      try {
        await store.appendAuditLog(auditRow({ id: "imm_1", org_id: "org_imm" }));
      } catch (err) {
        code = (err as { code?: string }).code;
      }
      expect(code).toBe("audit_id_taken");
    });

    it("round-trips the SIEM delivery cursor", async () => {
      expect(await store.getAuditSiemState()).toBeNull();
      const saved = await store.putAuditSiemState({
        id: "default",
        last_exported_id: "aud_a",
        last_exported_ts: 1_000,
        last_ok_at: 2_000,
        last_error: null,
        fail_count: 0,
        backoff_until: 0,
      });
      expect(saved).toMatchObject({ last_exported_id: "aud_a", last_exported_ts: 1_000 });
      expect(await store.getAuditSiemState()).toMatchObject({ last_exported_id: "aud_a", fail_count: 0 });

      await store.putAuditSiemState({
        id: "default",
        last_exported_id: "aud_b",
        last_exported_ts: 3_000,
        last_ok_at: 4_000,
        last_error: "http_503",
        fail_count: 2,
        backoff_until: 9_000,
      });
      expect(await store.getAuditSiemState()).toMatchObject({
        last_exported_id: "aud_b",
        last_error: "http_503",
        fail_count: 2,
        backoff_until: 9_000,
      });
    });
  });

  describe("org models", () => {
    function orgModelRow(overrides: Partial<OrgModel> = {}): OrgModel {
      return {
        org_id: "org_a",
        model_id: "acme-secure-8b",
        artifacts_json: JSON.stringify({
          gguf: {
            url: "https://s3.example.test/acme/acme-secure-8b.gguf?X-Amz-Signature=deadbeef",
            sha256: "abc",
            size: 1024,
            source: "s3",
          },
        }),
        context_length: 8192,
        visibility: "private",
        ...overrides,
      };
    }

    it("upserts an overlay that only the owning org can list or get", async () => {
      await store.createOrg(orgRow({ id: "org_a", slug: "acme-models" }));
      await store.createOrg(orgRow({ id: "org_b", slug: "other-models" }));

      const created = await store.upsertOrgModel(orgModelRow());
      expect(created).toMatchObject({ org_id: "org_a", model_id: "acme-secure-8b", visibility: "private", context_length: 8192 });
      expect(await store.getOrgModel("org_a", "acme-secure-8b")).toMatchObject({ model_id: "acme-secure-8b", context_length: 8192 });
      expect(await store.listOrgModels("org_a").then((rows) => rows.map((r) => r.model_id))).toEqual(["acme-secure-8b"]);

      expect(await store.getOrgModel("org_b", "acme-secure-8b")).toBeNull();
      expect(await store.listOrgModels("org_b")).toEqual([]);

      const replaced = await store.upsertOrgModel(orgModelRow({ artifacts_json: '{"gguf":{"url":"https://r2.example.test/v2","sha256":"def","size":2}}', context_length: 16384 }));
      expect(replaced.context_length).toBe(16384);
      expect(await store.getOrgModel("org_a", "acme-secure-8b")).toMatchObject({ context_length: 16384 });
    });

    it("deletes an overlay row only for the owning org and reports whether one existed", async () => {
      await store.createOrg(orgRow({ id: "org_a", slug: "acme-delete" }));
      await store.createOrg(orgRow({ id: "org_b", slug: "other-delete" }));
      await store.upsertOrgModel(orgModelRow());
      await store.upsertOrgModel(orgModelRow({ model_id: "acme-keep-8b" }));

      expect(await store.deleteOrgModel("org_b", "acme-secure-8b")).toBe(false);
      expect(await store.getOrgModel("org_a", "acme-secure-8b")).toMatchObject({ context_length: 8192 });

      expect(await store.deleteOrgModel("org_a", "acme-secure-8b")).toBe(true);
      expect(await store.getOrgModel("org_a", "acme-secure-8b")).toBeNull();
      expect((await store.listOrgModels("org_a")).map((r) => r.model_id)).toEqual(["acme-keep-8b"]);
      expect((await listEnabledModels(store, "org_a")).map((m) => m.id)).not.toContain("acme-secure-8b");

      expect(await store.deleteOrgModel("org_a", "acme-secure-8b")).toBe(false);
      expect(await store.getOrgModel("org_a", "acme-keep-8b")).not.toBeNull();
    });

    it("lists the overlay on an org key and prices private models at 0", async () => {
      await store.createOrg(orgRow({ id: "org_a", slug: "acme-price" }));
      await store.createOrg(orgRow({ id: "org_b", slug: "other-price" }));
      await store.upsertOrgModel(orgModelRow());

      const forA = await listEnabledModels(store, "org_a");
      expect(forA.map((m) => m.id)).toContain("acme-secure-8b");
      const privateModel = forA.find((m) => m.id === "acme-secure-8b")!;
      expect(privateModel).toMatchObject({
        id: "acme-secure-8b",
        context_len: 8192,
        input_microusd_per_token: 0,
        output_microusd_per_token: 0,
        visibility: "private",
        org_id: "org_a",
      });
      expect(priceForModel(privateModel, 1_000_000, 1_000_000)).toBe(0);
      expect(priceForModel(orgModelToCatalog(orgModelRow()), 500, 4096)).toBe(0);

      const forB = await listEnabledModels(store, "org_b");
      expect(forB.map((m) => m.id)).not.toContain("acme-secure-8b");
      const publicOnly = await listEnabledModels(store);
      expect(publicOnly.map((m) => m.id)).not.toContain("acme-secure-8b");
    });
  });

  describe("verification", () => {
    it("round-trips a verifier registry row and preserves host unverifiable across re-register", async () => {
      const account = await seedAccount("verify-reg@example.com");
      await store.upsertHost(hostRow({ id: "host_vreg", account_id: account.id }));
      const flagged = await store.updateHostUnverifiable("host_vreg", 1, 2_000);
      expect(flagged).toMatchObject({ id: "host_vreg", unverifiable: 1, updated_at: 2_000 });
      await store.upsertHost(hostRow({ id: "host_vreg", account_id: account.id, hostname: "renamed" }));
      expect(await store.getHost("host_vreg")).toMatchObject({ hostname: "renamed", unverifiable: 1 });

      const row = await store.upsertVerifier({
        host_id: "host_vreg",
        account_id: account.id,
        artifact_sha256: "abc".repeat(8),
        backend: "cuda",
        quant: "Q4_K_M",
        last_heartbeat_at: 10_000,
        created_at: 1,
        updated_at: 1,
      });
      expect(row).toMatchObject({ host_id: "host_vreg", backend: "cuda", quant: "Q4_K_M" });
      expect(await store.getVerifier("host_vreg")).toMatchObject({ artifact_sha256: "abc".repeat(8) });
      expect((await store.listVerifiers()).map((v) => v.host_id)).toEqual(["host_vreg"]);
    });


    it("does not lease a public job to an unverifiable host; pool and self jobs still lease", async () => {
      const account = await seedAccount("verify-lease@example.com");
      await store.upsertHost(hostRow({ id: "host_unv", account_id: account.id, last_heartbeat_at: 100_000 }));
      await store.updateHostUnverifiable("host_unv", 1, 100_000);
      await store.createJob(jobRow({ id: "job_pub_unv", buyer_account_id: account.id, model: "llamacpp", created_at: 1 }));
      expect(await store.leaseNextJob("host_unv", 100_000, LEASE_MS, OFFLINE_AFTER_MS)).toBeNull();

      await store.createPool(poolRow({ id: "pool_unv", owner_account_id: account.id }));
      await store.addPoolHost("pool_unv", "host_unv", 1_000);
      await store.createJob(
        jobRow({
          id: "job_pool_unv",
          buyer_account_id: account.id,
          model: "llamacpp",
          pool_id: "pool_unv",
          billable: 0,
          created_at: 2,
        }),
      );
      expect(await store.leaseNextJob("host_unv", 100_000, LEASE_MS, OFFLINE_AFTER_MS)).toMatchObject({ id: "job_pool_unv" });
    });

  });

  describe("job commitment", () => {
    it("persists jobs.commitment and defaults to null", async () => {
      const account = await seedAccount("commit-blob@example.com");
      await store.upsertHost(hostRow({ id: "host_commit", account_id: account.id }));
      const created = await store.createJob(
        jobRow({
          id: "job_commit",
          buyer_account_id: account.id,
          host_id: "host_commit",
          status: "completed",
          model: "neuronpool-tiny-chat",
          completed_at: 5_000,
          commitment: "Y29tbWl0",
        }),
      );
      expect(created.commitment).toBe("Y29tbWl0");
      expect((await store.getJob("job_commit"))?.commitment).toBe("Y29tbWl0");
      const patched = await store.updateJob("job_commit", { commitment: "bmV3Y29tbWl0" }, 6_000);
      expect(patched?.commitment).toBe("bmV3Y29tbWl0");
      expect((await store.getJob("job_commit"))?.commitment).toBe("bmV3Y29tbWl0");

      const plain = await store.createJob(
        jobRow({ id: "job_no_commit", buyer_account_id: account.id, host_id: "host_commit" }),
      );
      expect(plain.commitment ?? null).toBeNull();
    });
  });

  describe("org pilot rollup", () => {
    it("aggregates member usage and lists org hosts without leaking other tenants", async () => {
      const owner = await seedAccount("pilot-owner@example.com");
      const member = await seedAccount("pilot-member@example.com");
      const outsider = await seedAccount("pilot-out@example.com");
      await store.createOrg(orgRow({ id: "org_pilot", slug: "org-pilot" }));
      await store.addOrgMember({ org_id: "org_pilot", account_id: owner.id, role: "owner", created_at: 1_000 });
      await store.addOrgMember({ org_id: "org_pilot", account_id: member.id, role: "member", created_at: 1_500 });

      await store.upsertHost(hostRow({ id: "h_org", account_id: owner.id, org_id: "org_pilot" }));
      await store.upsertHost(hostRow({ id: "h_member", account_id: member.id, hostname: "mac1" }));
      await store.upsertHost(hostRow({ id: "h_out", account_id: outsider.id, hostname: "public" }));

      await store.createJob(
        jobRow({
          id: "jp_owner",
          buyer_account_id: owner.id,
          host_id: "h_org",
          status: "completed",
          created_at: 5_000,
          prompt_tokens: 10,
          completion_tokens: 4,
          gross_microusd: 40,
        }),
      );
      await store.createJob(
        jobRow({
          id: "jp_member",
          buyer_account_id: member.id,
          host_id: "h_member",
          status: "completed",
          created_at: 6_000,
          prompt_tokens: 3,
          completion_tokens: 2,
          gross_microusd: 10,
        }),
      );
      await store.createJob(
        jobRow({
          id: "jp_old",
          buyer_account_id: owner.id,
          status: "completed",
          created_at: 1_000,
          prompt_tokens: 99,
          completion_tokens: 99,
          gross_microusd: 99,
        }),
      );
      await store.createJob(
        jobRow({
          id: "jp_out",
          buyer_account_id: outsider.id,
          status: "completed",
          created_at: 6_000,
          prompt_tokens: 1_000,
          completion_tokens: 1_000,
          gross_microusd: 1_000,
        }),
      );

      const ownerUsage = await store.usageForAccount(owner.id, 5_000);
      const memberUsage = await store.usageForAccount(member.id, 5_000);
      const orgUsage = await store.usageForOrg("org_pilot", 5_000);
      expect(orgUsage).toEqual({
        jobs: ownerUsage.jobs + memberUsage.jobs,
        prompt_tokens: ownerUsage.prompt_tokens + memberUsage.prompt_tokens,
        completion_tokens: ownerUsage.completion_tokens + memberUsage.completion_tokens,
        spend_microusd: ownerUsage.spend_microusd + memberUsage.spend_microusd,
      });
      expect(orgUsage).toEqual({ jobs: 2, prompt_tokens: 13, completion_tokens: 6, spend_microusd: 50 });

      const hostIds = (await store.listHostsForOrg("org_pilot")).map((h) => h.id).sort();
      expect(hostIds).toEqual(["h_member", "h_org"]);
      expect((await store.orgUsageByModel("org_pilot", 5_000)).reduce((sum, row) => sum + row.jobs, 0)).toBe(2);
    });
  });

  describe("referrals", () => {
    it("creates one code per account, applies once, and credits exactly once", async () => {
      const referrer = await seedAccount("ref-owner@example.com");
      const referee = await seedAccount("ref-buyer@example.com");
      const other = await seedAccount("ref-other@example.com");

      const created = await store.createReferralCode({
        account_id: referrer.id,
        code: "share01",
        created_at: 1_000,
      });
      expect(created).toMatchObject({ account_id: referrer.id, code: "share01" });
      expect(await store.getReferralCode(referrer.id)).toMatchObject({ code: "share01" });
      expect(await store.getReferralCodeByCode("share01")).toMatchObject({ account_id: referrer.id });

      let exists: string | undefined;
      try {
        await store.createReferralCode({ account_id: referrer.id, code: "share02", created_at: 2_000 });
      } catch (err) {
        exists = (err as { code?: string }).code;
      }
      expect(exists).toBe("referral_exists");

      let taken: string | undefined;
      try {
        await store.createReferralCode({ account_id: other.id, code: "share01", created_at: 2_000 });
      } catch (err) {
        taken = (err as { code?: string }).code;
      }
      expect(taken).toBe("referral_code_taken");

      const applied = await store.applyReferral({
        referee_id: referee.id,
        referrer_id: referrer.id,
        code: "share01",
        applied_at: 3_000,
        credited_at: null,
      });
      expect(applied).toMatchObject({ referee_id: referee.id, referrer_id: referrer.id, credited_at: null });
      expect(
        await store.applyReferral({
          referee_id: referee.id,
          referrer_id: referrer.id,
          code: "share01",
          applied_at: 4_000,
          credited_at: null,
        }),
      ).toBeNull();
      expect(await store.getReferralByReferee(referee.id)).toMatchObject({ code: "share01", applied_at: 3_000 });
      expect((await store.listReferralsByReferrer(referrer.id)).map((r) => r.referee_id)).toEqual([referee.id]);

      const credited = await store.markReferralCredited(referee.id, 5_000);
      expect(credited).toMatchObject({ credited_at: 5_000 });
      expect(await store.markReferralCredited(referee.id, 6_000)).toBeNull();
      expect(await store.getReferralByReferee(referee.id)).toMatchObject({ credited_at: 5_000 });

      expect(await store.referralStats(referrer.id)).toEqual({
        code: "share01",
        referrals: 1,
        credited: 1,
        credits_earned_microusd: 2_000_000,
        applied_code: null,
      });
      expect(await store.referralStats(referee.id)).toEqual({
        code: null,
        referrals: 0,
        credited: 0,
        credits_earned_microusd: 0,
        applied_code: "share01",
      });
    });
  });

  describe("usdc deposits", () => {
    it("inserts once per on-chain tx hash and rejects a duplicate (case-insensitive)", async () => {
      const account = await seedAccount("usdc-store@example.com");
      const tx = `0x${"ab".repeat(32)}`;
      const row = {
        tx_hash: tx,
        account_id: account.id,
        amount_microusd: 10_000_000,
        chain: "base",
        asset: "usdc",
        provider: "hosted",
        webhook_json: "{}",
        created_at: 1_000,
      };
      expect(await store.recordUsdcDeposit(row)).toBe(true);
      expect(await store.getUsdcDeposit(tx)).toMatchObject({
        tx_hash: tx,
        account_id: account.id,
        amount_microusd: 10_000_000,
        chain: "base",
        asset: "usdc",
        provider: "hosted",
      });
      expect(await store.recordUsdcDeposit({ ...row, created_at: 2_000, webhook_json: "replay" })).toBe(false);
      expect(await store.recordUsdcDeposit({ ...row, tx_hash: tx.toUpperCase(), created_at: 3_000 })).toBe(false);
      expect(await store.getUsdcDeposit(tx.toUpperCase())).toMatchObject({ tx_hash: tx, created_at: 1_000, webhook_json: "{}" });
      expect(await store.getUsdcDeposit(`0x${"cd".repeat(32)}`)).toBeNull();
    });
  });

  describe("discord links", () => {
    it("upserts by discord_user_id, preserves created_at, and looks up by account", async () => {
      const account = await seedAccount("discord-store@example.com");
      const other = await seedAccount("discord-store-2@example.com");
      await store.createPool(
        poolRow({ id: "pool_discord", owner_account_id: account.id, name: "Discord Pool" }),
      );
      const first = await store.upsertDiscordLink({
        discord_user_id: "user_snowflake",
        account_id: account.id,
        pool_id: "pool_discord",
        created_at: 1_000,
        updated_at: 1_000,
      });
      expect(first).toMatchObject({
        discord_user_id: "user_snowflake",
        account_id: account.id,
        pool_id: "pool_discord",
        created_at: 1_000,
        updated_at: 1_000,
      });
      expect(await store.getDiscordLinkByUserId("user_snowflake")).toMatchObject({ account_id: account.id });
      expect(await store.getDiscordLinkByAccountId(account.id)).toMatchObject({ discord_user_id: "user_snowflake" });
      expect(await store.getDiscordLinkByUserId("missing")).toBeNull();
      expect(await store.getDiscordLinkByAccountId(other.id)).toBeNull();

      const relinked = await store.upsertDiscordLink({
        discord_user_id: "user_snowflake",
        account_id: other.id,
        pool_id: null,
        created_at: 9_999,
        updated_at: 2_000,
      });
      expect(relinked).toMatchObject({
        account_id: other.id,
        pool_id: null,
        created_at: 1_000,
        updated_at: 2_000,
      });
      expect(await store.getDiscordLinkByAccountId(account.id)).toBeNull();
      expect(await store.getDiscordLinkByAccountId(other.id)).toMatchObject({ discord_user_id: "user_snowflake" });
    });
  });

  describe("device codes", () => {
    function deviceRow(overrides: Partial<import("../types").DeviceCode> = {}): import("../types").DeviceCode {
      return {
        device_code: "dc_hash_a",
        user_code: "ABCD2345",
        account_id: null,
        status: "pending",
        expires_at: 10_000,
        interval_s: 5,
        last_polled_at: null,
        created_at: 1_000,
        ...overrides,
      };
    }

    it("creates, looks up, approves, consumes once, and expires", async () => {
      const account = await seedAccount("device-store@example.com");
      const created = await store.createDeviceCode(deviceRow());
      expect(created).toMatchObject({ user_code: "ABCD2345", status: "pending", account_id: null });
      expect(await store.getDeviceCode("dc_hash_a")).toMatchObject({ user_code: "ABCD2345" });
      expect(await store.getDeviceCodeByUserCode("abcd-2345")).toMatchObject({ device_code: "dc_hash_a" });

      const approved = await store.approveDeviceCode("ABCD2345", account.id, 2_000);
      expect(approved).toMatchObject({ status: "approved", account_id: account.id });
      expect(await store.approveDeviceCode("ABCD2345", account.id, 2_100)).toMatchObject({ status: "approved" });

      const consumed = await store.consumeDeviceCode("dc_hash_a", 3_000);
      expect(consumed).toMatchObject({ status: "used", account_id: account.id });
      expect(await store.consumeDeviceCode("dc_hash_a", 3_100)).toBeNull();
      expect(await store.getDeviceCode("dc_hash_a")).toMatchObject({ status: "used" });

      await store.createDeviceCode(deviceRow({ device_code: "dc_hash_exp", user_code: "WXYZ6789", expires_at: 4_000 }));
      expect(await store.expireDeviceCode("dc_hash_exp", 4_000)).toBe(true);
      expect(await store.getDeviceCode("dc_hash_exp")).toMatchObject({ status: "expired" });
      expect(await store.expireDeviceCode("dc_hash_exp", 5_000)).toBe(false);
    });

    it("records last_polled_at and rejects a second user_code", async () => {
      await store.createDeviceCode(deviceRow({ device_code: "dc_poll", user_code: "POLL2345" }));
      const touched = await store.recordDeviceCodePoll("dc_poll", 2_500);
      expect(touched).toMatchObject({ last_polled_at: 2_500 });
      expect(await store.recordDeviceCodePoll("missing", 1)).toBeNull();

      let taken: string | undefined;
      try {
        await store.createDeviceCode(deviceRow({ device_code: "dc_other", user_code: "poll2345" }));
      } catch (err) {
        taken = (err as { code?: string }).code;
      }
      expect(taken).toBe("user_code_taken");
      expect(await store.approveDeviceCode("POLL2345", "acct_nope", 20_000)).toBeNull();
    });

    it("purges rows past their expiry oldest first, whatever their status, and frees the user_code", async () => {
      await store.createDeviceCode(deviceRow({ device_code: "dc_dead_used", user_code: "DEAD2345", status: "used", expires_at: 2_000 }));
      await store.createDeviceCode(deviceRow({ device_code: "dc_dead_pending", user_code: "DEAD6789", expires_at: 1_000 }));
      await store.createDeviceCode(deviceRow({ device_code: "dc_edge", user_code: "EDGE2345", expires_at: 5_000 }));
      await store.createDeviceCode(deviceRow({ device_code: "dc_live", user_code: "LIVE2345", expires_at: 9_000 }));

      expect(await store.purgeDeviceCodes(5_000, 1)).toBe(1);
      expect(await store.getDeviceCode("dc_dead_pending")).toBeNull();
      expect(await store.getDeviceCode("dc_dead_used")).toMatchObject({ status: "used" });
      expect(await store.purgeDeviceCodes(5_000, 10)).toBe(1);
      expect(await store.getDeviceCode("dc_dead_used")).toBeNull();
      expect(await store.getDeviceCode("dc_edge")).toMatchObject({ status: "pending" });
      expect(await store.getDeviceCode("dc_live")).toMatchObject({ status: "pending" });
      expect(await store.purgeDeviceCodes(5_000, 10)).toBe(0);

      expect(await store.getDeviceCodeByUserCode("dead-6789")).toBeNull();
      const reissued = await store.createDeviceCode(deviceRow({ device_code: "dc_reissued", user_code: "dead-6789", expires_at: 9_000 }));
      expect(reissued).toMatchObject({ user_code: "DEAD6789", status: "pending" });
    });
  });

  describe("account deletion", () => {
    it("defaults deletion timestamps to null", async () => {
      const account = await seedAccount("del-default@example.com");
      expect(account).toMatchObject({
        deletion_requested_at: null,
        deletion_finalize_at: null,
        deletion_finalized_at: null,
      });
      expect(await store.listAccountsPendingDeletion(10_000)).toEqual([]);
    });

    it("reindexes email, lists pending deletions, and drops sessions", async () => {
      const account = await seedAccount("keep@example.com");
      const other = await seedAccount("other-del@example.com");
      const session = await store.createSession(account.id, 1_000, 60_000);
      const otherSession = await store.createSession(other.id, 1_000, 60_000);

      const scheduled = await store.updateAccount(
        account.id,
        {
          email: `deleted-${account.id}@invalid.invalid`,
          deletion_requested_at: 2_000,
          deletion_finalize_at: 9_000,
        },
        2_000,
      );
      expect(scheduled).toMatchObject({
        email: `deleted-${account.id}@invalid.invalid`,
        deletion_requested_at: 2_000,
        deletion_finalize_at: 9_000,
        deletion_finalized_at: null,
      });
      expect(await store.getAccountByEmail("keep@example.com")).toBeNull();
      expect(await store.getAccountByEmail(`deleted-${account.id}@invalid.invalid`)).toMatchObject({ id: account.id });
      expect(await store.createAccount("keep@example.com", "pw-hash", 3_000)).toMatchObject({ email: "keep@example.com" });

      expect((await store.listAccountsPendingDeletion(8_999)).map((a) => a.id)).toEqual([]);
      expect((await store.listAccountsPendingDeletion(9_000)).map((a) => a.id)).toEqual([account.id]);
      expect((await store.listAccountsPendingDeletion(9_000, 0)).map((a) => a.id)).toEqual([]);

      expect(await store.deleteSessionsForAccount(account.id)).toBe(1);
      expect(await store.getSession(session.id)).toBeNull();
      expect(await store.getSession(otherSession.id)).toMatchObject({ id: otherSession.id });
      expect(await store.deleteSessionsForAccount(account.id)).toBe(0);
    });
  });

  describe("federation peers + settlements", () => {
    it("stores a peer, verified summary, and settlement", async () => {
      const peer = await store.upsertFederationPeer({
        id: "peer_1",
        url: "https://peer.example",
        name: "Peer",
        coordinator_id: "peer-coord",
        pubkey: "pub",
        federation_key: "fed-key",
        share_bps: 8000,
        last_fetched_at: null,
        last_error: null,
        created_at: 1_000,
        updated_at: 1_000,
      });
      expect(peer.url).toBe("https://peer.example");
      expect((await store.listFederationPeers()).map((p) => p.id)).toEqual(["peer_1"]);
      await store.putFederationSummary({
        peer_id: "peer_1",
        coordinator_id: "peer-coord",
        payload_json: "{\"models\":[]}",
        signature: "sig",
        fetched_at: 2_000,
      });
      expect(await store.getFederationSummary("peer_1")).toMatchObject({ signature: "sig", fetched_at: 2_000 });
      const settlement = await store.insertFederationSettlement({
        id: "set_1",
        peer_id: "peer_1",
        job_id: "job_fed",
        model: "neuronpool-tiny-chat",
        prompt_tokens: 4,
        completion_tokens: 2,
        gross_microusd: 100,
        peer_share_microusd: 80,
        created_at: 3_000,
      });
      expect(settlement.peer_share_microusd).toBe(80);
      expect(await store.listFederationSettlements("peer_1")).toHaveLength(1);
      const updated = await store.updateFederationPeer("peer_1", { last_error: "bad_signature" }, 4_000);
      expect(updated?.last_error).toBe("bad_signature");
    });
  });
});
