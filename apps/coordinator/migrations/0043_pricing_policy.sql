CREATE TABLE pricing_policy (
  id TEXT PRIMARY KEY,
  target_ratio REAL NOT NULL DEFAULT 0.5,
  max_change_bps INTEGER NOT NULL DEFAULT 1000,
  min_prompt_microusd INTEGER NOT NULL DEFAULT 100,
  max_prompt_microusd INTEGER NOT NULL DEFAULT 10000000,
  min_completion_microusd INTEGER NOT NULL DEFAULT 100,
  max_completion_microusd INTEGER NOT NULL DEFAULT 20000000,
  enabled INTEGER NOT NULL DEFAULT 1,
  last_run_at INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

INSERT INTO pricing_policy (
  id, target_ratio, max_change_bps,
  min_prompt_microusd, max_prompt_microusd,
  min_completion_microusd, max_completion_microusd,
  enabled, last_run_at, updated_at
) VALUES ('default', 0.5, 1000, 100, 10000000, 100, 20000000, 1, 0, 0);

CREATE TABLE pricing_overrides (
  model_id TEXT PRIMARY KEY REFERENCES models(id),
  prompt_microusd INTEGER,
  completion_microusd INTEGER,
  frozen INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE pricing_changes (
  id TEXT PRIMARY KEY,
  model_id TEXT NOT NULL,
  old_prompt_microusd INTEGER NOT NULL,
  new_prompt_microusd INTEGER NOT NULL,
  old_completion_microusd INTEGER NOT NULL,
  new_completion_microusd INTEGER NOT NULL,
  median_prompt_microusd INTEGER,
  median_completion_microusd INTEGER,
  reason TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX idx_pricing_changes_model_created ON pricing_changes (model_id, created_at);
