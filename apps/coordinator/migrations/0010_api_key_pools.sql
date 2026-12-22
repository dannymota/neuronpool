ALTER TABLE api_keys ADD COLUMN pool_id TEXT REFERENCES pools(id);
