ALTER TABLE accounts ADD COLUMN usdc_payout INTEGER NOT NULL DEFAULT 0;
ALTER TABLE accounts ADD COLUMN usdc_wallet TEXT;

CREATE INDEX IF NOT EXISTS idx_accounts_usdc_payout ON accounts (usdc_payout) WHERE usdc_payout = 1;

CREATE TABLE chain_receipt_days (
  day TEXT PRIMARY KEY,
  root TEXT NOT NULL,
  tx_hash TEXT,
  leaf_count INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE chain_receipt_leaves (
  job_id TEXT PRIMARY KEY,
  day TEXT NOT NULL REFERENCES chain_receipt_days(day),
  leaf_hash TEXT NOT NULL,
  leaf_index INTEGER NOT NULL,
  commitment TEXT NOT NULL,
  settle_amount INTEGER NOT NULL
);

CREATE INDEX idx_chain_receipt_leaves_day ON chain_receipt_leaves (day, leaf_index);
