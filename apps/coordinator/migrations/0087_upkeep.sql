CREATE TABLE upkeep_marks (
  name TEXT PRIMARY KEY,
  at INTEGER NOT NULL,
  id TEXT NOT NULL
) WITHOUT ROWID;

INSERT INTO upkeep_marks (name, at, id) SELECT 'answer_stats', COALESCE(MAX(created_at), 0), CASE WHEN COUNT(*) = 0 THEN '' ELSE '~' END FROM jobs;

CREATE TABLE chain_receipt_parts (
  day TEXT NOT NULL,
  part INTEGER NOT NULL,
  root TEXT NOT NULL,
  leaf_count INTEGER NOT NULL,
  last_at INTEGER NOT NULL,
  last_id TEXT NOT NULL,
  PRIMARY KEY (day, part)
) WITHOUT ROWID;

CREATE INDEX idx_shadow_jobs_created ON shadow_jobs (created_at);
CREATE INDEX idx_host_stats_daily_day ON host_stats_daily (day);
ALTER TABLE shadow_jobs ADD COLUMN outcome TEXT;
