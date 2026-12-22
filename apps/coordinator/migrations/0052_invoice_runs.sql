CREATE TABLE invoice_runs (
  account_id TEXT NOT NULL REFERENCES accounts(id),
  month_key TEXT NOT NULL,
  amount_microusd INTEGER NOT NULL DEFAULT 0,
  stripe_invoice_id TEXT,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, month_key)
);

CREATE INDEX idx_invoice_runs_month ON invoice_runs (month_key);
