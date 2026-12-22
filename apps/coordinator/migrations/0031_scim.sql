CREATE TABLE scim_tokens (
  org_id TEXT PRIMARY KEY REFERENCES orgs(id),
  token_hash TEXT NOT NULL,
  prefix TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX idx_scim_tokens_hash ON scim_tokens (token_hash);

CREATE TABLE scim_users (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id),
  account_id TEXT NOT NULL REFERENCES accounts(id),
  user_name TEXT NOT NULL,
  external_id TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (org_id, user_name)
);

CREATE INDEX idx_scim_users_org ON scim_users (org_id);
CREATE INDEX idx_scim_users_account ON scim_users (account_id);

CREATE TABLE scim_groups (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id),
  display_name TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (org_id, display_name)
);

CREATE TABLE scim_group_members (
  group_id TEXT NOT NULL REFERENCES scim_groups(id),
  user_id TEXT NOT NULL REFERENCES scim_users(id),
  PRIMARY KEY (group_id, user_id)
);
