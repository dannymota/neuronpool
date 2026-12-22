ALTER TABLE pool_members ADD COLUMN spends_credits INTEGER NOT NULL DEFAULT 0;
UPDATE pool_members SET spends_credits = 1 WHERE role = 'owner' AND pool_id IN (SELECT id FROM pools WHERE allow_public_spend = 1);
