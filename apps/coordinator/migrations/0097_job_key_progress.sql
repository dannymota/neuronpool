ALTER TABLE jobs ADD COLUMN key_id TEXT;
ALTER TABLE jobs ADD COLUMN progress INTEGER;
CREATE INDEX idx_jobs_key_waiting ON jobs (key_id) WHERE status = 'queued' AND key_id IS NOT NULL;
CREATE INDEX idx_jobs_videos ON jobs (buyer_account_id, created_at) WHERE kind = 'video';
