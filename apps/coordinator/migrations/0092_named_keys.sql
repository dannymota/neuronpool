ALTER TABLE device_codes ADD COLUMN hostname TEXT;
ALTER TABLE device_codes ADD COLUMN replaces TEXT;
ALTER TABLE host_tokens ADD COLUMN name TEXT;
ALTER TABLE host_tokens ADD COLUMN ending TEXT;
ALTER TABLE api_keys ADD COLUMN ending TEXT;
