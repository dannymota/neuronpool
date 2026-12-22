ALTER TABLE accounts ADD COLUMN auto_payout INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_accounts_auto_payout ON accounts (auto_payout) WHERE auto_payout = 1;
