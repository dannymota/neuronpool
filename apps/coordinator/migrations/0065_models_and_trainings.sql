CREATE TABLE host_models (
  host_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  alias TEXT,
  name TEXT NOT NULL,
  repo TEXT NOT NULL,
  quant TEXT,
  kind TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  files_json TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'waiting',
  done_bytes INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  attempt INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (host_id, model_id)
);
CREATE INDEX idx_host_models_model ON host_models (model_id);

ALTER TABLE hosts ADD COLUMN library_rev INTEGER;

CREATE TABLE trainings (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  pool_id TEXT,
  name TEXT NOT NULL,
  method TEXT NOT NULL,
  base_name TEXT NOT NULL,
  plan_json TEXT NOT NULL,
  goal_json TEXT NOT NULL,
  status TEXT NOT NULL,
  progress REAL NOT NULL DEFAULT 0,
  error TEXT,
  result_json TEXT,
  model_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX idx_trainings_account ON trainings (account_id, created_at);
CREATE INDEX idx_trainings_pool ON trainings (pool_id, created_at);
CREATE INDEX idx_trainings_model ON trainings (model_id);

CREATE TABLE training_computers (
  training_id TEXT NOT NULL,
  host_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (training_id, host_id)
);
CREATE INDEX idx_training_computers_host ON training_computers (host_id);

CREATE TABLE training_rounds (
  training_id TEXT NOT NULL,
  number INTEGER NOT NULL,
  closed_at INTEGER NOT NULL,
  record_json TEXT NOT NULL,
  PRIMARY KEY (training_id, number)
);
