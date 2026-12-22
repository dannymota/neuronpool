ALTER TABLE accounts ADD COLUMN deletion_requested_at INTEGER;
ALTER TABLE accounts ADD COLUMN deletion_finalize_at INTEGER;
ALTER TABLE accounts ADD COLUMN deletion_finalized_at INTEGER;

CREATE INDEX IF NOT EXISTS idx_accounts_deletion_finalize
  ON accounts (deletion_finalize_at)
  WHERE deletion_requested_at IS NOT NULL AND deletion_finalized_at IS NULL;
