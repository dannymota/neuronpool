CREATE TABLE pools (
  id TEXT PRIMARY KEY,
  owner_account_id TEXT NOT NULL REFERENCES accounts(id),
  name TEXT NOT NULL,
  routing_mode TEXT NOT NULL DEFAULT 'prefer-pool' CHECK (routing_mode IN ('pool', 'self', 'public', 'prefer-pool')),
  allow_public_spend INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE pool_members (
  pool_id TEXT NOT NULL REFERENCES pools(id),
  account_id TEXT NOT NULL REFERENCES accounts(id),
  role TEXT NOT NULL CHECK (role IN ('owner', 'admin', 'member')),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (pool_id, account_id)
);

CREATE TABLE pool_hosts (
  pool_id TEXT NOT NULL REFERENCES pools(id),
  host_id TEXT NOT NULL REFERENCES hosts(id),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (pool_id, host_id)
);

CREATE INDEX idx_pools_owner ON pools (owner_account_id);
CREATE INDEX idx_pool_members_account ON pool_members (account_id);
CREATE INDEX idx_pool_hosts_host ON pool_hosts (host_id);
