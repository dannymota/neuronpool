CREATE TABLE discord_links (
  discord_user_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  pool_id TEXT REFERENCES pools(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX idx_discord_links_account ON discord_links (account_id);
