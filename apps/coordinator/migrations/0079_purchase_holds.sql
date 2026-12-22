CREATE TABLE purchase_holds (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  amount_microusd INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_purchase_holds_account ON purchase_holds (account_id, expires_at);
