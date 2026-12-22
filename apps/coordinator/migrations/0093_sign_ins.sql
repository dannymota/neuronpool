ALTER TABLE sessions ADD COLUMN browser TEXT;
ALTER TABLE sessions ADD COLUMN used_at INTEGER;
ALTER TABLE sessions ADD COLUMN renews INTEGER NOT NULL DEFAULT 0;
CREATE TABLE password_resets (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_password_resets_expires ON password_resets (expires_at);
CREATE INDEX idx_password_resets_account ON password_resets (account_id);
