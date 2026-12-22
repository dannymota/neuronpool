ALTER TABLE orgs ADD COLUMN allowed_countries_json TEXT;
ALTER TABLE orgs ADD COLUMN strict_pool INTEGER NOT NULL DEFAULT 0 CHECK (strict_pool IN (0, 1));
