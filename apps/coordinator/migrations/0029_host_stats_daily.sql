CREATE TABLE host_stats_daily (
  host_id TEXT NOT NULL REFERENCES hosts(id),
  model TEXT NOT NULL,
  day INTEGER NOT NULL,
  n_jobs INTEGER NOT NULL DEFAULT 0,
  length_sum REAL NOT NULL DEFAULT 0,
  length_sum_sq REAL NOT NULL DEFAULT 0,
  refusal_n INTEGER NOT NULL DEFAULT 0,
  json_fail_n INTEGER NOT NULL DEFAULT 0,
  json_checked_n INTEGER NOT NULL DEFAULT 0,
  logprob_sum REAL NOT NULL DEFAULT 0,
  logprob_n INTEGER NOT NULL DEFAULT 0,
  canary_n INTEGER NOT NULL DEFAULT 0,
  canary_mismatch_n INTEGER NOT NULL DEFAULT 0,
  penalized INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (host_id, model, day)
);

CREATE INDEX idx_host_stats_daily_model_day ON host_stats_daily (model, day);
CREATE INDEX idx_host_stats_daily_host_day ON host_stats_daily (host_id, day);
