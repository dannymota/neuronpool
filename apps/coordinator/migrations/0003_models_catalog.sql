CREATE TABLE models (
  id TEXT PRIMARY KEY,
  family TEXT NOT NULL,
  params_b REAL,
  quant TEXT,
  context_len INTEGER NOT NULL,
  min_ram_gb INTEGER,
  input_microusd_per_token INTEGER NOT NULL,
  output_microusd_per_token INTEGER NOT NULL,
  modalities_json TEXT NOT NULL DEFAULT '["text"]',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);

INSERT INTO models (id, family, params_b, quant, context_len, min_ram_gb, input_microusd_per_token, output_microusd_per_token, modalities_json, enabled, created_at) VALUES
  ('llama-3.2-1b-instruct', 'llama', 1, 'Q4_K_M', 131072, 4, 5000, 10000, '["text"]', 1, 1756800000000),
  ('llama-3.1-8b-instruct', 'llama', 8, 'Q4_K_M', 131072, 8, 20000, 30000, '["text"]', 1, 1756800000000),
  ('qwen2.5-7b-instruct', 'qwen', 7, 'Q4_K_M', 32768, 8, 20000, 30000, '["text"]', 1, 1756800000000),
  ('gemma-3-12b-it', 'gemma', 12, 'Q4_K_M', 131072, 12, 40000, 60000, '["text"]', 1, 1756800000000),
  ('qwen3-30b-a3b', 'qwen', 30, 'Q4_K_M', 32768, 24, 60000, 90000, '["text"]', 1, 1756800000000),
  ('gpt-oss-20b', 'gpt-oss', 20, 'MXFP4', 131072, 16, 15000, 70000, '["text"]', 1, 1756800000000),
  ('neuronpool-tiny-chat', 'neuronpool', 0.5, 'Q4_0', 4096, 2, 1000, 2000, '["text"]', 1, 1756800000000);

CREATE INDEX idx_models_enabled ON models (enabled);
