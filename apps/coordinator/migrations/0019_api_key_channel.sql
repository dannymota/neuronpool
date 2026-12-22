ALTER TABLE api_keys ADD COLUMN channel TEXT NOT NULL DEFAULT 'direct' CHECK (channel IN ('openrouter', 'hf', 'poe', 'vercel', 'kilo', 'requesty', 'direct'));

CREATE INDEX idx_api_keys_channel ON api_keys (channel);
