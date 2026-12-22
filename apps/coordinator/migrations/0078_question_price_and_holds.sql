ALTER TABLE jobs ADD COLUMN ask_price TEXT;
CREATE INDEX idx_jobs_failed_hold ON jobs (updated_at) WHERE status = 'failed' AND billable = 1 AND gross_microusd IS NULL;
