ALTER TABLE hosts ADD COLUMN ttft_ewma_ms REAL;
ALTER TABLE hosts ADD COLUMN tps_ewma REAL;

ALTER TABLE hosts ADD COLUMN reputation INTEGER NOT NULL DEFAULT 50;
ALTER TABLE hosts ADD COLUMN probation INTEGER NOT NULL DEFAULT 1;
ALTER TABLE hosts ADD COLUMN quarantined INTEGER NOT NULL DEFAULT 0;
ALTER TABLE hosts ADD COLUMN canary_passes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE hosts ADD COLUMN success_count INTEGER NOT NULL DEFAULT 0;

CREATE TABLE shadow_jobs (
  id TEXT PRIMARY KEY,
  source_job_id TEXT NOT NULL REFERENCES jobs(id),
  host_id TEXT NOT NULL REFERENCES hosts(id),
  kind TEXT NOT NULL CHECK (kind IN ('canary', 'duplicate')),
  verdict TEXT CHECK (verdict IN ('pass', 'mismatch')),
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);
CREATE INDEX idx_shadow_jobs_source ON shadow_jobs (source_job_id);
CREATE INDEX idx_shadow_jobs_host ON shadow_jobs (host_id);

ALTER TABLE api_keys ADD COLUMN allow_shadow INTEGER NOT NULL DEFAULT 0;
