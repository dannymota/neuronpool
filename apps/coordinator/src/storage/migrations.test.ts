import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

describe("hosts.runner CHECK", () => {
  it("phase-1 migration allows llamacpp and mlx", () => {
    const init = fs.readFileSync(path.resolve("apps/coordinator/migrations/0001_init.sql"), "utf8");
    const mig = fs.readFileSync(path.resolve("apps/coordinator/migrations/0002_allow_mlx_runner.sql"), "utf8");
    expect(init).toMatch(/CHECK \(runner = 'llamacpp'\)/);
    expect(mig).toMatch(/CHECK \(runner IN \('llamacpp', 'mlx'\)\)/);
  });

  it("rebuilds jobs with hosts so D1 FKs survive the runner CHECK change", () => {
    const mig = fs.readFileSync(path.resolve("apps/coordinator/migrations/0002_allow_mlx_runner.sql"), "utf8");
    expect(mig).toMatch(/CREATE TABLE jobs_new/);
    expect(mig).toMatch(/host_id TEXT REFERENCES hosts_new\(id\)/);
    expect(mig).toMatch(/DROP TABLE jobs[\s\S]*DROP TABLE hosts/);
    expect(mig).toMatch(/CREATE INDEX idx_jobs_status_created ON jobs/);
    expect(mig).toMatch(/CREATE INDEX idx_jobs_host_status ON jobs/);
  });
});

describe("models catalog migration (0003)", () => {
  const sql = fs.readFileSync(path.resolve("apps/coordinator/migrations/0003_models_catalog.sql"), "utf8");

  it("creates the models table with per-model pricing columns", () => {
    expect(sql).toMatch(/CREATE TABLE models/);
    for (const col of [
      "id TEXT PRIMARY KEY",
      "family TEXT NOT NULL",
      "params_b REAL",
      "quant TEXT",
      "context_len INTEGER NOT NULL",
      "min_ram_gb INTEGER",
      "input_microusd_per_token INTEGER NOT NULL",
      "output_microusd_per_token INTEGER NOT NULL",
      "modalities_json TEXT NOT NULL",
      "enabled INTEGER NOT NULL",
      "created_at INTEGER NOT NULL",
    ]) {
      expect(sql).toContain(col);
    }
  });

  it("seeds 7 rows: the six public models plus the neuronpool-tiny-chat dogfood row", () => {
    const seeded = [
      "llama-3.2-1b-instruct",
      "llama-3.1-8b-instruct",
      "qwen2.5-7b-instruct",
      "gemma-3-12b-it",
      "qwen3-30b-a3b",
      "gpt-oss-20b",
      "neuronpool-tiny-chat",
    ];
    for (const id of seeded) expect(sql).toContain(`'${id}'`);
    const rows = sql.match(/\(\s*'[a-z0-9.\-]+',\s*'[a-z-]+',/gi) ?? [];
    expect(rows).toHaveLength(seeded.length);
    expect(sql).toMatch(/'gpt-oss-20b'[^)]*15000,\s*70000/);
  });
});

describe("pool usage migration (0012)", () => {
  const sql = fs.readFileSync(path.resolve("apps/coordinator/migrations/0012_pool_usage.sql"), "utf8");

  it("adds pool_id and a non-null billable default to jobs", () => {
    expect(sql).toMatch(/ALTER TABLE jobs ADD COLUMN pool_id TEXT REFERENCES pools\(id\)/);
    expect(sql).toMatch(/ALTER TABLE jobs ADD COLUMN billable INTEGER NOT NULL DEFAULT 1/);
  });

  it("creates pool_usage with per-completion token columns", () => {
    expect(sql).toMatch(/CREATE TABLE pool_usage/);
    for (const col of [
      "id TEXT PRIMARY KEY",
      "pool_id TEXT REFERENCES pools(id)",
      "account_id TEXT NOT NULL REFERENCES accounts(id)",
      "host_id TEXT REFERENCES hosts(id)",
      "model TEXT NOT NULL",
      "prompt_tokens INTEGER NOT NULL DEFAULT 0",
      "completion_tokens INTEGER NOT NULL DEFAULT 0",
      "created_at INTEGER NOT NULL",
    ]) {
      expect(sql).toContain(col);
    }
  });
});

describe("host reputation migration (0017)", () => {
  const sql = fs.readFileSync(path.resolve("apps/coordinator/migrations/0017_host_reputation.sql"), "utf8");

  it("adds latency EWMA columns to hosts", () => {
    expect(sql).toMatch(/ALTER TABLE hosts ADD COLUMN ttft_ewma_ms REAL/);
    expect(sql).toMatch(/ALTER TABLE hosts ADD COLUMN tps_ewma REAL/);
  });

  it("adds reputation, probation, and quarantine with F9 defaults", () => {
    expect(sql).toMatch(/ALTER TABLE hosts ADD COLUMN reputation INTEGER NOT NULL DEFAULT 50/);
    expect(sql).toMatch(/ALTER TABLE hosts ADD COLUMN probation INTEGER NOT NULL DEFAULT 1/);
    expect(sql).toMatch(/ALTER TABLE hosts ADD COLUMN quarantined INTEGER NOT NULL DEFAULT 0/);
    expect(sql).toMatch(/ALTER TABLE hosts ADD COLUMN canary_passes INTEGER NOT NULL DEFAULT 0/);
    expect(sql).toMatch(/ALTER TABLE hosts ADD COLUMN success_count INTEGER NOT NULL DEFAULT 0/);
  });

  it("creates the shadow_jobs ledger with no prompt/response columns", () => {
    expect(sql).toMatch(/CREATE TABLE shadow_jobs/);
    for (const col of [
      "id TEXT PRIMARY KEY",
      "source_job_id TEXT NOT NULL REFERENCES jobs(id)",
      "host_id TEXT NOT NULL REFERENCES hosts(id)",
      "kind TEXT NOT NULL CHECK (kind IN ('canary', 'duplicate'))",
      "verdict TEXT CHECK (verdict IN ('pass', 'mismatch'))",
      "created_at INTEGER NOT NULL",
      "resolved_at INTEGER",
    ]) {
      expect(sql).toContain(col);
    }
    const executable = sql
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    expect(executable).not.toMatch(/prompt_json|request_json|result_json|response/);
  });
});

describe("earnings holdback migration (0024)", () => {
  const sql = fs.readFileSync(path.resolve("apps/coordinator/migrations/0024_earnings_holdback.sql"), "utf8");

  it("indexes ledger_entries by reason and created_at for the release cron", () => {
    expect(sql).toMatch(/CREATE INDEX IF NOT EXISTS idx_ledger_reason_created ON ledger_entries \(reason, created_at\)/);
  });

  it("adds an optional note column for the forfeiture appeal trail", () => {
    expect(sql).toMatch(/ALTER TABLE ledger_entries ADD COLUMN note TEXT/);
  });
});

describe("audit log migration (0026)", () => {
  const sql = fs.readFileSync(path.resolve("apps/coordinator/migrations/0026_audit_log.sql"), "utf8");

  it("creates audit_log with actor, org, action, target, ts, and hash chain columns", () => {
    expect(sql).toMatch(/CREATE TABLE audit_log/);
    for (const col of [
      "id TEXT PRIMARY KEY",
      "org_id TEXT REFERENCES orgs(id)",
      "actor_type TEXT NOT NULL",
      "actor_id TEXT NOT NULL",
      "action TEXT NOT NULL",
      "target_type TEXT NOT NULL",
      "target_id TEXT",
      "ip TEXT",
      "ua TEXT",
      "meta_json TEXT NOT NULL DEFAULT '{}'",
      "ts INTEGER NOT NULL",
      "prev_hash TEXT NOT NULL DEFAULT ''",
      "hash TEXT NOT NULL",
    ]) {
      expect(sql).toContain(col);
    }
    expect(sql).toMatch(/CREATE INDEX idx_audit_log_org_ts ON audit_log \(org_id, ts, id\)/);
  });

  it("creates the SIEM cursor table without storing secrets", () => {
    expect(sql).toMatch(/CREATE TABLE audit_siem_state/);
    const executable = sql
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    expect(executable).not.toMatch(/prompt|response|SIEM_HEC_TOKEN|password/i);
  });
});

describe("org SSO migration (0028)", () => {
  const sql = fs.readFileSync(path.resolve("apps/coordinator/migrations/0028_org_sso.sql"), "utf8");

  it("creates org_sso_config with oidc/saml type, domain, enforced, and secret columns", () => {
    expect(sql).toMatch(/CREATE TABLE org_sso_config/);
    for (const col of [
      "org_id TEXT PRIMARY KEY REFERENCES orgs(id)",
      "type TEXT NOT NULL CHECK (type IN ('oidc', 'saml'))",
      "issuer TEXT",
      "client_id TEXT",
      "client_secret TEXT",
      "domain TEXT",
      "enforced INTEGER NOT NULL DEFAULT 0",
      "idp_metadata_xml TEXT",
      "idp_cert TEXT",
    ]) {
      expect(sql).toContain(col);
    }
    expect(sql).toMatch(/CREATE UNIQUE INDEX idx_org_sso_domain/);
  });

  it("creates sso_states for PKCE/nonce and a SAML assertion replay table", () => {
    expect(sql).toMatch(/CREATE TABLE sso_states/);
    expect(sql).toMatch(/code_verifier TEXT NOT NULL/);
    expect(sql).toMatch(/nonce TEXT NOT NULL/);
    expect(sql).toMatch(/CREATE TABLE saml_assertion_ids/);
    expect(sql).toMatch(/assertion_id TEXT PRIMARY KEY/);
  });
});

describe("SCIM migration (0031)", () => {
  const sql = fs.readFileSync(path.resolve("apps/coordinator/migrations/0031_scim.sql"), "utf8");

  it("creates scim_tokens with a hash and prefix, never a plaintext secret column", () => {
    expect(sql).toMatch(/CREATE TABLE scim_tokens/);
    expect(sql).toContain("token_hash TEXT NOT NULL");
    expect(sql).toContain("prefix TEXT NOT NULL");
    const executable = sql
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    expect(executable).not.toMatch(/token TEXT|secret TEXT|bearer TEXT/i);
  });

  it("creates scim_users and scim_groups with membership", () => {
    expect(sql).toMatch(/CREATE TABLE scim_users/);
    expect(sql).toContain("user_name TEXT NOT NULL");
    expect(sql).toContain("active INTEGER NOT NULL DEFAULT 1");
    expect(sql).toMatch(/CREATE TABLE scim_groups/);
    expect(sql).toMatch(/CREATE TABLE scim_group_members/);
  });
});

describe("org policies migration (0027)", () => {
  const sql = fs.readFileSync(path.resolve("apps/coordinator/migrations/0027_org_policies.sql"), "utf8");

  it("creates org_policies keyed by org_id with a versioned JSON document", () => {
    expect(sql).toMatch(/CREATE TABLE org_policies/);
    for (const col of [
      "org_id TEXT PRIMARY KEY REFERENCES orgs(id)",
      "version INTEGER NOT NULL DEFAULT 1",
      "doc_json TEXT NOT NULL",
      "updated_at INTEGER NOT NULL",
    ]) {
      expect(sql).toContain(col);
    }
  });

  it("adds api_keys.scopes_json defaulting to an empty unrestricted array", () => {
    expect(sql).toMatch(/ALTER TABLE api_keys ADD COLUMN scopes_json TEXT NOT NULL DEFAULT '\[\]'/);
  });
});

describe("host stats daily migration (0029)", () => {
  const sql = fs.readFileSync(path.resolve("apps/coordinator/migrations/0029_host_stats_daily.sql"), "utf8");

  it("creates host_stats_daily keyed by host, model, and UTC day", () => {
    expect(sql).toMatch(/CREATE TABLE host_stats_daily/);
    for (const col of [
      "host_id TEXT NOT NULL REFERENCES hosts(id)",
      "model TEXT NOT NULL",
      "day INTEGER NOT NULL",
      "n_jobs INTEGER NOT NULL DEFAULT 0",
      "length_sum REAL NOT NULL DEFAULT 0",
      "length_sum_sq REAL NOT NULL DEFAULT 0",
      "refusal_n INTEGER NOT NULL DEFAULT 0",
      "json_fail_n INTEGER NOT NULL DEFAULT 0",
      "json_checked_n INTEGER NOT NULL DEFAULT 0",
      "logprob_sum REAL NOT NULL DEFAULT 0",
      "logprob_n INTEGER NOT NULL DEFAULT 0",
      "canary_n INTEGER NOT NULL DEFAULT 0",
      "canary_mismatch_n INTEGER NOT NULL DEFAULT 0",
      "penalized INTEGER NOT NULL DEFAULT 0",
      "updated_at INTEGER NOT NULL",
    ]) {
      expect(sql).toContain(col);
    }
    expect(sql).toMatch(/PRIMARY KEY \(host_id, model, day\)/);
    expect(sql).toMatch(/CREATE INDEX idx_host_stats_daily_model_day ON host_stats_daily \(model, day\)/);
  });

  it("stores no prompt or response text columns", () => {
    const executable = sql
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    expect(executable).not.toMatch(/prompt|response|request_json|result_json/i);
  });
});

describe("verification migration (0033)", () => {
  const sql = fs.readFileSync(path.resolve("apps/coordinator/migrations/0033_verification.sql"), "utf8");

  it("adds unverifiable + sealed logprobs columns and verifier tables", () => {
    expect(sql).toMatch(/ALTER TABLE hosts ADD COLUMN unverifiable INTEGER NOT NULL DEFAULT 0/);
    expect(sql).toMatch(/ALTER TABLE jobs ADD COLUMN unverifiable INTEGER NOT NULL DEFAULT 0/);
    expect(sql).toMatch(/ALTER TABLE jobs ADD COLUMN logprobs_blob_key TEXT/);
    expect(sql).toMatch(/ALTER TABLE jobs ADD COLUMN logprobs_blob TEXT/);
    expect(sql).toMatch(/ALTER TABLE jobs ADD COLUMN verify_status TEXT/);
    expect(sql).toMatch(/ALTER TABLE jobs ADD COLUMN verify_mismatch_count INTEGER NOT NULL DEFAULT 0/);
    expect(sql).toMatch(/CREATE TABLE verifiers/);
    expect(sql).toMatch(/CREATE TABLE verify_jobs/);
  });

  it("stores no prompt or response text columns", () => {
    const executable = sql
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    expect(executable).not.toMatch(/prompt|response_text|request_json|result_json/i);
  });
});

describe("job commitment migration (0036)", () => {
  const sql = fs.readFileSync(path.resolve("apps/coordinator/migrations/0036_job_commitment.sql"), "utf8");

  it("adds jobs.commitment as an additive TEXT column", () => {
    expect(sql).toMatch(/ALTER TABLE jobs ADD COLUMN commitment TEXT/);
  });

  it("stores no prompt or response text columns", () => {
    const executable = sql
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    expect(executable).not.toMatch(/prompt|response_text|request_json|result_json/i);
  });
});

describe("api key rate limits migration (0034)", () => {
  const sql = fs.readFileSync(path.resolve("apps/coordinator/migrations/0034_api_key_rate_limits.sql"), "utf8");

  it("re-adds rpm/tpm as nullable with 600/0 defaults", () => {
    const executable = sql
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    expect(executable).toMatch(/ALTER TABLE api_keys DROP COLUMN rpm/);
    expect(executable).toMatch(/ALTER TABLE api_keys DROP COLUMN tpm/);
    expect(executable).toMatch(/ALTER TABLE api_keys ADD COLUMN rpm INTEGER DEFAULT 600/);
    expect(executable).toMatch(/ALTER TABLE api_keys ADD COLUMN tpm INTEGER DEFAULT 0/);
    expect(executable).not.toMatch(/NOT NULL DEFAULT 600/);
  });
});

describe("catalog modalities migration (0035)", () => {
  const sql = fs.readFileSync(path.resolve("apps/coordinator/migrations/0035_catalog_modalities.sql"), "utf8");

  it("inserts an embedding-capable model without rewriting 0003", () => {
    expect(sql).toMatch(/INSERT INTO models/);
    expect(sql).toContain("'nomic-embed-text'");
    expect(sql).toContain("'[\"embedding\"]'");
    expect(sql).not.toMatch(/ALTER TABLE models/);
    expect(sql).not.toMatch(/DROP TABLE/);
  });
});

describe("model demand migration (0038)", () => {
  const sql = fs.readFileSync(path.resolve("apps/coordinator/migrations/0038_model_demand.sql"), "utf8");

  it("creates model_demand with per-model-per-hour request/unmet/queue columns", () => {
    expect(sql).toMatch(/CREATE TABLE model_demand/);
    for (const col of [
      "model TEXT NOT NULL",
      "hour INTEGER NOT NULL",
      "requests INTEGER NOT NULL DEFAULT 0",
      "unmet INTEGER NOT NULL DEFAULT 0",
      "queue_depth INTEGER NOT NULL DEFAULT 0",
      "updated_at INTEGER NOT NULL",
    ]) {
      expect(sql).toContain(col);
    }
    expect(sql).toMatch(/PRIMARY KEY \(model, hour\)/);
    expect(sql).toMatch(/CREATE INDEX idx_model_demand_hour ON model_demand \(hour\)/);
  });

  it("stores no prompt or response text columns", () => {
    const executable = sql
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    expect(executable).not.toMatch(/prompt|response_text|request_json|result_json/i);
  });
});

describe("api key min-trust migration (0037)", () => {
  const sql = fs.readFileSync(path.resolve("apps/coordinator/migrations/0037_api_key_min_trust.sql"), "utf8");

  it("adds api_keys.min_trust as additive NOT NULL default software", () => {
    expect(sql).toMatch(/ALTER TABLE api_keys ADD COLUMN min_trust TEXT NOT NULL DEFAULT 'software'/);
    expect(sql).not.toMatch(/DROP TABLE/);
  });
});

describe("pool quotas migration (0039)", () => {
  const sql = fs.readFileSync(path.resolve("apps/coordinator/migrations/0039_pool_quotas.sql"), "utf8");

  it("adds per-pool quota columns with hosted defaults", () => {
    expect(sql).toMatch(/ALTER TABLE pools ADD COLUMN daily_token_quota INTEGER NOT NULL DEFAULT 1000000/);
    expect(sql).toMatch(/ALTER TABLE pools ADD COLUMN member_daily_tokens INTEGER NOT NULL DEFAULT 2000000/);
    expect(sql).toMatch(/ALTER TABLE pools ADD COLUMN max_concurrency INTEGER NOT NULL DEFAULT 4/);
  });

  it("creates numeric daily counters with no prompt or response columns", () => {
    expect(sql).toMatch(/CREATE TABLE pool_daily_tokens/);
    expect(sql).toMatch(/CREATE TABLE pool_member_daily_tokens/);
    for (const col of ["pool_id TEXT NOT NULL REFERENCES pools(id)", "day INTEGER NOT NULL", "tokens INTEGER NOT NULL DEFAULT 0"]) {
      expect(sql).toContain(col);
    }
  });
});

describe("host resident models migration (0041)", () => {
  const sql = fs.readFileSync(path.resolve("apps/coordinator/migrations/0041_host_resident_models.sql"), "utf8");

  it("adds hosts.resident_models_json as an additive nullable column", () => {
    expect(sql).toMatch(/ALTER TABLE hosts ADD COLUMN resident_models_json TEXT/);
    expect(sql).not.toMatch(/DROP TABLE/);
  });

  it("does not store prompt or response bodies", () => {
    const executable = sql
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    expect(executable).not.toMatch(/prompt|response_text|request_json|result_json|content/i);
  });
});

describe("pricing policy migration (0043)", () => {
  const sql = fs.readFileSync(path.resolve("apps/coordinator/migrations/0043_pricing_policy.sql"), "utf8");

  it("creates pricing_policy with ratio, max-change, and min/max bounds", () => {
    expect(sql).toMatch(/CREATE TABLE pricing_policy/);
    for (const col of [
      "id TEXT PRIMARY KEY",
      "target_ratio REAL NOT NULL DEFAULT 0.5",
      "max_change_bps INTEGER NOT NULL DEFAULT 1000",
      "min_prompt_microusd INTEGER NOT NULL DEFAULT 100",
      "max_prompt_microusd INTEGER NOT NULL DEFAULT 10000000",
      "min_completion_microusd INTEGER NOT NULL DEFAULT 100",
      "max_completion_microusd INTEGER NOT NULL DEFAULT 20000000",
      "enabled INTEGER NOT NULL DEFAULT 1",
      "last_run_at INTEGER NOT NULL DEFAULT 0",
    ]) {
      expect(sql).toContain(col);
    }
    expect(sql).toMatch(/INSERT INTO pricing_policy/);
  });

  it("creates per-model overrides and append-only price-change history", () => {
    expect(sql).toMatch(/CREATE TABLE pricing_overrides/);
    expect(sql).toMatch(/CREATE TABLE pricing_changes/);
    expect(sql).toMatch(/frozen INTEGER NOT NULL DEFAULT 0/);
    expect(sql).toMatch(/CREATE INDEX idx_pricing_changes_model_created ON pricing_changes \(model_id, created_at\)/);
  });

  it("does not store prompt or response bodies", () => {
    const executable = sql
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    expect(executable).not.toMatch(/prompt_json|response|request_json|result_json|messages|content/i);
  });
});

describe("referrals migration (0042)", () => {
  const sql = fs.readFileSync(path.resolve("apps/coordinator/migrations/0042_referrals.sql"), "utf8");

  it("creates referral_codes with one unique code per account", () => {
    expect(sql).toMatch(/CREATE TABLE referral_codes/);
    for (const col of ["account_id TEXT PRIMARY KEY REFERENCES accounts(id)", "code TEXT NOT NULL UNIQUE", "created_at INTEGER NOT NULL"]) {
      expect(sql).toContain(col);
    }
  });

  it("creates referrals with one apply per referee and a referrer index", () => {
    expect(sql).toMatch(/CREATE TABLE referrals/);
    for (const col of [
      "referee_id TEXT PRIMARY KEY REFERENCES accounts(id)",
      "referrer_id TEXT NOT NULL REFERENCES accounts(id)",
      "code TEXT NOT NULL",
      "applied_at INTEGER NOT NULL",
      "credited_at INTEGER",
    ]) {
      expect(sql).toContain(col);
    }
    expect(sql).toMatch(/CREATE INDEX idx_referrals_referrer ON referrals \(referrer_id\)/);
  });

  it("is additive and does not store prompt or response bodies", () => {
    expect(sql).not.toMatch(/DROP TABLE/);
    const executable = sql
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    expect(executable).not.toMatch(/prompt|response_text|request_json|result_json|content/i);
  });
});

describe("auto-payout migration (0045)", () => {
  const sql = fs.readFileSync(path.resolve("apps/coordinator/migrations/0045_auto_payout.sql"), "utf8");

  it("adds accounts.auto_payout defaulting to off", () => {
    expect(sql).toMatch(/ALTER TABLE accounts ADD COLUMN auto_payout INTEGER NOT NULL DEFAULT 0/);
    expect(sql).not.toMatch(/DROP TABLE/);
  });

  it("indexes opted-in accounts for the weekly cron", () => {
    expect(sql).toMatch(/CREATE INDEX IF NOT EXISTS idx_accounts_auto_payout ON accounts \(auto_payout\) WHERE auto_payout = 1/);
  });

  it("does not store prompt or response bodies", () => {
    const executable = sql
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    expect(executable).not.toMatch(/prompt|response_text|request_json|result_json|content/i);
  });
});

describe("media modalities migration (0044)", () => {
  const sql = fs.readFileSync(path.resolve("apps/coordinator/migrations/0044_media_modalities.sql"), "utf8");

  it("adds job kind/media_units and catalog image/audio price columns", () => {
    expect(sql).toMatch(/ALTER TABLE jobs ADD COLUMN kind TEXT NOT NULL DEFAULT 'chat'/);
    expect(sql).toMatch(/ALTER TABLE jobs ADD COLUMN media_units INTEGER/);
    expect(sql).toMatch(/ALTER TABLE models ADD COLUMN image_microusd INTEGER/);
    expect(sql).toMatch(/ALTER TABLE models ADD COLUMN audio_microusd_per_second INTEGER/);
    expect(sql).not.toMatch(/DROP TABLE/);
  });

  it("seeds flux-schnell and whisper-small with image/stt modalities", () => {
    expect(sql).toContain("'flux-schnell'");
    expect(sql).toContain("'whisper-small'");
    expect(sql).toContain("'[\"image\"]'");
    expect(sql).toContain("'[\"stt\"]'");
  });

  it("does not store prompt or response bodies", () => {
    const executable = sql
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    expect(executable).not.toMatch(/prompt|response_text|request_json|result_json|content/i);
  });
});

describe("usdc deposits migration (0046)", () => {
  const sql = fs.readFileSync(path.resolve("apps/coordinator/migrations/0046_usdc_deposits.sql"), "utf8");

  it("creates usdc_deposits keyed by tx_hash", () => {
    expect(sql).toMatch(/CREATE TABLE usdc_deposits/);
    for (const col of [
      "tx_hash TEXT PRIMARY KEY",
      "account_id TEXT NOT NULL REFERENCES accounts(id)",
      "amount_microusd INTEGER NOT NULL",
      "chain TEXT NOT NULL DEFAULT 'base'",
      "asset TEXT NOT NULL DEFAULT 'usdc'",
      "provider TEXT NOT NULL",
      "webhook_json TEXT NOT NULL",
      "created_at INTEGER NOT NULL",
    ]) {
      expect(sql).toContain(col);
    }
    expect(sql).toMatch(/CREATE INDEX idx_usdc_deposits_account ON usdc_deposits \(account_id, created_at\)/);
    expect(sql).not.toMatch(/DROP TABLE/);
  });

  it("does not store prompt or response bodies", () => {
    const executable = sql
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    expect(executable).not.toMatch(/prompt|response_text|request_json|result_json|content/i);
  });
});

describe("account billing mode migration (0047)", () => {
  const sql = fs.readFileSync(path.resolve("apps/coordinator/migrations/0047_account_billing_mode.sql"), "utf8");

  it("adds billing_mode prepaid|invoice defaulting to prepaid", () => {
    expect(sql).toMatch(/ALTER TABLE accounts ADD COLUMN billing_mode TEXT NOT NULL DEFAULT 'prepaid'/);
    expect(sql).toMatch(/CHECK \(billing_mode IN \('prepaid', 'invoice'\)\)/);
    expect(sql).not.toMatch(/DROP TABLE/);
  });

  it("adds monthly_cap_microusd defaulting to 0 (no cap)", () => {
    expect(sql).toMatch(/ALTER TABLE accounts ADD COLUMN monthly_cap_microusd INTEGER NOT NULL DEFAULT 0/);
  });

  it("indexes invoice accounts", () => {
    expect(sql).toMatch(/CREATE INDEX IF NOT EXISTS idx_accounts_billing_mode ON accounts \(billing_mode\)/);
    expect(sql).toMatch(/WHERE billing_mode = 'invoice'/);
  });

  it("does not store prompt or response bodies", () => {
    const executable = sql
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    expect(executable).not.toMatch(/prompt|response_text|request_json|result_json|content/i);
  });
});

describe("discord links migration (0049)", () => {
  const sql = fs.readFileSync(path.resolve("apps/coordinator/migrations/0049_discord_links.sql"), "utf8");

  it("creates discord_links keyed by discord_user_id", () => {
    expect(sql).toMatch(/CREATE TABLE discord_links/);
    for (const col of [
      "discord_user_id TEXT PRIMARY KEY",
      "account_id TEXT NOT NULL REFERENCES accounts(id)",
      "pool_id TEXT REFERENCES pools(id)",
      "created_at INTEGER NOT NULL",
      "updated_at INTEGER NOT NULL",
    ]) {
      expect(sql).toContain(col);
    }
    expect(sql).toMatch(/CREATE INDEX idx_discord_links_account ON discord_links \(account_id\)/);
    expect(sql).not.toMatch(/DROP TABLE/);
  });

  it("does not store prompt or response bodies", () => {
    const executable = sql
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    expect(executable).not.toMatch(/prompt|response_text|request_json|result_json|content/i);
  });
});

describe("pool split mode migration (0048)", () => {
  const sql = fs.readFileSync(path.resolve("apps/coordinator/migrations/0048_pool_split_mode.sql"), "utf8");

  it("adds pools.split_mode defaulting to host_owner", () => {
    expect(sql).toMatch(/ALTER TABLE pools ADD COLUMN split_mode TEXT NOT NULL DEFAULT 'host_owner'/);
    expect(sql).toMatch(/CHECK \(split_mode IN \('host_owner', 'pro_rata_tokens'\)\)/);
    expect(sql).not.toMatch(/DROP TABLE/);
  });

  it("creates pool_split_runs keyed by pool_id and period_key", () => {
    expect(sql).toMatch(/CREATE TABLE pool_split_runs/);
    expect(sql).toContain("pool_id TEXT NOT NULL REFERENCES pools(id)");
    expect(sql).toContain("period_key TEXT NOT NULL");
    expect(sql).toContain("PRIMARY KEY (pool_id, period_key)");
  });

  it("does not store prompt or response bodies", () => {
    const executable = sql
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    expect(executable).not.toMatch(/prompt|response_text|request_json|result_json|content/i);
  });
});

describe("account deletion migration (0051)", () => {
  const sql = fs.readFileSync(path.resolve("apps/coordinator/migrations/0051_account_deletion.sql"), "utf8");

  it("adds deletion timestamps on accounts without dropping tables", () => {
    expect(sql).toMatch(/ALTER TABLE accounts ADD COLUMN deletion_requested_at INTEGER/);
    expect(sql).toMatch(/ALTER TABLE accounts ADD COLUMN deletion_finalize_at INTEGER/);
    expect(sql).toMatch(/ALTER TABLE accounts ADD COLUMN deletion_finalized_at INTEGER/);
    expect(sql).not.toMatch(/DROP TABLE/);
  });

  it("indexes pending finalizations and does not store prompt or response bodies", () => {
    expect(sql).toMatch(/CREATE INDEX IF NOT EXISTS idx_accounts_deletion_finalize/);
    const executable = sql
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    expect(executable).not.toMatch(/prompt|response_text|request_json|result_json|content/i);
  });
});

describe("invoice runs migration (0052)", () => {
  const sql = fs.readFileSync(path.resolve("apps/coordinator/migrations/0052_invoice_runs.sql"), "utf8");

  it("creates invoice_runs keyed by account_id and month_key", () => {
    expect(sql).toMatch(/CREATE TABLE invoice_runs/);
    for (const col of [
      "account_id TEXT NOT NULL REFERENCES accounts(id)",
      "month_key TEXT NOT NULL",
      "amount_microusd INTEGER NOT NULL DEFAULT 0",
      "stripe_invoice_id TEXT",
      "status TEXT NOT NULL",
      "created_at INTEGER NOT NULL",
      "PRIMARY KEY (account_id, month_key)",
    ]) {
      expect(sql).toContain(col);
    }
    expect(sql).toMatch(/CREATE INDEX idx_invoice_runs_month ON invoice_runs \(month_key\)/);
    expect(sql).not.toMatch(/DROP TABLE/);
  });

  it("does not store prompt or response bodies", () => {
    const executable = sql
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    expect(executable).not.toMatch(/prompt|response_text|request_json|result_json|content/i);
  });
});

describe("notify_email migration (0053)", () => {
  const sql = fs.readFileSync(path.resolve("apps/coordinator/migrations/0053_notify_email.sql"), "utf8");

  it("adds accounts.notify_email defaulting to on", () => {
    expect(sql).toMatch(/ALTER TABLE accounts ADD COLUMN notify_email INTEGER NOT NULL DEFAULT 1/);
    expect(sql).not.toMatch(/DROP TABLE/);
  });

  it("does not store prompt or response bodies", () => {
    const executable = sql
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    expect(executable).not.toMatch(/prompt|response_text|request_json|result_json|content/i);
  });
});

describe("federation migration (0054)", () => {
  const sql = fs.readFileSync(path.resolve("apps/coordinator/migrations/0054_federation.sql"), "utf8");

  it("adds peers, summaries, and settlements tables", () => {
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS federation_peers/);
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS federation_summaries/);
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS federation_settlements/);
    expect(sql).toMatch(/share_bps INTEGER NOT NULL DEFAULT 8000/);
    expect(sql).not.toMatch(/DROP TABLE/);
  });

  it("does not store prompt or response bodies", () => {
    const executable = sql
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    expect(executable).not.toMatch(/response_text|request_json|result_json|messages|\bcontent\b/i);
    expect(executable).toMatch(/prompt_tokens/);
  });
});

describe("chain receipts migration (0055)", () => {
  const sql = fs.readFileSync(path.resolve("apps/coordinator/migrations/0055_chain.sql"), "utf8");

  it("adds usdc payout opt-in columns defaulting to off", () => {
    expect(sql).toMatch(/ALTER TABLE accounts ADD COLUMN usdc_payout INTEGER NOT NULL DEFAULT 0/);
    expect(sql).toMatch(/ALTER TABLE accounts ADD COLUMN usdc_wallet TEXT/);
    expect(sql).toMatch(/CREATE INDEX IF NOT EXISTS idx_accounts_usdc_payout ON accounts \(usdc_payout\) WHERE usdc_payout = 1/);
    expect(sql).not.toMatch(/DROP TABLE/);
  });

  it("creates daily receipt root and leaf tables", () => {
    expect(sql).toMatch(/CREATE TABLE chain_receipt_days/);
    expect(sql).toMatch(/CREATE TABLE chain_receipt_leaves/);
    expect(sql).toMatch(/CREATE INDEX idx_chain_receipt_leaves_day ON chain_receipt_leaves \(day, leaf_index\)/);
  });

  it("does not store prompt or response bodies", () => {
    const executable = sql
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    expect(executable).not.toMatch(/prompt|response_text|request_json|result_json|content/i);
  });
});

describe("host country migration (0056)", () => {
  const sql = fs.readFileSync(path.resolve("apps/coordinator/migrations/0056_host_country.sql"), "utf8");

  it("adds a nullable country_code column and does not drop hosts", () => {
    expect(sql).toMatch(/ALTER TABLE hosts ADD COLUMN country_code TEXT/);
    expect(sql).not.toMatch(/NOT NULL/);
    expect(sql).not.toMatch(/DROP TABLE/);
  });

  it("does not store prompt or response bodies", () => {
    const executable = sql
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    expect(executable).not.toMatch(/prompt|response_text|request_json|result_json|content/i);
  });
});

describe("host key rotation migration (0057)", () => {
  const sql = fs.readFileSync(path.resolve("apps/coordinator/migrations/0057_host_key_rotation.sql"), "utf8");

  it("adds nullable previous-key columns and does not drop hosts", () => {
    expect(sql).toMatch(/ALTER TABLE hosts ADD COLUMN prev_sign_pubkey TEXT/);
    expect(sql).toMatch(/ALTER TABLE hosts ADD COLUMN prev_seal_pubkey TEXT/);
    expect(sql).toMatch(/ALTER TABLE hosts ADD COLUMN prev_key_valid_until INTEGER/);
    expect(sql).not.toMatch(/NOT NULL/);
    expect(sql).not.toMatch(/DROP TABLE/);
  });

  it("does not store prompt or response bodies", () => {
    const executable = sql
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    expect(executable).not.toMatch(/prompt|response_text|request_json|result_json|content/i);
  });
});

describe("jobs org migration (0062)", () => {
  const sql = fs.readFileSync(path.resolve("apps/coordinator/migrations/0062_jobs_org.sql"), "utf8");

  it("adds a nullable jobs.org_id column and does not drop tables", () => {
    expect(sql).toMatch(/ALTER TABLE jobs ADD COLUMN org_id TEXT;/);
    expect(sql).not.toMatch(/ADD COLUMN org_id TEXT NOT NULL/);
    expect(sql).not.toMatch(/DROP TABLE/);
  });

  it("clears host tags and revokes org host tokens whose owner is no longer a non-auditor member", () => {
    expect(sql).toMatch(
      /UPDATE hosts SET org_id = NULL[\s\S]*WHERE org_id IS NOT NULL[\s\S]*NOT EXISTS \([\s\S]*FROM org_members m[\s\S]*m\.account_id = hosts\.account_id AND m\.role <> 'auditor'/,
    );
    expect(sql).toMatch(
      /UPDATE host_tokens SET revoked_at = [\s\S]*WHERE org_id IS NOT NULL AND revoked_at IS NULL[\s\S]*NOT EXISTS \([\s\S]*FROM org_members m[\s\S]*m\.account_id = host_tokens\.account_id AND m\.role <> 'auditor'/,
    );
  });

  it("does not store prompt or response bodies", () => {
    const executable = sql
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    expect(executable).not.toMatch(/prompt|response_text|request_json|result_json|content/i);
  });
});
