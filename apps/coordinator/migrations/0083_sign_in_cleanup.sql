CREATE INDEX idx_sessions_expires ON sessions (expires_at);
CREATE INDEX idx_saml_assertion_ids_seen ON saml_assertion_ids (seen_at);
