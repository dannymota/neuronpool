ALTER TABLE accounts ADD COLUMN google_sub TEXT;
CREATE UNIQUE INDEX idx_accounts_google_sub ON accounts (google_sub) WHERE google_sub IS NOT NULL;

CREATE TABLE oauth_states (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  nonce TEXT NOT NULL,
  code_verifier TEXT NOT NULL,
  next TEXT,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_oauth_states_expires ON oauth_states (expires_at);
