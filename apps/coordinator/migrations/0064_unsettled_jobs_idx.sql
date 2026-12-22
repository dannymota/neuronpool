CREATE INDEX idx_jobs_unsettled ON jobs (completed_at) WHERE status = 'completed' AND billable = 1 AND gross_microusd IS NULL;
