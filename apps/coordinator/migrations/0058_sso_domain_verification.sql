ALTER TABLE org_sso_config ADD COLUMN pending_domain TEXT;
ALTER TABLE org_sso_config ADD COLUMN domain_token TEXT;
ALTER TABLE org_sso_config ADD COLUMN domain_verified_at INTEGER;

UPDATE org_sso_config
SET pending_domain = domain,
    domain_token = lower(hex(randomblob(16))),
    domain = NULL
WHERE domain IS NOT NULL;
