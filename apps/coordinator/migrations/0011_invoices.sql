CREATE TABLE invoices (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  stripe_invoice_id TEXT UNIQUE,
  amount_microusd INTEGER NOT NULL,
  currency TEXT NOT NULL DEFAULT 'usd',
  status TEXT NOT NULL,
  description TEXT,
  hosted_invoice_url TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  paid_at INTEGER
);

CREATE INDEX idx_invoices_account ON invoices (account_id);
CREATE INDEX idx_invoices_stripe ON invoices (stripe_invoice_id);
