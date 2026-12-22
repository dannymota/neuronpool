CREATE TABLE audit_log (
  id TEXT PRIMARY KEY,
  org_id TEXT REFERENCES orgs(id),
  actor_type TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT,
  ip TEXT,
  ua TEXT,
  meta_json TEXT NOT NULL DEFAULT '{}',
  ts INTEGER NOT NULL,
  prev_hash TEXT NOT NULL DEFAULT '',
  hash TEXT NOT NULL
);

CREATE INDEX idx_audit_log_org_ts ON audit_log (org_id, ts, id);
CREATE INDEX idx_audit_log_ts ON audit_log (ts, id);

CREATE TABLE audit_siem_state (
  id TEXT PRIMARY KEY,
  last_exported_id TEXT,
  last_exported_ts INTEGER NOT NULL DEFAULT 0,
  last_ok_at INTEGER,
  last_error TEXT,
  fail_count INTEGER NOT NULL DEFAULT 0,
  backoff_until INTEGER NOT NULL DEFAULT 0
);
