ALTER TABLE verify_jobs ADD COLUMN request_json TEXT;
ALTER TABLE verify_jobs ADD COLUMN positions_json TEXT;
ALTER TABLE verify_jobs ADD COLUMN leased_at INTEGER;
ALTER TABLE verify_jobs ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0;
ALTER TABLE verify_jobs ADD COLUMN shadow_id TEXT;
ALTER TABLE shadow_jobs ADD COLUMN request_json TEXT;
CREATE INDEX idx_verify_jobs_open ON verify_jobs (resolved_at, created_at);
