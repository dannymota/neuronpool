CREATE TABLE pool_departures (
  pool_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  left_at INTEGER NOT NULL,
  PRIMARY KEY (pool_id, account_id)
);

CREATE TABLE sso_tickets (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id),
  request_id TEXT NOT NULL,
  email TEXT NOT NULL,
  next TEXT,
  expires_at INTEGER NOT NULL
);

CREATE INDEX idx_sso_tickets_expires ON sso_tickets (expires_at);
