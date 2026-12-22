CREATE INDEX IF NOT EXISTS idx_ledger_reason_created ON ledger_entries (reason, created_at);

ALTER TABLE ledger_entries ADD COLUMN note TEXT;
