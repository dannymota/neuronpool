CREATE TABLE blessed_builds (
  sha256 TEXT PRIMARY KEY,
  version TEXT NOT NULL,
  platform TEXT NOT NULL,
  rekor_uuid TEXT,
  released_at INTEGER NOT NULL,
  revoked_at INTEGER
);

CREATE TABLE release_manifests (
  version TEXT PRIMARY KEY,
  manifest_json TEXT NOT NULL,
  signature TEXT NOT NULL,
  ingested_at INTEGER NOT NULL
);

ALTER TABLE hosts ADD COLUMN trust_level TEXT NOT NULL DEFAULT 'none';

CREATE INDEX idx_blessed_builds_version ON blessed_builds (version);
