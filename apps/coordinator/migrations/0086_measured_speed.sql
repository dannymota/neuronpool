CREATE TABLE host_speeds (
  host_id TEXT NOT NULL,
  model TEXT NOT NULL,
  audience TEXT NOT NULL,
  tokens REAL NOT NULL DEFAULT 0,
  ms REAL NOT NULL DEFAULT 0,
  first_ms REAL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (host_id, model, audience)
) WITHOUT ROWID;

CREATE TABLE host_askers (
  day INTEGER NOT NULL,
  host_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  PRIMARY KEY (day, host_id, account_id)
) WITHOUT ROWID;
