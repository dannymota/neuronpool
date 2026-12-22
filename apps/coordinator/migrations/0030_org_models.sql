CREATE TABLE org_models (
  org_id TEXT NOT NULL REFERENCES orgs(id),
  model_id TEXT NOT NULL,
  artifacts_json TEXT NOT NULL DEFAULT '{}',
  context_length INTEGER NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'public')),
  PRIMARY KEY (org_id, model_id)
);

CREATE INDEX idx_org_models_org ON org_models (org_id);
