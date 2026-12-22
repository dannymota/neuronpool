CREATE TABLE upkeep_runs (
  name TEXT PRIMARY KEY,
  period INTEGER NOT NULL
);
CREATE TABLE offline_notices (
  host_id TEXT PRIMARY KEY,
  told_at INTEGER NOT NULL
);
