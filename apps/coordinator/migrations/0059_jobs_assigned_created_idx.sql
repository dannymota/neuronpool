CREATE INDEX IF NOT EXISTS idx_jobs_assigned_created ON jobs (assigned_host_id, created_at);
