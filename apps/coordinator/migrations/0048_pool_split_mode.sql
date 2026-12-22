ALTER TABLE pools ADD COLUMN split_mode TEXT NOT NULL DEFAULT 'host_owner'
  CHECK (split_mode IN ('host_owner', 'pro_rata_tokens'));

CREATE TABLE pool_split_runs (
  pool_id TEXT NOT NULL REFERENCES pools(id),
  period_key TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (pool_id, period_key)
);
