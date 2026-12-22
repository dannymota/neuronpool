CREATE TABLE usdc_deposits (
  tx_hash TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  amount_microusd INTEGER NOT NULL,
  chain TEXT NOT NULL DEFAULT 'base',
  asset TEXT NOT NULL DEFAULT 'usdc',
  provider TEXT NOT NULL,
  webhook_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX idx_usdc_deposits_account ON usdc_deposits (account_id, created_at);
