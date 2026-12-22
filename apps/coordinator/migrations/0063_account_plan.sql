ALTER TABLE accounts ADD COLUMN plan TEXT NOT NULL DEFAULT 'free';
ALTER TABLE accounts ADD COLUMN plan_subscription_id TEXT;
ALTER TABLE accounts ADD COLUMN plan_ends_at INTEGER;
ALTER TABLE accounts ADD COLUMN plan_past_due INTEGER NOT NULL DEFAULT 0;
