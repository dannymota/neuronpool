ALTER TABLE shadow_jobs ADD COLUMN probe_job_id TEXT;
ALTER TABLE shadow_jobs ADD COLUMN expected TEXT;
ALTER TABLE shadow_jobs ADD COLUMN channel_key TEXT;
CREATE INDEX idx_shadow_jobs_probe ON shadow_jobs (probe_job_id);
