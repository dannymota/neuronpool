CREATE TABLE host_challenges (
  id TEXT PRIMARY KEY,
  host_id TEXT NOT NULL REFERENCES hosts(id),
  nonce TEXT NOT NULL,
  issued_at INTEGER NOT NULL,
  answered_at INTEGER,
  ok INTEGER
);

CREATE INDEX idx_host_challenges_host ON host_challenges (host_id, issued_at);
