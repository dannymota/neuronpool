ALTER TABLE accounts ADD COLUMN billing_mode TEXT NOT NULL DEFAULT 'prepaid'
  CHECK (billing_mode IN ('prepaid', 'invoice'));
ALTER TABLE accounts ADD COLUMN monthly_cap_microusd INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_accounts_billing_mode ON accounts (billing_mode)
  WHERE billing_mode = 'invoice';
