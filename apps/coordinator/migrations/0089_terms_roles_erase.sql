ALTER TABLE accounts ADD COLUMN terms_version TEXT;
ALTER TABLE accounts ADD COLUMN terms_accepted_at INTEGER;
ALTER TABLE scim_users ADD COLUMN role_due INTEGER NOT NULL DEFAULT 0;
ALTER TABLE jobs ADD COLUMN erase_at INTEGER;
CREATE INDEX idx_jobs_erase ON jobs (erase_at) WHERE erase_at IS NOT NULL;
