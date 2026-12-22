CREATE TABLE audit_anchors (
  chain TEXT PRIMARY KEY,
  hash TEXT NOT NULL,
  ts INTEGER NOT NULL,
  trimmed_at INTEGER NOT NULL
);
