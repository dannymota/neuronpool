CREATE TABLE referral_codes (
  account_id TEXT PRIMARY KEY REFERENCES accounts(id),
  code TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);

CREATE TABLE referrals (
  referee_id TEXT PRIMARY KEY REFERENCES accounts(id),
  referrer_id TEXT NOT NULL REFERENCES accounts(id),
  code TEXT NOT NULL,
  applied_at INTEGER NOT NULL,
  credited_at INTEGER
);

CREATE INDEX idx_referrals_referrer ON referrals (referrer_id);
