CREATE TABLE pool_work (
  pool_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  day INTEGER NOT NULL,
  answers INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (pool_id, account_id, day)
);
