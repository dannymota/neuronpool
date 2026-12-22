ALTER TABLE jobs ADD COLUMN assigned_host_id TEXT REFERENCES hosts(id);

CREATE INDEX idx_jobs_assigned ON jobs (assigned_host_id, status);
