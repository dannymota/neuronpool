ALTER TABLE jobs ADD COLUMN org_id TEXT;

UPDATE hosts SET org_id = NULL, updated_at = (strftime('%s', 'now') * 1000)
 WHERE org_id IS NOT NULL
   AND NOT EXISTS (
     SELECT 1 FROM org_members m
      WHERE m.org_id = hosts.org_id AND m.account_id = hosts.account_id AND m.role <> 'auditor'
   );

UPDATE host_tokens SET revoked_at = (strftime('%s', 'now') * 1000)
 WHERE org_id IS NOT NULL AND revoked_at IS NULL
   AND NOT EXISTS (
     SELECT 1 FROM org_members m
      WHERE m.org_id = host_tokens.org_id AND m.account_id = host_tokens.account_id AND m.role <> 'auditor'
   );
