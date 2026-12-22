CREATE TABLE IF NOT EXISTS federation_peers (
  id TEXT PRIMARY KEY,
  url TEXT NOT NULL UNIQUE,
  name TEXT,
  coordinator_id TEXT,
  pubkey TEXT,
  federation_key TEXT,
  share_bps INTEGER NOT NULL DEFAULT 8000,
  last_fetched_at INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS federation_summaries (
  peer_id TEXT PRIMARY KEY,
  coordinator_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  signature TEXT NOT NULL,
  fetched_at INTEGER NOT NULL,
  FOREIGN KEY (peer_id) REFERENCES federation_peers(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS federation_settlements (
  id TEXT PRIMARY KEY,
  peer_id TEXT NOT NULL,
  job_id TEXT,
  model TEXT NOT NULL,
  prompt_tokens INTEGER NOT NULL,
  completion_tokens INTEGER NOT NULL,
  gross_microusd INTEGER NOT NULL,
  peer_share_microusd INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (peer_id) REFERENCES federation_peers(id)
);

CREATE INDEX IF NOT EXISTS idx_federation_settlements_peer
  ON federation_settlements (peer_id, created_at);
