CREATE TABLE orgs (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  plan TEXT NOT NULL DEFAULT 'community' CHECK (plan IN ('community', 'team', 'enterprise')),
  region TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE org_members (
  org_id TEXT NOT NULL REFERENCES orgs(id),
  account_id TEXT NOT NULL REFERENCES accounts(id),
  role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member', 'auditor')),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (org_id, account_id)
);

ALTER TABLE api_keys ADD COLUMN org_id TEXT REFERENCES orgs(id);
ALTER TABLE pools ADD COLUMN org_id TEXT REFERENCES orgs(id);
ALTER TABLE hosts ADD COLUMN org_id TEXT REFERENCES orgs(id);

CREATE INDEX idx_org_members_account ON org_members (account_id);
CREATE INDEX idx_api_keys_org ON api_keys (org_id);
CREATE INDEX idx_pools_org ON pools (org_id);
CREATE INDEX idx_hosts_org ON hosts (org_id);
