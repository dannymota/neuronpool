ALTER TABLE pools ADD COLUMN daily_token_quota INTEGER NOT NULL DEFAULT 1000000;
ALTER TABLE pools ADD COLUMN member_daily_tokens INTEGER NOT NULL DEFAULT 2000000;
ALTER TABLE pools ADD COLUMN max_concurrency INTEGER NOT NULL DEFAULT 4;

CREATE TABLE pool_daily_tokens (
  pool_id TEXT NOT NULL REFERENCES pools(id),
  day INTEGER NOT NULL,
  tokens INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (pool_id, day)
);

CREATE TABLE pool_member_daily_tokens (
  pool_id TEXT NOT NULL REFERENCES pools(id),
  account_id TEXT NOT NULL REFERENCES accounts(id),
  day INTEGER NOT NULL,
  tokens INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (pool_id, account_id, day)
);

CREATE INDEX idx_pool_member_daily_tokens_account ON pool_member_daily_tokens (account_id, day);
CREATE INDEX idx_jobs_pool_status ON jobs (pool_id, status);
