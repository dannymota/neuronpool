CREATE TABLE demand_turned_away (
  model TEXT NOT NULL,
  hour INTEGER NOT NULL,
  account_id TEXT NOT NULL,
  PRIMARY KEY (hour, model, account_id)
) WITHOUT ROWID;
