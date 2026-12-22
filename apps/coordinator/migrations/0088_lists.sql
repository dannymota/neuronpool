CREATE INDEX idx_jobs_buyer_created ON jobs (buyer_account_id, created_at);
CREATE INDEX idx_jobs_host_done ON jobs (host_id, completed_at) WHERE status = 'completed';
CREATE INDEX idx_device_codes_expires ON device_codes (expires_at);
CREATE INDEX idx_invoice_runs_stripe ON invoice_runs (stripe_invoice_id);
CREATE INDEX idx_invoices_account_created ON invoices (account_id, created_at);
CREATE INDEX idx_scim_group_members_user ON scim_group_members (user_id);
CREATE INDEX idx_api_keys_pool ON api_keys (pool_id) WHERE pool_id IS NOT NULL;
CREATE INDEX idx_trainings_status ON trainings (status, updated_at);
