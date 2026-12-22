ALTER TABLE jobs ADD COLUMN pool_id TEXT REFERENCES pools(id);
ALTER TABLE jobs ADD COLUMN billable INTEGER NOT NULL DEFAULT 1;

CREATE TABLE pool_usage (
  id TEXT PRIMARY KEY,
  pool_id TEXT REFERENCES pools(id),
  account_id TEXT NOT NULL REFERENCES accounts(id),
  host_id TEXT REFERENCES hosts(id),
  model TEXT NOT NULL,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE INDEX idx_pool_usage_pool ON pool_usage (pool_id, created_at);
CREATE INDEX idx_pool_usage_account ON pool_usage (account_id, created_at);
