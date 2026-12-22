CREATE TABLE org_sso_config (
  org_id TEXT PRIMARY KEY REFERENCES orgs(id),
  type TEXT NOT NULL CHECK (type IN ('oidc', 'saml')),
  issuer TEXT,
  client_id TEXT,
  client_secret TEXT,
  domain TEXT,
  enforced INTEGER NOT NULL DEFAULT 0,
  idp_metadata_xml TEXT,
  idp_cert TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX idx_org_sso_domain ON org_sso_config (domain) WHERE domain IS NOT NULL;

CREATE TABLE sso_states (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id),
  nonce TEXT NOT NULL,
  code_verifier TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX idx_sso_states_expires ON sso_states (expires_at);

CREATE TABLE saml_assertion_ids (
  assertion_id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id),
  seen_at INTEGER NOT NULL
);
