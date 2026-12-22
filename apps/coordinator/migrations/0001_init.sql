CREATE TABLE accounts (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  stripe_customer_id TEXT,
  stripe_connect_id TEXT,
  connect_payouts_ready INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE api_keys (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  name TEXT NOT NULL,
  prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);

CREATE TABLE host_tokens (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  prefix TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);

CREATE TABLE hosts (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  os TEXT NOT NULL CHECK (os IN ('linux', 'macos', 'windows')),
  hostname TEXT NOT NULL,
  runner TEXT NOT NULL DEFAULT 'llamacpp' CHECK (runner = 'llamacpp'),
  models_json TEXT NOT NULL DEFAULT '[]',
  last_heartbeat_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE jobs (
  id TEXT PRIMARY KEY,
  buyer_account_id TEXT NOT NULL REFERENCES accounts(id),
  host_id TEXT REFERENCES hosts(id),
  status TEXT NOT NULL CHECK (status IN ('queued', 'leased', 'running', 'completed', 'failed', 'expired')),
  model TEXT NOT NULL,
  stream INTEGER NOT NULL DEFAULT 0,
  request_json TEXT NOT NULL,
  result_json TEXT,
  error TEXT,
  prompt_tokens INTEGER,
  completion_tokens INTEGER,
  gross_microusd INTEGER,
  lease_expires_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER
);

CREATE TABLE ledger_entries (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  amount_microusd INTEGER NOT NULL,
  reason TEXT NOT NULL,
  job_id TEXT,
  idempotency_key TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);

CREATE TABLE stripe_events (
  id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  processed_at INTEGER NOT NULL,
  payload_json TEXT
);

CREATE INDEX idx_jobs_status_created ON jobs (status, created_at);
CREATE INDEX idx_jobs_host_status ON jobs (host_id, status);
CREATE INDEX idx_hosts_heartbeat ON hosts (last_heartbeat_at);
CREATE INDEX idx_sessions_account ON sessions (account_id);
CREATE INDEX idx_ledger_account ON ledger_entries (account_id);
CREATE INDEX idx_api_keys_account ON api_keys (account_id);
CREATE INDEX idx_host_tokens_account ON host_tokens (account_id);
