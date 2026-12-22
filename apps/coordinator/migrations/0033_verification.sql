ALTER TABLE hosts ADD COLUMN unverifiable INTEGER NOT NULL DEFAULT 0;

ALTER TABLE jobs ADD COLUMN unverifiable INTEGER NOT NULL DEFAULT 0;
ALTER TABLE jobs ADD COLUMN logprobs_blob_key TEXT;
ALTER TABLE jobs ADD COLUMN logprobs_blob TEXT;
ALTER TABLE jobs ADD COLUMN verify_status TEXT;
ALTER TABLE jobs ADD COLUMN verify_mismatch_count INTEGER NOT NULL DEFAULT 0;

CREATE TABLE verifiers (
  host_id TEXT PRIMARY KEY REFERENCES hosts(id),
  account_id TEXT NOT NULL REFERENCES accounts(id),
  artifact_sha256 TEXT NOT NULL,
  backend TEXT NOT NULL,
  quant TEXT,
  last_heartbeat_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE INDEX idx_verifiers_account ON verifiers (account_id);

CREATE TABLE verify_jobs (
  id TEXT PRIMARY KEY,
  job_id TEXT NOT NULL REFERENCES jobs(id),
  host_id TEXT NOT NULL REFERENCES hosts(id),
  verifier_host_id TEXT REFERENCES hosts(id),
  model TEXT NOT NULL,
  verdict TEXT,
  positions_k INTEGER NOT NULL DEFAULT 0,
  agreement REAL,
  kl REAL,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);

CREATE INDEX idx_verify_jobs_job ON verify_jobs (job_id);
CREATE INDEX idx_verify_jobs_host ON verify_jobs (host_id, created_at);
CREATE INDEX idx_verify_jobs_verifier ON verify_jobs (verifier_host_id, created_at);
CREATE INDEX idx_verify_jobs_pending ON verify_jobs (verifier_host_id, verdict, created_at);
