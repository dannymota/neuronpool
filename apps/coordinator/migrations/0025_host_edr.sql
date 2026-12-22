ALTER TABLE hosts ADD COLUMN edr_provider TEXT;
ALTER TABLE hosts ADD COLUMN edr_device_id TEXT;
ALTER TABLE hosts ADD COLUMN edr_score REAL;
ALTER TABLE hosts ADD COLUMN edr_verified_at INTEGER;

CREATE TABLE org_edr (
  org_id TEXT PRIMARY KEY REFERENCES orgs(id),
  provider TEXT NOT NULL CHECK (provider IN ('falcon', 'defender', 'sentinelone')),
  config_enc TEXT NOT NULL,
  min_score REAL NOT NULL DEFAULT 0,
  min_trust TEXT NOT NULL DEFAULT 'software',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX idx_hosts_edr_device ON hosts (edr_device_id);
