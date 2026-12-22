CREATE TABLE org_policies (
  org_id TEXT PRIMARY KEY REFERENCES orgs(id),
  version INTEGER NOT NULL DEFAULT 1,
  doc_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

ALTER TABLE api_keys ADD COLUMN scopes_json TEXT NOT NULL DEFAULT '[]';
