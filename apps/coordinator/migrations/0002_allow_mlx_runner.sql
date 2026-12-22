PRAGMA foreign_keys=OFF;

CREATE TABLE hosts_new (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  os TEXT NOT NULL CHECK (os IN ('linux', 'macos', 'windows')),
  hostname TEXT NOT NULL,
  runner TEXT NOT NULL DEFAULT 'llamacpp' CHECK (runner IN ('llamacpp', 'mlx')),
  models_json TEXT NOT NULL DEFAULT '[]',
  last_heartbeat_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

INSERT INTO hosts_new SELECT * FROM hosts;

CREATE TABLE jobs_new (
  id TEXT PRIMARY KEY,
  buyer_account_id TEXT NOT NULL REFERENCES accounts(id),
  host_id TEXT REFERENCES hosts_new(id),
  status TEXT NOT NULL CHECK (status IN ('queued', 'leased', 'running', 'completed', 'failed', 'expired')),
  model TEXT NOT NULL,
  stream INTEGER NOT NULL DEFAULT 0,
  request_json TEXT NOT NULL,
  result_json TEXT,
  error TEXT,
  prompt_tokens INTEGER,
  completion_tokens INTEGER,
  gross_microusd INTEGER,
  lease_expires_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER
);

INSERT INTO jobs_new SELECT * FROM jobs;

DROP TABLE jobs;
DROP TABLE hosts;
ALTER TABLE hosts_new RENAME TO hosts;
ALTER TABLE jobs_new RENAME TO jobs;

CREATE INDEX idx_jobs_status_created ON jobs (status, created_at);
CREATE INDEX idx_jobs_host_status ON jobs (host_id, status);
CREATE INDEX idx_hosts_heartbeat ON hosts (last_heartbeat_at);

PRAGMA foreign_keys=ON;
