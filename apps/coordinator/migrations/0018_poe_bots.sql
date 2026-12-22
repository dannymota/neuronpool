CREATE TABLE poe_bots (
  bot TEXT PRIMARY KEY,
  model TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX idx_poe_bots_account ON poe_bots (account_id);
